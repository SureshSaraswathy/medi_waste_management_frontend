/**
 * Small helpers for the Bulk Collection screens. The batch history itself is built by the backend (GET /waste-collections/bulk:
 * grouping, filters, counts and pagination run in the database, and cancelled batches are included); this file only keeps the
 * status wording shared by the history and the detail page, and the local date helper.
 */

export type BatchStatus = 'Pending' | 'Collected' | 'Partly Collected' | 'Cancelled';

/**
 * Status of a batch from the statuses of its records that still exist: Pending when every record is Pending, Collected when none is
 * Pending, otherwise Partly Collected. (A batch with no remaining record is Cancelled; callers check that first.)
 */
export function batchStatusOf(statuses: string[]): Exclude<BatchStatus, 'Cancelled'> {
  const pending = statuses.filter((s) => s === 'Pending').length;
  if (pending === statuses.length) return 'Pending';
  if (pending === 0) return 'Collected';
  return 'Partly Collected';
}

/** The widest history range the server accepts, counting both end dates (92 inclusive calendar days). Keep equal to the backend's MAX_HISTORY_DAYS. */
export const MAX_HISTORY_DAYS = 92;

/** Calendar days from `from` to `to`, both included (same day = 1). Counted on UTC date parts so a daylight-saving change cannot add or remove a day. */
export function inclusiveDays(from: string, to: string): number {
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86400000) + 1;
}

/** Why a From / To pair cannot be searched (same rules as the server), or null when it can. */
export function historyRangeProblem(from: string, to: string): string | null {
  const isDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v);
  if (!isDate(from) || !isDate(to)) return 'Choose a valid date range (From must not be after To).';
  if (from > to) return 'Choose a valid date range (From must not be after To).';
  if (inclusiveDays(from, to) > MAX_HISTORY_DAYS) return `Choose at most ${MAX_HISTORY_DAYS} days at a time (From and To dates included).`;
  return null;
}

/** Local calendar date as YYYY-MM-DD (the user's own day, not UTC), optionally shifted by whole days. */
export function localDateText(base: Date = new Date(), shiftDays = 0): string {
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + shiftDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
