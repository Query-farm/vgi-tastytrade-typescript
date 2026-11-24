/**
 * Watchlist table functions: the user's private watchlists and tastytrade's
 * public ones, flattened to one row per (watchlist, symbol) entry.
 */

import type { VgiFunction } from "@query-farm/vgi/worker-cf";
import { clientCache, defineTtTable, functionTags } from "./base.ts";
import * as api from "./reads.ts";
import type { ApiRecord } from "./records.ts";
import * as S from "./schemas.ts";

/** One record per (watchlist, entry). */
export function flattenWatchlists(watchlists: readonly ApiRecord[]): ApiRecord[] {
  const out: ApiRecord[] = [];
  for (const wl of watchlists) {
    for (const entry of (wl.watchlist_entries as Record<string, unknown>[] | null | undefined) ?? []) {
      out.push({
        watchlist: wl.name,
        group_name: wl.group_name ?? "default",
        symbol: entry.symbol,
        instrument_type: entry["instrument-type"] ?? entry.instrument_type ?? null,
      });
    }
  }
  return out;
}

const watchlists = defineTtTable({
  name: "watchlists",
  description: "Entries in the user's private watchlists (one row per symbol)",
  spec: S.WATCHLISTS,
  tags: functionTags("Entries in the user's private watchlists (one row per symbol)", S.WATCHLISTS, {
    title: "Private Watchlists",
    keywords: "watchlists, my watchlist, saved symbols, favorites",
  }),
  examples: [
    {
      sql: "SELECT watchlist, symbol, instrument_type FROM tastytrade.main.watchlists()",
      description: "All symbols across your private watchlists",
    },
  ],
  // Private, user-scoped data: never advertised to the client cache.
  run: async (ctx) => ({ records: flattenWatchlists(await api.privateWatchlists(ctx.creds())) }),
});

const publicWatchlists = defineTtTable({
  name: "public_watchlists",
  description: "Entries in Tastytrade's public watchlists (one row per symbol)",
  spec: S.WATCHLISTS,
  tags: functionTags("Entries in Tastytrade's public watchlists (one row per symbol)", S.WATCHLISTS, {
    title: "Public Watchlists",
    keywords: "public watchlists, curated lists, popular symbols, tastytrade lists",
  }),
  examples: [
    {
      sql: "SELECT DISTINCT watchlist FROM tastytrade.main.public_watchlists() ORDER BY watchlist",
      description: "Names of the available public watchlists",
    },
  ],
  run: async (ctx) => ({
    records: flattenWatchlists(await api.publicWatchlists(ctx.creds())),
    cache: clientCache("public_watchlists"),
  }),
});

/** One record per (pairs watchlist, pair). */
export function flattenPairs(lists: readonly ApiRecord[]): ApiRecord[] {
  const out: ApiRecord[] = [];
  for (const wl of lists) {
    for (const pair of (wl.pairs_equations as Record<string, unknown>[] | null | undefined) ?? []) {
      out.push({
        watchlist: wl.name,
        left_action: pair["left-action"],
        left_symbol: pair["left-symbol"],
        left_quantity: pair["left-quantity"],
        right_action: pair["right-action"],
        right_symbol: pair["right-symbol"],
        right_quantity: pair["right-quantity"],
      });
    }
  }
  return out;
}

const pairsWatchlists = defineTtTable({
  name: "pairs_watchlists",
  description: "Entries in Tastytrade's public pairs watchlists (one row per pair trade)",
  spec: S.PAIRS_WATCHLISTS,
  tags: functionTags("Entries in Tastytrade's public pairs watchlists (one row per pair trade)", S.PAIRS_WATCHLISTS, {
    title: "Pairs Watchlists",
    keywords: "pairs trading, pairs watchlist, spread trades, relative value, long short pairs",
  }),
  examples: [
    {
      sql:
        "SELECT watchlist, left_symbol, right_symbol, left_quantity, right_quantity " +
        "FROM tastytrade.main.pairs_watchlists() ORDER BY watchlist, left_symbol",
      description: "Every published pair trade",
    },
  ],
  run: async (ctx) => ({
    records: flattenPairs(await api.pairsWatchlists(ctx.creds())),
    cache: clientCache("pairs_watchlists"),
  }),
});

export const WATCHLIST_FUNCTIONS: VgiFunction[] = [watchlists, publicWatchlists, pairsWatchlists];
