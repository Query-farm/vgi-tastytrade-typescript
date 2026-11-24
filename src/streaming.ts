/**
 * Live market-data table functions over the DXLink streamer.
 *
 * `quotes` and `greeks` subscribe to the requested streamer symbols, keep the
 * most recent event per symbol for a short window, and return one row per
 * input row (NULLs where nothing arrived). `candles` replays historical OHLC
 * bars for a range; `time_and_sales` captures trade prints over a window. None
 * are cached, except candle ranges that are entirely settled history.
 *
 * The symbol is a per-row input column, so `quotes('SPY')` and
 * `FROM option_chain('SPY') c, LATERAL greeks(c.streamer_symbol)` both work;
 * each input batch's distinct symbols share one DXLink capture.
 *
 * Live DXLink data needs a production (non-sandbox) session with market-data
 * entitlements. In the sandbox no events arrive; the functions then return
 * NULL/empty results and send a warning to the client.
 */

import {
  bool,
  type CacheControl,
  float64,
  TimeUnit,
  timestamp,
  utf8,
  type VgiFunction,
} from "@query-farm/vgi/worker-cf";
import {
  defineTtRowFunction,
  distinctValues,
  fanOut,
  functionTags,
  groupBySymbol,
  type InputRow,
  symbolKey,
} from "./base.ts";
import { toTimestampMicros } from "./coerce.ts";
import { candleHistory, collectEvents, type DxEvent, type EventType, eventSnapshot } from "./dxlink.ts";
import type { ApiRecord } from "./records.ts";
import * as S from "./schemas.ts";

const STREAMER_SYMBOL_DOC =
  "DXLink streamer symbol (the streamer_symbol column of equities/options/option_chain). " +
  "Pass a literal for one symbol, or a column (FROM t, f(t.streamer_symbol) or LATERAL) " +
  "for one symbol per input row.";

/** Seconds a quote/greeks snapshot waits for every symbol to report. */
export const SNAPSHOT_WINDOW_MS = 8_000;

const SANDBOX_HINT =
  "Live DXLink market data usually requires a production (non-sandbox) session with market-data entitlements.";

/** Key a DXLink event by snake_case column names (`bidPrice` -> `bid_price`). */
export function eventRecord(event: DxEvent | null | undefined): ApiRecord | null {
  if (!event) return null;
  const out: ApiRecord = {};
  // camelCase -> snake_case, with digit runs as their own word (high52WeekPrice -> high_52_week_price).
  for (const [key, value] of Object.entries(event)) {
    out[key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`).replace(/([a-z])(\d+)/g, "$1_$2")] = value;
  }
  return out;
}

function snapshotFunction(opts: {
  name: string;
  description: string;
  title: string;
  keywords: string;
  spec: S.TableSpec;
  type: EventType;
  examples: { sql: string; description: string }[];
  docLlm?: string;
}): VgiFunction {
  return defineTtRowFunction({
    name: opts.name,
    description: opts.description,
    spec: opts.spec,
    input: { name: "streamer_symbol", doc: STREAMER_SYMBOL_DOC },
    tags: functionTags(opts.description, opts.spec, { title: opts.title, keywords: opts.keywords }),
    examples: opts.examples,
    run: async (ctx, inputs) => {
      const symbols = distinctValues(inputs);
      if (symbols.length === 0) return { records: [], parents: [] };
      const creds = ctx.creds();
      const snapshot = new Map<string, DxEvent>();
      for (const [symbol, event] of await eventSnapshot(creds, opts.type, symbols, SNAPSHOT_WINDOW_MS)) {
        snapshot.set(symbolKey(symbol), event);
      }
      // One row per input row; the symbol column comes from the request, not the event.
      const records = inputs.map((i) => eventRecord(snapshot.get(symbolKey(i.value))));
      if (creds.isTest && records.every((r) => r === null)) {
        ctx.log("WARN", `No streaming market data received. ${SANDBOX_HINT}`);
      }
      return { records, parents: inputs.map((i) => i.row), overrides: { symbol: inputs.map((i) => i.value) } };
    },
  });
}

const quotes = snapshotFunction({
  name: "quotes",
  description: "One-shot live bid/ask snapshot for streamer symbols (DXLink)",
  title: "Live Quotes",
  keywords: "live quotes, bid, ask, real-time prices, quote snapshot, dxlink",
  spec: S.QUOTES,
  type: "Quote",
  examples: [
    {
      sql: "SELECT symbol, bid_price, ask_price FROM tastytrade.main.quotes('SPY')",
      description: "Latest bid/ask for one equity",
    },
    {
      sql:
        "SELECT q.symbol, q.bid_price, q.ask_price " +
        "FROM (VALUES ('SPY'), ('QQQ')) t(sym), LATERAL tastytrade.main.quotes(t.sym) q",
      description: "Latest bid/ask for several equities (one shared capture)",
    },
  ],
});

const greeks = snapshotFunction({
  name: "greeks",
  description: "One-shot live option greeks snapshot for streamer symbols (DXLink)",
  title: "Live Option Greeks",
  keywords: "option greeks, delta, gamma, theta, vega, implied volatility, dxlink",
  spec: S.GREEKS,
  type: "Greeks",
  examples: [
    {
      sql:
        "SELECT g.symbol, g.delta, g.theta, g.volatility " +
        "FROM (SELECT streamer_symbol FROM tastytrade.main.option_chain('SPY') " +
        "WHERE option_type = 'C' ORDER BY expiration_date, strike_price LIMIT 1) c, " +
        "LATERAL tastytrade.main.greeks(c.streamer_symbol) g",
      description: "Latest greeks for one listed option contract",
    },
    {
      sql:
        "SELECT c.strike_price, g.delta, g.volatility " +
        "FROM (SELECT * FROM tastytrade.main.option_chain('SPY') " +
        "WHERE option_type = 'C' ORDER BY expiration_date, strike_price LIMIT 5) c, " +
        "LATERAL tastytrade.main.greeks(c.streamer_symbol) g",
      description: "Greeks for the five nearest SPY calls, joined to the chain",
    },
  ],
});

/** dxFeed caps each candle snapshot at this many records, newest-first. */
export const CANDLE_SNAPSHOT_LIMIT = 8000;
/** A range that ended this long ago is settled history and may be cached for a day. */
const SETTLED_AFTER_MS = 30 * 60_000;
const SETTLED_CANDLES_TTL = 86400;

/** True when a candle has no trade data (all OHLC absent, non-finite, or zero). */
export function isEmptyCandle(candle: DxEvent): boolean {
  const blank = (v: unknown) => v === null || v === undefined || !Number.isFinite(Number(v)) || Number(v) === 0;
  return blank(candle.open) && blank(candle.high) && blank(candle.low) && blank(candle.close);
}

/** Client-cache advertisement for a candle range that is entirely settled history. */
export function settledCandlesCache(endMs: number | null, now = Date.now()): CacheControl | null {
  if (endMs === null || endMs > now - SETTLED_AFTER_MS) return null;
  return { ttl: SETTLED_CANDLES_TTL, perValue: true };
}

/** The oldest returned candle time when dxFeed capped the snapshot, else null. */
export function snapshotTruncatedBefore(candles: readonly DxEvent[], startMs: number): number | null {
  if (candles.length < CANDLE_SNAPSHOT_LIMIT) return null;
  const oldest = Math.min(...candles.map((c) => Number(c.time)));
  return oldest <= startMs ? null : oldest;
}

/** The base symbol of a `SYMBOL{=period}` candle event symbol. */
export function candleBaseSymbol(eventSymbol: string): string {
  return eventSymbol.split("{", 1)[0] ?? eventSymbol;
}

function fmtUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

/**
 * A TIMESTAMP argument as epoch milliseconds, read as UTC. The SDK delivers a
 * TIMESTAMP (microsecond) argument as a number or bigint of microseconds.
 */
export function timestampArgMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return Number(value / 1000n);
  if (typeof value === "number") return Number.isFinite(value) ? Math.floor(value / 1000) : null;
  const micros = toTimestampMicros(value);
  return micros === null ? null : Number(micros / 1000n);
}

interface CandleArgs {
  period: string;
  start_time: unknown;
  end_time: unknown;
  extended_hours: boolean;
  include_empty: boolean;
}

const candles = defineTtRowFunction<CandleArgs>({
  name: "candles",
  description: "Historical OHLC candles (price bars) for symbols at a given period (DXLink)",
  spec: S.CANDLES,
  input: {
    name: "symbol",
    doc:
      "Streamer symbol to fetch candles for (for options/futures use the streamer_symbol " +
      "column of equities/options/option_chain). Pass a literal for one symbol, or a column " +
      "(FROM t, f(t.symbol) or LATERAL) for one symbol per input row.",
  },
  namedArgs: {
    period: utf8(),
    start_time: timestamp(TimeUnit.MICROSECOND),
    end_time: timestamp(TimeUnit.MICROSECOND),
    extended_hours: bool(),
    include_empty: bool(),
  },
  argDefaults: { period: "5m", start_time: null, end_time: null, extended_hours: true, include_empty: false },
  argDocs: {
    period: "Candle width as a count plus a unit (s, m, h, d, w, mo) such as 5m, 1h, or 1d. Defaults to 5m.",
    start_time: "Start of the range, interpreted as UTC. Defaults to midnight UTC of the current day (today's bars).",
    end_time: "End of the range, interpreted as UTC (inclusive). Defaults to none — bars run to the latest available.",
    extended_hours: "Include pre/post-market candles. Defaults to true.",
    include_empty:
      "Include empty candles (no trades, zero/NULL OHLC) that dxFeed emits for non-trading days. Defaults to false.",
  },
  argConstraints: { period: { pattern: "^[1-9][0-9]*(s|m|h|d|w|mo)$" } },
  tags: functionTags("Historical OHLC candles (price bars) for symbols at a given period (DXLink)", S.CANDLES, {
    title: "Historical Candles",
    keywords: "candles, ohlc, price bars, intraday bars, historical prices, vwap, volume",
    docLlm:
      "Historical OHLC price bars for a symbol (one per input row), streamed from DXLink — a " +
      "production session with market-data entitlements is required. Bars at sub-hourly " +
      "widths are retained only about three months, so reach for coarser widths when " +
      "querying older ranges. A single request returns at most the most-recent 8000 bars " +
      "per symbol, newest-first, with no pagination — DXLink caps the snapshot and cannot " +
      "page further back, so a range wider than 8000 bars (e.g. 1s over a full day) is " +
      "truncated to the latest ~8000 and emits a warning; use a coarser width to cover a " +
      "longer span. No-trade candles from market holidays are omitted by default. Each row " +
      "is one bar carrying open, high, low, close, volume, and vwap.",
    docMd:
      "Historical OHLC **price bars** for symbols, streamed from DXLink.\n\n" +
      "Requires a production session with market-data entitlements. Bars at sub-hourly " +
      "widths are retained only ~3 months — use coarser widths for older ranges.\n\n" +
      "**Limit:** a single request returns at most the **most-recent 8000 bars per symbol** " +
      "(newest-first, no pagination). DXLink caps the snapshot and cannot page backward, so a " +
      "range wider than 8000 bars (e.g. `1s` over a full day) is truncated to the latest " +
      "~8000 and a warning is emitted — use a coarser width (`1m`/`1h`) for longer spans. " +
      "No-trade holiday candles are omitted by default.\n\n" +
      S.columnsMd(S.CANDLES),
  }),
  examples: [
    {
      sql: "SELECT time, open, high, low, close, volume FROM tastytrade.main.candles('QQQ', period => '5m') ORDER BY time",
      description: "Today's 5-minute QQQ bars (incl. extended hours)",
    },
    {
      sql:
        "SELECT time, close FROM tastytrade.main.candles('SPY', period => '1h', " +
        "start_time => TIMESTAMP '2026-06-01 00:00:00', end_time => TIMESTAMP '2026-06-02 00:00:00', " +
        "extended_hours => false) ORDER BY time",
      description: "Regular-hours hourly SPY closes for one bounded day",
    },
    {
      sql:
        "SELECT c.symbol, max(c.high) AS day_high, min(c.low) AS day_low " +
        "FROM (VALUES ('SPY'), ('QQQ')) t(sym), LATERAL tastytrade.main.candles(t.sym, period => '1h') c " +
        "GROUP BY c.symbol",
      description: "Today's high/low for several symbols",
    },
  ],
  run: async (ctx, inputs: InputRow[]) => {
    const symbols = distinctValues(inputs);
    if (symbols.length === 0) return { records: [], parents: [] };
    const creds = ctx.creds();
    const now = new Date();
    const startMs =
      timestampArgMs(ctx.args.start_time) ?? Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const endMs = timestampArgMs(ctx.args.end_time);
    const period = ctx.args.period || "5m";
    const bars = await candleHistory(creds, {
      symbols,
      period,
      startMs,
      endMs,
      extendedHours: ctx.args.extended_hours ?? true,
    });
    // The event symbol carries a "{=period}" suffix; the base symbol keys each bar.
    const bySymbol = new Map<string, DxEvent[]>();
    for (const bar of bars) {
      const key = symbolKey(candleBaseSymbol(bar.eventSymbol));
      const bucket = bySymbol.get(key) ?? [];
      bucket.push(bar);
      bySymbol.set(key, bucket);
    }
    for (const [symbol, list] of bySymbol) {
      // Detect a capped snapshot on the raw result, before empty candles are dropped.
      const truncated = snapshotTruncatedBefore(list, startMs);
      if (truncated !== null) {
        ctx.log(
          "WARN",
          `${symbol}: truncated to dxFeed's most-recent ${CANDLE_SNAPSHOT_LIMIT} ${period} candles ` +
            `(oldest returned ${fmtUtc(truncated)} UTC); candles before that back to ${fmtUtc(startMs)} UTC ` +
            "were not returned. Use a coarser period or a more recent start_time — the DXLink candle " +
            "snapshot cannot page further back.",
        );
      }
      if (!ctx.args.include_empty)
        bySymbol.set(
          symbol,
          list.filter((c) => !isEmptyCandle(c)),
        );
    }
    if (![...bySymbol.values()].some((list) => list.length > 0)) {
      ctx.log(
        "WARN",
        creds.isTest
          ? `No candle data received. ${SANDBOX_HINT}`
          : `No ${period} candles in the requested range. dxFeed retains fine-grained intraday candles for a ` +
              "limited window (sub-hourly ~3 months); try a coarser period (e.g. '1h'/'1d') or a more recent start_time.",
      );
    }
    const { records, parents } = fanOut(inputs, bySymbol);
    return {
      records: records.map(eventRecord),
      parents,
      overrides: {
        symbol: records.map((c) => candleBaseSymbol(c.eventSymbol)),
        time: records.map((c) => Number(c.time)),
      },
      cache: settledCandlesCache(endMs),
    };
  },
});

const timeAndSales = defineTtRowFunction<{ duration: number }>({
  name: "time_and_sales",
  description: "Live time & sale trade prints for streamer symbols over a capture window (DXLink)",
  spec: S.TIME_AND_SALES,
  input: { name: "streamer_symbol", doc: STREAMER_SYMBOL_DOC },
  namedArgs: { duration: float64() },
  argDefaults: { duration: 5.0 },
  argDocs: {
    duration:
      "Capture window in seconds (0.5 to 60). Time & sale is a live feed, so this collects trades that " +
      "print during the window. Defaults to 5.",
  },
  argConstraints: { duration: { ge: 0.5, le: 60 } },
  tags: functionTags(
    "Live time & sale trade prints for streamer symbols over a capture window (DXLink)",
    S.TIME_AND_SALES,
    {
      title: "Time and Sales",
      keywords: "time and sales, trade prints, tape, trades, executions, dxlink",
    },
  ),
  examples: [
    {
      sql: "SELECT time, price, size, exchange_code FROM tastytrade.main.time_and_sales('SPY', duration => 5) ORDER BY time",
      description: "Capture 5 seconds of SPY trade prints",
    },
  ],
  run: async (ctx, inputs) => {
    const symbols = distinctValues(inputs);
    if (symbols.length === 0) return { records: [], parents: [] };
    const creds = ctx.creds();
    const seconds = Math.min(Math.max(Number(ctx.args.duration) || 5, 0.5), 60);
    const trades = await collectEvents(creds, "TimeAndSale", symbols, seconds * 1000);
    if (creds.isTest && trades.length === 0) ctx.log("WARN", `No trades received. ${SANDBOX_HINT}`);
    const { records, parents } = fanOut(inputs, groupBySymbol(trades, "eventSymbol"));
    return {
      records: records.map(eventRecord),
      parents,
      overrides: { symbol: records.map((t) => t.eventSymbol), time: records.map((t) => Number(t.time)) },
    };
  },
});

const summaries = snapshotFunction({
  name: "summaries",
  description:
    "One-shot live daily summary per streamer symbol: day open/high/low/close, previous close, open interest (DXLink)",
  title: "Daily Summaries",
  keywords: "day high, day low, open, previous close, open interest, daily summary, dxlink",
  spec: S.SUMMARIES,
  type: "Summary",
  examples: [
    {
      sql:
        "SELECT symbol, day_open_price, day_high_price, day_low_price, prev_day_close_price " +
        "FROM (VALUES ('SPY'), ('QQQ')) t(s), LATERAL tastytrade.main.summaries(t.s)",
      description: "Today's range and the previous close for two ETFs",
    },
    {
      sql:
        "SELECT c.strike_price, s.open_interest FROM (SELECT * FROM tastytrade.main.option_chain('SPY') " +
        "WHERE option_type = 'C' ORDER BY expiration_date, strike_price LIMIT 5) c, " +
        "LATERAL tastytrade.main.summaries(c.streamer_symbol) s",
      description: "Open interest for the five nearest SPY calls",
    },
  ],
});

const profiles = snapshotFunction({
  name: "profiles",
  description:
    "Live instrument profile per streamer symbol: trading status, halts, 52-week range, shares, dividends (DXLink)",
  title: "Instrument Profiles",
  keywords: "52 week high, 52 week low, trading halt, shares outstanding, short sale restriction, profile, dxlink",
  spec: S.PROFILES,
  type: "Profile",
  examples: [
    {
      sql:
        "SELECT symbol, trading_status, high_52_week_price, low_52_week_price, shares " +
        "FROM (VALUES ('SPY'), ('AAPL')) t(s), LATERAL tastytrade.main.profiles(t.s)",
      description: "Trading status and 52-week range for two symbols",
    },
  ],
});

const underlyingStats = snapshotFunction({
  name: "underlying_stats",
  description:
    "Live option-market statistics per underlying: implied volatility, call/put volume, put/call ratio (DXLink); " +
    "NULL where the feed publishes none",
  title: "Underlying Option Statistics",
  keywords: "put call ratio, option volume, implied volatility, call volume, put volume, dxlink",
  spec: S.UNDERLYING_STATS,
  type: "Underlying",
  examples: [
    {
      sql: "SELECT symbol, volatility, put_call_ratio, option_volume FROM tastytrade.main.underlying_stats('SPY')",
      description: "SPY's put/call ratio and option volume",
    },
  ],
});

const theoPrices = snapshotFunction({
  name: "theo_prices",
  description:
    "Live theoretical option price per streamer symbol, with the underlying price, delta and gamma used (DXLink)",
  title: "Theoretical Option Prices",
  keywords: "theoretical price, theo price, fair value, option model, underlying price, dxlink",
  spec: S.THEO_PRICES,
  type: "TheoPrice",
  examples: [
    {
      sql:
        "SELECT t.symbol, t.price, t.underlying_price, t.delta FROM (SELECT streamer_symbol FROM tastytrade.main.option_chain('SPY') " +
        "WHERE option_type = 'C' ORDER BY expiration_date, strike_price LIMIT 3) c, " +
        "LATERAL tastytrade.main.theo_prices(c.streamer_symbol) t",
      description: "Theoretical prices of the three nearest SPY calls",
    },
  ],
});

const trades = snapshotFunction({
  name: "trades",
  description: "Live last trade per streamer symbol: price, size, change, day volume and turnover (DXLink)",
  title: "Last Trades",
  keywords: "last trade, last price, day volume, change, turnover, tick, dxlink",
  spec: S.TRADES,
  type: "Trade",
  examples: [
    {
      sql:
        "SELECT symbol, price, change, day_volume FROM (VALUES ('SPY'), ('/ESZ26:XCME')) t(s), " +
        "LATERAL tastytrade.main.trades(t.s)",
      description: "Last trade and day volume for SPY and an /ES contract",
    },
  ],
});

export const STREAMING_FUNCTIONS: VgiFunction[] = [
  quotes,
  greeks,
  candles,
  timeAndSales,
  summaries,
  profiles,
  underlyingStats,
  theoPrices,
  trades,
];
