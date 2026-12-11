import { API_BASE_URL } from './apiBaseUrl';

/**
 * Bulk Waste Collection API (Phase 3 backend):
 *   POST /waste-collections/bulk/validate        read-only check + allocation preview
 *   POST /waste-collections/bulk                 save the whole batch atomically
 *   GET  /waste-collections/bulk/:batchId        batch view
 *   POST /waste-collections/bulk/:batchId/cancel cancel an eligible batch
 *
 * Request and response shapes mirror the backend DTOs and use cases. The backend is authoritative for every rule and for the
 * allocation: the frontend never sends individual weights and never calculates the split.
 *
 * This file has its own request helper because the shared one in wasteCollectionService drops the structured error body
 * (code, duplicates, ...) that the bulk screens need, and changing it would change other screens.
 */

// ------------------------------------------------------------------ request / response types
export interface BulkValidateRequest {
  companyId: string;
  hcfId: string;
  /** Scan order matters: the first valid barcode fixes the batch colour and receives any extra cent. */
  barcodes: string[];
  /** Optional. When present the backend returns the allocation preview. Send as text, never as a rounded number. */
  totalWeightKg?: string;
  collectionDate?: string;
}

export interface BulkBarcodeCheck {
  barcode: string;
  valid: boolean;
  /** e.g. NOT_FOUND, NOT_ACTIVE, WRONG_COMPANY, WRONG_HCF, WRONG_COLOUR, ALREADY_COLLECTED, DUPLICATE_IN_REQUEST, INVALID_FORMAT */
  code?: string;
  message?: string;
}

export interface BulkValidateResponse {
  /** True only when every barcode is acceptable AND a valid total was supplied. */
  canSave: boolean;
  barcodesValid: boolean;
  /** Batch colour fixed by the first valid barcode, or null when none is valid. */
  wasteColor: 'Yellow' | 'Red' | 'White' | 'Blue' | null;
  barcodeCount: number;
  maxBarcodes: number;
  barcodes: BulkBarcodeCheck[];
  totalWeightKg?: string;
  allocations?: { barcode: string; weightKg: string }[];
  weightError?: { code: string; message: string };
}

export interface BulkCreateRequest {
  companyId: string;
  hcfId: string;
  /** YYYY-MM-DD */
  collectionDate: string;
  barcodes: string[];
  /** Text such as "1.20". The backend rejects more than 2 decimals; it never rounds. */
  totalWeightKg: string;
  notes?: string | null;
}

export interface BulkCreateResponse {
  batchId: string;
  batchReference: string;
  companyId: string;
  hcfId: string;
  wasteColor: 'Yellow' | 'Red' | 'White' | 'Blue';
  collectionDate: string;
  barcodeCount: number;
  totalWeightKg: string;
  status: string;
  records: { id: string; barcode: string; weightKg: string; status: string }[];
}

export interface BulkBatchRecord {
  id: string;
  barcode: string;
  weightKg: string | null;
  status: string;
  isDeleted: boolean;
  notes: string | null;
}

export interface BulkBatchSummary {
  batchId: string;
  batchReference: string;
  companyId: string;
  hcfId: string;
  wasteColor: string;
  collectionDate: string;
  originalTotalKg: string;
  originalBarcodeCount: number;
  currentTotalKg: string;
  activeCount: number;
  deletedCount: number;
  cancelled: boolean;
  canCancel: boolean;
  records: BulkBatchRecord[];
}

// ---- batch history: GET /waste-collections/bulk (grouped, filtered and paginated by the server; cancelled batches included)
export type BulkBatchStatus = 'Pending' | 'Collected' | 'Partly Collected' | 'Cancelled';

export interface BulkBatchListQuery {
  /** YYYY-MM-DD */
  fromDate?: string;
  toDate?: string;
  companyId?: string;
  hcfId?: string;
  status?: BulkBatchStatus;
  search?: string;
  page?: number;
  limit?: number;
}

export interface BulkBatchListItem {
  batchId: string;
  batchReference: string;
  companyId: string;
  companyCode: string | null;
  companyName: string | null;
  hcfId: string;
  hcfCode: string | null;
  hcfName: string | null;
  wasteColor: string;
  collectionDate: string;
  /** Entered when the batch was created; never changes. */
  originalTotalKg: string;
  originalBarcodeCount: number;
  /** Sum of the records that are not deleted. */
  currentTotalKg: string;
  activeCount: number;
  pendingCount: number;
  collectedCount: number;
  /** Records that were deleted or cancelled. */
  deletedCount: number;
  status: BulkBatchStatus;
  createdOn: string | null;
}

export interface BulkBatchListResponse {
  items: BulkBatchListItem[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  /** The dates the server actually searched; `defaultApplied` is true when no date was sent. */
  appliedRange?: { fromDate: string; toDate: string; defaultApplied: boolean };
}

export interface BulkCancelResponse {
  batchId: string;
  cancelledCount: number;
  barcodes: string[];
}

// ------------------------------------------------------------------ errors
export type BulkErrorKind =
  | 'validation' // 400
  | 'unauthenticated' // 401
  | 'forbidden' // 403
  | 'notFound' // 404
  | 'conflict' // 409
  | 'unavailable' // 503 (timeout on the server)
  | 'server' // other 5xx
  | 'timeout' // the browser gave up waiting
  | 'network'; // the server could not be reached

/** Error thrown by every call in this file. `code` is the machine-readable code from the backend when it sent one. */
export class BulkApiError extends Error {
  readonly kind: BulkErrorKind;
  readonly status: number | null;
  readonly code: string | null;
  readonly duplicates: string[] | null;
  readonly retryAfterSeconds: number | null;

  constructor(
    message: string,
    kind: BulkErrorKind,
    status: number | null,
    extra: { code?: string | null; duplicates?: string[] | null; retryAfterSeconds?: number | null } = {},
  ) {
    super(message);
    this.name = 'BulkApiError';
    this.kind = kind;
    this.status = status;
    this.code = extra.code ?? null;
    this.duplicates = extra.duplicates ?? null;
    this.retryAfterSeconds = extra.retryAfterSeconds ?? null;
  }
}

const kindOfStatus = (status: number): BulkErrorKind => {
  if (status === 400) return 'validation';
  if (status === 401) return 'unauthenticated';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'notFound';
  if (status === 409) return 'conflict';
  if (status === 503) return 'unavailable';
  return 'server';
};

/** NestJS puts a text, or a list of texts (validation pipe), in `message`. */
const messageOf = (body: any, fallback: string): string => {
  const m = body && body.message;
  if (Array.isArray(m)) return m.join(', ');
  if (typeof m === 'string' && m.trim()) return m;
  return fallback;
};

/** Turn a failed HTTP response (status + parsed JSON body or null) into a BulkApiError. Exported for the tests. */
export const errorFromResponse = (status: number, statusText: string, body: any): BulkApiError =>
  new BulkApiError(messageOf(body, `HTTP ${status}: ${statusText || 'Request failed'}`), kindOfStatus(status), status, {
    code: body && typeof body.code === 'string' ? body.code : null,
    duplicates: body && Array.isArray(body.duplicates) ? body.duplicates.map(String) : null,
    retryAfterSeconds: body && typeof body.retryAfterSeconds === 'number' ? body.retryAfterSeconds : null,
  });

// ------------------------------------------------------------------ transport
const getAuthToken = (): string | null => {
  try {
    const authData = localStorage.getItem('mw-auth-user');
    return authData ? JSON.parse(authData).token || null : null;
  } catch {
    return null;
  }
};

/** Browser-side limits. The server gives up earlier (3 s lock wait, 15 s statement) and answers 503; these only catch a hung connection. */
export const BULK_TIMEOUT_MS = { validate: 20000, save: 45000, read: 20000, cancel: 30000 } as const;

const request = async <T>(path: string, init: { method: 'GET' | 'POST'; body?: unknown }, timeoutMs: number): Promise<T> => {
  const token = getAuthToken();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      method: init.method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: controller.signal,
    });
  } catch (err: any) {
    clearTimeout(timer);
    if (err && err.name === 'AbortError') {
      throw new BulkApiError('The server took too long to answer.', 'timeout', null);
    }
    throw new BulkApiError('Cannot reach the server. Please check your connection.', 'network', null);
  }

  try {
    if (!response.ok) {
      let body: any = null;
      try {
        body = await response.json();
      } catch {
        body = null; // not JSON: the status text is used
      }
      throw errorFromResponse(response.status, response.statusText, body);
    }
    const json = await response.json();
    return json as T;
  } catch (err: any) {
    if (err instanceof BulkApiError) throw err;
    if (err && err.name === 'AbortError') throw new BulkApiError('The server took too long to answer.', 'timeout', null);
    throw new BulkApiError('The server sent a response that could not be read.', 'server', response.status);
  } finally {
    clearTimeout(timer);
  }
};

interface ApiResponse<T> {
  success: boolean;
  data: T;
  message: string;
}

export const bulkCollectionService = {
  validate: async (data: BulkValidateRequest): Promise<BulkValidateResponse> =>
    (await request<ApiResponse<BulkValidateResponse>>('/waste-collections/bulk/validate', { method: 'POST', body: data }, BULK_TIMEOUT_MS.validate)).data,

  create: async (data: BulkCreateRequest): Promise<BulkCreateResponse> =>
    (await request<ApiResponse<BulkCreateResponse>>('/waste-collections/bulk', { method: 'POST', body: data }, BULK_TIMEOUT_MS.save)).data,

  /** The batch history. Only the parameters that are set are sent. */
  listBatches: async (query: BulkBatchListQuery): Promise<BulkBatchListResponse> => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== '') params.append(key, String(value));
    }
    const qs = params.toString();
    return (await request<ApiResponse<BulkBatchListResponse>>(`/waste-collections/bulk${qs ? `?${qs}` : ''}`, { method: 'GET' }, BULK_TIMEOUT_MS.read)).data;
  },

  getBatch: async (batchId: string): Promise<BulkBatchSummary> =>
    (await request<ApiResponse<BulkBatchSummary>>(`/waste-collections/bulk/${encodeURIComponent(batchId)}`, { method: 'GET' }, BULK_TIMEOUT_MS.read)).data,

  cancelBatch: async (batchId: string): Promise<BulkCancelResponse> =>
    (await request<ApiResponse<BulkCancelResponse>>(`/waste-collections/bulk/${encodeURIComponent(batchId)}/cancel`, { method: 'POST' }, BULK_TIMEOUT_MS.cancel)).data,
};
