/**
 * Every tastytrade read the worker performs, one function per endpoint.
 *
 * All requests are GETs through {@link TastytradeSession} (see `api.ts`). Live
 * account and market data are fetched fresh (`run`); slow-moving reference data
 * goes through `cached` with a `TTL` entry. Each function returns records keyed
 * by column (snake_case) names, with the Python SDK's model fix-ups applied
 * (signed debit amounts, defaults), so the table functions map them directly.
 */

import {
  type CachedRead,
  cached,
  cachedPublic,
  covers,
  publicGet,
  run,
  TastytradeError,
  type TastytradeSession,
  TTL,
} from "./api.ts";
import { isoDate, todayInNewYork } from "./coerce.ts";
import { type ApiRecord, applySign, parseJson, snakeRecord } from "./records.ts";
import type { Credentials } from "./session.ts";

/** Path segment encoding: `/` (futures, crypto pairs) and spaces (OCC symbols) are escaped. */
function seg(value: string): string {
  return encodeURIComponent(value);
}

// ---------------------------------------------------------------------------
// Account domain (always fresh, except the account list)
// ---------------------------------------------------------------------------

/** Every open account on the session (cached briefly; the list rarely changes). */
export function accounts(creds: Credentials): Promise<ApiRecord[]> {
  return cached(creds, "accounts", [], async (s) => {
    const items = await s.items("/customers/me/accounts");
    return items
      .map((item) => snakeRecord((item.account as Record<string, unknown>) ?? {}))
      .filter((account) => !account.is_closed);
  });
}

/** The live balance snapshot for an account. */
export function balances(creds: Credentials, account: string): Promise<ApiRecord> {
  return run(creds, async (s) => {
    const record = snakeRecord(await s.get(`/accounts/${seg(account)}/balances/USD`));
    applySign(record, ["pending_cash", "buying_power_adjustment"]);
    // The crypto fiat amount's effect field drops "_amount" from its name.
    if (record.unsettled_cryptocurrency_fiat_effect === "Debit") {
      record.unsettled_cryptocurrency_fiat_amount_effect = "Debit";
      applySign(record, ["unsettled_cryptocurrency_fiat_amount"]);
    }
    return record;
  });
}

export interface PositionOptions {
  includeClosed?: boolean;
  netPositions?: boolean;
  includeMarks?: boolean;
}

/** Positions for an account (open only, unless `includeClosed`). */
export function positions(creds: Credentials, account: string, opts: PositionOptions = {}): Promise<ApiRecord[]> {
  return run(creds, async (s) =>
    (
      await s.items(`/accounts/${seg(account)}/positions`, {
        "include-closed-positions": opts.includeClosed ? true : null,
        "net-positions": opts.netPositions ? true : null,
        "include-marks": opts.includeMarks ? true : null,
      })
    ).map((r) => applySign(r, ["realized_day_gain", "realized_today"])),
  );
}

const TRANSACTION_SIGNED = [
  "value",
  "net_value",
  "regulatory_fees",
  "clearing_fees",
  "proprietary_index_option_fees",
  "commission",
  "other_charge",
];

/** Transaction history for an account (every page), optionally bounded by date. */
export interface TransactionFilters {
  symbol?: string | null;
  underlyingSymbol?: string | null;
  transactionType?: string | null;
  action?: string | null;
}

export function transactions(
  creds: Credentials,
  account: string,
  startDate: Date | null,
  endDate: Date | null,
  filters: TransactionFilters = {},
): Promise<ApiRecord[]> {
  return run(creds, async (s) =>
    (
      await s.paginate(
        `/accounts/${seg(account)}/transactions`,
        {
          "per-page": 250,
          sort: "Desc",
          "start-date": startDate ? isoDate(startDate) : null,
          "end-date": endDate ? isoDate(endDate) : null,
          symbol: filters.symbol || null,
          "underlying-symbol": filters.underlyingSymbol || null,
          type: filters.transactionType || null,
          action: filters.action || null,
        },
        60_000,
      )
    ).map((r) => applySign(r, TRANSACTION_SIGNED)),
  );
}

/** "%Y-%m-%dT%H:%M:%SZ", the API's start-time format. */
function apiDateTime(date: Date): string {
  return `${date.toISOString().slice(0, 19)}Z`;
}

/** Net-liquidating-value OHLC history for an account since `startTime`. */
export function nlvHistory(creds: Credentials, account: string, startTime: Date): Promise<ApiRecord[]> {
  return run(creds, (s) =>
    s.items(`/accounts/${seg(account)}/net-liq/history`, { "start-time": apiDateTime(startTime) }),
  );
}

/** Trading status and permissions for an account. */
export function tradingStatus(creds: Credentials, account: string): Promise<ApiRecord> {
  return run(creds, async (s) => snakeRecord(await s.get(`/accounts/${seg(account)}/trading-status`)));
}

/** The current margin report for an account. */
export function marginRequirements(creds: Credentials, account: string): Promise<ApiRecord> {
  return run(creds, async (s) =>
    applySign(snakeRecord(await s.get(`/margin/accounts/${seg(account)}/requirements`)), [
      "maintenance_requirement",
      "margin_requirement",
      "margin_equity",
      "maintenance_excess",
      "option_buying_power",
      "reg_t_margin_requirement",
      "reg_t_option_buying_power",
      "initial_requirement",
    ]),
  );
}

/** End-of-day balance snapshots for an account (a daily range when dates are given). */
export function balanceSnapshots(
  creds: Credentials,
  account: string,
  startDate: Date | null,
  endDate: Date | null,
): Promise<ApiRecord[]> {
  return run(creds, async (s) =>
    (
      await s.paginate(
        `/accounts/${seg(account)}/balance-snapshots`,
        {
          "per-page": 250,
          currency: "USD",
          "time-of-day": "EOD",
          "start-date": startDate ? isoDate(startDate) : null,
          "end-date": endDate ? isoDate(endDate) : null,
        },
        60_000,
      )
    ).map((r) => applySign(r, ["pending_cash"])),
  );
}

/** Total fees for an account on `day` (defaults to today in New York). */
export function totalFees(creds: Credentials, account: string, day: Date | null): Promise<ApiRecord> {
  return run(creds, async (s) =>
    applySign(
      snakeRecord(
        await s.get(`/accounts/${seg(account)}/transactions/total-fees`, { date: isoDate(day ?? todayInNewYork()) }),
      ),
      ["total_fees"],
    ),
  );
}

// ---------------------------------------------------------------------------
// Watchlists and market calendar
// ---------------------------------------------------------------------------

/** The user's private watchlists. */
export function privateWatchlists(creds: Credentials): Promise<ApiRecord[]> {
  return cached(creds, "private_watchlists", [], (s) => s.items("/watchlists"));
}

/** Tastytrade's public watchlists. */
export function publicWatchlists(creds: Credentials): Promise<ApiRecord[]> {
  return cached(creds, "public_watchlists", [], (s) => s.items("/public-watchlists", { "counts-only": false }));
}

export interface MarketCalendar {
  holidays: string[];
  halfDays: string[];
}

/** Exchanges `market_calendar` accepts: equities, or a futures exchange. */
export const CALENDAR_EXCHANGES = ["Equity", "CME", "CFE"] as const;

/** Market holidays and half-days: equities, or a futures exchange (CME, CFE). */
export function marketCalendar(creds: Credentials, exchange = "Equity"): Promise<MarketCalendar> {
  const equity = exchange === "Equity";
  const path = equity ? "/market-time/equities/holidays" : `/market-time/futures/holidays/${seg(exchange)}`;
  return cached(creds, equity ? "market_calendar" : "futures_calendar", [exchange], async (s) => {
    const data = await s.get(path);
    return {
      holidays: ((data["market-holidays"] as string[] | undefined) ?? []).map(String),
      halfDays: ((data["market-half-days"] as string[] | undefined) ?? []).map(String),
    };
  });
}

/** Exchanges `market_sessions` accepts (the SDK's ExchangeType). */
export const SESSION_EXCHANGES = ["Equity", "CME", "CFE"] as const;

/** Current market-session status for the given exchanges. */
export function marketSessions(creds: Credentials, exchanges: readonly string[]): Promise<ApiRecord[]> {
  for (const e of exchanges) {
    if (!(SESSION_EXCHANGES as readonly string[]).includes(e)) {
      throw new Error(`'${e}' is not a valid exchange; use one of ${SESSION_EXCHANGES.join(", ")}`);
    }
  }
  return cached(creds, "market_sessions", [...exchanges], (s) =>
    s.items("/market-time/sessions/current", { "instrument-collections[]": exchanges }),
  );
}

// ---------------------------------------------------------------------------
// Instrument domain (slow-moving reference data — cached)
// ---------------------------------------------------------------------------

/** Equity reference data for `symbols` (one request, every page). */
export function equities(creds: Credentials, symbols: readonly string[]): Promise<ApiRecord[]> {
  return cached(
    creds,
    "equities",
    [...symbols],
    (s) => s.paginate("/instruments/equities", { "symbol[]": symbols, "per-page": 250 }),
    covers(symbols),
  );
}

/** The SDK's fallback streamer symbol for an option the API sent without one. */
export function optionStreamerSymbol(record: ApiRecord): string | null {
  const underlying = record.underlying_symbol;
  const expiration = String(record.expiration_date ?? "");
  const type = record.option_type;
  const strikeText = record.strike_price;
  if (!underlying || !/^\d{4}-\d{2}-\d{2}/.test(expiration) || !type || strikeText === undefined) return null;
  const strikeNum = Number(strikeText);
  let strike: string;
  if (Number.isInteger(strikeNum)) strike = strikeNum.toFixed(0);
  else {
    strike = strikeNum.toFixed(2);
    if (strike.endsWith("0")) strike = strike.slice(0, -1);
  }
  const exp = expiration.slice(2, 4) + expiration.slice(5, 7) + expiration.slice(8, 10);
  return `.${underlying}${exp}${type}${strike}`;
}

/** Equity-option reference data for OCC symbols (one request per symbol). */
export function options(creds: Credentials, symbols: readonly string[]): Promise<ApiRecord[]> {
  return cached(
    creds,
    "options",
    [...symbols],
    async (s) => {
      const out: ApiRecord[] = [];
      for (const symbol of symbols) {
        const record = snakeRecord(await s.get(`/instruments/equity-options/${seg(symbol)}`));
        if (!record.streamer_symbol) record.streamer_symbol = optionStreamerSymbol(record);
        out.push(record);
      }
      return out;
    },
    covers(symbols),
  );
}

/** Futures reference data for `symbols` (one request, every page). */
export function futures(creds: Credentials, symbols: readonly string[]): Promise<ApiRecord[]> {
  return cached(
    creds,
    "futures",
    [...symbols],
    async (s) =>
      (await s.paginate("/instruments/futures", { "symbol[]": symbols, "per-page": 250 })).map((r) => ({
        ...r,
        instrument_type: r.instrument_type ?? "Future",
      })),
    covers(symbols),
  );
}

/** Cryptocurrency reference data for `symbols`. */
export function cryptocurrencies(creds: Credentials, symbols: readonly string[]): Promise<ApiRecord[]> {
  return cached(
    creds,
    "cryptocurrencies",
    [...symbols],
    (s) => s.items("/instruments/cryptocurrencies", { "symbol[]": symbols }),
    covers(symbols),
  );
}

/** Warrant reference data for `symbols`. */
export function warrants(creds: Credentials, symbols: readonly string[]): Promise<ApiRecord[]> {
  return cached(
    creds,
    "warrants",
    [...symbols],
    (s) => s.items("/instruments/warrants", { "symbol[]": symbols }),
    covers(symbols),
  );
}

/** `market_snapshot`'s instrument_type argument → the by-type endpoint's query key. */
export const MARKET_DATA_PARAM: Record<string, string> = {
  equity: "equity",
  option: "equity-option",
  future: "future",
  future_option: "future-option",
  index: "index",
  cryptocurrency: "cryptocurrency",
};

/**
 * A REST market-data snapshot (bid/ask/mark/last/day OHLC) for up to 100
 * symbols. Unlike the DXLink `quotes`, this also works in the sandbox.
 */
export function marketSnapshot(
  creds: Credentials,
  symbols: readonly string[],
  instrumentType: string,
): Promise<ApiRecord[]> {
  const key = MARKET_DATA_PARAM[instrumentType] ?? "equity";
  return run(creds, async (s) => {
    try {
      return await s.items("/market-data/by-type", { [key]: symbols });
    } catch (err) {
      if (err instanceof TastytradeError && err.status === 403) {
        throw new TastytradeError(
          "tastytrade rejected the /market-data/by-type request (HTTP 403 Forbidden: this account or OAuth " +
            "grant lacks REST market-data access). Use quotes() for live bid/ask via DXLink instead.",
          403,
        );
      }
      throw err;
    }
  });
}

/** Every actively traded equity (all pages; not cached in the worker: ~13k rows). */
export function activeEquities(creds: Credentials, lendability: string | null): Promise<ApiRecord[]> {
  return run(creds, (s) =>
    s.paginate("/instruments/equities/active", { "per-page": 1000, lendability: lendability || null }, 120_000),
  );
}

/** Every tradeable cryptocurrency. */
export function allCryptocurrencies(creds: Credentials): Promise<ApiRecord[]> {
  return cached(creds, "all_cryptocurrencies", [], (s) => s.items("/instruments/cryptocurrencies"));
}

/** Every future product (a family of futures, e.g. /ES). */
export function futureProducts(creds: Credentials): Promise<ApiRecord[]> {
  return cached(creds, "future_products", [], (s) => s.items("/instruments/future-products"));
}

/** Instruments whose symbol or description matches a phrase; an API error yields no rows. */
export function searchSymbols(creds: Credentials, query: string): Promise<ApiRecord[]> {
  return cached(creds, "search", [query], async (s) => {
    try {
      return await s.items(`/symbols/search/${seg(query)}`);
    } catch (err) {
      if (err instanceof TastytradeError && err.status !== null && !err.isAuth) return [];
      throw err;
    }
  });
}

/**
 * Parse a flat chain response into lean per-contract records, sorted by
 * expiration (stable, so the API's in-expiration order holds). Each contract
 * is trimmed to `fields` while parsing, so nested product objects are dropped
 * as soon as they are built: a liquid future's chain (/ES, ~19k contracts,
 * ~26 MB of JSON) stays small.
 */
export function parseChainItems(body: string, fields: readonly string[]): ApiRecord[] {
  const wanted = fields.map((name) => [name, name.replaceAll("_", "-")] as const);
  const data = parseJson(body, (_key, value) => {
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      "strike-price" in value &&
      "streamer-symbol" in value
    ) {
      const source = value as Record<string, unknown>;
      const trimmed: ApiRecord = {};
      for (const [name, key] of wanted) trimmed[name] = source[key] ?? null;
      return trimmed;
    }
    return value;
  }) as { data?: { items?: ApiRecord[] } };
  const items = data.data?.items ?? [];
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const ea = String(a.item.expiration_date ?? "");
      const eb = String(b.item.expiration_date ?? "");
      return ea < eb ? -1 : ea > eb ? 1 : a.index - b.index;
    })
    .map(({ item }) => item);
}

async function chainRecords(s: TastytradeSession, path: string, fields: readonly string[]): Promise<ApiRecord[]> {
  return parseChainItems(await s.getText(path), fields);
}

/** An underlying's flat option chain as lean records (`fields` only), by expiration. */
export function optionChain(creds: Credentials, underlying: string, fields: readonly string[]): Promise<ApiRecord[]> {
  return run(creds, (s) => chainRecords(s, `/option-chains/${seg(underlying)}`, fields));
}

/** A future's flat option chain as lean records (`fields` only), by expiration. */
export function futureOptionChain(
  creds: Credentials,
  underlying: string,
  fields: readonly string[],
): Promise<ApiRecord[]> {
  return run(creds, (s) => chainRecords(s, `/futures-option-chains/${seg(underlying.replaceAll("/", ""))}`, fields));
}

/** The compact nested option chain(s) for an underlying (calls/puts per strike). */
export function nestedOptionChain(creds: Credentials, underlying: string): Promise<ApiRecord[]> {
  return cached(creds, "nested_option_chain", [underlying], async (s) => {
    const data = await s.get(`/option-chains/${seg(underlying)}/nested`);
    return (data.items as Record<string, unknown>[] | undefined) ?? [];
  });
}

// ---------------------------------------------------------------------------
// Market metrics
// ---------------------------------------------------------------------------

/** Market metrics (IV rank, beta, liquidity …) for `symbols` in one request. */
export function marketMetrics(creds: Credentials, symbols: readonly string[]): Promise<ApiRecord[]> {
  return cached(
    creds,
    "market_metrics",
    [...symbols],
    (s) => s.items("/market-metrics", { symbols: symbols.join(",") }),
    covers(symbols),
  );
}

// ---------------------------------------------------------------------------
// DXLink streamer token
// ---------------------------------------------------------------------------

export interface QuoteToken {
  token: string;
  dxlinkUrl: string;
}

/** A DXLink streamer token and websocket URL for the session. */
export function quoteToken(creds: Credentials): Promise<QuoteToken> {
  return run(creds, async (s) => {
    const data = await s.get("/api-quote-tokens", undefined, 10_000);
    const token = data.token;
    const dxlinkUrl = data["dxlink-url"];
    if (typeof token !== "string" || typeof dxlinkUrl !== "string") {
      throw new TastytradeError("tastytrade returned no DXLink token/url from /api-quote-tokens");
    }
    return { token, dxlinkUrl };
  });
}

// ---------------------------------------------------------------------------
// Orders (read-only: history, today's live orders, complex orders) and customer
// ---------------------------------------------------------------------------

export interface OrderFilters {
  startDate?: Date | null;
  endDate?: Date | null;
  underlyingSymbol?: string | null;
  status?: string | null;
}

/** Order history for an account (every page), or today's live orders when `live`. */
export function orders(
  creds: Credentials,
  account: string,
  live: boolean,
  filters: OrderFilters = {},
): Promise<ApiRecord[]> {
  return run(creds, async (s) => {
    const records = live
      ? await s.items(`/accounts/${seg(account)}/orders/live`)
      : await s.paginate(
          `/accounts/${seg(account)}/orders`,
          {
            // The order endpoints cap per-page at 200 (transactions accept 250).
            "per-page": 200,
            sort: "Desc",
            "start-date": filters.startDate ? isoDate(filters.startDate) : null,
            "end-date": filters.endDate ? isoDate(filters.endDate) : null,
            "underlying-symbol": filters.underlyingSymbol || null,
            "status[]": filters.status ? [filters.status] : null,
          },
          60_000,
        );
    // Prices and values carry their sign in a sibling *-effect field.
    return records.map((order) => applySign(order, ["price", "value"]));
  });
}

/** Complex (OCO/OTOCO/OTO) orders for an account: history, or today's live ones. */
export function complexOrders(creds: Credentials, account: string, live: boolean): Promise<ApiRecord[]> {
  return run(creds, (s) =>
    live
      ? s.items(`/accounts/${seg(account)}/complex-orders/live`)
      : s.paginate(`/accounts/${seg(account)}/complex-orders`, { "per-page": 200 }, 60_000),
  );
}

/** The authenticated customer's profile (never cached). */
export function customer(creds: Credentials): Promise<ApiRecord> {
  return run(creds, async (s) => snakeRecord(await s.get("/customers/me")));
}

// ---------------------------------------------------------------------------
// More instruments
// ---------------------------------------------------------------------------

/** Future-option reference data, one request per symbol; unknown symbols are skipped. */
export function futureOptions(creds: Credentials, symbols: readonly string[]): Promise<ApiRecord[]> {
  return cached(
    creds,
    "future_options",
    [...symbols],
    async (s) => {
      const out: ApiRecord[] = [];
      for (const symbol of symbols) {
        try {
          out.push(snakeRecord(await s.get(`/instruments/future-options/${seg(symbol)}`)));
        } catch (err) {
          if (!(err instanceof TastytradeError && err.status === 404)) throw err;
        }
      }
      return out;
    },
    covers(symbols),
  );
}

/** Every listed futures contract of one product code (e.g. ES or /ES), all pages. */
export function futureContracts(creds: Credentials, productCode: string): Promise<ApiRecord[]> {
  const code = productCode.replace(/^\//, "");
  return cached(creds, "future_contracts", [code], async (s) =>
    (await s.paginate("/instruments/futures", { "product-code[]": [code], "per-page": 250 })).map((r) => ({
      ...r,
      instrument_type: r.instrument_type ?? "Future",
    })),
  );
}

/** Every future-option product, with its underlying future product's root and description. */
export function futureOptionProducts(creds: Credentials): Promise<ApiRecord[]> {
  return cached(creds, "future_option_products", [], async (s) =>
    (await s.items("/instruments/future-option-products")).map((r) => {
      const product = (r.future_product as Record<string, unknown> | null | undefined) ?? {};
      return {
        ...r,
        future_root_symbol: product["root-symbol"] ?? null,
        future_description: product.description ?? null,
      };
    }),
  );
}

/** A future product's nested option chain: `{futures, option-chains}`. */
export function nestedFutureOptionChain(creds: Credentials, symbol: string): Promise<Record<string, unknown>> {
  return cached(creds, "nested_future_option_chain", [symbol], (s) =>
    s.get(`/futures-option-chains/${seg(symbol.replaceAll("/", ""))}/nested`),
  );
}

/** Every currency pair. */
export function currencyPairs(creds: Credentials): Promise<ApiRecord[]> {
  return cached(creds, "currency_pairs", [], async (s) =>
    (await s.items("/instruments/currency-pairs")).map((r) => ({
      ...r,
      streamer_symbol: r.dx_symbol ?? r.streamer_symbol,
    })),
  );
}

/** Order-quantity decimal precisions per instrument type / symbol. */
export function quantityPrecisions(creds: Credentials): Promise<ApiRecord[]> {
  return cached(creds, "quantity_precisions", [], (s) => s.items("/instruments/quantity-decimal-precisions"));
}

// ---------------------------------------------------------------------------
// Corporate events, rates, pairs watchlists
// ---------------------------------------------------------------------------

/** Dividend history for one symbol. */
export function dividends(creds: Credentials, symbol: string): Promise<ApiRecord[]> {
  return cached(creds, "dividends", [symbol], (s) =>
    s.items(`/market-metrics/historic-corporate-events/dividends/${seg(symbol)}`),
  );
}

/** Reported earnings for one symbol since `startDate`. */
export function earnings(creds: Credentials, symbol: string, startDate: Date): Promise<ApiRecord[]> {
  return cached(creds, "earnings", [symbol, isoDate(startDate)], (s) =>
    s.items(`/market-metrics/historic-corporate-events/earnings-reports/${seg(symbol)}`, {
      "start-date": isoDate(startDate),
    }),
  );
}

/** The current risk-free rate (a public endpoint: no credentials are sent). */
export function riskFreeRate(): Promise<ApiRecord> {
  return cachedPublic("risk_free_rate", TTL.risk_free_rate, async () =>
    snakeRecord(await publicGet("/margin-requirements-public-configuration")),
  );
}

/** Tastytrade's public pairs watchlists. */
export function pairsWatchlists(creds: Credentials): Promise<ApiRecord[]> {
  return cached(creds, "pairs_watchlists", [], (s) => s.items("/pairs-watchlists"));
}

export type { CachedRead };
