/**
 * Market calendar and market sessions.
 *
 * `market_calendar` lists equity-market holidays and half-days;
 * `market_sessions` reports the current/next session timing and status for one
 * or more exchanges.
 */

import { list, utf8, type VgiFunction } from "@query-farm/vgi/worker-cf";
import { clientCache, defineTtTable, functionTags } from "./base.ts";
import * as api from "./reads.ts";
import type { ApiRecord } from "./records.ts";
import * as S from "./schemas.ts";

const marketCalendar = defineTtTable<{ exchange: string }>({
  name: "market_calendar",
  description: "Equity market holidays (closed) and half-days (early close)",
  spec: S.MARKET_CALENDAR,
  args: { exchange: utf8() },
  argDefaults: { exchange: "Equity" },
  argDocs: { exchange: "Which calendar: 'Equity' (NYSE, the default), or the futures exchanges 'CME' or 'CFE'." },
  argConstraints: { exchange: { choices: [...api.CALENDAR_EXCHANGES] } },
  tags: functionTags("Equity market holidays (closed) and half-days (early close)", S.MARKET_CALENDAR, {
    title: "Market Calendar",
    keywords: "market holidays, half days, early close, trading calendar, nyse holidays",
  }),
  examples: [
    {
      sql: "SELECT date FROM tastytrade.main.market_calendar() WHERE day_type = 'holiday' ORDER BY date",
      description: "Upcoming and past market holidays",
    },
    {
      sql: "SELECT date, day_type FROM tastytrade.main.market_calendar(exchange => 'CME') ORDER BY date",
      description: "CME futures holidays and early closes",
    },
  ],
  run: async (ctx) => {
    const calendar = await api.marketCalendar(ctx.creds(), ctx.args.exchange || "Equity");
    const records: ApiRecord[] = [
      ...calendar.holidays.map((date) => ({ date, day_type: "holiday" })),
      ...calendar.halfDays.map((date) => ({ date, day_type: "half_day" })),
    ];
    return { records, cache: clientCache("market_calendar") };
  },
});

/** Flatten a session (and its next session) into one row. */
export function sessionRow(session: ApiRecord): ApiRecord {
  const next = (session.next_session as Record<string, unknown> | null | undefined) ?? null;
  return {
    instrument_collection: session.instrument_collection,
    status: session.state ?? session.status ?? null,
    open_at: session.open_at,
    close_at: session.close_at,
    close_at_ext: session.close_at_ext,
    next_session_date: next?.["session-date"] ?? null,
    next_open_at: next?.["open-at"] ?? null,
    next_close_at: next?.["close-at"] ?? null,
  };
}

const marketSessions = defineTtTable<{ exchanges: string[] | null }>({
  name: "market_sessions",
  description: "Current market status and session timing for exchanges (Equity/CME/CFE)",
  spec: S.MARKET_SESSIONS,
  args: { exchanges: list(utf8()) },
  argDefaults: { exchanges: ["Equity"] },
  argDocs: { exchanges: "Exchanges to report: 'Equity' (NYSE), 'CME', or 'CFE'. Defaults to ['Equity']." },
  tags: functionTags("Current market status and session timing for exchanges (Equity/CME/CFE)", S.MARKET_SESSIONS, {
    title: "Market Sessions",
    keywords: "market open, market hours, trading session, is market open, next open, cme hours",
  }),
  examples: [
    {
      sql: "SELECT instrument_collection, status, next_open_at FROM tastytrade.main.market_sessions()",
      description: "Is the equities market open, and when does it next open?",
    },
  ],
  run: async (ctx) => {
    const raw = ctx.args.exchanges;
    const exchanges = (Array.isArray(raw) ? raw : raw ? [...(raw as Iterable<string>)] : []).filter(
      (e): e is string => typeof e === "string" && e.length > 0,
    );
    const sessions = await api.marketSessions(ctx.creds(), exchanges.length ? exchanges : ["Equity"]);
    return { records: sessions.map(sessionRow), cache: clientCache("market_sessions") };
  },
});

export const MARKET_FUNCTIONS: VgiFunction[] = [marketCalendar, marketSessions];
