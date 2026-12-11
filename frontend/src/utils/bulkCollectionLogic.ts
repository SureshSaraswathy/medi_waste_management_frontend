/**
 * Bulk Waste Collection: pure helpers (no React, no fetch, no browser APIs) so they can be tested in plain Node.
 *
 * Weights are handled as TEXT and as integer cents ("0.34" -> 34). No floating point is used anywhere: the backend is the
 * authority for the allocation and these helpers only read and compare what it returned.
 */

/** Same limit the backend enforces. The backend is authoritative; this only gives instant feedback and stops the 41st scan. */
export const MAX_BULK_BARCODES = 40;
/** numeric(10,2): 8 integer digits + 2 decimals. */
const MAX_WEIGHT_CENTS = 9_999_999_999;

// ------------------------------------------------------------------ weight text
export type WeightCheck =
  | { state: 'empty' }
  | { state: 'invalid'; message: string }
  | { state: 'ok'; text: string; cents: number };

/**
 * Instant check of what the operator typed. It NEVER rounds or repairs the input: anything that is not a plain positive number
 * with at most 2 decimals is reported as invalid. The minimum per barcode depends on the barcode count and is checked by the
 * backend, whose message is shown as it is.
 */
export function checkWeightText(raw: string): WeightCheck {
  const text = (raw ?? '').trim();
  if (text === '') return { state: 'empty' };
  if (/^-/.test(text)) return { state: 'invalid', message: 'Weight must be greater than zero.' };
  if (/^\d+\.\d{3,}$/.test(text)) return { state: 'invalid', message: 'Weight can have at most 2 decimal places.' };
  if (!/^\d{1,8}(\.\d{1,2})?$/.test(text)) {
    if (/^\d{9,}(\.\d+)?$/.test(text)) return { state: 'invalid', message: 'Weight cannot be more than 99999999.99 KG.' };
    return { state: 'invalid', message: 'Enter the weight as a number such as 1.25 (at most 2 decimals).' };
  }
  const cents = kgToCents(text);
  if (cents === null || cents < 1) return { state: 'invalid', message: 'Weight must be at least 0.01 KG.' };
  if (cents > MAX_WEIGHT_CENTS) return { state: 'invalid', message: 'Weight cannot be more than 99999999.99 KG.' };
  return { state: 'ok', text, cents };
}

/** "0.34" -> 34, "1" -> 100, "12.5" -> 1250. null when the text is not a plain decimal with at most 2 places. */
export function kgToCents(kg: string | number | null | undefined): number | null {
  if (kg === null || kg === undefined) return null;
  const text = String(kg).trim();
  const m = /^(\d{1,8})(?:\.(\d{1,2}))?$/.exec(text);
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
}

/** 34 -> "0.34". */
export function centsToKg(cents: number): string {
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

/** Exact sum of weights given as text, as text. null if any value is not a plain decimal. */
export function sumKg(values: string[]): string | null {
  let total = 0;
  for (const v of values) {
    const c = kgToCents(v);
    if (c === null) return null;
    total += c;
  }
  return centsToKg(total);
}

/** Display of a weight that the backend returned as text (always 2 decimals). */
export function formatKg(value: string | number | null | undefined): string {
  const c = kgToCents(value);
  return c === null ? '-' : centsToKg(c);
}

// ------------------------------------------------------------------ batch reference
/** BWC-yyyymmdd-xxxxxx: the same derivation the backend uses (collection date + first 6 characters of the batch id). */
export function batchReference(batchId: string, collectionDate: string): string {
  const day = (collectionDate || '').slice(0, 10).replace(/-/g, '');
  return `BWC-${day}-${(batchId || '').slice(0, 6).toUpperCase()}`;
}

// ------------------------------------------------------------------ scanning
/** Scanners add a terminator (CR / LF / TAB) and sometimes stray spaces: trim them. */
export function normalizeScan(raw: string): string {
  return (raw ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

export type EnqueueResult = 'queued' | 'empty' | 'duplicate-in-batch' | 'duplicate-pending' | 'limit-reached';

/**
 * First-in first-out scan queue, one barcode validated at a time. It keeps SCAN ORDER (which decides who gets an extra cent),
 * ignores a barcode that is already waiting or being checked (scanners that repeat Enter), and refuses a barcode that is already
 * in the batch or would go beyond the limit. It never calls the server itself.
 */
export class ScanQueue {
  private pending: string[] = [];
  private inFlight: string | null = null;

  constructor(private readonly max: number = MAX_BULK_BARCODES) {}

  enqueue(raw: string, accepted: string[]): EnqueueResult {
    const barcode = normalizeScan(raw);
    if (!barcode) return 'empty';
    if (accepted.includes(barcode)) return 'duplicate-in-batch';
    if (this.inFlight === barcode || this.pending.includes(barcode)) return 'duplicate-pending';
    if (accepted.length + this.pending.length + (this.inFlight ? 1 : 0) >= this.max) return 'limit-reached';
    this.pending.push(barcode);
    return 'queued';
  }

  /** Next barcode to validate; it stays "in flight" until done() is called. */
  take(): string | null {
    if (this.inFlight !== null || this.pending.length === 0) return null;
    this.inFlight = this.pending.shift() as string;
    return this.inFlight;
  }

  done(): void {
    this.inFlight = null;
  }

  /** Drops everything waiting (company / HCF changed, or the modal was closed). */
  reset(): void {
    this.pending = [];
    this.inFlight = null;
  }

  get waiting(): number {
    return this.pending.length;
  }

  get busy(): boolean {
    return this.inFlight !== null || this.pending.length > 0;
  }

  get current(): string | null {
    return this.inFlight;
  }
}

// ------------------------------------------------------------------ messages
const BARCODE_FALLBACK: Record<string, string> = {
  INVALID_FORMAT: 'Invalid barcode format.',
  DUPLICATE_IN_REQUEST: 'Already scanned in this batch.',
  NOT_FOUND: 'Barcode not found or not available.',
  NOT_ACTIVE: 'Barcode not found or not available.',
  WRONG_COMPANY: 'Barcode belongs to a different HCF or company.',
  WRONG_HCF: 'Barcode belongs to a different HCF or company.',
  UNSUPPORTED_COLOUR: 'Barcode has an unsupported waste colour.',
  WRONG_COLOUR: 'Barcode colour is different from the colour of this batch.',
  ALREADY_COLLECTED: 'This barcode has already been collected and cannot be collected again.',
};

/** The message to show for a barcode the backend refused: the backend's own text, with a fallback by code. */
export function barcodeMessage(check: { code?: string; message?: string }): string {
  return (check.message && check.message.trim()) || (check.code && BARCODE_FALLBACK[check.code]) || 'This barcode cannot be added.';
}

export type BulkAction = 'validate' | 'save' | 'load' | 'cancel';

interface ErrorLike {
  kind?: string;
  status?: number | null;
  code?: string | null;
  message?: string;
}

/**
 * One clear sentence for any failure. 400 / 404 / 409 / 503 carry the backend's own message (it says what happened and that
 * nothing was saved). A lost connection or a timeout while SAVING is different: the outcome is unknown, so the operator is told
 * to check the list before trying again instead of being told it failed.
 */
export function describeBulkError(error: unknown, action: BulkAction): string {
  const e = (error && typeof error === 'object' ? error : {}) as ErrorLike;
  const own = (e.message || '').trim();
  switch (e.kind) {
    case 'network':
      return action === 'save'
        ? 'Cannot reach the server. The batch may or may not have been saved: check the Waste Collection list before trying again.'
        : 'Cannot reach the server. Please check your connection and try again.';
    case 'timeout':
      return action === 'save'
        ? 'The server took too long to answer. The batch may or may not have been saved: check the Waste Collection list before trying again.'
        : 'The server took too long to answer. Please try again.';
    case 'unauthenticated':
      return 'Your session has expired. Please sign in again.';
    case 'forbidden':
      return e.code === 'TENANT_MISMATCH' && own ? own : 'You do not have permission to do this.';
    case 'notFound':
      return own || 'Batch not found.';
    case 'unavailable':
      return own || 'The server took too long and cancelled the request. Nothing was saved. Please try again.';
    case 'validation':
    case 'conflict':
      return own || 'The request was refused.';
    default:
      return own && !/^HTTP \d+/.test(own) ? own : 'Something went wrong on the server. Please try again.';
  }
}

/** Save / cancel conflicts after which the screen should re-check the barcodes to find the ones that changed. */
export function shouldRecheckBarcodes(code: string | null | undefined): boolean {
  return ['BARCODE_NOT_ELIGIBLE', 'BARCODE_ALREADY_COLLECTED', 'BARCODE_INVALID', 'BARCODE_CONFLICT', 'DUPLICATE_BARCODE_IN_BATCH'].includes(code || '');
}
