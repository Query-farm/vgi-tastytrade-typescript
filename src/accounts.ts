/**
 * Account-domain table functions: accounts, balances, positions, history, NLV,
 * trading status, margin, balance snapshots and fees.
 *
 * All return live data for the authenticated account(s) and are never cached
 * client-side. When `account_number` is omitted it falls back to the ATTACH
 * `account_number` option; when that is unset too, the function spans every
 * account on the session (each row carries `account_number`, so filter with
 * WHERE).
 */

import { bool, dateDay, interval, utf8, type VgiFunction } from "@query-farm/vgi/worker-cf";
import { defineTtTable, functionTags, type TtContext, windowStartTime } from "./base.ts";
import { todayInNewYork } from "./coerce.ts";
import * as api from "./reads.ts";
import type { ApiRecord } from "./records.ts";
import * as S from "./schemas.ts";
import { accountNumberFromAttach } from "./session.ts";

const ACCOUNT_DOC = "Account number; defaults to the ATTACH account_number option, else all accounts.";

interface AccountArgs {
  account_number: string | null;
}

/**
 * The account(s) an account-scoped function queries: the argument, else the
 * ATTACH default, else every account on the session.
 */
export async function resolveAccountNumbers(ctx: TtContext<AccountArgs>): Promise<string[]> {
  const requested = String(ctx.args.account_number ?? "").trim();
  if (requested) return [requested];
  const attachDefault = accountNumberFromAttach(ctx.attachOpaqueData);
  if (attachDefault) return [attachDefault];
  const accounts = await api.accounts(ctx.creds());
  if (accounts.length === 0) throw new Error("tastytrade session has no accounts");
  return accounts.map((a) => String(a.account_number));
}

const ACCOUNT_ARG = {
  args: { account_number: utf8() },
  argDefaults: { account_number: "" },
  argDocs: { account_number: ACCOUNT_DOC },
};

/** Fetch one record per resolved account. */
async function perAccount(
  ctx: TtContext<AccountArgs>,
  read: (creds: ReturnType<TtContext<AccountArgs>["creds"]>, account: string) => Promise<ApiRecord>,
): Promise<ApiRecord[]> {
  const creds = ctx.creds();
  const out: ApiRecord[] = [];
  for (const account of await resolveAccountNumbers(ctx)) out.push(await read(creds, account));
  return out;
}

/** Fetch every resolved account's rows, injecting account_number where the API omits it. */
async function perAccountRows(
  ctx: TtContext<AccountArgs>,
  read: (creds: ReturnType<TtContext<AccountArgs>["creds"]>, account: string) => Promise<ApiRecord[]>,
): Promise<{ records: ApiRecord[]; accounts: string[] }> {
  const creds = ctx.creds();
  const records: ApiRecord[] = [];
  const accounts: string[] = [];
  for (const account of await resolveAccountNumbers(ctx)) {
    for (const record of await read(creds, account)) {
      records.push(record);
      accounts.push(account);
    }
  }
  return { records, accounts };
}

const accounts = defineTtTable({
  name: "accounts",
  description: "Tastytrade accounts available to the authenticated session",
  spec: S.ACCOUNTS,
  tags: functionTags("Tastytrade accounts available to the authenticated session", S.ACCOUNTS, {
    title: "Accounts",
    keywords: "accounts, account number, nickname, margin, cash account, brokerage account",
  }),
  examples: [
    {
      sql: "SELECT account_number, nickname, margin_or_cash FROM tastytrade.main.accounts() WHERE NOT is_closed",
      description: "List open accounts",
    },
  ],
  run: async (ctx) => ({ records: await api.accounts(ctx.creds()) }),
});

const balances = defineTtTable<AccountArgs>({
  name: "balances",
  description: "Current cash, margin, and buying-power balances for an account",
  spec: S.BALANCES,
  ...ACCOUNT_ARG,
  tags: functionTags("Current cash, margin, and buying-power balances for an account", S.BALANCES, {
    title: "Account Balances",
    keywords: "balances, net liquidating value, buying power, cash balance, margin equity",
  }),
  examples: [
    {
      sql: "SELECT net_liquidating_value, cash_balance, derivative_buying_power FROM tastytrade.main.balances()",
      description: "Key balances for the default account",
    },
    {
      sql: "SELECT net_liquidating_value FROM tastytrade.main.balances(account_number => '5WX01234')",
      description: "Net liquidating value for a specific account",
    },
  ],
  run: async (ctx) => ({ records: await perAccount(ctx, api.balances) }),
});

interface PositionArgs extends AccountArgs {
  include_closed: boolean | null;
  net_positions: boolean | null;
  include_marks: boolean | null;
}

const positions = defineTtTable<PositionArgs>({
  name: "positions",
  description: "Open positions for an account (symbol, quantity, mark, P/L)",
  spec: S.POSITIONS,
  args: { account_number: utf8(), include_closed: bool(), net_positions: bool(), include_marks: bool() },
  argDefaults: { account_number: "", include_closed: false, net_positions: false, include_marks: false },
  argDocs: {
    account_number: ACCOUNT_DOC,
    include_closed: "Also return positions closed today (quantity 0). Defaults to false.",
    net_positions: "Net positions in the same symbol across instrument types into one row. Defaults to false.",
    include_marks: "Ask the API to fill mark and mark_price with current quote marks (slower). Defaults to false.",
  },
  tags: functionTags("Open positions for an account (symbol, quantity, mark, P/L)", S.POSITIONS, {
    title: "Open Positions",
    keywords: "positions, holdings, portfolio, quantity, mark, realized gain",
  }),
  examples: [
    {
      sql: "SELECT symbol, quantity, quantity_direction FROM tastytrade.main.positions()",
      description: "Positions for the default account",
    },
    {
      sql: "SELECT symbol, quantity, mark FROM tastytrade.main.positions() WHERE instrument_type = 'Equity Option'",
      description: "Only option positions",
    },
    {
      sql: "SELECT symbol, quantity, mark_price FROM tastytrade.main.positions(include_marks => true)",
      description: "Positions with current quote marks filled in",
    },
  ],
  run: async (ctx) => {
    const opts = {
      includeClosed: Boolean(ctx.args.include_closed),
      netPositions: Boolean(ctx.args.net_positions),
      includeMarks: Boolean(ctx.args.include_marks),
    };
    const { records, accounts } = await perAccountRows(ctx, (creds, account) => api.positions(creds, account, opts));
    return { records, overrides: { account_number: records.map((r, i) => r.account_number ?? accounts[i]) } };
  },
});

interface DateRangeArgs extends AccountArgs {
  start_date: Date | null;
  end_date: Date | null;
}

interface TransactionArgs extends DateRangeArgs {
  symbol: string | null;
  underlying_symbol: string | null;
  transaction_type: string | null;
  action: string | null;
}

const transactions = defineTtTable<TransactionArgs>({
  name: "transactions",
  description: "Transaction history for an account (trades, fees, money movement)",
  spec: S.TRANSACTIONS,
  args: {
    account_number: utf8(),
    start_date: dateDay(),
    end_date: dateDay(),
    symbol: utf8(),
    underlying_symbol: utf8(),
    transaction_type: utf8(),
    action: utf8(),
  },
  argDefaults: {
    account_number: "",
    start_date: null,
    end_date: null,
    symbol: "",
    underlying_symbol: "",
    transaction_type: "",
    action: "",
  },
  argConstraints: {
    action: { choices: ["", "Buy to Open", "Sell to Open", "Buy to Close", "Sell to Close", "Buy", "Sell"] },
  },
  argDocs: {
    account_number: ACCOUNT_DOC,
    symbol: "Only transactions in this instrument symbol; empty for all.",
    underlying_symbol: "Only transactions on this underlying symbol; empty for all.",
    transaction_type: "Only this transaction type, e.g. 'Trade' or 'Money Movement'; empty for all.",
    action: "Only this order action, e.g. 'Buy to Open'; empty for all.",
    start_date: "Earliest transaction day to include; null for no lower bound.",
    end_date: "Latest transaction day to include; null for no upper bound.",
  },
  tags: functionTags("Transaction history for an account (trades, fees, money movement)", S.TRANSACTIONS, {
    title: "Transaction History",
    keywords: "transactions, trades, fills, fees, commissions, money movement, history",
  }),
  examples: [
    {
      sql:
        "SELECT executed_at, transaction_type, symbol, net_value " +
        "FROM tastytrade.main.transactions() ORDER BY executed_at DESC LIMIT 50",
      description: "Most recent transactions",
    },
    {
      sql:
        "SELECT transaction_type, sum(net_value) AS net " +
        "FROM tastytrade.main.transactions(start_date => DATE '2026-01-01') GROUP BY transaction_type",
      description: "Net cash impact by transaction type since the start of the year",
    },
  ],
  run: async (ctx) => {
    const { records } = await perAccountRows(ctx, (creds, account) =>
      api.transactions(creds, account, ctx.args.start_date, ctx.args.end_date, {
        symbol: ctx.args.symbol,
        underlyingSymbol: ctx.args.underlying_symbol,
        transactionType: ctx.args.transaction_type,
        action: ctx.args.action,
      }),
    );
    return { records };
  },
});

interface NlvArgs extends AccountArgs {
  lookback: unknown;
}

const nlvHistory = defineTtTable<NlvArgs>({
  name: "nlv_history",
  description: "Net liquidating value OHLC history for an account over a time window",
  spec: S.NLV_HISTORY,
  args: { account_number: utf8(), lookback: interval() },
  argDefaults: { account_number: "", lookback: null },
  argDocs: {
    account_number: ACCOUNT_DOC,
    lookback: "How far back to look, e.g. lookback => '6 months'; defaults to one year.",
  },
  tags: functionTags("Net liquidating value OHLC history for an account over a time window", S.NLV_HISTORY, {
    title: "Net Liquidating Value History",
    keywords: "net liquidating value, nlv, equity curve, account value history, ohlc",
  }),
  examples: [
    {
      sql: "SELECT time, close FROM tastytrade.main.nlv_history(lookback => INTERVAL '6 months') ORDER BY time",
      description: "Six months of daily net-liq closes",
    },
    {
      sql: "SELECT time, close FROM tastytrade.main.nlv_history() ORDER BY time",
      description: "Default one-year history for the default account",
    },
  ],
  run: async (ctx) => {
    const start = windowStartTime(ctx.args.lookback);
    const { records, accounts } = await perAccountRows(ctx, (creds, account) => api.nlvHistory(creds, account, start));
    return { records, overrides: { account_number: accounts } };
  },
});

const tradingStatus = defineTtTable<AccountArgs>({
  name: "trading_status",
  description: "Trading status and permissions for an account (levels, PDT, margin call, enabled products)",
  spec: S.TRADING_STATUS,
  ...ACCOUNT_ARG,
  tags: functionTags(
    "Trading status and permissions for an account (levels, PDT, margin call, enabled products)",
    S.TRADING_STATUS,
    {
      title: "Trading Status",
      keywords: "trading status, permissions, options level, pattern day trader, margin call",
    },
  ),
  examples: [
    {
      sql: "SELECT options_level, is_pattern_day_trader, is_in_margin_call FROM tastytrade.main.trading_status()",
      description: "Permissions for the default account",
    },
  ],
  run: async (ctx) => ({ records: await perAccount(ctx, api.tradingStatus) }),
});

const marginRequirements = defineTtTable<AccountArgs>({
  name: "margin_requirements",
  description: "Current margin requirements for an account (requirement, equity, buying power, excess)",
  spec: S.MARGIN_REQUIREMENTS,
  ...ACCOUNT_ARG,
  tags: functionTags(
    "Current margin requirements for an account (requirement, equity, buying power, excess)",
    S.MARGIN_REQUIREMENTS,
    {
      title: "Margin Requirements",
      keywords: "margin, maintenance requirement, reg-t, buying power, margin excess",
    },
  ),
  examples: [
    {
      sql: "SELECT margin_requirement, maintenance_excess, option_buying_power FROM tastytrade.main.margin_requirements()",
      description: "Margin snapshot for the default account",
    },
  ],
  run: async (ctx) => ({ records: await perAccount(ctx, api.marginRequirements) }),
});

const balanceSnapshots = defineTtTable<DateRangeArgs>({
  name: "balance_snapshots",
  description: "Historical daily balance snapshots for an account over a date range",
  spec: S.BALANCE_SNAPSHOTS,
  args: { account_number: utf8(), start_date: dateDay(), end_date: dateDay() },
  argDefaults: { account_number: "", start_date: null, end_date: null },
  argDocs: {
    account_number: ACCOUNT_DOC,
    start_date: "Earliest snapshot day to include; null for recent snapshots only.",
    end_date: "Latest snapshot day to include; null for no upper bound.",
  },
  tags: functionTags("Historical daily balance snapshots for an account over a date range", S.BALANCE_SNAPSHOTS, {
    title: "Balance Snapshots",
    keywords: "balance history, daily balances, end of day, snapshots, net liquidating value",
  }),
  examples: [
    {
      sql:
        "SELECT snapshot_date, net_liquidating_value FROM tastytrade.main.balance_snapshots(" +
        "start_date => DATE '2026-01-01') ORDER BY snapshot_date",
      description: "Daily net-liq since the start of the year",
    },
  ],
  run: async (ctx) => {
    const { records } = await perAccountRows(ctx, (creds, account) =>
      api.balanceSnapshots(creds, account, ctx.args.start_date, ctx.args.end_date),
    );
    return { records };
  },
});

interface FeesArgs extends AccountArgs {
  day: Date | null;
}

const totalFees = defineTtTable<FeesArgs>({
  name: "total_fees",
  description: "Total fees charged to an account on a given day (defaults to today)",
  spec: S.TOTAL_FEES,
  args: { account_number: utf8(), day: dateDay() },
  argDefaults: { account_number: "", day: null },
  argDocs: { account_number: ACCOUNT_DOC, day: "Day to total fees for; defaults to today (New York)." },
  tags: functionTags("Total fees charged to an account on a given day (defaults to today)", S.TOTAL_FEES, {
    title: "Total Fees",
    keywords: "fees, commissions, regulatory fees, daily fees, costs",
  }),
  examples: [
    {
      sql: "SELECT day, total_fees FROM tastytrade.main.total_fees(day => DATE '2026-06-30')",
      description: "Total fees for a specific day",
    },
  ],
  run: async (ctx) => {
    const day = ctx.args.day ?? todayInNewYork();
    const creds = ctx.creds();
    const accountNumbers = await resolveAccountNumbers(ctx);
    const records: ApiRecord[] = [];
    for (const account of accountNumbers) records.push(await api.totalFees(creds, account, day));
    return { records, overrides: { account_number: accountNumbers, day: accountNumbers.map(() => day) } };
  },
});

/**
 * The customer profile, limited to identity and account flags. Tax number,
 * birth date, addresses, phone numbers and suitability (net worth, income)
 * are deliberately never exposed.
 */
export function customerRow(customer: ApiRecord): ApiRecord {
  const types = Array.isArray(customer.permitted_account_types)
    ? (customer.permitted_account_types as Record<string, unknown>[]).map((t) => t.name ?? t.description)
    : null;
  return {
    first_name: customer.first_name,
    last_name: customer.last_name,
    email: customer.email,
    regulatory_domain: customer.regulatory_domain,
    usa_citizenship_type: customer.usa_citizenship_type,
    is_professional: customer.is_professional,
    has_delayed_quotes: customer.has_delayed_quotes,
    agreed_to_margining: customer.agreed_to_margining,
    has_pending_or_approved_application: customer.has_pending_or_approved_application,
    permitted_account_types: types,
  };
}

const customer = defineTtTable({
  name: "customer",
  description:
    "The authenticated customer's profile: name, email and account flags (no tax, address or financial data)",
  spec: S.CUSTOMER,
  tags: functionTags(
    "The authenticated customer's profile: name, email and account flags (no tax, address or financial data)",
    S.CUSTOMER,
    { title: "Customer Profile", keywords: "customer, profile, account holder, professional status, delayed quotes" },
  ),
  examples: [
    {
      sql: "SELECT first_name, last_name, is_professional, has_delayed_quotes FROM tastytrade.main.customer()",
      description: "Who the session belongs to and whether quotes are delayed",
    },
  ],
  run: async (ctx) => ({ records: [customerRow(await api.customer(ctx.creds()))] }),
});

export const ACCOUNT_FUNCTIONS: VgiFunction[] = [
  customer,
  accounts,
  balances,
  positions,
  transactions,
  nlvHistory,
  tradingStatus,
  marginRequirements,
  balanceSnapshots,
  totalFees,
];
