import { runBdJson } from './bd.js';
import { debug } from './logging.js';

const log = debug('list-adapters');

/**
 * Build concrete `bd` CLI args for a subscription type + params.
 * Always includes `--json` for parseable output.
 *
 * @param {{ type: string, params?: Record<string, string | number | boolean> }} spec
 * @returns {string[]}
 */
export function mapSubscriptionToBdArgs(spec) {
  const t = String(spec.type);
  switch (t) {
    case 'all-issues': {
      // Always fetch the full set (open + closed + deferred). The client
      // filters by status locally — toggling the "Show completed" UI control
      // is instant instead of triggering a 1-3s round-trip through bd CLI
      // and the dependents-enrichment pass.
      return ['list', '--json', '--tree=false', '--all'];
    }
    case 'epics': {
      return ['epic', 'status', '--json'];
    }
    case 'blocked-issues': {
      return ['blocked', '--json'];
    }
    case 'ready-issues': {
      return ['ready', '--limit', '1000', '--json'];
    }
    case 'in-progress-issues': {
      return ['list', '--json', '--tree=false', '--status', 'in_progress'];
    }
    case 'closed-issues': {
      return [
        'list',
        '--json',
        '--tree=false',
        '--status',
        'closed',
        '--limit',
        '1000'
      ];
    }
    case 'issue-detail': {
      const p = spec.params || {};
      const id = String(p.id || '').trim();
      if (id.length === 0) {
        throw badRequest('Missing param: params.id');
      }
      return ['show', id, '--json'];
    }
    default: {
      throw badRequest(`Unknown subscription type: ${t}`);
    }
  }
}

/**
 * Normalize bd list output to minimal Issue shape used by the registry.
 * - Ensures `id` is a string.
 * - Coerces timestamps to numbers.
 * - `closed_at` defaults to null when missing or invalid.
 *
 * @param {unknown} value
 * @returns {Array<{ id: string, created_at: number, updated_at: number, closed_at: number | null } & Record<string, unknown>>}
 */
export function normalizeIssueList(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  /** @type {Array<{ id: string, created_at: number, updated_at: number, closed_at: number | null } & Record<string, unknown>>} */
  const out = [];
  for (const it of value) {
    const id = String(it.id ?? '');
    if (id.length === 0) {
      continue;
    }
    const created_at = parseTimestamp(/** @type {any} */ (it).created_at);
    const updated_at = parseTimestamp(it.updated_at);
    const closed_raw = it.closed_at;
    /** @type {number | null} */
    let closed_at = null;
    if (closed_raw !== undefined && closed_raw !== null) {
      const n = parseTimestamp(closed_raw);
      closed_at = Number.isFinite(n) ? n : null;
    }
    out.push({
      ...it,
      id,
      created_at: Number.isFinite(created_at) ? created_at : 0,
      updated_at: Number.isFinite(updated_at) ? updated_at : 0,
      closed_at
    });
  }
  return out;
}

/**
 * @typedef {Object} FetchListResultSuccess
 * @property {true} ok
 * @property {Array<{ id: string, updated_at: number, closed_at: number | null } & Record<string, unknown>>} items
 */

/**
 * @typedef {Object} FetchListResultFailure
 * @property {false} ok
 * @property {{ code: string, message: string, details?: Record<string, unknown> }} error
 */

/**
 * Execute the mapped `bd` command for a subscription spec and return normalized items.
 * Errors do not throw; they are surfaced as a structured object.
 *
 * @param {{ type: string, params?: Record<string, string | number | boolean> }} spec
 * @param {{ cwd?: string }} [options] - Optional working directory for bd command
 * @returns {Promise<FetchListResultSuccess | FetchListResultFailure>}
 */
export async function fetchListForSubscription(spec, options = {}) {
  /** @type {string[]} */
  let args;
  try {
    args = mapSubscriptionToBdArgs(spec);
  } catch (err) {
    // Surface bad requests (e.g., missing params)
    log('mapSubscriptionToBdArgs failed for %o: %o', spec, err);
    const e = toErrorObject(err);
    return { ok: false, error: e };
  }

  try {
    const res = await runBdJson(args, { cwd: options.cwd });
    if (!res || res.code !== 0 || !('stdoutJson' in res)) {
      log(
        'bd failed for %o (args=%o) code=%s stderr=%s',
        spec,
        args,
        res?.code,
        res?.stderr || ''
      );
      return {
        ok: false,
        error: {
          code: 'bd_error',
          message: String(res?.stderr || 'bd failed'),
          details: { exit_code: res?.code ?? -1 }
        }
      };
    }
    // bd show may return a single object; normalize to an array first
    let raw = Array.isArray(res.stdoutJson)
      ? res.stdoutJson
      : res.stdoutJson && typeof res.stdoutJson === 'object'
        ? [res.stdoutJson]
        : [];

    // Special-case mapping for `epics`: current bd output nests the epic under
    // an `epic` key and exposes counters at the top level. Flatten so that
    // each entry has a top-level `id` and core fields expected by the registry.
    if (String(spec.type) === 'epics') {
      raw = raw.map((it) => {
        if (it && typeof it === 'object' && 'epic' in it) {
          const e = /** @type {any} */ (it).epic || {};
          /** @type {Record<string, unknown>} */
          const flat = {
            // Required minimal fields for registry + client rendering
            id: String(e.id ?? ''),
            title: e.title,
            status: e.status,
            issue_type: e.issue_type || 'epic',
            created_at: e.created_at,
            updated_at: e.updated_at,
            closed_at: e.closed_at ?? null,
            deleted_at: e.deleted_at ?? null,
            // Preserve useful counters from bd output
            total_children: /** @type {any} */ (it).total_children,
            closed_children: /** @type {any} */ (it).closed_children,
            eligible_for_close: /** @type {any} */ (it).eligible_for_close
          };
          return flat;
        }
        return it;
      });
      raw = raw.filter((it) => {
        if (!it || typeof it !== 'object') {
          return false;
        }
        const status =
          typeof (/** @type {any} */ (it).status) === 'string'
            ? /** @type {any} */ (it).status
            : '';
        if (status === 'tombstone') {
          return false;
        }
        const deleted_at = /** @type {any} */ (it).deleted_at;
        if (deleted_at !== undefined && deleted_at !== null) {
          return false;
        }
        return true;
      });
    }

    let items = normalizeIssueList(raw);

    // Enrich list views with child IDs (issues that depend_on this one).
    // Powers the tree/grouped view in the client. Only runs for list types
    // where it's useful — skip detail and epics-summary fetches.
    const tree_capable_types = new Set([
      'all-issues',
      'in-progress-issues',
      'ready-issues',
      'blocked-issues',
      'closed-issues'
    ]);
    if (tree_capable_types.has(String(spec.type))) {
      items = await enrichWithChildren(items, options.cwd);
    }

    return { ok: true, items };
  } catch (err) {
    log('bd invocation failed for %o (args=%o): %o', spec, args, err);
    return {
      ok: false,
      error: {
        code: 'bd_error',
        message:
          (err && /** @type {any} */ (err).message) || 'bd invocation failed'
      }
    };
  }
}

/**
 * For each issue with `dependency_count > 0`, fetch what it depends on
 * (its blockers — work that must complete first) via
 * `bd dep list <id> --direction=down --json` in parallel, and attach the
 * resulting IDs as `children_ids` on the issue.
 *
 * Mental model in the tree-view: the issue at root is the "main task",
 * the indented rows below are the work that must be finished before the
 * root can close. Branches grow downward = "needs to happen first".
 *
 * Errors per-issue are swallowed (tree-view degrades gracefully to flat).
 *
 * @param {Array<Record<string, any>>} items
 * @param {string|undefined} cwd
 * @returns {Promise<Array<Record<string, any>>>}
 */
async function enrichWithChildren(items, cwd) {
  const candidates = items.filter(
    (it) => Number(it && it.dependency_count) > 0 && typeof it.id === 'string'
  );
  if (candidates.length === 0) return items;

  const pairs = await Promise.all(
    candidates.map(async (it) => {
      try {
        const res = await runBdJson(
          ['dep', 'list', String(it.id), '--direction=down', '--json'],
          { cwd }
        );
        if (!res || res.code !== 0 || !Array.isArray(res.stdoutJson)) {
          return [String(it.id), [], []];
        }
        // Only "blocks"-type deps are real work-blocking children.
        // `parent-child` (epic membership), `tracks` (convoy), `discovered-from`
        // are structural — leave them out of the tree-grouped view.
        const children = res.stdoutJson.filter(
          (c) =>
            c &&
            typeof c === 'object' &&
            typeof c.id === 'string' &&
            (c.dependency_type === 'blocks' || !c.dependency_type)
        );
        const ids = children.map((c) => String(c.id));
        return [String(it.id), ids, children];
      } catch {
        return [String(it.id), [], []];
      }
    })
  );
  /** @type {Map<string, string[]>} */
  const byParent = new Map(
    /** @type {[string, string[]][]} */ (pairs.map((p) => [p[0], p[1]]))
  );
  // Collect every child datum so closed/filtered children can still render
  // as placeholder rows under their parent in the tree-view.
  /** @type {Map<string, Record<string, any>>} */
  const childData = new Map();
  for (const [, , children] of pairs) {
    for (const c of /** @type {any[]} */ (children || [])) {
      if (c && typeof c.id === 'string' && !childData.has(c.id)) {
        childData.set(c.id, c);
      }
    }
  }

  const enriched = items.map((it) => {
    if (!it || typeof it.id !== 'string') return it;
    const ids = byParent.get(it.id);
    return ids && ids.length ? { ...it, children_ids: ids } : it;
  });

  // Append placeholder entries for child issues that aren't already in the
  // visible list (e.g., closed). Marked with `_placeholder: true` so the
  // client can render them muted.
  const visible_ids = new Set(enriched.map((it) => String(it.id)));
  const placeholders = [];
  for (const [cid, c] of childData) {
    if (visible_ids.has(cid)) continue;
    placeholders.push({
      id: cid,
      title: c.title || '',
      status: c.status || 'closed',
      priority: typeof c.priority === 'number' ? c.priority : 2,
      issue_type: c.issue_type || 'task',
      assignee: c.assignee || '',
      created_at: c.created_at || 0,
      updated_at: c.updated_at || 0,
      closed_at: c.closed_at ?? null,
      dependency_count: 0,
      dependent_count: 0,
      _placeholder: true
    });
  }
  return enriched.concat(placeholders);
}

/**
 * Create a `bad_request` error object.
 *
 * @param {string} message
 */
function badRequest(message) {
  const e = new Error(message);
  // @ts-expect-error add code
  e.code = 'bad_request';
  return e;
}

/**
 * Normalize arbitrary thrown values to a structured error object.
 *
 * @param {unknown} err
 * @returns {FetchListResultFailure['error']}
 */
function toErrorObject(err) {
  if (err && typeof err === 'object') {
    const any = /** @type {{ code?: unknown, message?: unknown }} */ (err);
    const code = typeof any.code === 'string' ? any.code : 'bad_request';
    const message =
      typeof any.message === 'string' ? any.message : 'Request error';
    return { code, message };
  }
  return { code: 'bad_request', message: 'Request error' };
}

/**
 * Parse a bd timestamp string to epoch ms using Date.parse.
 * Falls back to numeric coercion when parsing fails.
 *
 * @param {unknown} v
 * @returns {number}
 */
function parseTimestamp(v) {
  if (typeof v === 'string') {
    const ms = Date.parse(v);
    if (Number.isFinite(ms)) {
      return ms;
    }
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }
  if (typeof v === 'number') {
    return Number.isFinite(v) ? v : 0;
  }
  return 0;
}
