/**
 * Order table functions, read-only: order history, today's live orders, their
 * legs and fills, and complex (OCO/OTOCO/OTO) orders.
 *
 * Nothing here places, changes or cancels an order: every request is a GET
 * through `api.ts` (see `tests/guard.test.ts`). Like the other account
 * functions, an omitted `account_number` falls back to the ATTACH option, else
 * every account on the session. Order data is never cached client-side.
 */

import { bool, dateDay, utf8, type VgiFunction } from "@query-farm/vgi/worker-cf";
import { resolveAccountNumbers } from "./accounts.ts";
import { defineTtTable, functionTags, type TtContext } from "./base.ts";
import { parseDecimal, toTimestampMicros } from "./coerce.ts";
import * as api from "./reads.ts";
import type { ApiRecord } from "./records.ts";
import * as S from "./schemas.ts";
import { MONEY_SCALE } from "./schemas.ts";

const ACCOUNT_DOC = "Account number; defaults to the ATTACH account_number option, else all accounts.";

/** Order statuses the API reports (OrderStatus in the tastytrade SDK). */
export const ORDER_STATUSES = [
  "",
  "Received",
  "Routed",
  "In Flight",
  "Live",
  "Cancel Requested",
  "Replace Requested",
  "Contingent",
  "Filled",
  "Cancelled",
  "Expired",
  "Rejected",
  "Removed",
  "Partially Removed",
];

interface OrderArgs {
  account_number: string | null;
  start_date: Date | null;
  end_date: Date | null;
  underlying_symbol: string | null;
  status: string | null;
  live: boolean | null;
}

const ORDER_ARGS = {
  args: {
    account_number: utf8(),
    start_date: dateDay(),
    end_date: dateDay(),
    underlying_symbol: utf8(),
    status: utf8(),
    live: bool(),
  },
  argDefaults: { account_number: "", start_date: null, end_date: null, underlying_symbol: "", status: "", live: false },
  argDocs: {
    account_number: ACCOUNT_DOC,
    start_date: "Earliest order day to include (history only); null for no lower bound.",
    end_date: "Latest order day to include (history only); null for no upper bound.",
    underlying_symbol: "Only orders on this underlying symbol (history only); empty for all.",
    status: "Only orders with this status (history only), e.g. 'Filled' or 'Cancelled'; empty for all.",
    live: "true for today's live orders (working and recently completed) instead of the order history.",
  },
  argConstraints: { status: { choices: ORDER_STATUSES } },
};

/** Fetch every resolved account's orders. */
async function fetchOrders(ctx: TtContext<OrderArgs>): Promise<ApiRecord[]> {
  const creds = ctx.creds();
  const out: ApiRecord[] = [];
  for (const account of await resolveAccountNumbers(ctx)) {
    out.push(
      ...(await api.orders(creds, account, Boolean(ctx.args.live), {
        startDate: ctx.args.start_date,
        endDate: ctx.args.end_date,
        underlyingSymbol: ctx.args.underlying_symbol,
        status: ctx.args.status,
      })),
    );
  }
  return out;
}

type Leg = Record<string, unknown>;

function legsOf(order: ApiRecord): Leg[] {
  return Array.isArray(order.legs) ? (order.legs as Leg[]) : [];
}

/** "Buy to Open 1 SPY; Sell to Open 1 SPY 261218C00600000". */
export function legSummary(order: ApiRecord): string {
  return legsOf(order)
    .map((leg) => [leg.action, leg.quantity, leg.symbol].filter((v) => v !== undefined && v !== null).join(" "))
    .join("; ");
}

/** One row per order. */
export function orderRow(order: ApiRecord): ApiRecord {
  return {
    ...order,
    leg_count: order.leg_count ?? legsOf(order).length,
    legs: legSummary(order),
    complex_order_id: order.complex_order_id === undefined ? null : order.complex_order_id,
  };
}

/** Round `num / den` (bigints, den > 0) to the nearest integer, half to even. */
function divRoundHalfEven(num: bigint, den: bigint): bigint {
  const negative = num < 0n;
  const abs = negative ? -num : num;
  let q = abs / den;
  const twice = (abs % den) * 2n;
  if (twice > den || (twice === den && q % 2n === 1n)) q += 1n;
  return negative ? -q : q;
}

/** Format an unscaled value at `scale` decimals as decimal text. */
function formatScaled(value: bigint, scale: number): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(scale + 1, "0");
  return `${negative ? "-" : ""}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

/** One row per leg, with its fills aggregated. */
export function legRows(order: ApiRecord): ApiRecord[] {
  return legsOf(order).map((leg, index) => {
    const fills = Array.isArray(leg.fills) ? (leg.fills as Record<string, unknown>[]) : [];
    // Exact decimal arithmetic (scale 12), so the average matches Decimal math to the last digit.
    let filled = 0n;
    let notional = 0n;
    let first: bigint | null = null;
    let last: bigint | null = null;
    for (const fill of fills) {
      const qty = parseDecimal(fill.quantity, MONEY_SCALE) ?? 0n;
      const price = parseDecimal(fill["fill-price"], MONEY_SCALE) ?? 0n;
      filled += qty;
      notional += qty * price;
      const at = toTimestampMicros(fill["filled-at"]);
      if (at !== null) {
        if (first === null || at < first) first = at;
        if (last === null || at > last) last = at;
      }
    }
    return {
      order_id: order.id,
      account_number: order.account_number,
      leg_index: index,
      symbol: leg.symbol,
      instrument_type: leg["instrument-type"],
      action: leg.action,
      quantity: leg.quantity,
      remaining_quantity: leg["remaining-quantity"],
      fill_count: fills.length,
      filled_quantity: formatScaled(filled, MONEY_SCALE),
      average_fill_price: filled > 0n ? formatScaled(divRoundHalfEven(notional, filled), MONEY_SCALE) : null,
      first_filled_at: first === null ? null : new Date(Number(first / 1000n)),
      last_filled_at: last === null ? null : new Date(Number(last / 1000n)),
      order_status: order.status,
      underlying_symbol: order.underlying_symbol,
    };
  });
}

const orders = defineTtTable<OrderArgs>({
  name: "orders",
  description: "Order history (or today's live orders) for an account, one row per order (read-only)",
  spec: S.ORDERS,
  ...ORDER_ARGS,
  tags: functionTags("Order history (or today's live orders) for an account, one row per order (read-only)", S.ORDERS, {
    title: "Orders",
    keywords: "orders, order history, working orders, live orders, fills, order status",
  }),
  examples: [
    {
      sql:
        "SELECT received_at, underlying_symbol, order_type, status, price, legs " +
        "FROM tastytrade.main.orders(start_date => DATE '2026-11-01') ORDER BY received_at DESC",
      description: "Orders since the start of November, newest first",
    },
    {
      sql: "SELECT id, underlying_symbol, status, legs FROM tastytrade.main.orders(live => true)",
      description: "Today's live and recently completed orders",
    },
    {
      sql: "SELECT status, count(*) AS orders FROM tastytrade.main.orders() GROUP BY status ORDER BY orders DESC",
      description: "How many orders ended in each status",
    },
  ],
  run: async (ctx) => ({ records: (await fetchOrders(ctx)).map(orderRow) }),
});

const orderLegs = defineTtTable<OrderArgs>({
  name: "order_legs",
  description: "Legs of each order with their fills aggregated (filled quantity, average fill price), read-only",
  spec: S.ORDER_LEGS,
  ...ORDER_ARGS,
  tags: functionTags(
    "Legs of each order with their fills aggregated (filled quantity, average fill price), read-only",
    S.ORDER_LEGS,
    { title: "Order Legs and Fills", keywords: "order legs, fills, fill price, executions, filled quantity" },
  ),
  examples: [
    {
      sql:
        "SELECT order_id, symbol, action, filled_quantity, average_fill_price " +
        "FROM tastytrade.main.order_legs(status => 'Filled') ORDER BY last_filled_at DESC LIMIT 20",
      description: "The twenty most recently filled legs with their average fill price",
    },
  ],
  run: async (ctx) => ({ records: (await fetchOrders(ctx)).flatMap(legRows) }),
});

interface ComplexArgs {
  account_number: string | null;
  live: boolean | null;
}

/** One row per complex order. */
export function complexOrderRow(order: ApiRecord): ApiRecord {
  const children = Array.isArray(order.orders) ? (order.orders as Record<string, unknown>[]) : [];
  const trigger = order.trigger_order as Record<string, unknown> | null | undefined;
  return {
    ...order,
    order_count: children.length,
    order_ids: children.map((o) => String(o.id)),
    statuses: children.map((o) => String(o.status ?? "")),
    trigger_order_id: trigger?.id ?? null,
  };
}

const complexOrders = defineTtTable<ComplexArgs>({
  name: "complex_orders",
  description: "Complex (OCO, OTOCO, OTO) orders for an account with their child order ids (read-only)",
  spec: S.COMPLEX_ORDERS,
  args: { account_number: utf8(), live: bool() },
  argDefaults: { account_number: "", live: false },
  argDocs: {
    account_number: ACCOUNT_DOC,
    live: "true for today's live complex orders instead of the complex-order history.",
  },
  tags: functionTags(
    "Complex (OCO, OTOCO, OTO) orders for an account with their child order ids (read-only)",
    S.COMPLEX_ORDERS,
    { title: "Complex Orders", keywords: "complex orders, oco, otoco, bracket orders, one cancels other" },
  ),
  examples: [
    {
      sql: "SELECT id, type, order_count, statuses FROM tastytrade.main.complex_orders()",
      description: "Bracket and OCO orders with the statuses of their child orders",
    },
  ],
  run: async (ctx) => {
    const creds = ctx.creds();
    const records: ApiRecord[] = [];
    for (const account of await resolveAccountNumbers(ctx)) {
      records.push(...(await api.complexOrders(creds, account, Boolean(ctx.args.live))).map(complexOrderRow));
    }
    return { records };
  },
});

export const ORDER_FUNCTIONS: VgiFunction[] = [orders, orderLegs, complexOrders];
