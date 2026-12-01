/**
 * Discovery metadata for the catalog and its schema.
 *
 * DuckDB, coding agents and the `vgi-lint` metadata checker all read these
 * tags. Per-function tags are built in each function module (see
 * `functionTags` in `base.ts`); each function's `vgi.category` is assigned in
 * `catalog.ts` from the domain module it lives in.
 */

import { field, type VgiDataType, type VgiField } from "@query-farm/vgi/worker-cf";

export const CATALOG_NAME = "tastytrade";
export const VERSION = "0.1.2";

export const SOURCE_URL = "https://github.com/Query-farm/vgi-tastytrade-typescript";

/** Navigation categories; every function's `vgi.category` names one of these. */
export const SCHEMA_CATEGORIES = [
  {
    name: "account",
    title: "Accounts & Portfolio",
    description: "Accounts, balances, positions, transactions, margin, fees, and NLV history.",
  },
  {
    name: "instruments",
    title: "Instruments",
    description: "Reference data and listings for equities, options, futures, crypto, and warrants.",
  },
  { name: "options", title: "Option Chains", description: "Flattened and nested equity and future option chains." },
  {
    name: "market-data",
    title: "Market Data",
    description: "Quotes, greeks, candles, trade prints, metrics, and REST snapshots.",
  },
  { name: "watchlists", title: "Watchlists", description: "Private and public symbol watchlists." },
  { name: "calendar", title: "Market Calendar", description: "Market holidays, half-days, and session hours." },
] as const;

export type Category = (typeof SCHEMA_CATEGORIES)[number]["name"];

/** Turn `"a, b, c"` into the JSON array string `vgi.keywords` requires. */
export function keywordsArray(keywords: string): string {
  return JSON.stringify(
    keywords
      .split(",")
      .map((k) => k.trim())
      .filter(Boolean),
  );
}

/** Build an Arrow field whose `comment` shows up in DuckDB's `DESCRIBE` and agent tools. */
export function column(name: string, type: VgiDataType, comment: string, nullable = true): VgiField {
  return field(name, type, nullable, new Map([["comment", comment]]));
}

export const CATALOG_COMMENT =
  "Read-only tastytrade brokerage data (accounts, instruments, market metrics, live quotes) for SQL";

export const CATALOG_DOC_LLM =
  "Read-only access to the tastytrade brokerage API as SQL table functions: list accounts and their " +
  "balances, positions, transaction history, and net-liquidating-value history; look up " +
  "equity/option/future/cryptocurrency reference data and flattened option chains; fetch per-symbol " +
  "market metrics (IV rank/percentile, beta, HV, liquidity, dividends); and take one-shot live bid/ask " +
  "and option-greeks snapshots from the DXLink streamer. The worker never places or modifies orders.";

export const CATALOG_DOC_MD =
  "# tastytrade for SQL (read-only)\n\n" +
  "Brings the [tastytrade](https://developer.tastytrade.com) brokerage API into DuckDB as table " +
  "functions, so account and market data can be joined, filtered and aggregated like any table.\n\n" +
  "**What it covers.** Your accounts and portfolio (balances, positions, transactions, order history " +
  "and fills, margin, net-liquidating-value history), instrument reference data and option chains for " +
  "equities and futures, corporate events (dividends, earnings), per-symbol market metrics and the IV " +
  "term structure, the risk-free rate, and live quotes, greeks, candles, trades, daily summaries and " +
  "profiles from the DXLink streamer.\n\n" +
  "**Key concepts.**\n\n" +
  "- *Credentials* come only from a DuckDB secret you create after attaching; a hosted worker holds none " +
  "of its own. Scope a secret with `SCOPE 'tastytrade://<account_number>'` to hold several accounts.\n" +
  "- *Account-scoped* functions span every account unless you pass `account_number => '...'` or ATTACH " +
  "with the `account_number` option.\n" +
  "- *Symbol-keyed* functions take the symbol as a positional per-row argument, so they work with a " +
  "literal or as a LATERAL join over another query's rows.\n" +
  "- *Streamer symbols* (the `streamer_symbol` column) key the live market-data functions; live data " +
  "needs a production session with market-data entitlements.\n\n" +
  "```sql\nCREATE SECRET (TYPE tastytrade, client_secret '...', refresh_token '...', is_test false);\n```\n\n" +
  "The worker is strictly read-only: it never places or modifies orders.";

export const SCHEMA_COMMENT = "Read-only tastytrade account, instrument, market-metric, and live-quote functions";

export const SCHEMA_DOC_LLM =
  "The single schema holding every tastytrade table function, grouped into six navigation categories: " +
  "account & portfolio, instruments, option chains, market data, watchlists, and market calendar. " +
  "Account-scoped functions span all accounts on the session unless an account_number is given; live " +
  "market-data functions need a production session with market-data entitlements. Every function needs " +
  "the caller's own OAuth credentials in a DuckDB secret, created after attaching: CREATE SECRET " +
  "(TYPE tastytrade, client_secret '...', refresh_token '...', is_test false); for several accounts, " +
  "scope each secret with SCOPE 'tastytrade://<account_number>' and ATTACH once per account with the " +
  "account_number option. Symbol-keyed functions (instrument lookups, option chains, market " +
  "metrics/snapshots, quotes, greeks, candles, time & sale) take their symbol as a positional per-row " +
  "argument: pass a literal such as equities('SPY'), or join them LATERAL to another query, e.g. " +
  "FROM positions() p, LATERAL market_metrics(p.underlying_symbol). A LATERAL join's input rows arrive " +
  "in batches, and each batch's distinct symbols are fetched together. Other arguments are named: " +
  "positions(account_number => '5WX01234').";

export const KEYWORDS = keywordsArray(
  "tastytrade, tastyworks, brokerage, options, equities, futures, cryptocurrency, market data, IV rank, " +
    "implied volatility, greeks, quotes, account, positions, option chain",
);

/**
 * Public analyst tasks for `vgi-lint simulate`; the private graders live in
 * vgi-agent-tests.yaml.
 */
export const AGENT_TEST_TASKS = [
  { name: "list_accounts", prompt: "List the tastytrade accounts available and their nicknames." },
  { name: "open_positions", prompt: "What open positions are held, and in which account?" },
  { name: "spy_iv_rank", prompt: "What is the current implied-volatility rank for SPY?" },
  { name: "qqq_5m_bars", prompt: "Get today's 5-minute open/high/low/close price bars for QQQ." },
  { name: "find_apple_symbol", prompt: "Find the ticker symbol for Apple." },
  { name: "market_open", prompt: "Is the US equities market currently open, and when does it next open?" },
  { name: "net_liq_trend", prompt: "How has my account's net liquidating value moved over the last six months?" },
  { name: "recent_trades", prompt: "What were my ten most recent transactions, and what was their net cash effect?" },
  { name: "todays_fees", prompt: "How much did I pay in fees today?" },
  { name: "daily_balances", prompt: "Show my end-of-day net liquidating value for each day since the start of 2026." },
  {
    name: "margin_health",
    prompt:
      "For each account, what are the net liquidating value, the margin requirement, and whether it is in a margin call?",
  },
  { name: "etf_count", prompt: "How many actively traded ETFs are available?" },
  { name: "qqq_is_etf", prompt: "Is QQQ an ETF, and what is its DXLink streamer symbol?" },
  { name: "bitcoin_tick", prompt: "What is the minimum tick size for trading Bitcoin (BTC/USD)?" },
  { name: "crypto_count", prompt: "How many cryptocurrencies can be traded?" },
  {
    name: "es_product",
    prompt: "What are the tick size and notional multiplier of the E-mini S&P 500 (/ES) futures product?",
  },
  { name: "esz6_expiry", prompt: "When does the /ESZ6 futures contract expire?" },
  { name: "spy_expirations", prompt: "How many distinct option expiration dates are listed for SPY?" },
  {
    name: "spy_nearest_straddle",
    prompt: "For SPY's nearest option expiration, list the call and put symbol at each strike.",
  },
  {
    name: "first_spy_option",
    prompt: "What are the strike, expiration and settlement type of the first listed SPY option contract?",
  },
  { name: "es_option_count", prompt: "How many /ES future-option contracts are listed?" },
  { name: "spy_bid_ask", prompt: "What are SPY's current bid and ask?" },
  { name: "spy_day_range", prompt: "What are SPY's day high and day low so far today?" },
  {
    name: "nearest_call_delta",
    prompt: "What is the delta of SPY's nearest-expiring, lowest-strike call option right now?",
  },
  {
    name: "spy_prints",
    prompt: "Capture a few seconds of SPY trade prints: how many trades printed and at what average price?",
  },
  { name: "warrant_lookup", prompt: "Which market lists the RXRXW warrant?" },
  { name: "my_watchlists", prompt: "Which symbols are on my watchlists?" },
  { name: "public_lists", prompt: "What public watchlists does tastytrade publish?" },
  { name: "next_holiday", prompt: "When is the next US equity market holiday?" },
  { name: "order_outcomes", prompt: "How many of my orders were filled, and how many were cancelled?" },
  { name: "working_orders", prompt: "Do I have any working orders today?" },
  { name: "last_fill_price", prompt: "What average fill price did my most recently filled order get?" },
  {
    name: "bracket_orders",
    prompt: "Do I have any bracket (OCO or OTOCO) orders, and what state are their child orders in?",
  },
  { name: "whoami", prompt: "Whose tastytrade login is this, and does it get delayed quotes?" },
  {
    name: "es_active_contract",
    prompt: "Which E-mini S&P 500 futures contracts are listed, and which one is the active month?",
  },
  { name: "es_option_multiplier", prompt: "What is the contract multiplier of the nearest-expiring /ES option?" },
  { name: "es_strikes_per_expiry", prompt: "How many strikes does each of the next five /ES option expirations have?" },
  { name: "es_option_products", prompt: "Which option products are listed on E-mini S&P 500 (/ES) futures?" },
  { name: "fx_pairs", prompt: "Which currency pairs can be quoted?" },
  { name: "btc_quantity_decimals", prompt: "How many decimal places can a Bitcoin (BTC/USD) order quantity have?" },
  { name: "spy_dividends_2025", prompt: "How much did SPY pay in dividends per share during 2025?" },
  { name: "aapl_eps_history", prompt: "What earnings per share has Apple reported since the start of 2024?" },
  {
    name: "aapl_next_earnings",
    prompt: "When does Apple next report earnings, and what is the consensus EPS estimate?",
  },
  { name: "spy_iv_term_structure", prompt: "Show SPY's implied volatility for each standard option expiration." },
  { name: "risk_free", prompt: "What risk-free interest rate should I use to price options?" },
  { name: "spy_prev_close", prompt: "What was SPY's previous close, and what is today's high and low?" },
  { name: "spy_52_week", prompt: "What are SPY's 52-week high and low?" },
  { name: "spy_put_call", prompt: "What is SPY's put/call volume ratio right now?" },
  { name: "call_theo_value", prompt: "What is the theoretical value of SPY's nearest-expiring, lowest-strike call?" },
  { name: "spy_last_trade", prompt: "What was SPY's last trade price, and how much volume has traded today?" },
  { name: "published_pairs", prompt: "What pair trades does tastytrade publish?" },
];

export const CATALOG_TAGS: Record<string, string> = {
  "vgi.title": "Tastytrade Brokerage",
  "vgi.subtitle": "Query your tastytrade brokerage accounts and market data from SQL, read-only.",
  "vgi.doc_llm": CATALOG_DOC_LLM,
  "vgi.doc_md": CATALOG_DOC_MD,
  "vgi.source_url": SOURCE_URL,
  "vgi.icon_url": "https://query.farm/media-kit/products/vgi/vgi-logo.png",
  "vgi.license": "MIT",
  "vgi.author": "Query Farm <hello@query.farm>",
  "vgi.copyright": "Copyright 2026 Query Farm LLC - https://query.farm",
  "vgi.keywords": KEYWORDS,
  "vgi.support_contact": `${SOURCE_URL}/issues`,
  "vgi.support_policy_url": `${SOURCE_URL}/blob/main/README.md`,
  "vgi.agent_test_tasks": JSON.stringify(AGENT_TEST_TASKS),
};

export const SCHEMA_TAGS: Record<string, string> = {
  provider: "tastytrade",
  domain: "brokerage",
  "vgi.title": "tastytrade.main",
  "vgi.doc_llm": SCHEMA_DOC_LLM,
  "vgi.doc_md": CATALOG_DOC_MD,
  "vgi.keywords": KEYWORDS,
  "vgi.categories": JSON.stringify(SCHEMA_CATEGORIES),
};

/** Catalog-qualified, evergreen example queries for the schema's `vgi.example_queries`. */
export const SCHEMA_EXAMPLE_QUERIES = [
  {
    sql: "SELECT account_number, nickname, account_type_name FROM tastytrade.main.accounts()",
    description: "List the accounts available to the session",
  },
  {
    sql: "SELECT net_liquidating_value, equity_buying_power FROM tastytrade.main.balances()",
    description: "Net liquidating value and buying power for the default account",
  },
  {
    sql: "SELECT symbol, quantity, mark FROM tastytrade.main.positions()",
    description: "Open positions for the default account",
  },
  {
    sql: "SELECT time, close FROM tastytrade.main.nlv_history(lookback => INTERVAL '6 months') ORDER BY time",
    description: "Six months of net-liquidating-value history",
  },
  {
    sql:
      "SELECT e.symbol, e.is_etf, e.description " +
      "FROM (VALUES ('SPY'), ('AAPL')) t(sym), LATERAL tastytrade.main.equities(t.sym) e",
    description: "Equity reference data for several symbols, one per input row",
  },
  {
    sql: "SELECT symbol, description FROM tastytrade.main.all_equities() WHERE is_etf",
    description: "List all actively traded ETFs",
  },
  {
    sql: "SELECT symbol, description FROM tastytrade.main.search(query => 'apple')",
    description: "Search instruments matching a phrase",
  },
  {
    sql: "SELECT expiration_date, strike_price, option_type FROM tastytrade.main.option_chain('SPY')",
    description: "Flattened SPY option chain",
  },
  {
    sql:
      "SELECT m.symbol, m.implied_volatility_index_rank, m.beta " +
      "FROM (SELECT DISTINCT underlying_symbol AS sym FROM tastytrade.main.positions()) p, " +
      "LATERAL tastytrade.main.market_metrics(p.sym) m",
    description: "IV rank and beta for every underlying held",
  },
  {
    sql: "SELECT symbol, bid_price, ask_price FROM tastytrade.main.quotes('SPY')",
    description: "Live bid/ask snapshot (requires a production session)",
  },
  {
    sql: "SELECT time, open, high, low, close, volume FROM tastytrade.main.candles('QQQ', period => '5m') ORDER BY time",
    description: "Today's 5-minute QQQ OHLC bars (requires a production session)",
  },
];
