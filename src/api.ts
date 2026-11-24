/**
 * The single chokepoint for tastytrade API access — read-only by design.
 *
 * Every request the worker makes goes through {@link TastytradeSession.get}:
 * the only non-GET request in the module is the OAuth token refresh
 * (`POST /oauth/token`), and no order, watchlist-mutation or other write
 * endpoint is ever named, so the worker structurally cannot change an account.
 * `tests/readonly_guard.test.ts` enforces this by scanning the source.
 *
 * Each read resolves a session for the caller's credentials (cached per
 * credential identity), retries once with a fresh session on an auth failure,
 * backs off on HTTP 429/5xx, and (for slow-moving reference data) caches the
 * result behind a TTL. The TTLs are shared with the client-side result cache the
 * table functions advertise (`vgi.cache.ttl`), so the two never disagree.
 */

import { log } from "./log.ts";
import { VERSION } from "./meta.ts";
import { type ApiRecord, parseJson, snakeRecord } from "./records.ts";
import { type Credentials, credentialIdentity } from "./session.ts";

export const API_URL = "https://api.tastyworks.com";
export const CERT_URL = "https://api.cert.tastyworks.com";
/** API version header the Python SDK pins (not accepted by the sandbox). */
export const API_VERSION = "20251101";

/**
 * Test-only API override. Honoured only for a loopback http(s) URL, so it can
 * point the worker at a local mock (the offline SQL suite) but never send a
 * caller's credentials anywhere else.
 */
export const API_URL_OVERRIDE_ENV = "VGI_TASTYTRADE_API_URL";

const REST_TIMEOUT_MS = 30_000;
const RATE_LIMIT_MAX_RETRIES = 3;
const RATE_LIMIT_BASE_DELAY_MS = 1_000;
const AUTH_HINTS = ["401", "unauthorized", "invalid_grant", "invalid token", "forbidden", "403"];
const USER_AGENT = `vgi-tastytrade-typescript/${VERSION}`;

/** An error answer from the tastytrade API (or a transport failure). */
export class TastytradeError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
  }

  get isAuth(): boolean {
    if (this.status === 401 || this.status === 403) return true;
    const message = this.message.toLowerCase();
    return AUTH_HINTS.some((hint) => message.includes(hint));
  }

  get isRetryable(): boolean {
    return this.status === 429 || (this.status !== null && this.status >= 500);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isLoopback(url: URL): boolean {
  return ["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname);
}

/** The API base URL for an environment, honouring a loopback-only test override. */
export function baseUrl(isTest: boolean): string {
  const override = globalThis.process?.env?.[API_URL_OVERRIDE_ENV];
  if (override) {
    let parsed: URL | null = null;
    try {
      parsed = new URL(override);
    } catch {
      parsed = null;
    }
    if (parsed && (parsed.protocol === "http:" || parsed.protocol === "https:") && isLoopback(parsed)) {
      return override.replace(/\/+$/, "");
    }
    log.warn(`${API_URL_OVERRIDE_ENV} ignored: only a loopback http(s) URL is allowed`);
  }
  return isTest ? CERT_URL : API_URL;
}

/** Format an API error body the way the Python SDK does: `code: message` per error. */
export function formatApiError(status: number, body: string): string {
  let detail = body.trim().slice(0, 500);
  try {
    const json = JSON.parse(body);
    const content = json?.error;
    if (content && typeof content === "object") {
      const errors: unknown[] = Array.isArray(content.errors) && content.errors.length ? content.errors : [content];
      const parts = errors
        .map((e) => e as Record<string, unknown>)
        .map((e) =>
          "code" in e && "message" in e
            ? `${e.code}: ${e.message}`
            : "domain" in e && "reason" in e
              ? `${e.domain}: ${e.reason}`
              : "",
        )
        .filter(Boolean);
      if (parts.length) detail = parts.join("; ");
    } else if (typeof content === "string") {
      detail = content;
    } else if (typeof json?.error_code === "string") {
      // OAuth errors use the RFC 6749 shape: {"error_code", "error_description"}.
      detail = json.error_description ? `${json.error_code}: ${json.error_description}` : json.error_code;
    }
  } catch {
    // not JSON: keep the raw text
  }
  return `tastytrade API returned HTTP ${status}${detail ? `: ${detail}` : ""}`;
}

export type Query = Record<string, string | number | boolean | readonly string[] | null | undefined>;

function queryString(params: Query | undefined): string {
  if (!params) return "";
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined) continue;
    if (Array.isArray(value)) for (const v of value) search.append(key, v);
    else search.append(key, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : "";
}

/**
 * One authenticated tastytrade session: an OAuth access token refreshed from
 * the caller's refresh token (15-minute lifetime, refreshed 60 s early).
 */
export class TastytradeSession {
  readonly base: string;
  private accessToken = "";
  private expiresAt = 0;
  private refreshing: Promise<void> | null = null;

  constructor(readonly creds: Credentials) {
    this.base = baseUrl(creds.isTest);
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
    };
    if (!this.creds.isTest) headers["Accept-Version"] = API_VERSION;
    return headers;
  }

  /** Refresh the access token if it expires within a minute. */
  async refresh(force = false): Promise<void> {
    if (!force && Date.now() < this.expiresAt - 60_000) return;
    if (!this.refreshing) {
      this.refreshing = (async () => {
        let response: Response;
        try {
          response = await fetch(`${this.base}/oauth/token`, {
            method: "POST",
            headers: this.headers(),
            body: JSON.stringify({
              grant_type: "refresh_token",
              client_secret: this.creds.clientSecret,
              refresh_token: this.creds.refreshToken,
            }),
            signal: AbortSignal.timeout(REST_TIMEOUT_MS),
          });
        } catch (err) {
          throw new TastytradeError(`tastytrade OAuth token refresh failed: ${(err as Error).message}`);
        }
        const text = await response.text();
        if (!response.ok) throw new TastytradeError(formatApiError(response.status, text), response.status);
        const data = JSON.parse(text) as { access_token?: string; expires_in?: number };
        if (!data.access_token) throw new TastytradeError("tastytrade OAuth response carried no access_token");
        this.accessToken = data.access_token;
        this.expiresAt = Date.now() + (data.expires_in ?? 900) * 1000;
      })().finally(() => {
        this.refreshing = null;
      });
    }
    await this.refreshing;
  }

  /** GET `path` and return the response text (non-2xx raises {@link TastytradeError}). */
  async getText(path: string, params?: Query, timeoutMs = REST_TIMEOUT_MS): Promise<string> {
    await this.refresh();
    const url = `${this.base}${path}${queryString(params)}`;
    let response: Response;
    try {
      response = await fetch(url, {
        headers: { ...this.headers(), Authorization: `Bearer ${this.accessToken}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new TastytradeError(`GET ${path} failed: ${(err as Error).message}`);
    }
    const text = await response.text();
    if (!response.ok) {
      const error = new TastytradeError(formatApiError(response.status, text), response.status);
      const retryAfter = response.headers.get("Retry-After");
      if (retryAfter && /^\d+$/.test(retryAfter)) (error as RetryHint).retryAfterMs = Number(retryAfter) * 1000;
      throw error;
    }
    return text;
  }

  /** GET `path` and return its `data` object. */
  async get(path: string, params?: Query, timeoutMs?: number): Promise<Record<string, unknown>> {
    const json = parseJson(await this.getText(path, params, timeoutMs)) as { data?: Record<string, unknown> };
    if (!json.data) throw new TastytradeError(`tastytrade API returned no data for ${path}`);
    return json.data;
  }

  /** GET `path` and return `data.items`. */
  async items(path: string, params?: Query, timeoutMs?: number): Promise<ApiRecord[]> {
    const data = await this.get(path, params, timeoutMs);
    return ((data.items as Record<string, unknown>[] | undefined) ?? []).map(snakeRecord);
  }

  /**
   * GET every page of a paginated endpoint (`page-offset` 0.., following the
   * response's `pagination.total-pages`). The API's default would silently
   * return only the first page.
   */
  async paginate(path: string, params: Query, timeoutMs?: number): Promise<ApiRecord[]> {
    const out: ApiRecord[] = [];
    for (let offset = 0; ; offset++) {
      const text = await this.getText(path, { ...params, "page-offset": offset }, timeoutMs);
      const json = parseJson(text) as {
        data?: { items?: Record<string, unknown>[] };
        pagination?: { "page-offset"?: number; "total-pages"?: number };
      };
      for (const item of json.data?.items ?? []) out.push(snakeRecord(item));
      const pagination = json.pagination;
      if (!pagination || (pagination["page-offset"] ?? offset) >= (pagination["total-pages"] ?? 0) - 1) break;
    }
    return out;
  }
}

/**
 * GET a public (unauthenticated) endpoint, e.g. the risk-free rate. No
 * credentials are sent; production unless the loopback test override is set.
 */
export async function publicGet(path: string): Promise<Record<string, unknown>> {
  const url = `${baseUrl(false)}${path}`;
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(REST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new TastytradeError(`GET ${path} failed: ${(err as Error).message}`);
  }
  const text = await response.text();
  if (!response.ok) throw new TastytradeError(formatApiError(response.status, text), response.status);
  const json = parseJson(text) as { data?: Record<string, unknown> };
  if (!json.data) throw new TastytradeError(`tastytrade API returned no data for ${path}`);
  return json.data;
}

/** A process-wide cache for public reads (no credential identity). */
export async function cachedPublic<T>(key: string, ttlSeconds: number, fetchFn: () => Promise<T>): Promise<T> {
  const hit = CACHE.get<T>(`public:${key}`, ttlSeconds);
  if (hit.hit) return hit.value as T;
  const value = await fetchFn();
  CACHE.put(`public:${key}`, value);
  return value;
}

interface RetryHint {
  retryAfterMs?: number;
}

/** Sessions per credential identity: TTL + LRU, so many callers' sessions don't accumulate. */
export class SessionCache {
  private readonly entries = new Map<string, { session: TastytradeSession; created: number }>();

  constructor(
    private readonly maxSize = 16,
    private readonly ttlMs = 1_800_000,
  ) {}

  getOrCreate(creds: Credentials): TastytradeSession {
    const key = credentialIdentity(creds);
    const entry = this.entries.get(key);
    if (entry && Date.now() - entry.created < this.ttlMs) {
      this.entries.delete(key);
      this.entries.set(key, entry);
      return entry.session;
    }
    const session = new TastytradeSession(creds);
    this.entries.delete(key);
    this.entries.set(key, { session, created: Date.now() });
    while (this.entries.size > this.maxSize) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    return session;
  }

  invalidate(creds: Credentials): void {
    this.entries.delete(credentialIdentity(creds));
  }

  clear(): void {
    this.entries.clear();
  }
}

/** Process-wide session cache. */
export const SESSION_CACHE = new SessionCache();

/** A tiny TTL cache for slow-moving reference data. */
export class TtlCache {
  private readonly entries = new Map<string, { value: unknown; stored: number }>();

  get<T>(key: string, ttlSeconds: number): { hit: boolean; value?: T } {
    const entry = this.entries.get(key);
    if (!entry) return { hit: false };
    if (Date.now() - entry.stored >= ttlSeconds * 1000) {
      this.entries.delete(key);
      return { hit: false };
    }
    return { hit: true, value: entry.value as T };
  }

  put(key: string, value: unknown): void {
    this.entries.set(key, { value, stored: Date.now() });
  }

  clear(): void {
    this.entries.clear();
  }
}

/** Process-wide reference-data cache. */
export const CACHE = new TtlCache();

/**
 * Freshness lifetime (seconds) per cached read, shared by the worker-side
 * {@link CACHE} and the client-side result cache. The very large reads
 * (`option_chain`, `future_option_chain`, `active_equities`) are cached only
 * client-side.
 */
export const TTL = {
  market_sessions: 60,
  equities: 43200,
  options: 21600,
  futures: 21600,
  cryptocurrencies: 21600,
  warrants: 21600,
  market_metrics: 600,
  accounts: 3600,
  private_watchlists: 300,
  public_watchlists: 3600,
  market_calendar: 86400,
  active_equities: 3600,
  all_cryptocurrencies: 21600,
  future_products: 21600,
  search: 600,
  option_chain: 3600,
  future_option_chain: 3600,
  nested_option_chain: 3600,
  dividends: 43200,
  earnings: 43200,
  future_options: 21600,
  future_contracts: 21600,
  future_option_products: 21600,
  nested_future_option_chain: 3600,
  currency_pairs: 86400,
  quantity_precisions: 86400,
  risk_free_rate: 3600,
  pairs_watchlists: 3600,
  futures_calendar: 86400,
} as const;

export type CachedRead = keyof typeof TTL;

/**
 * Run a read for `creds`: retry once with a fresh session on an auth failure,
 * and back off on 429/5xx up to {@link RATE_LIMIT_MAX_RETRIES} times
 * (1 s, 2 s, 4 s, or the server's `Retry-After`).
 */
export async function run<T>(creds: Credentials, read: (session: TastytradeSession) => Promise<T>): Promise<T> {
  let session = SESSION_CACHE.getOrCreate(creds);
  let authRetried = false;
  let retries = 0;
  for (;;) {
    try {
      return await read(session);
    } catch (err) {
      if (!(err instanceof TastytradeError)) throw err;
      if (err.isAuth && !authRetried) {
        authRetried = true;
        SESSION_CACHE.invalidate(creds);
        session = SESSION_CACHE.getOrCreate(creds);
        continue;
      }
      if (err.isRetryable && retries < RATE_LIMIT_MAX_RETRIES) {
        const hinted = (err as RetryHint).retryAfterMs;
        const delay = Math.min(hinted ?? RATE_LIMIT_BASE_DELAY_MS * 2 ** retries, 30_000);
        log.debug(`tastytrade: ${err.message}; retrying in ${delay} ms`);
        await sleep(delay);
        retries++;
        continue;
      }
      throw err;
    }
  }
}

function nonEmpty(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

/** Completeness check for a symbol lookup: every requested symbol came back. */
export function covers(symbols: readonly string[]): (records: readonly ApiRecord[]) => boolean {
  const wanted = new Set(symbols.map((s) => s.trim().toUpperCase()));
  return (records) => {
    const got = new Set(
      records.map((r) =>
        String(r.symbol ?? "")
          .trim()
          .toUpperCase(),
      ),
    );
    for (const s of wanted) if (!got.has(s)) return false;
    return true;
  };
}

/**
 * Return cached reference data for `key` or fetch it, caching only a complete
 * result (default: non-empty). A transient empty or partial answer is returned
 * once and re-fetched next time, never served for the whole TTL.
 */
export async function cached<T>(
  creds: Credentials,
  read: CachedRead,
  key: readonly unknown[],
  fetchFn: (session: TastytradeSession) => Promise<T>,
  complete: (value: T) => boolean = nonEmpty,
): Promise<T> {
  const cacheKey = JSON.stringify([credentialIdentity(creds), read, ...key]);
  const hit = CACHE.get<T>(cacheKey, TTL[read]);
  if (hit.hit) return hit.value as T;
  const value = await run(creds, fetchFn);
  if (complete(value)) CACHE.put(cacheKey, value);
  else log.info(`not caching incomplete tastytrade result for ${read}`);
  return value;
}
