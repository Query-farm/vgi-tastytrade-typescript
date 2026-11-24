/**
 * Arrow schemas for every tastytrade table, plus the record-to-column mapper.
 *
 * Each table is declared once as a list of `[name, kind, comment, nullable]`
 * columns. {@link table} builds the Arrow schema (each field carries its
 * `comment`, which DuckDB surfaces in `DESCRIBE` and agent tools) and remembers
 * each column's kind, so {@link rowsFromRecords} can coerce raw API values to
 * the right Arrow representation. Column names match the snake_case form of the
 * API's kebab-case JSON keys, so most columns map without any per-function code.
 */

import {
  batchFromColumns,
  bool,
  dateDay,
  decimal128,
  dictionary,
  float64,
  int8,
  int32,
  int64,
  list,
  schema,
  TimeUnit,
  timestamp,
  utf8,
  type VgiBatch,
  type VgiDataType,
  type VgiSchema,
} from "@query-farm/vgi/worker-cf";
import { parseDecimal, toBigInt, toBool, toDate, toFloat, toInt, toStr, toTimestampMicros } from "./coerce.ts";
import { column } from "./meta.ts";
import type { ApiRecord } from "./records.ts";

export type { ApiRecord };

/** How a column's values are coerced and typed. */
export type Kind = "str" | "dict" | "bool" | "i32" | "i64" | "f64" | "money" | "date" | "ts" | "strs";

/** Fractional digits of money/price columns: DECIMAL(38,12). */
export const MONEY_SCALE = 12;

const SQL_TYPES: Record<Kind, string> = {
  str: "VARCHAR",
  dict: "VARCHAR",
  bool: "BOOLEAN",
  i32: "INTEGER",
  i64: "BIGINT",
  f64: "DOUBLE",
  money: `DECIMAL(38,${MONEY_SCALE})`,
  date: "DATE",
  ts: "TIMESTAMP WITH TIME ZONE",
  strs: "VARCHAR[]",
};

function arrowType(kind: Kind): VgiDataType {
  switch (kind) {
    case "str":
      return utf8();
    case "dict":
      // Low-cardinality enum-like columns (instrument types, statuses …).
      // Needs @query-farm/flechette >= 2.7.2 on Cloudflare: earlier releases
      // crashed on an all-NULL dictionary column behind a metadata batch.
      return dictionary(utf8(), int8());
    case "bool":
      return bool();
    case "i32":
      return int32();
    case "i64":
      return int64();
    case "f64":
      return float64();
    case "money":
      return decimal128(38, MONEY_SCALE);
    case "date":
      return dateDay();
    case "ts":
      return timestamp(TimeUnit.MICROSECOND, "UTC");
    case "strs":
      return list(utf8());
  }
}

export type ColumnSpec = readonly [name: string, kind: Kind, comment: string, nullable?: boolean];

export interface TableSpec {
  schema: VgiSchema;
  columns: readonly ColumnSpec[];
  kinds: Record<string, Kind>;
  names: string[];
}

/** Declare a table: its Arrow schema plus the kind of each column. */
export function table(columns: readonly ColumnSpec[]): TableSpec {
  const kinds: Record<string, Kind> = {};
  for (const [name, kind] of columns) kinds[name] = kind;
  return {
    schema: schema(
      columns.map(([name, kind, comment, nullable]) => column(name, arrowType(kind), comment, nullable ?? true)),
    ),
    columns,
    kinds,
    names: columns.map(([name]) => name),
  };
}

/** Coerce one raw value (API JSON, DXLink number, or a pre-typed value) to `kind`. */
export function coerce(value: unknown, kind: Kind): unknown {
  switch (kind) {
    case "str":
    case "dict":
      return toStr(value);
    case "bool":
      return toBool(value);
    case "i32":
      return toInt(value);
    case "i64":
      return toBigInt(value);
    case "f64":
      return toFloat(value);
    case "money":
      return parseDecimal(value, MONEY_SCALE);
    case "date":
      return toDate(value);
    case "ts":
      return toTimestampMicros(value);
    case "strs":
      return Array.isArray(value)
        ? value.map((v) => toStr(v))
        : value === null || value === undefined
          ? null
          : [toStr(value)];
  }
}

/**
 * Build columns for `spec` from records keyed by column name, coercing each
 * value to its column's kind. `overrides` supplies whole columns (already in
 * row order) for injected or renamed columns; they are coerced the same way.
 */
export function rowsFromRecords(
  records: readonly (ApiRecord | null | undefined)[],
  spec: TableSpec,
  overrides: Record<string, readonly unknown[]> = {},
): Record<string, unknown[]> {
  const rows: Record<string, unknown[]> = {};
  for (const [name, kind] of spec.columns) {
    const source = overrides[name];
    rows[name] = source
      ? source.map((v) => coerce(v, kind))
      : records.map((record) => (record ? coerce(record[name], kind) : null));
  }
  return rows;
}

/** One Arrow batch for `spec` from records (see {@link rowsFromRecords}). */
export function batchFromRecords(
  records: readonly (ApiRecord | null | undefined)[],
  spec: TableSpec,
  outputSchema: VgiSchema,
  overrides: Record<string, readonly unknown[]> = {},
): VgiBatch {
  return batchFromColumns(rowsFromRecords(records, spec, overrides), outputSchema);
}

/** A Markdown table of a function's result columns (for `vgi.doc_md`). */
export function columnsMd(spec: TableSpec): string {
  const lines = ["| Column | Type | Description |", "| --- | --- | --- |"];
  for (const [name, kind, comment] of spec.columns) lines.push(`| \`${name}\` | ${SQL_TYPES[kind]} | ${comment} |`);
  return lines.join("\n");
}

/** The `vgi.result_columns_schema` JSON: `[{name, type, description}]`. */
export function columnsSchemaJson(spec: TableSpec): string {
  return JSON.stringify(
    spec.columns.map(([name, kind, comment]) => ({ name, type: SQL_TYPES[kind], description: comment })),
  );
}

// ---------------------------------------------------------------------------
// Account domain
// ---------------------------------------------------------------------------

const ACCOUNT_NUMBER: ColumnSpec = ["account_number", "str", "Tastytrade account number.", false];

export const ACCOUNTS = table([
  ACCOUNT_NUMBER,
  ["nickname", "str", "User-assigned account nickname; null if unset."],
  ["account_type_name", "dict", "Account type (e.g. Individual, Roth IRA, Margin)."],
  ["margin_or_cash", "dict", "Whether the account is a Margin or Cash account."],
  ["is_closed", "bool", "True if the account is closed."],
  ["day_trader_status", "bool", "True if flagged as a pattern day trader."],
  ["is_futures_approved", "bool", "True if approved to trade futures."],
  ["suitable_options_level", "str", "Approved options trading level; null if none."],
  ["opened_at", "date", "Date the account was opened; null if unknown."],
  ["created_at", "ts", "Timestamp the account record was created (UTC)."],
]);

export const BALANCES = table([
  ACCOUNT_NUMBER,
  ["net_liquidating_value", "money", "Total net liquidating value of the account."],
  ["cash_balance", "money", "Settled cash balance."],
  ["equity_buying_power", "money", "Buying power available for equities."],
  ["derivative_buying_power", "money", "Buying power available for derivatives."],
  ["day_trading_buying_power", "money", "Buying power available for day trading."],
  ["used_derivative_buying_power", "money", "Derivative buying power currently in use."],
  ["maintenance_requirement", "money", "Total maintenance margin requirement."],
  ["maintenance_excess", "money", "Maintenance margin excess (cushion)."],
  ["cash_available_to_withdraw", "money", "Cash currently available to withdraw."],
  ["long_equity_value", "money", "Market value of long equity positions."],
  ["short_equity_value", "money", "Market value of short equity positions."],
  ["long_derivative_value", "money", "Market value of long derivative positions."],
  ["short_derivative_value", "money", "Market value of short derivative positions."],
  ["long_futures_value", "money", "Market value of long futures positions."],
  ["short_futures_value", "money", "Market value of short futures positions."],
  ["margin_equity", "money", "Margin equity."],
  ["pending_cash", "money", "Pending (unsettled) cash."],
  ["snapshot_date", "date", "Date of this balance snapshot; null if live."],
  ["updated_at", "ts", "Timestamp the balance was last updated (UTC)."],
]);

export const POSITIONS = table([
  ACCOUNT_NUMBER,
  ["symbol", "str", "Instrument symbol of the position.", false],
  ["instrument_type", "dict", "Instrument type (Equity, Equity Option, Future, etc.)."],
  ["underlying_symbol", "str", "Underlying symbol; null for non-derivatives."],
  ["quantity", "f64", "Position quantity."],
  ["quantity_direction", "dict", "Direction of the quantity (Long, Short, Zero)."],
  ["average_open_price", "money", "Average price at which the position was opened."],
  ["close_price", "money", "Reference close price used for valuation."],
  ["mark", "money", "Current mark value of the position; null if unavailable."],
  ["mark_price", "money", "Current mark price per unit; null if unavailable."],
  ["multiplier", "f64", "Contract multiplier."],
  ["cost_effect", "dict", "Cost effect (Credit/Debit) of the position."],
  ["realized_day_gain", "money", "Realized gain/loss for the current day."],
  ["realized_today", "money", "Realized gain/loss booked today."],
  ["expires_at", "ts", "Expiration timestamp for derivatives (UTC); null otherwise."],
  ["updated_at", "ts", "Timestamp the position was last updated (UTC)."],
]);

export const TRANSACTIONS = table([
  ["id", "i64", "Unique transaction id.", false],
  ACCOUNT_NUMBER,
  ["transaction_type", "dict", "High-level transaction type (Trade, Money Movement, etc.)."],
  ["transaction_sub_type", "dict", "Transaction sub-type; null if none."],
  ["description", "str", "Human-readable description of the transaction."],
  ["action", "dict", "Order action (Buy to Open, Sell to Close, etc.); null if n/a."],
  ["symbol", "str", "Instrument symbol; null if not instrument-specific."],
  ["instrument_type", "dict", "Instrument type; null if not instrument-specific."],
  ["underlying_symbol", "str", "Underlying symbol; null if n/a."],
  ["quantity", "f64", "Quantity transacted; null if n/a."],
  ["price", "money", "Per-unit price; null if n/a."],
  ["value", "money", "Gross value of the transaction."],
  ["net_value", "money", "Net value after fees and commission."],
  ["commission", "money", "Commission charged; null if none."],
  ["regulatory_fees", "money", "Regulatory fees; null if none."],
  ["clearing_fees", "money", "Clearing fees; null if none."],
  ["order_id", "i64", "Associated order id; null if n/a."],
  ["executed_at", "ts", "Timestamp the transaction executed (UTC); null if n/a."],
  ["transaction_date", "date", "Calendar date of the transaction."],
]);

export const NLV_HISTORY = table([
  ACCOUNT_NUMBER,
  ["time", "ts", "Timestamp of this OHLC bucket (UTC).", false],
  ["open", "money", "Net liquidating value at the open of the bucket."],
  ["high", "money", "Highest net liquidating value during the bucket."],
  ["low", "money", "Lowest net liquidating value during the bucket."],
  ["close", "money", "Net liquidating value at the close of the bucket."],
  ["total_open", "money", "Total value (incl. pending cash) at open."],
  ["total_high", "money", "Total value high during the bucket."],
  ["total_low", "money", "Total value low during the bucket."],
  ["total_close", "money", "Total value at close."],
]);

export const TRADING_STATUS = table([
  ACCOUNT_NUMBER,
  ["options_level", "dict", "Approved options trading level."],
  ["is_closed", "bool", "True if the account is closed."],
  ["is_frozen", "bool", "True if the account is frozen."],
  ["is_closing_only", "bool", "True if the account is restricted to closing trades."],
  ["is_in_margin_call", "bool", "True if the account is in a margin call."],
  ["is_pattern_day_trader", "bool", "True if flagged as a pattern day trader."],
  ["day_trade_count", "i32", "Rolling day-trade count; null if n/a."],
  ["is_futures_enabled", "bool", "True if futures trading is enabled."],
  ["is_cryptocurrency_enabled", "bool", "True if cryptocurrency trading is enabled."],
  ["is_portfolio_margin_enabled", "bool", "True if portfolio margin is enabled; null if n/a."],
  ["short_calls_enabled", "bool", "True if short calls are enabled."],
  ["updated_at", "ts", "Timestamp the trading status was last updated (UTC)."],
]);

export const MARGIN_REQUIREMENTS = table([
  ACCOUNT_NUMBER,
  ["description", "str", "Margin calculation description."],
  ["margin_calculation_type", "dict", "Margin calculation type."],
  ["option_level", "dict", "Option trading level."],
  ["margin_requirement", "money", "Total margin requirement."],
  ["maintenance_requirement", "money", "Maintenance margin requirement."],
  ["margin_equity", "money", "Margin equity."],
  ["option_buying_power", "money", "Option buying power."],
  ["reg_t_margin_requirement", "money", "Reg-T margin requirement."],
  ["reg_t_option_buying_power", "money", "Reg-T option buying power."],
  ["maintenance_excess", "money", "Maintenance excess (cushion)."],
  ["initial_requirement", "money", "Initial margin requirement; null if n/a."],
]);

export const BALANCE_SNAPSHOTS = table([
  ACCOUNT_NUMBER,
  ["snapshot_date", "date", "Date of the balance snapshot.", false],
  ["time_of_day", "dict", "Snapshot time of day (BOD or EOD)."],
  ["net_liquidating_value", "money", "Net liquidating value at the snapshot."],
  ["cash_balance", "money", "Cash balance at the snapshot."],
  ["equity_buying_power", "money", "Equity buying power at the snapshot."],
  ["derivative_buying_power", "money", "Derivative buying power at the snapshot."],
  ["maintenance_requirement", "money", "Maintenance requirement at the snapshot."],
  ["long_equity_value", "money", "Long equity value at the snapshot."],
  ["short_equity_value", "money", "Short equity value at the snapshot."],
]);

export const TOTAL_FEES = table([
  ACCOUNT_NUMBER,
  ["day", "date", "The date the fees are for.", false],
  ["total_fees", "money", "Total fees for the day."],
]);

// ---------------------------------------------------------------------------
// Instrument domain
// ---------------------------------------------------------------------------

const STREAMER_SYMBOL: ColumnSpec = ["streamer_symbol", "str", "DXLink streamer symbol for live market data."];

export const EQUITIES = table([
  ["symbol", "str", "Equity symbol.", false],
  ["instrument_type", "dict", "Instrument type (Equity)."],
  ["description", "str", "Human-readable description of the equity."],
  ["is_index", "bool", "True if the symbol represents an index."],
  ["is_etf", "bool", "True if the symbol is an ETF."],
  ["listed_market", "dict", "Primary listing market; null if unknown."],
  ["lendability", "dict", "Share lendability classification; null if unknown."],
  ["borrow_rate", "f64", "Borrow rate for short selling; null if n/a."],
  ["active", "bool", "True if the instrument is active."],
  ["is_illiquid", "bool", "True if flagged as illiquid."],
  ["cusip", "str", "CUSIP identifier; null if unavailable."],
  STREAMER_SYMBOL,
]);

export const OPTIONS = table([
  ["symbol", "str", "OCC option symbol.", false],
  ["instrument_type", "dict", "Instrument type (Equity Option)."],
  ["underlying_symbol", "str", "Underlying equity symbol."],
  ["root_symbol", "str", "Option root symbol."],
  ["option_type", "dict", "Option type (C for call, P for put)."],
  ["strike_price", "money", "Strike price of the option."],
  ["expiration_date", "date", "Expiration date of the option."],
  ["days_to_expiration", "i32", "Calendar days until expiration."],
  ["exercise_style", "dict", "Exercise style (American/European)."],
  ["shares_per_contract", "i32", "Shares deliverable per contract."],
  ["option_chain_type", "dict", "Option chain type (Standard, etc.)."],
  ["expiration_type", "dict", "Expiration type (Regular, Weekly, etc.)."],
  ["settlement_type", "dict", "Settlement type; null if unknown."],
  ["active", "bool", "True if the option is active."],
  STREAMER_SYMBOL,
]);

export const FUTURES = table([
  ["symbol", "str", "Future contract symbol.", false],
  ["instrument_type", "dict", "Instrument type (Future)."],
  ["product_code", "dict", "Future product code (e.g. ES, CL)."],
  ["expiration_date", "date", "Expiration date of the contract."],
  ["last_trade_date", "date", "Last trade date of the contract."],
  ["active_month", "bool", "True if this is the active contract month."],
  ["next_active_month", "bool", "True if this is the next active month."],
  ["notional_multiplier", "f64", "Notional multiplier for the contract."],
  ["tick_size", "f64", "Minimum tick size."],
  ["display_factor", "f64", "Display factor for price formatting."],
  ["contract_size", "f64", "Contract size; null if unknown."],
  ["exchange", "dict", "Listing exchange; null if unknown."],
  ["product_group", "dict", "Product group; null if unknown."],
  ["is_tradeable", "bool", "True if currently tradeable."],
  ["stops_trading_at", "ts", "Timestamp trading stops (UTC); null if unknown."],
  ["expires_at", "ts", "Expiration timestamp (UTC); null if unknown."],
  STREAMER_SYMBOL,
]);

export const CRYPTOCURRENCIES = table([
  ["symbol", "str", "Cryptocurrency symbol (e.g. BTC/USD).", false],
  ["instrument_type", "dict", "Instrument type (Cryptocurrency)."],
  ["description", "str", "Description of the cryptocurrency."],
  ["short_description", "str", "Short description; null if none."],
  ["active", "bool", "True if the instrument is active."],
  ["is_closing_only", "bool", "True if only closing trades are allowed."],
  ["tick_size", "f64", "Minimum tick size."],
  STREAMER_SYMBOL,
]);

export const FUTURE_PRODUCTS = table([
  ["root_symbol", "str", "Future product root symbol (e.g. /ES).", false],
  ["code", "str", "Product code (e.g. ES)."],
  ["description", "str", "Description of the future product."],
  ["exchange", "dict", "Listing exchange (CME, CFE, etc.)."],
  ["product_type", "dict", "Product type."],
  ["market_sector", "dict", "Market sector."],
  ["notional_multiplier", "f64", "Notional multiplier per contract."],
  ["tick_size", "f64", "Minimum tick size."],
  ["display_factor", "f64", "Display factor for price formatting."],
  ["streamer_exchange_code", "str", "DXLink streamer exchange code."],
  ["cash_settled", "bool", "True if the product is cash-settled."],
  ["small_notional", "bool", "True if a small-notional (Smalls) product."],
  ["first_notice", "bool", "True if the product has a first-notice date."],
  ["product_subtype", "str", "Product subtype; null if none."],
  ["clearing_code", "str", "Clearing code; null if unknown."],
]);

export const SYMBOL_SEARCH = table([
  ["symbol", "str", "Matched instrument symbol.", false],
  ["description", "str", "Description of the matched instrument."],
]);

export const WARRANTS = table([
  ["symbol", "str", "Warrant symbol.", false],
  ["instrument_type", "dict", "Instrument type (Warrant)."],
  ["description", "str", "Description of the warrant."],
  ["listed_market", "dict", "Primary listing market."],
  ["is_closing_only", "bool", "True if only closing trades are allowed."],
  ["active", "bool", "True if the instrument is active."],
  ["cusip", "str", "CUSIP identifier; null if unavailable."],
]);

export const MARKET_DATA = table([
  ["symbol", "str", "Instrument symbol.", false],
  ["updated_at", "ts", "Timestamp the snapshot was last updated (UTC)."],
  ["bid", "money", "Best bid price; null if unavailable."],
  ["ask", "money", "Best ask price; null if unavailable."],
  ["mark", "money", "Mark price (mid of bid/ask); null if unavailable."],
  ["last", "money", "Last trade price; null if unavailable."],
  ["mid", "money", "Midpoint price; null if unavailable."],
  ["bid_size", "f64", "Size at the bid."],
  ["ask_size", "f64", "Size at the ask."],
  ["day_open", "money", "Day open price; null if unavailable."],
  ["day_high", "money", "Day high price; null if unavailable."],
  ["day_low", "money", "Day low price; null if unavailable."],
  ["day_close", "money", "Day close price; null if unavailable."],
  ["prev_close", "money", "Previous close price; null if unavailable."],
  ["volume", "f64", "Day volume; null if unavailable."],
  ["open_interest", "f64", "Open interest (options/futures); null if n/a."],
  ["year_high_price", "money", "52-week high; null if unavailable."],
  ["year_low_price", "money", "52-week low; null if unavailable."],
]);

export const TIME_AND_SALES = table([
  ["symbol", "str", "Streamer symbol the trade is for.", false],
  ["time", "ts", "Timestamp of the trade print (UTC).", false],
  ["price", "money", "Trade price."],
  ["size", "i64", "Trade size."],
  ["bid_price", "money", "Prevailing bid at the time of the trade; null if n/a."],
  ["ask_price", "money", "Prevailing ask at the time of the trade; null if n/a."],
  ["exchange_code", "str", "Exchange code where the trade printed."],
  ["aggressor_side", "dict", "Aggressor side (Buy/Sell/Undefined)."],
  ["extended_trading_hours", "bool", "True if the trade occurred in extended hours."],
]);

export const OPTION_CHAIN = table([
  ["underlying_symbol", "str", "Underlying symbol of the chain.", false],
  ["expiration_date", "date", "Expiration date of the option.", false],
  ["strike_price", "money", "Strike price of the option."],
  ["option_type", "dict", "Option type (C for call, P for put)."],
  ["symbol", "str", "OCC option symbol.", false],
  ["root_symbol", "str", "Option root symbol."],
  ["days_to_expiration", "i32", "Calendar days until expiration."],
  ["shares_per_contract", "i32", "Shares deliverable per contract."],
  ["settlement_type", "dict", "Settlement type; null if unknown."],
  ["expiration_type", "dict", "Expiration type (Regular, Weekly, etc.)."],
  ["exercise_style", "dict", "Exercise style (American/European)."],
  ["active", "bool", "True if the option is active."],
  STREAMER_SYMBOL,
]);

export const FUTURE_OPTION_CHAIN = table([
  ["underlying_symbol", "str", "Underlying future symbol.", false],
  ["symbol", "str", "Future-option symbol.", false],
  ["root_symbol", "str", "Future-option root symbol."],
  ["option_root_symbol", "str", "Option root symbol."],
  ["expiration_date", "date", "Expiration date of the option.", false],
  ["strike_price", "money", "Strike price of the option."],
  ["option_type", "dict", "Option type (C for call, P for put)."],
  ["exchange", "dict", "Listing exchange."],
  STREAMER_SYMBOL,
  ["days_to_expiration", "i32", "Calendar days until expiration."],
  ["exercise_style", "dict", "Exercise style (American/European)."],
  ["is_vanilla", "bool", "True if a vanilla option."],
  ["active", "bool", "True if the option is active."],
  ["expires_at", "ts", "Expiration timestamp (UTC); null if unknown."],
]);

export const NESTED_OPTION_CHAIN = table([
  ["underlying_symbol", "str", "Underlying symbol of the chain.", false],
  ["root_symbol", "str", "Option root symbol."],
  ["expiration_date", "date", "Expiration date.", false],
  ["expiration_type", "dict", "Expiration type (Regular, Weekly, etc.)."],
  ["days_to_expiration", "i32", "Calendar days until expiration."],
  ["strike_price", "money", "Strike price.", false],
  ["call", "str", "Call OCC symbol at this strike."],
  ["put", "str", "Put OCC symbol at this strike."],
  ["call_streamer_symbol", "str", "DXLink streamer symbol for the call."],
  ["put_streamer_symbol", "str", "DXLink streamer symbol for the put."],
]);

// ---------------------------------------------------------------------------
// Market metrics
// ---------------------------------------------------------------------------

export const MARKET_METRICS = table([
  ["symbol", "str", "Underlying symbol.", false],
  ["implied_volatility_index", "f64", "Current implied volatility index value."],
  ["implied_volatility_index_rank", "f64", "IV index rank (0-1) over the trailing year."],
  ["implied_volatility_percentile", "f64", "IV percentile (0-1) over the trailing year."],
  ["implied_volatility_30_day", "f64", "30-day implied volatility."],
  ["historical_volatility_30_day", "f64", "30-day historical volatility."],
  ["historical_volatility_60_day", "f64", "60-day historical volatility."],
  ["historical_volatility_90_day", "f64", "90-day historical volatility."],
  ["iv_hv_30_day_difference", "f64", "IV minus HV over 30 days."],
  ["beta", "f64", "Beta versus the broad market; null if unknown."],
  ["corr_spy_3month", "f64", "3-month correlation with SPY; null if unknown."],
  ["market_cap", "money", "Market capitalization; null if unknown."],
  ["price_earnings_ratio", "f64", "Price/earnings ratio; null if unknown."],
  ["earnings_per_share", "money", "Earnings per share; null if unknown."],
  ["dividend_rate_per_share", "money", "Dividend rate per share; null if none."],
  ["dividend_yield", "f64", "Dividend yield; null if none."],
  ["liquidity_rating", "i32", "Liquidity rating bucket; null if unknown."],
  ["liquidity_rank", "f64", "Liquidity rank; null if unknown."],
  ["liquidity_value", "f64", "Liquidity value; null if unknown."],
  ["lendability", "dict", "Share lendability classification; null if unknown."],
  ["borrow_rate", "f64", "Borrow rate for short selling; null if n/a."],
  ["updated_at", "ts", "Timestamp the metrics were last updated (UTC)."],
]);

// ---------------------------------------------------------------------------
// Watchlists and market calendar
// ---------------------------------------------------------------------------

export const WATCHLISTS = table([
  ["watchlist", "str", "Watchlist name.", false],
  ["group_name", "str", "Watchlist group name."],
  ["symbol", "str", "Symbol in the watchlist.", false],
  ["instrument_type", "dict", "Instrument type of the entry; null if unspecified."],
]);

export const MARKET_CALENDAR = table([
  ["date", "date", "Calendar date.", false],
  ["day_type", "dict", "Either 'holiday' (market closed) or 'half_day' (early close).", false],
]);

export const MARKET_SESSIONS = table([
  ["instrument_collection", "dict", "Instrument collection / exchange (Equity, CME, CFE).", false],
  ["status", "dict", "Current market status (Open, Closed, Pre-market, Extended)."],
  ["open_at", "ts", "Regular session open (UTC); null if not in session."],
  ["close_at", "ts", "Regular session close (UTC); null if not in session."],
  ["close_at_ext", "ts", "Extended session close (UTC); null if n/a."],
  ["next_session_date", "date", "Date of the next session; null if unknown."],
  ["next_open_at", "ts", "Next session open (UTC); null if unknown."],
  ["next_close_at", "ts", "Next session close (UTC); null if unknown."],
]);

// ---------------------------------------------------------------------------
// Streaming (DXLink) snapshots
// ---------------------------------------------------------------------------

export const QUOTES = table([
  ["symbol", "str", "Streamer symbol the quote is for.", false],
  ["bid_price", "money", "Best bid price; null if no quote received."],
  ["ask_price", "money", "Best ask price; null if no quote received."],
  ["bid_size", "f64", "Size available at the bid."],
  ["ask_size", "f64", "Size available at the ask."],
  ["bid_exchange_code", "str", "Exchange code for the bid; null if unknown."],
  ["ask_exchange_code", "str", "Exchange code for the ask; null if unknown."],
  ["event_time", "i64", "DXLink event time (epoch ms); 0 if unknown."],
  ["sequence", "i64", "DXLink sequence number."],
]);

export const GREEKS = table([
  ["symbol", "str", "Streamer symbol the greeks are for.", false],
  ["price", "money", "Theoretical option price."],
  ["volatility", "f64", "Implied volatility used for the greeks."],
  ["delta", "f64", "Option delta."],
  ["gamma", "f64", "Option gamma."],
  ["theta", "f64", "Option theta."],
  ["vega", "f64", "Option vega."],
  ["rho", "f64", "Option rho."],
  ["event_time", "i64", "DXLink event time (epoch ms); 0 if unknown."],
  ["sequence", "i64", "DXLink sequence number."],
]);

export const CANDLES = table([
  ["symbol", "str", "Symbol the candle is for.", false],
  ["time", "ts", "Start timestamp of the candle bucket (UTC).", false],
  ["open", "money", "Open price of the candle; null if no trades."],
  ["high", "money", "High price of the candle; null if no trades."],
  ["low", "money", "Low price of the candle; null if no trades."],
  ["close", "money", "Close price of the candle; null if no trades."],
  ["volume", "f64", "Total volume traded during the candle; null if no trades."],
  ["vwap", "money", "Volume-weighted average price during the candle; null if n/a."],
  ["count", "i64", "Number of trades/events aggregated into the candle."],
]);

// ---------------------------------------------------------------------------
// Orders and customer
// ---------------------------------------------------------------------------

export const ORDERS = table([
  ["id", "i64", "Order id.", false],
  ACCOUNT_NUMBER,
  ["underlying_symbol", "str", "Underlying symbol of the order."],
  ["underlying_instrument_type", "dict", "Instrument type of the underlying (Equity, Future, …)."],
  ["order_type", "dict", "Order type (Limit, Market, Stop, Stop Limit, Notional Market)."],
  ["time_in_force", "dict", "Time in force (Day, GTC, GTD, Ext, …)."],
  ["status", "dict", "Order status (Received, Live, Filled, Cancelled, Rejected, Expired, …)."],
  ["size", "f64", "Order size (quantity of the order as a whole)."],
  ["price", "money", "Limit price, signed: negative for a debit; null for market orders."],
  ["value", "money", "Notional value for notional orders, signed; null otherwise."],
  ["stop_trigger", "money", "Stop trigger price; null if none."],
  ["gtc_date", "date", "Good-till date for GTD orders; null otherwise."],
  ["leg_count", "i32", "Number of legs."],
  ["legs", "str", "Human-readable leg summary, e.g. 'Buy to Open 1 SPY'."],
  ["cancellable", "bool", "True if the order can still be cancelled."],
  ["editable", "bool", "True if the order can still be edited."],
  ["edited", "bool", "True if the order was edited (replaced)."],
  ["received_at", "ts", "When tastytrade received the order (UTC)."],
  ["updated_at", "ts", "When the order last changed (UTC)."],
  ["terminal_at", "ts", "When the order reached a terminal status (UTC); null while working."],
  ["cancelled_at", "ts", "When the order was cancelled (UTC); null if not cancelled."],
  ["reject_reason", "str", "Rejection reason; null unless rejected."],
  ["complex_order_id", "str", "Parent complex (OCO/OTOCO) order id; null if standalone."],
  ["replaces_order_id", "i64", "Id of the order this one replaced; null if none."],
  ["replacing_order_id", "i64", "Id of the order that replaced this one; null if none."],
  ["source", "str", "Client that placed the order."],
]);

export const ORDER_LEGS = table([
  ["order_id", "i64", "Order id the leg belongs to.", false],
  ACCOUNT_NUMBER,
  ["leg_index", "i32", "Position of the leg within its order (0-based).", false],
  ["symbol", "str", "Instrument symbol of the leg."],
  ["instrument_type", "dict", "Instrument type of the leg."],
  ["action", "dict", "Leg action (Buy to Open, Sell to Close, Buy, Sell, …)."],
  ["quantity", "f64", "Ordered quantity."],
  ["remaining_quantity", "f64", "Quantity not yet filled."],
  ["fill_count", "i32", "Number of fills."],
  ["filled_quantity", "f64", "Total filled quantity."],
  ["average_fill_price", "money", "Quantity-weighted average fill price; null if unfilled."],
  ["first_filled_at", "ts", "Time of the first fill (UTC); null if unfilled."],
  ["last_filled_at", "ts", "Time of the last fill (UTC); null if unfilled."],
  ["order_status", "dict", "Status of the parent order."],
  ["underlying_symbol", "str", "Underlying symbol of the parent order."],
]);

export const COMPLEX_ORDERS = table([
  ["id", "i64", "Complex order id.", false],
  ACCOUNT_NUMBER,
  ["type", "dict", "Complex order type (OCO, OTOCO, OTO, …)."],
  ["order_count", "i32", "Number of child orders."],
  ["order_ids", "strs", "Ids of the child orders."],
  ["trigger_order_id", "i64", "Id of the triggering order (OTO/OTOCO); null if none."],
  ["statuses", "strs", "Statuses of the child orders, in order."],
  ["terminal_at", "ts", "When the complex order reached a terminal state (UTC); null while working."],
  ["ratio_price_threshold", "money", "Ratio price threshold; null if unused."],
]);

export const CUSTOMER = table([
  ["first_name", "str", "Customer first name."],
  ["last_name", "str", "Customer last name."],
  ["email", "str", "Customer email address."],
  ["regulatory_domain", "str", "Regulatory domain of the customer (e.g. USA)."],
  ["usa_citizenship_type", "str", "US citizenship type."],
  ["is_professional", "bool", "True if classified as a professional market-data subscriber."],
  ["has_delayed_quotes", "bool", "True if the customer receives delayed quotes."],
  ["agreed_to_margining", "bool", "True if the customer agreed to margin terms."],
  ["has_pending_or_approved_application", "bool", "True if an account application is pending or approved."],
  ["permitted_account_types", "strs", "Account types the customer may open."],
]);

// ---------------------------------------------------------------------------
// Additional instrument data
// ---------------------------------------------------------------------------

export const FUTURE_OPTIONS = table([
  ["symbol", "str", "Future-option symbol.", false],
  ["underlying_symbol", "str", "Underlying future symbol."],
  ["product_code", "dict", "Future-option product code."],
  ["root_symbol", "str", "Future root symbol (e.g. /ES)."],
  ["option_root_symbol", "str", "Option root symbol."],
  ["option_type", "dict", "Option type (C for call, P for put)."],
  ["strike_price", "money", "Strike price."],
  ["expiration_date", "date", "Expiration date."],
  ["days_to_expiration", "i32", "Calendar days until expiration."],
  ["exercise_style", "dict", "Exercise style (American/European)."],
  ["settlement_type", "dict", "Settlement type."],
  ["exchange", "dict", "Listing exchange."],
  ["multiplier", "f64", "Contract multiplier."],
  ["notional_value", "f64", "Notional value per contract."],
  ["display_factor", "f64", "Display factor for price formatting."],
  ["strike_factor", "f64", "Strike factor."],
  ["maturity_date", "date", "Maturity date of the underlying."],
  ["is_vanilla", "bool", "True if a vanilla option."],
  ["active", "bool", "True if the option is active."],
  ["stops_trading_at", "ts", "When trading stops (UTC)."],
  ["expires_at", "ts", "Expiration timestamp (UTC)."],
  STREAMER_SYMBOL,
]);

export const FUTURE_OPTION_PRODUCTS = table([
  ["root_symbol", "str", "Option product root symbol.", false],
  ["code", "str", "Option product code."],
  ["exchange", "dict", "Listing exchange."],
  ["product_type", "dict", "Product type."],
  ["market_sector", "dict", "Market sector."],
  ["expiration_type", "dict", "Expiration type."],
  ["cash_settled", "bool", "True if cash-settled."],
  ["is_rollover", "bool", "True if a rollover product."],
  ["settlement_delay_days", "i32", "Days between expiration and settlement."],
  ["display_factor", "f64", "Display factor for price formatting."],
  ["clearing_code", "str", "Clearing code."],
  ["clearing_price_multiplier", "f64", "Clearing price multiplier."],
  ["future_root_symbol", "str", "Root symbol of the underlying future product (e.g. /ES)."],
  ["future_description", "str", "Description of the underlying future product."],
]);

export const NESTED_FUTURE_OPTION_CHAIN = table([
  ["underlying_symbol", "str", "Underlying future contract symbol.", false],
  ["root_symbol", "str", "Future root symbol (e.g. /ES)."],
  ["option_root_symbol", "str", "Option root symbol (e.g. EW3)."],
  ["expiration_date", "date", "Expiration date.", false],
  ["expiration_type", "dict", "Expiration type (Regular, Weekly, …)."],
  ["settlement_type", "dict", "Settlement type."],
  ["days_to_expiration", "i32", "Calendar days until expiration."],
  ["expires_at", "ts", "Expiration timestamp (UTC)."],
  ["strike_price", "money", "Strike price.", false],
  ["call", "str", "Call symbol at this strike."],
  ["put", "str", "Put symbol at this strike."],
  ["call_streamer_symbol", "str", "DXLink streamer symbol for the call."],
  ["put_streamer_symbol", "str", "DXLink streamer symbol for the put."],
]);

export const CURRENCY_PAIRS = table([
  ["symbol", "str", "Currency pair symbol.", false],
  ["description", "str", "Description of the pair."],
  ["instrument_type", "dict", "Instrument type (Currency Pair)."],
  STREAMER_SYMBOL,
]);

export const QUANTITY_PRECISIONS = table([
  ["instrument_type", "dict", "Instrument type the precision applies to.", false],
  ["symbol", "str", "Symbol the precision applies to; null for the instrument type's default."],
  ["value", "i32", "Decimal places allowed in an order quantity."],
  ["minimum_increment_precision", "i32", "Decimal places of the minimum quantity increment."],
]);

// ---------------------------------------------------------------------------
// Corporate events, earnings, volatility term structure, rates
// ---------------------------------------------------------------------------

export const DIVIDENDS = table([
  ["symbol", "str", "Symbol the dividend was paid on.", false],
  ["occurred_date", "date", "Date of the dividend event.", false],
  ["amount", "money", "Dividend amount per share."],
]);

export const EARNINGS = table([
  ["symbol", "str", "Symbol the earnings are for.", false],
  ["occurred_date", "date", "Date of the earnings report.", false],
  ["eps", "money", "Reported earnings per share."],
  ["normalized_eps", "money", "Normalized earnings per share; null if unavailable."],
]);

export const EARNINGS_REPORT = table([
  ["symbol", "str", "Symbol the report is for.", false],
  ["expected_report_date", "date", "Expected (or actual) date of the next earnings report."],
  ["time_of_day", "dict", "When the report is released (BTO before open, AMC after close)."],
  ["estimated", "bool", "True if the report date is an estimate."],
  ["visible", "bool", "True if the report is published as visible."],
  ["late_flag", "i32", "Late-report flag."],
  ["quarter_end_date", "date", "Fiscal quarter end the report covers."],
  ["actual_eps", "money", "Actual EPS of the most recent report; null before it is released."],
  ["consensus_estimate", "money", "Consensus EPS estimate."],
  ["updated_at", "ts", "When the report data was last updated (UTC)."],
]);

export const OPTION_EXPIRATION_IV = table([
  ["symbol", "str", "Underlying symbol.", false],
  ["expiration_date", "date", "Option expiration date.", false],
  ["option_chain_type", "dict", "Option chain type (Standard, Non-standard)."],
  ["settlement_type", "dict", "Settlement type (AM/PM)."],
  ["implied_volatility", "f64", "Implied volatility of the expiration; null if unavailable."],
]);

export const RISK_FREE_RATE = table([
  ["risk_free_rate", "f64", "Current risk-free interest rate used by tastytrade (annualized)."],
]);

// ---------------------------------------------------------------------------
// Pairs watchlists
// ---------------------------------------------------------------------------

export const PAIRS_WATCHLISTS = table([
  ["watchlist", "str", "Pairs watchlist name.", false],
  ["left_action", "dict", "Action on the left leg (Buy/Sell)."],
  ["left_symbol", "str", "Left-leg symbol."],
  ["left_quantity", "i32", "Left-leg quantity."],
  ["right_action", "dict", "Action on the right leg (Buy/Sell)."],
  ["right_symbol", "str", "Right-leg symbol."],
  ["right_quantity", "i32", "Right-leg quantity."],
]);

// ---------------------------------------------------------------------------
// More DXLink snapshots
// ---------------------------------------------------------------------------

export const SUMMARIES = table([
  ["symbol", "str", "Streamer symbol.", false],
  ["day_open_price", "money", "Day open price; null if not yet traded."],
  ["day_high_price", "money", "Day high price."],
  ["day_low_price", "money", "Day low price."],
  ["day_close_price", "money", "Day close price (or last, intraday)."],
  ["day_close_price_type", "dict", "Day close price type (Regular, Indicative, Preliminary, Final)."],
  ["prev_day_close_price", "money", "Previous day's close price."],
  ["prev_day_close_price_type", "dict", "Previous day's close price type."],
  ["prev_day_volume", "f64", "Previous day's volume."],
  ["open_interest", "i64", "Open interest (options/futures); 0 for equities."],
  ["day_id", "i64", "DXLink day identifier (days since epoch)."],
  ["event_time", "i64", "DXLink event time (epoch ms); 0 if unknown."],
]);

export const PROFILES = table([
  ["symbol", "str", "Streamer symbol.", false],
  ["description", "str", "Instrument description."],
  ["trading_status", "dict", "Trading status (Active, Halted, Undefined)."],
  ["status_reason", "str", "Reason for the trading status; null if none."],
  ["short_sale_restriction", "dict", "Short-sale restriction (Active, Inactive, Undefined)."],
  ["halt_start_time", "i64", "Halt start (epoch ms); 0 if not halted."],
  ["halt_end_time", "i64", "Halt end (epoch ms); 0 if not halted."],
  ["high_52_week_price", "money", "52-week high price."],
  ["low_52_week_price", "money", "52-week low price."],
  ["beta", "f64", "Beta."],
  ["shares", "f64", "Shares outstanding."],
  ["free_float", "f64", "Free-float shares."],
  ["earnings_per_share", "money", "Earnings per share."],
  ["ex_dividend_amount", "money", "Most recent ex-dividend amount."],
  ["ex_dividend_day_id", "i64", "Most recent ex-dividend day (days since epoch)."],
  ["dividend_frequency", "f64", "Dividend payments per year."],
  ["high_limit_price", "money", "Limit-up price; null if none."],
  ["low_limit_price", "money", "Limit-down price; null if none."],
]);

export const UNDERLYING_STATS = table([
  ["symbol", "str", "Underlying streamer symbol.", false],
  ["volatility", "f64", "30-day implied volatility of the underlying."],
  ["front_volatility", "f64", "Front-month implied volatility."],
  ["back_volatility", "f64", "Back-month implied volatility."],
  ["call_volume", "i64", "Day call volume across the underlying's options."],
  ["put_volume", "i64", "Day put volume."],
  ["option_volume", "f64", "Total day option volume."],
  ["put_call_ratio", "f64", "Put/call volume ratio."],
  ["time", "ts", "Event time (UTC)."],
]);

export const THEO_PRICES = table([
  ["symbol", "str", "Option streamer symbol.", false],
  ["price", "money", "Theoretical option price."],
  ["underlying_price", "money", "Underlying price used for the theoretical price."],
  ["delta", "f64", "Delta used by the pricing model."],
  ["gamma", "f64", "Gamma used by the pricing model."],
  ["dividend", "f64", "Implied dividend used by the pricing model."],
  ["interest", "f64", "Implied interest rate used by the pricing model."],
  ["time", "ts", "Event time (UTC)."],
]);

export const TRADES = table([
  ["symbol", "str", "Streamer symbol.", false],
  ["price", "money", "Last trade price."],
  ["change", "money", "Change from the previous close."],
  ["size", "i64", "Last trade size."],
  ["day_volume", "f64", "Day volume."],
  ["day_turnover", "f64", "Day turnover (traded value)."],
  ["exchange_code", "str", "Exchange of the last trade."],
  ["tick_direction", "dict", "Tick direction (Up, Down, Zero up, Zero down, Undefined)."],
  ["extended_trading_hours", "bool", "True if the last trade was in extended hours."],
  ["time", "ts", "Time of the last trade (UTC)."],
]);
