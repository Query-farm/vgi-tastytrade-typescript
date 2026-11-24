/**
 * Option-chain table functions: flatten an underlying's chain into rows.
 *
 * Each `option_chain` / `future_option_chain` row is one contract, including
 * its `streamer_symbol` so callers can join to the live `greeks` / `quotes`
 * snapshots. `nested_option_chain` puts the call and put of each strike side by
 * side. The underlying is a per-row input column: `option_chain('SPY')` for one
 * chain, or `FROM positions() p, LATERAL option_chain(p.underlying_symbol)`.
 */

import type { VgiFunction } from "@query-farm/vgi/worker-cf";
import {
  cacheIfComplete,
  clientCache,
  defineTtRowFunction,
  distinctValues,
  fanOut,
  functionTags,
  symbolKey,
} from "./base.ts";
import * as api from "./reads.ts";
import type { ApiRecord } from "./records.ts";
import * as S from "./schemas.ts";

const UNDERLYING_DOC =
  "Underlying symbol whose chain to return. Pass a literal for one chain, or a " +
  "column (FROM t, f(t.underlying_symbol) or LATERAL) for one chain per input row.";

/** Flatten nested chains into one record per (expiration, strike). */
export function nestedStrikeRows(chains: readonly Record<string, unknown>[]): ApiRecord[] {
  const out: ApiRecord[] = [];
  for (const chain of chains) {
    for (const expiration of (chain.expirations as Record<string, unknown>[] | undefined) ?? []) {
      for (const strike of (expiration.strikes as Record<string, unknown>[] | undefined) ?? []) {
        out.push({
          underlying_symbol: chain["underlying-symbol"],
          root_symbol: chain["root-symbol"],
          expiration_date: expiration["expiration-date"],
          expiration_type: expiration["expiration-type"],
          days_to_expiration: expiration["days-to-expiration"],
          strike_price: strike["strike-price"],
          call: strike.call,
          put: strike.put,
          call_streamer_symbol: strike["call-streamer-symbol"],
          put_streamer_symbol: strike["put-streamer-symbol"],
        });
      }
    }
  }
  return out;
}

const optionChain = defineTtRowFunction({
  name: "option_chain",
  description: "Flattened option chain for an underlying (every expiration and strike)",
  spec: S.OPTION_CHAIN,
  input: { name: "underlying_symbol", doc: UNDERLYING_DOC },
  tags: functionTags("Flattened option chain for an underlying (every expiration and strike)", S.OPTION_CHAIN, {
    title: "Option Chain",
    keywords: "option chain, strikes, expirations, calls, puts, occ symbols, streamer symbols",
  }),
  examples: [
    {
      sql: "SELECT expiration_date, strike_price, option_type FROM tastytrade.main.option_chain('SPY')",
      description: "All listed SPY option contracts",
    },
    {
      sql:
        "SELECT expiration_date, streamer_symbol FROM tastytrade.main.option_chain('SPY') " +
        "WHERE option_type = 'C' ORDER BY expiration_date, strike_price LIMIT 10",
      description: "Streamer symbols for the nearest call contracts (join to greeks())",
    },
    {
      sql:
        "SELECT u.sym, count(*) AS contracts " +
        "FROM (VALUES ('SPY'), ('QQQ')) u(sym), LATERAL tastytrade.main.option_chain(u.sym) c GROUP BY u.sym",
      description: "Listed contract count for several underlyings, one chain per input row",
    },
  ],
  run: async (ctx, inputs) => {
    const chains = new Map<string, ApiRecord[]>();
    for (const underlying of distinctValues(inputs)) {
      chains.set(symbolKey(underlying), await api.optionChain(ctx.creds(), underlying, S.OPTION_CHAIN.names));
    }
    const { records, parents, values } = fanOut(inputs, chains);
    return {
      records,
      parents,
      overrides: { underlying_symbol: values },
      cache: cacheIfComplete(inputs, chains, clientCache("option_chain", true)),
    };
  },
});

const futureOptionChain = defineTtRowFunction({
  name: "future_option_chain",
  description: "Flattened future-option chain for a future product (every expiration and strike)",
  spec: S.FUTURE_OPTION_CHAIN,
  input: { name: "underlying_symbol", doc: UNDERLYING_DOC },
  tags: functionTags(
    "Flattened future-option chain for a future product (every expiration and strike)",
    S.FUTURE_OPTION_CHAIN,
    { title: "Future Option Chain", keywords: "future options, option chain, /ES options, strikes, expirations" },
  ),
  examples: [
    {
      sql:
        "SELECT expiration_date, strike_price, option_type, streamer_symbol " +
        "FROM tastytrade.main.future_option_chain('/ES')",
      description: "All listed /ES future-option contracts",
    },
  ],
  run: async (ctx, inputs) => {
    const chains = new Map<string, ApiRecord[]>();
    for (const underlying of distinctValues(inputs)) {
      chains.set(
        symbolKey(underlying),
        await api.futureOptionChain(ctx.creds(), underlying, S.FUTURE_OPTION_CHAIN.names),
      );
    }
    const { records, parents } = fanOut(inputs, chains);
    return { records, parents, cache: cacheIfComplete(inputs, chains, clientCache("future_option_chain", true)) };
  },
});

const nestedOptionChain = defineTtRowFunction({
  name: "nested_option_chain",
  description: "Compact option chain for an underlying: one row per (expiration, strike) with call and put",
  spec: S.NESTED_OPTION_CHAIN,
  input: { name: "underlying_symbol", doc: UNDERLYING_DOC },
  tags: functionTags(
    "Compact option chain for an underlying: one row per (expiration, strike) with call and put",
    S.NESTED_OPTION_CHAIN,
    { title: "Nested Option Chain", keywords: "option chain, call and put, strikes, straddle, expirations" },
  ),
  examples: [
    {
      sql: "SELECT expiration_date, strike_price, call, put FROM tastytrade.main.nested_option_chain('SPY')",
      description: "Calls and puts side by side per strike",
    },
  ],
  run: async (ctx, inputs) => {
    const strikes = new Map<string, ApiRecord[]>();
    for (const underlying of distinctValues(inputs)) {
      strikes.set(symbolKey(underlying), nestedStrikeRows(await api.nestedOptionChain(ctx.creds(), underlying)));
    }
    const { records, parents } = fanOut(inputs, strikes);
    return { records, parents, cache: cacheIfComplete(inputs, strikes, clientCache("nested_option_chain", true)) };
  },
});

/** Flatten a nested future-option chain into one record per (option chain, expiration, strike). */
export function nestedFutureStrikeRows(data: Record<string, unknown>): ApiRecord[] {
  const out: ApiRecord[] = [];
  for (const chain of (data["option-chains"] as Record<string, unknown>[] | undefined) ?? []) {
    for (const expiration of (chain.expirations as Record<string, unknown>[] | undefined) ?? []) {
      for (const strike of (expiration.strikes as Record<string, unknown>[] | undefined) ?? []) {
        out.push({
          underlying_symbol: expiration["underlying-symbol"] ?? chain["underlying-symbol"],
          root_symbol: expiration["root-symbol"] ?? chain["root-symbol"],
          option_root_symbol: expiration["option-root-symbol"],
          expiration_date: expiration["expiration-date"],
          expiration_type: expiration["expiration-type"],
          settlement_type: expiration["settlement-type"],
          days_to_expiration: expiration["days-to-expiration"],
          expires_at: expiration["expires-at"],
          strike_price: strike["strike-price"],
          call: strike.call,
          put: strike.put,
          call_streamer_symbol: strike["call-streamer-symbol"],
          put_streamer_symbol: strike["put-streamer-symbol"],
        });
      }
    }
  }
  return out;
}

const nestedFutureOptionChain = defineTtRowFunction({
  name: "nested_future_option_chain",
  description: "Compact future-option chain for a future product: one row per (expiration, strike) with call and put",
  spec: S.NESTED_FUTURE_OPTION_CHAIN,
  input: {
    name: "underlying_symbol",
    doc:
      "Future product whose option chain to return, e.g. '/ES'. Pass a literal for one chain, or a " +
      "column (FROM t, f(t.underlying_symbol) or LATERAL) for one chain per input row.",
  },
  tags: functionTags(
    "Compact future-option chain for a future product: one row per (expiration, strike) with call and put",
    S.NESTED_FUTURE_OPTION_CHAIN,
    {
      title: "Nested Future Option Chain",
      keywords: "future options, option chain, /ES, strikes, calls and puts, expirations",
    },
  ),
  examples: [
    {
      sql:
        "SELECT option_root_symbol, expiration_date, count(*) AS strikes " +
        "FROM tastytrade.main.nested_future_option_chain('/ES') GROUP BY ALL ORDER BY expiration_date LIMIT 10",
      description: "Strike counts for the nearest /ES option expirations",
    },
  ],
  run: async (ctx, inputs) => {
    const strikes = new Map<string, ApiRecord[]>();
    for (const underlying of distinctValues(inputs)) {
      strikes.set(
        symbolKey(underlying),
        nestedFutureStrikeRows(await api.nestedFutureOptionChain(ctx.creds(), underlying)),
      );
    }
    const { records, parents } = fanOut(inputs, strikes);
    return {
      records,
      parents,
      cache: cacheIfComplete(inputs, strikes, clientCache("nested_future_option_chain", true)),
    };
  },
});

export const CHAIN_FUNCTIONS: VgiFunction[] = [
  optionChain,
  futureOptionChain,
  nestedOptionChain,
  nestedFutureOptionChain,
];
