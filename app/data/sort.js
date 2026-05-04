/**
 * Shared sort comparators for issues lists.
 * Centralizes sorting so views and stores stay consistent.
 */

/**
 * @typedef {{ id: string, title?: string, status?: 'open'|'in_progress'|'closed', priority?: number, issue_type?: string, created_at?: number, updated_at?: number, closed_at?: number }} IssueLite
 */

/**
 * Compare by priority asc, then created_at asc, then id asc.
 *
 * @param {IssueLite} a
 * @param {IssueLite} b
 */
export function cmpPriorityThenCreated(a, b) {
  const pa = a.priority ?? 2;
  const pb = b.priority ?? 2;
  if (pa !== pb) {
    return pa - pb;
  }
  const ca = a.created_at ?? 0;
  const cb = b.created_at ?? 0;
  if (ca !== cb) {
    return ca < cb ? -1 : 1;
  }
  const ida = a.id;
  const idb = b.id;
  return ida < idb ? -1 : ida > idb ? 1 : 0;
}

/**
 * Compare by closed_at desc, then id asc for stability.
 *
 * @param {IssueLite} a
 * @param {IssueLite} b
 */
export function cmpClosedDesc(a, b) {
  const ca = a.closed_at ?? 0;
  const cb = b.closed_at ?? 0;
  if (ca !== cb) {
    return ca < cb ? 1 : -1;
  }
  const ida = a?.id;
  const idb = b?.id;
  return ida < idb ? -1 : ida > idb ? 1 : 0;
}

/**
 * Explicit ordering for known group labels. Anything not listed falls to
 * the end alphabetically. The order reflects "actionable first": bugs and
 * net-new feature work near the top, gated content and internal tooling at
 * the bottom.
 */
const GROUP_ORDER = {
  bug: 0,
  code: 1,
  ui: 2,
  infra: 3,
  content: 4,
  tooling: 5
};

/**
 * Pick the primary group label from an issue's `labels` array. Returns
 * the highest-ranked known label, falling back to the first label, or `''`.
 *
 * @param {{ labels?: string[] } & Record<string, unknown>} it
 * @returns {string}
 */
export function primaryGroupLabel(it) {
  const labels = Array.isArray(/** @type {any} */ (it).labels)
    ? /** @type {string[]} */ (/** @type {any} */ (it).labels)
    : [];
  if (labels.length === 0) return '';
  let best = '';
  let best_rank = Number.POSITIVE_INFINITY;
  for (const l of labels) {
    const rank = GROUP_ORDER[/** @type {keyof typeof GROUP_ORDER} */ (l)] ?? 100;
    if (rank < best_rank) {
      best_rank = rank;
      best = l;
    }
  }
  return best || labels[0];
}

/**
 * Compare by group label (per GROUP_ORDER), then priority asc, then
 * created_at asc, then id asc for stability. Groups items with the same
 * primary label together, sorted internally by importance.
 *
 * @param {IssueLite & { labels?: string[] }} a
 * @param {IssueLite & { labels?: string[] }} b
 */
export function cmpGroupThenPriority(a, b) {
  const ga = primaryGroupLabel(a);
  const gb = primaryGroupLabel(b);
  const ra =
    GROUP_ORDER[/** @type {keyof typeof GROUP_ORDER} */ (ga)] ??
    (ga ? 100 : 200);
  const rb =
    GROUP_ORDER[/** @type {keyof typeof GROUP_ORDER} */ (gb)] ??
    (gb ? 100 : 200);
  if (ra !== rb) return ra - rb;
  if (ga !== gb) return ga < gb ? -1 : 1;
  return cmpPriorityThenCreated(a, b);
}
