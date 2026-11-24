/**
 * Market metrics (IV rank/percentile, beta, liquidity, dividends) and the REST
 * market-data snapshot, one row per input symbol.
 *
 * Pass a literal (`market_metrics('SPY')`) or a column, including LATERAL
 * (`FROM positions() p, LATERAL market_metrics(p.underlying_symbol)`). Each
 * batch's distinct symbols are fetched in one request.
 */

import { dateDay, utf8, type VgiFunction } from "@query-farm/vgi/worker-cf";
import {
  cacheIfComplete,
  clientCache,
  defineTtRowFunction,
  defineTtTable,
  distinctValues,
  fanOut,
  functionTags,
  groupBySymbol,
  type InputRow,
  symbolKey,
} from "./base.ts";
import * as api from "./reads.ts";
import { type ApiRecord, snakeRecord } from "./records.ts";
import * as S from "./schemas.ts";

const marketMetrics = defineTtRowFunction({
  name: "market_metrics",
  description: "Market metrics per symbol: IV rank/percentile, beta, HV, liquidity, dividends",
  spec: S.MARKET_METRICS,
  input: {
    name: "symbol",
    doc:
      "Underlying symbol to fetch metrics for. Pass a literal for one symbol, or a " +
      "column (FROM t, f(t.symbol) or LATERAL) for one symbol per input row.",
  },
  tags: functionTags(
    "Market metrics per symbol: IV rank/percentile, beta, HV, liquidity, dividends",
    S.MARKET_METRICS,
    {
      title: "Market Metrics",
      keywords: "iv rank, implied volatility, iv percentile, beta, historical volatility, liquidity, dividend yield",
    },
  ),
  examples: [
    {
      sql: "SELECT symbol, implied_volatility_index_rank, beta FROM tastytrade.main.market_metrics('SPY')",
      description: "IV rank and beta for one symbol",
    },
    {
      sql:
        "SELECT m.symbol, m.implied_volatility_index_rank " +
        "FROM (SELECT DISTINCT underlying_symbol AS sym FROM tastytrade.main.positions()) p, " +
        "LATERAL tastytrade.main.market_metrics(p.sym) m ORDER BY m.implied_volatility_index_rank DESC",
      description: "IV rank for every underlying held, highest first",
    },
  ],
  run: async (ctx, inputs) => {
    const symbols = distinctValues(inputs);
    const found = symbols.length ? await api.marketMetrics(ctx.creds(), symbols) : [];
    const grouped = groupBySymbol(found);
    const { records, parents } = fanOut(inputs, grouped);
    return { records, parents, cache: cacheIfComplete(inputs, grouped, clientCache("market_metrics", true)) };
  },
});

export const INSTRUMENT_TYPE_CHOICES = Object.keys(api.MARKET_DATA_PARAM);

const marketSnapshot = defineTtRowFunction<{ instrument_type: string }>({
  name: "market_snapshot",
  description: "REST market-data snapshot per symbol (bid/ask/mark/last, day OHLC, volume); works in sandbox",
  spec: S.MARKET_DATA,
  input: {
    name: "symbol",
    doc:
      "Symbol to snapshot. Pass a literal for one symbol, or a column " +
      "(FROM t, f(t.symbol) or LATERAL) for one symbol per input row.",
  },
  namedArgs: { instrument_type: utf8() },
  argDefaults: { instrument_type: "equity" },
  argDocs: {
    instrument_type:
      "Instrument type of the symbols: one of equity, option, future, future_option, index, cryptocurrency. " +
      "Defaults to 'equity'.",
  },
  argConstraints: { instrument_type: { choices: INSTRUMENT_TYPE_CHOICES } },
  tags: functionTags(
    "REST market-data snapshot per symbol (bid/ask/mark/last, day OHLC, volume); works in sandbox",
    S.MARKET_DATA,
    {
      title: "Market Data Snapshot",
      keywords: "quote snapshot, bid, ask, last price, mark, day high, day low, volume",
    },
  ),
  examples: [
    {
      sql: "SELECT symbol, bid, ask, last, day_high, day_low FROM tastytrade.main.market_snapshot('SPY')",
      description: "Snapshot bid/ask/last and day range for one equity",
    },
    {
      sql:
        "SELECT p.symbol, p.quantity, s.mark FROM tastytrade.main.positions() p, " +
        "LATERAL tastytrade.main.market_snapshot(p.symbol, instrument_type => 'equity') s " +
        "WHERE p.instrument_type = 'Equity'",
      description: "Current mark for every equity position",
    },
  ],
  run: async (ctx, inputs) => {
    const symbols = distinctValues(inputs);
    const type = ctx.args.instrument_type || "equity";
    const found = symbols.length ? await api.marketSnapshot(ctx.creds(), symbols, type) : [];
    const { records, parents } = fanOut(inputs, groupBySymbol(found));
    return { records, parents };
  },
});

/** Fetch per-symbol records for each distinct input and fan them back out, tagging `symbol`. */
async function perSymbol(
  inputs: InputRow[],
  fetch: (symbol: string) => Promise<ApiRecord[]>,
): Promise<{ results: Map<string, ApiRecord[]>; records: ApiRecord[]; parents: number[] }> {
  const results = new Map<string, ApiRecord[]>();
  for (const symbol of distinctValues(inputs)) {
    results.set(
      symbolKey(symbol),
      (await fetch(symbol)).map((r) => ({ ...r, symbol })),
    );
  }
  const { records, parents } = fanOut(inputs, results);
  return { results, records, parents };
}

const SYMBOL_ROW_DOC =
  "Symbol to look up. Pass a literal for one symbol, or a column (FROM t, f(t.symbol) or LATERAL) for one symbol per input row.";

const dividends = defineTtRowFunction({
  name: "dividends",
  description: "Dividend history per symbol (ex-dividend date and amount)",
  spec: S.DIVIDENDS,
  input: { name: "symbol", doc: SYMBOL_ROW_DOC },
  tags: functionTags("Dividend history per symbol (ex-dividend date and amount)", S.DIVIDENDS, {
    title: "Dividend History",
    keywords: "dividends, dividend history, ex-dividend, payouts, income, yield",
  }),
  examples: [
    {
      sql:
        "SELECT occurred_date, amount FROM tastytrade.main.dividends('SPY') " +
        "WHERE occurred_date >= DATE '2025-01-01' ORDER BY occurred_date",
      description: "SPY dividends since 2025",
    },
    {
      sql:
        "SELECT p.symbol, sum(d.amount * p.quantity) AS income_2025 FROM tastytrade.main.positions() p, " +
        "LATERAL tastytrade.main.dividends(p.symbol) d " +
        "WHERE p.instrument_type = 'Equity' AND year(d.occurred_date) = 2025 GROUP BY p.symbol",
      description: "Dividend income from current equity holdings over 2025",
    },
  ],
  run: async (ctx, inputs) => {
    const { results, records, parents } = await perSymbol(inputs, (sym) => api.dividends(ctx.creds(), sym));
    return { records, parents, cache: cacheIfComplete(inputs, results, clientCache("dividends", true)) };
  },
});

/** Default earnings lookback when start_date is omitted. */
const EARNINGS_DEFAULT_YEARS = 5;

const earnings = defineTtRowFunction<{ start_date: Date | null }>({
  name: "earnings",
  description: "Reported earnings per share per symbol since a start date",
  spec: S.EARNINGS,
  input: { name: "symbol", doc: SYMBOL_ROW_DOC },
  namedArgs: { start_date: dateDay() },
  argDefaults: { start_date: null },
  argDocs: { start_date: "Earliest report day to include; defaults to five years back." },
  tags: functionTags("Reported earnings per share per symbol since a start date", S.EARNINGS, {
    title: "Earnings History",
    keywords: "earnings, eps, earnings per share, quarterly results, earnings history",
  }),
  examples: [
    {
      sql: "SELECT occurred_date, eps FROM tastytrade.main.earnings('AAPL', start_date => DATE '2024-01-01') ORDER BY occurred_date",
      description: "Apple's reported EPS since 2024",
    },
  ],
  run: async (ctx, inputs) => {
    const now = new Date();
    const start =
      ctx.args.start_date ??
      new Date(Date.UTC(now.getUTCFullYear() - EARNINGS_DEFAULT_YEARS, now.getUTCMonth(), now.getUTCDate()));
    const { results, records, parents } = await perSymbol(inputs, (sym) => api.earnings(ctx.creds(), sym, start));
    return { records, parents, cache: cacheIfComplete(inputs, results, clientCache("earnings", true)) };
  },
});

const earningsReport = defineTtRowFunction({
  name: "earnings_report",
  description: "Next (or latest) earnings report per symbol: expected date, time of day, consensus and actual EPS",
  spec: S.EARNINGS_REPORT,
  input: { name: "symbol", doc: SYMBOL_ROW_DOC },
  tags: functionTags(
    "Next (or latest) earnings report per symbol: expected date, time of day, consensus and actual EPS",
    S.EARNINGS_REPORT,
    { title: "Earnings Report", keywords: "earnings date, next earnings, earnings calendar, consensus estimate, eps" },
  ),
  examples: [
    {
      sql:
        "SELECT symbol, expected_report_date, time_of_day, consensus_estimate " +
        "FROM (VALUES ('AAPL'), ('MSFT')) t(s), LATERAL tastytrade.main.earnings_report(t.s) ORDER BY expected_report_date",
      description: "Upcoming earnings dates and consensus EPS",
    },
    {
      sql:
        "SELECT p.symbol, e.expected_report_date FROM (SELECT DISTINCT underlying_symbol AS symbol FROM tastytrade.main.positions()) p, " +
        "LATERAL tastytrade.main.earnings_report(p.symbol) e ORDER BY e.expected_report_date",
      description: "When each holding next reports",
    },
  ],
  run: async (ctx, inputs) => {
    const symbols = distinctValues(inputs);
    const metrics = symbols.length ? await api.marketMetrics(ctx.creds(), symbols) : [];
    const reports = metrics
      .filter((m) => m.earnings && typeof m.earnings === "object")
      .map((m) => ({ ...snakeRecord(m.earnings as Record<string, unknown>), symbol: m.symbol }));
    const grouped = groupBySymbol(reports);
    const { records, parents } = fanOut(inputs, grouped);
    return { records, parents, cache: cacheIfComplete(inputs, grouped, clientCache("market_metrics", true)) };
  },
});

const optionExpirationIv = defineTtRowFunction({
  name: "option_expiration_iv",
  description: "Implied volatility per option expiration for a symbol (the IV term structure)",
  spec: S.OPTION_EXPIRATION_IV,
  input: { name: "symbol", doc: SYMBOL_ROW_DOC },
  tags: functionTags(
    "Implied volatility per option expiration for a symbol (the IV term structure)",
    S.OPTION_EXPIRATION_IV,
    {
      title: "Implied Volatility by Expiration",
      keywords: "implied volatility, term structure, iv by expiration, volatility curve, options",
    },
  ),
  examples: [
    {
      sql:
        "SELECT expiration_date, implied_volatility FROM tastytrade.main.option_expiration_iv('SPY') " +
        "WHERE option_chain_type = 'Standard' ORDER BY expiration_date",
      description: "SPY's IV term structure",
    },
  ],
  run: async (ctx, inputs) => {
    const symbols = distinctValues(inputs);
    const metrics = symbols.length ? await api.marketMetrics(ctx.creds(), symbols) : [];
    const rows = metrics.flatMap((m) =>
      ((m.option_expiration_implied_volatilities as Record<string, unknown>[] | null | undefined) ?? []).map((iv) => ({
        ...snakeRecord(iv),
        symbol: m.symbol,
      })),
    );
    const grouped = groupBySymbol(rows);
    const { records, parents } = fanOut(inputs, grouped);
    return { records, parents, cache: cacheIfComplete(inputs, grouped, clientCache("market_metrics", true)) };
  },
});

const riskFreeRate = defineTtTable({
  name: "risk_free_rate",
  description: "The current risk-free interest rate tastytrade uses (public; no credentials needed)",
  spec: S.RISK_FREE_RATE,
  tags: functionTags(
    "The current risk-free interest rate tastytrade uses (public; no credentials needed)",
    S.RISK_FREE_RATE,
    {
      title: "Risk-Free Rate",
      keywords: "risk-free rate, interest rate, option pricing, black-scholes, treasury rate",
    },
  ),
  examples: [
    {
      sql: "SELECT risk_free_rate FROM tastytrade.main.risk_free_rate()",
      description: "The rate to use when pricing options",
    },
  ],
  // A public endpoint: it never touches the caller's credentials.
  run: async () => ({ records: [await api.riskFreeRate()], cache: clientCache("risk_free_rate") }),
});

export const MARKET_METRIC_FUNCTIONS: VgiFunction[] = [
  marketMetrics,
  marketSnapshot,
  dividends,
  earnings,
  earningsReport,
  optionExpirationIv,
  riskFreeRate,
];
