/**
 * Instrument-domain table functions.
 *
 * Two shapes: per-row symbol lookups (`equities` / `options` / `futures` /
 * `cryptocurrencies` / `warrants`) that return reference data for one symbol per
 * input row (a literal, a column, or LATERAL), and enumerations (`all_equities`
 * / `all_cryptocurrencies` / `all_future_products` / `search`) that list what is
 * available. All are slow-moving reference data, cached for a TTL.
 */

import { utf8, type VgiFunction } from "@query-farm/vgi/worker-cf";
import type { CachedRead } from "./api.ts";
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
  type RowEmit,
  symbolKey,
  type TtContext,
} from "./base.ts";
import * as api from "./reads.ts";
import type { ApiRecord } from "./records.ts";
import * as S from "./schemas.ts";
import type { Credentials } from "./session.ts";

const SYMBOL_DOC =
  "Instrument symbol to look up. Pass a literal for one symbol, or a column " +
  "(FROM t, f(t.symbol) or LATERAL) to look up one symbol per input row.";

/** Look up every distinct symbol in the batch at once and fan results back per row. */
async function emitLookup(
  ctx: TtContext<unknown>,
  inputs: InputRow[],
  fetch: (creds: Credentials, symbols: string[]) => Promise<ApiRecord[]>,
  read: CachedRead,
): Promise<RowEmit> {
  const symbols = distinctValues(inputs);
  const found = symbols.length ? await fetch(ctx.creds(), symbols) : [];
  const grouped = groupBySymbol(found);
  const { records, parents } = fanOut(inputs, grouped);
  return { records, parents, cache: cacheIfComplete(inputs, grouped, clientCache(read, true)) };
}

function lookup(opts: {
  name: string;
  description: string;
  title: string;
  keywords: string;
  spec: S.TableSpec;
  fetch: (creds: Credentials, symbols: string[]) => Promise<ApiRecord[]>;
  read: CachedRead;
  examples: { sql: string; description: string }[];
}): VgiFunction {
  return defineTtRowFunction({
    name: opts.name,
    description: opts.description,
    spec: opts.spec,
    input: { name: "symbol", doc: SYMBOL_DOC },
    tags: functionTags(opts.description, opts.spec, { title: opts.title, keywords: opts.keywords }),
    examples: opts.examples,
    run: (ctx, inputs) => emitLookup(ctx, inputs, opts.fetch, opts.read),
  });
}

const equities = lookup({
  name: "equities",
  description: "Equity instrument reference data (description, ETF/index flags, streamer symbol)",
  title: "Equity Reference Data",
  keywords: "equities, stocks, etf, ticker lookup, cusip, streamer symbol",
  spec: S.EQUITIES,
  fetch: api.equities,
  read: "equities",
  examples: [
    {
      sql: "SELECT symbol, description, is_etf FROM tastytrade.main.equities('SPY')",
      description: "Look up one equity",
    },
    {
      sql:
        "SELECT e.symbol, e.description, e.is_etf " +
        "FROM (VALUES ('SPY'), ('AAPL')) t(sym), LATERAL tastytrade.main.equities(t.sym) e",
      description: "Look up a list of equities, one per input row",
    },
    {
      sql:
        "SELECT p.symbol, p.quantity, e.description " +
        "FROM tastytrade.main.positions() p, LATERAL tastytrade.main.equities(p.symbol) e " +
        "WHERE p.instrument_type = 'Equity'",
      description: "Describe each equity position",
    },
  ],
});

const options = lookup({
  name: "options",
  description: "Option instrument reference data by OCC symbol (strike, expiration, streamer symbol)",
  title: "Option Reference Data",
  keywords: "options, occ symbol, strike, expiration, option contract, streamer symbol",
  spec: S.OPTIONS,
  fetch: api.options,
  read: "options",
  examples: [
    {
      sql:
        "SELECT o.symbol, o.strike_price, o.expiration_date " +
        "FROM (SELECT symbol FROM tastytrade.main.option_chain('SPY') " +
        "ORDER BY expiration_date, strike_price LIMIT 1) c, LATERAL tastytrade.main.options(c.symbol) o",
      description: "Look up a listed option contract by its OCC symbol",
    },
    {
      sql:
        "SELECT p.symbol, o.strike_price, o.expiration_date, o.days_to_expiration " +
        "FROM tastytrade.main.positions() p, LATERAL tastytrade.main.options(p.symbol) o " +
        "WHERE p.instrument_type = 'Equity Option'",
      description: "Strike and expiry for every option position",
    },
  ],
});

const futures = lookup({
  name: "futures",
  description: "Futures instrument reference data (product code, expiration, tick/notional, streamer symbol)",
  title: "Futures Reference Data",
  keywords: "futures, future contract, product code, expiration, tick size, notional",
  spec: S.FUTURES,
  fetch: api.futures,
  read: "futures",
  examples: [
    {
      sql: "SELECT symbol, product_code, expiration_date FROM tastytrade.main.futures('/ESZ6')",
      description: "Look up an E-mini S&P future",
    },
  ],
});

const cryptocurrencies = lookup({
  name: "cryptocurrencies",
  description: "Cryptocurrency instrument reference data (description, tick size, streamer symbol)",
  title: "Cryptocurrency Reference Data",
  keywords: "cryptocurrency, crypto, bitcoin, ethereum, btc/usd, tick size",
  spec: S.CRYPTOCURRENCIES,
  fetch: api.cryptocurrencies,
  read: "cryptocurrencies",
  examples: [
    {
      sql:
        "SELECT symbol, description " +
        "FROM (VALUES ('BTC/USD'), ('ETH/USD')) t(sym), LATERAL tastytrade.main.cryptocurrencies(t.sym)",
      description: "Look up two cryptocurrencies",
    },
  ],
});

const warrants = lookup({
  name: "warrants",
  description: "Warrant instrument reference data (description, listed market, CUSIP)",
  title: "Warrant Reference Data",
  keywords: "warrants, warrant lookup, cusip, listed market",
  spec: S.WARRANTS,
  fetch: api.warrants,
  read: "warrants",
  examples: [
    {
      sql: "SELECT symbol, description, listed_market FROM tastytrade.main.warrants('RXRXW')",
      description: "Look up a warrant",
    },
  ],
});

export const LENDABILITY_CHOICES = ["", "Easy To Borrow", "Locate Required", "Preborrow"];

const allEquities = defineTtTable<{ lendability: string }>({
  name: "all_equities",
  description: "Enumerate all actively traded equities (optionally filtered by lendability)",
  spec: S.EQUITIES,
  args: { lendability: utf8() },
  argDefaults: { lendability: "" },
  argDocs: {
    lendability:
      "Optional lendability filter: 'Easy To Borrow', 'Locate Required', or 'Preborrow'. Empty for no filter.",
  },
  argConstraints: { lendability: { choices: LENDABILITY_CHOICES } },
  tags: functionTags("Enumerate all actively traded equities (optionally filtered by lendability)", S.EQUITIES, {
    title: "All Active Equities",
    keywords: "equity list, all stocks, etf list, active equities, lendability, easy to borrow",
  }),
  examples: [
    {
      sql: "SELECT symbol, description, is_etf FROM tastytrade.main.all_equities() WHERE is_etf",
      description: "All active ETFs",
    },
    {
      sql: "SELECT symbol FROM tastytrade.main.all_equities(lendability => 'Easy To Borrow')",
      description: "Active equities that are easy to borrow",
    },
  ],
  run: async (ctx) => ({
    records: await api.activeEquities(ctx.creds(), ctx.args.lendability || null),
    cache: clientCache("active_equities"),
  }),
});

const allCryptocurrencies = defineTtTable({
  name: "all_cryptocurrencies",
  description: "Enumerate all tradeable cryptocurrencies",
  spec: S.CRYPTOCURRENCIES,
  tags: functionTags("Enumerate all tradeable cryptocurrencies", S.CRYPTOCURRENCIES, {
    title: "All Cryptocurrencies",
    keywords: "cryptocurrency list, crypto, bitcoin, ethereum, tradeable coins",
  }),
  examples: [
    {
      sql: "SELECT symbol, description FROM tastytrade.main.all_cryptocurrencies()",
      description: "All tradeable cryptocurrencies",
    },
  ],
  run: async (ctx) => ({
    records: await api.allCryptocurrencies(ctx.creds()),
    cache: clientCache("all_cryptocurrencies"),
  }),
});

const allFutureProducts = defineTtTable({
  name: "all_future_products",
  description: "Enumerate all available future products (a product is a family of futures, e.g. /ES)",
  spec: S.FUTURE_PRODUCTS,
  tags: functionTags(
    "Enumerate all available future products (a product is a family of futures, e.g. /ES)",
    S.FUTURE_PRODUCTS,
    { title: "All Future Products", keywords: "future products, futures families, /ES, root symbol, exchange" },
  ),
  examples: [
    {
      sql: "SELECT root_symbol, code, description, exchange FROM tastytrade.main.all_future_products()",
      description: "All future products",
    },
  ],
  run: async (ctx) => ({ records: await api.futureProducts(ctx.creds()), cache: clientCache("future_products") }),
});

const search = defineTtTable<{ query: string }>({
  name: "search",
  description: "Search for instruments whose symbol or description matches a phrase",
  spec: S.SYMBOL_SEARCH,
  args: { query: utf8() },
  argDefaults: { query: null },
  argDocs: { query: "Symbol search phrase, e.g. 'AAPL' or 'apple'." },
  tags: functionTags("Search for instruments whose symbol or description matches a phrase", S.SYMBOL_SEARCH, {
    title: "Symbol Search",
    keywords: "symbol search, ticker lookup, find symbol, company name, instrument search",
  }),
  examples: [
    {
      sql: "SELECT symbol, description FROM tastytrade.main.search(query => 'apple')",
      description: "Find instruments matching 'apple'",
    },
  ],
  run: async (ctx) => {
    const query = String(ctx.args.query ?? "").trim();
    if (!query) throw new Error("search: query must be a non-empty phrase, e.g. search(query => 'apple')");
    return { records: await api.searchSymbols(ctx.creds(), query), cache: clientCache("search") };
  },
});

const futureOptions = lookup({
  name: "future_options",
  description: "Future-option reference data by symbol (strike, expiration, multiplier, streamer symbol)",
  title: "Future Option Reference Data",
  keywords: "future options, options on futures, /ES options, strike, expiration, multiplier",
  spec: S.FUTURE_OPTIONS,
  fetch: api.futureOptions,
  read: "future_options",
  examples: [
    {
      sql:
        "SELECT o.symbol, o.strike_price, o.expiration_date, o.multiplier " +
        "FROM (SELECT symbol FROM tastytrade.main.future_option_chain('/ES') ORDER BY expiration_date, strike_price LIMIT 3) c, " +
        "LATERAL tastytrade.main.future_options(c.symbol) o",
      description: "Reference data for three listed /ES options",
    },
  ],
});

const futureContracts = defineTtRowFunction({
  name: "future_contracts",
  description: "Every listed futures contract of a product code (e.g. ES), one product per input row",
  spec: S.FUTURES,
  input: {
    name: "product_code",
    doc:
      "Future product code such as 'ES' or '/ES'. Pass a literal for one product, or a column " +
      "(FROM t, f(t.code) or LATERAL) for one product per input row.",
  },
  tags: functionTags(
    "Every listed futures contract of a product code (e.g. ES), one product per input row",
    S.FUTURES,
    {
      title: "Futures Contracts by Product",
      keywords: "futures contracts, contract months, front month, active month, /ES contracts, expirations",
    },
  ),
  examples: [
    {
      sql: "SELECT symbol, expiration_date, active_month FROM tastytrade.main.future_contracts('ES') ORDER BY expiration_date",
      description: "Every listed E-mini S&P 500 contract by expiration",
    },
    {
      sql:
        "SELECT p.code, f.symbol FROM (VALUES ('ES'), ('CL')) p(code), " +
        "LATERAL tastytrade.main.future_contracts(p.code) f WHERE f.active_month",
      description: "The active-month contract of several products",
    },
  ],
  run: async (ctx, inputs) => {
    const results = new Map<string, ApiRecord[]>();
    for (const code of distinctValues(inputs)) {
      results.set(symbolKey(code), await api.futureContracts(ctx.creds(), code));
    }
    const { records, parents } = fanOut(inputs, results);
    return { records, parents, cache: cacheIfComplete(inputs, results, clientCache("future_contracts", true)) };
  },
});

const allFutureOptionProducts = defineTtTable({
  name: "all_future_option_products",
  description: "Enumerate all future-option products (option families on futures) with their underlying future product",
  spec: S.FUTURE_OPTION_PRODUCTS,
  tags: functionTags(
    "Enumerate all future-option products (option families on futures) with their underlying future product",
    S.FUTURE_OPTION_PRODUCTS,
    {
      title: "All Future Option Products",
      keywords: "future option products, options on futures, option roots, EW, ES options",
    },
  ),
  examples: [
    {
      sql:
        "SELECT root_symbol, code, expiration_type, future_root_symbol " +
        "FROM tastytrade.main.all_future_option_products() WHERE future_root_symbol = '/ES'",
      description: "Option products on /ES (weeklies, end-of-month, quarterlies)",
    },
  ],
  run: async (ctx) => ({
    records: await api.futureOptionProducts(ctx.creds()),
    cache: clientCache("future_option_products"),
  }),
});

const currencyPairs = defineTtTable({
  name: "currency_pairs",
  description: "Enumerate currency pairs with their DXLink streamer symbols",
  spec: S.CURRENCY_PAIRS,
  tags: functionTags("Enumerate currency pairs with their DXLink streamer symbols", S.CURRENCY_PAIRS, {
    title: "Currency Pairs",
    keywords: "currency pairs, forex, fx, exchange rates, EUR/USD",
  }),
  examples: [
    {
      sql: "SELECT symbol, description, streamer_symbol FROM tastytrade.main.currency_pairs() ORDER BY symbol",
      description: "Every currency pair and the streamer symbol to quote it",
    },
  ],
  run: async (ctx) => ({ records: await api.currencyPairs(ctx.creds()), cache: clientCache("currency_pairs") }),
});

const quantityPrecisions = defineTtTable({
  name: "quantity_precisions",
  description: "Decimal places allowed in order quantities, per instrument type and symbol",
  spec: S.QUANTITY_PRECISIONS,
  tags: functionTags(
    "Decimal places allowed in order quantities, per instrument type and symbol",
    S.QUANTITY_PRECISIONS,
    {
      title: "Quantity Precisions",
      keywords: "quantity precision, fractional shares, decimal places, crypto quantity, order size increments",
    },
  ),
  examples: [
    {
      sql:
        "SELECT instrument_type, symbol, value FROM tastytrade.main.quantity_precisions() " +
        "WHERE instrument_type = 'Cryptocurrency' ORDER BY symbol",
      description: "Allowed quantity decimals for each cryptocurrency",
    },
  ],
  run: async (ctx) => ({
    records: await api.quantityPrecisions(ctx.creds()),
    cache: clientCache("quantity_precisions"),
  }),
});

export const INSTRUMENT_FUNCTIONS: VgiFunction[] = [
  equities,
  options,
  futures,
  cryptocurrencies,
  allEquities,
  allCryptocurrencies,
  allFutureProducts,
  search,
  warrants,
  futureOptions,
  futureContracts,
  allFutureOptionProducts,
  currencyPairs,
  quantityPrecisions,
];
