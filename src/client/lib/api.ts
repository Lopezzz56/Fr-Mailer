// API client. Every response is { success, data, pagination? } or { success: false, error }.
// Safe GET requests support in-flight deduplication and bounded exponential backoff on transient failures.
// Non-idempotent writes (POST/PUT/PATCH/DELETE) are NEVER retried automatically.
import type { Pagination } from "@shared/types";

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export interface ApiEnvelope<T> {
  success: boolean;
  data: T;
  pagination?: Pagination;
}

const TRANSIENT_STATUSES = new Set([502, 503, 504]);
const MAX_GET_RETRIES = 2;
const RETRY_BASE_MS = 350;

const inFlightGets = new Map<string, Promise<ApiEnvelope<unknown>>>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableReadError(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  return err.status === 0 || TRANSIENT_STATUSES.has(err.status);
}

async function parse<T>(res: Response, isWrite: boolean): Promise<ApiEnvelope<T>> {
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.success) {
    const fallback = isWrite
      ? "Your changes could not be saved. Nothing has been confirmed as saved. Please try again."
      : res.status === 503
        ? "Service temporarily unavailable. Please try again in a moment."
        : res.status === 502 || res.status === 504
          ? "The server isn't responding. Please try again in a moment."
          : res.status >= 500
            ? "Something went wrong on the server. Try again in a moment."
            : "The request couldn't be completed.";
    throw new ApiError(res.status, body?.error?.code ?? "API_ERROR", body?.error?.message ?? fallback, body?.error?.details);
  }
  return body as ApiEnvelope<T>;
}

async function executeRequest<T>(endpoint: string, init: RequestInit = {}, isWrite = false): Promise<ApiEnvelope<T>> {
  let res: Response;
  try {
    res = await fetch(endpoint, { credentials: "same-origin", ...init });
  } catch {
    throw new ApiError(
      0,
      "NETWORK",
      isWrite
        ? "Your changes could not be saved because the server couldn't be reached. Nothing has been confirmed as saved."
        : "Can't reach the server. Check your connection and try again."
    );
  }
  return parse<T>(res, isWrite);
}

async function getWithDedupAndRetry<T>(endpoint: string): Promise<ApiEnvelope<T>> {
  const existing = inFlightGets.get(endpoint);
  if (existing) {
    return existing as Promise<ApiEnvelope<T>>;
  }

  const run = (async () => {
    let lastError: unknown;
    for (let attempt = 0; attempt <= MAX_GET_RETRIES; attempt++) {
      try {
        return await executeRequest<T>(endpoint, {}, false);
      } catch (err) {
        lastError = err;
        if (attempt < MAX_GET_RETRIES && isRetryableReadError(err)) {
          const delay = RETRY_BASE_MS * Math.pow(2, attempt) + Math.floor(Math.random() * 120);
          await sleep(delay);
          continue;
        }
        throw err;
      }
    }
    throw lastError;
  })();

  inFlightGets.set(endpoint, run as Promise<ApiEnvelope<unknown>>);
  try {
    return await run;
  } finally {
    inFlightGets.delete(endpoint);
  }
}

const json = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body ?? {}),
});

export const api = {
  get: <T>(endpoint: string) => getWithDedupAndRetry<T>(endpoint),
  post: <T>(endpoint: string, body?: unknown) => executeRequest<T>(endpoint, json("POST", body), true),
  put: <T>(endpoint: string, body?: unknown) => executeRequest<T>(endpoint, json("PUT", body), true),
  patch: <T>(endpoint: string, body?: unknown) => executeRequest<T>(endpoint, json("PATCH", body), true),
  delete: <T>(endpoint: string) => executeRequest<T>(endpoint, { method: "DELETE" }, true),
  upload: <T>(endpoint: string, form: FormData) => executeRequest<T>(endpoint, { method: "POST", body: form }, true),
};

/** Builds a query string, skipping empty values */
export function qs(params: Record<string, string | number | undefined | null>): string {
  const entries = Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== "");
  return entries.length ? `?${new URLSearchParams(entries.map(([k, v]) => [k, String(v)])).toString()}` : "";
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : "Something went wrong.";
}
