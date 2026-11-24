// Unit tests for the pure logic. The SQL-level tests live in test/sql and run
// through DuckDB against the offline mock (ci/run-integration.sh).

import { describe, expect, test } from "bun:test";
import { cacheIfComplete, fanOut, groupBySymbol, parseInterval, windowStartTime } from "../src/base.ts";
import { parseDecimal, toBool, toDate, todayInNewYork, toFloat, toTimestampMicros } from "../src/coerce.ts";
import { type DxEvent, decodeCompact, EVENT_FIELDS, validateEvent } from "../src/dxlink.ts";
import { optionStreamerSymbol, parseChainItems } from "../src/reads.ts";
import { applySign, parseJson, snakeRecord } from "../src/records.ts";
import { OPTION_CHAIN, rowsFromRecords } from "../src/schemas.ts";
import {
  accountNumberFromAttach,
  CredentialError,
  credentialIdentity,
  encodeAttachOptions,
  resolveCredentials,
  secretScope,
} from "../src/session.ts";
import {
  CANDLE_SNAPSHOT_LIMIT,
  candleBaseSymbol,
  eventRecord,
  isEmptyCandle,
  settledCandlesCache,
  snapshotTruncatedBefore,
  timestampArgMs,
} from "../src/streaming.ts";

describe("parseDecimal", () => {
  test("scales decimal text to an unscaled bigint", () => {
    expect(parseDecimal("123.45", 2)).toBe(12345n);
    expect(parseDecimal("-0.5", 3)).toBe(-500n);
    expect(parseDecimal("600", 12)).toBe(600_000_000_000_000n);
    expect(parseDecimal(" 1.5e2 ", 0)).toBe(150n);
    expect(parseDecimal("1E-3", 4)).toBe(10n);
    expect(parseDecimal(601.25, 2)).toBe(60125n);
    expect(parseDecimal(7n, 2)).toBe(700n);
  });

  test("rounds half to even when digits are dropped", () => {
    expect(parseDecimal("0.125", 2)).toBe(12n);
    expect(parseDecimal("0.135", 2)).toBe(14n);
    expect(parseDecimal("0.1251", 2)).toBe(13n);
    expect(parseDecimal("-0.125", 2)).toBe(-12n);
    expect(parseDecimal("601.123456789012345", 12)).toBe(601_123_456_789_012n);
  });

  test("absent, blank, non-finite and malformed values are null", () => {
    for (const v of [null, undefined, "", "  ", "NaN", "Infinity", "-Infinity", "abc", "1.2.3", Number.NaN, {}]) {
      expect(parseDecimal(v, 2)).toBeNull();
    }
  });
});

describe("coercion", () => {
  test("floats, bools and dates", () => {
    expect(toFloat("0.306841046")).toBe(0.306841046);
    expect(toFloat("NaN")).toBeNull();
    expect(toBool("false")).toBe(false);
    expect(toBool(true)).toBe(true);
    expect(toBool("maybe")).toBeNull();
    expect(toDate("2019-05-21T19:23:44.000+00:00")?.toISOString()).toBe("2019-05-21T00:00:00.000Z");
    expect(toDate("not a date")).toBeNull();
  });

  test("timestamps in the API's spellings become UTC microseconds", () => {
    const base = BigInt(Date.UTC(2026, 7, 31, 7)) * 1000n;
    expect(toTimestampMicros("2026-08-31 07:00:00+00")).toBe(base);
    expect(toTimestampMicros("2026-08-31T07:00:00Z")).toBe(base);
    expect(toTimestampMicros("2026-08-31T07:00:00")).toBe(base); // naive = UTC
    expect(toTimestampMicros("2026-08-31T03:00:00-04:00")).toBe(base);
    expect(toTimestampMicros("2026-08-31T07:00:00.123456+00:00")).toBe(base + 123456n);
    expect(toTimestampMicros(Date.UTC(2026, 7, 31, 7))).toBe(base); // epoch ms
    expect(toTimestampMicros("garbage")).toBeNull();
  });

  test("today in New York differs from UTC late in the evening", () => {
    expect(todayInNewYork(new Date("2026-11-24T03:00:00Z")).toISOString().slice(0, 10)).toBe("2026-11-23");
  });

  test("rowsFromRecords coerces every column and applies overrides", () => {
    const rows = rowsFromRecords(
      [{ strike_price: "600.5", days_to_expiration: "24", active: "true" }, null],
      OPTION_CHAIN,
      {
        underlying_symbol: ["SPY", "QQQ"],
      },
    );
    expect(rows.strike_price).toEqual([600_500_000_000_000n, null]);
    expect(rows.days_to_expiration).toEqual([24, null]);
    expect(rows.active).toEqual([true, null]);
    expect(rows.underlying_symbol).toEqual(["SPY", "QQQ"]);
  });
});

describe("records", () => {
  test("snake_case keys and debit signs, as the SDK models apply them", () => {
    const r = applySign(
      snakeRecord({
        "net-value": "5.0",
        "net-value-effect": "Debit",
        value: "-3",
        "value-effect": "Debit",
        fee: "0.00",
        "fee-effect": "Debit",
        commission: "1",
        "commission-effect": "Credit",
      }),
      ["net_value", "value", "fee", "commission"],
    );
    expect(r.net_value).toBe("-5.0");
    expect(r.value).toBe("-3");
    expect(r.fee).toBe("0.00");
    expect(r.commission).toBe("1");
  });

  test("parseJson keeps integers beyond 2^53 exact", () => {
    const v = parseJson('{"id": 9007199254740993, "small": 42, "f": 1.5}') as Record<string, unknown>;
    expect(v.id).toBe(9007199254740993n);
    expect(v.small).toBe(42);
    expect(v.f).toBe(1.5);
  });

  test("parseChainItems trims contracts and sorts by expiration, stably", () => {
    const body = JSON.stringify({
      data: {
        items: [
          {
            "expiration-date": "2027-01-15",
            "strike-price": "1",
            "streamer-symbol": "a",
            symbol: "A",
            deliverables: [{ x: 1 }],
          },
          { "expiration-date": "2026-12-18", "strike-price": "2", "streamer-symbol": "b", symbol: "B" },
          { "expiration-date": "2026-12-18", "strike-price": "3", "streamer-symbol": "c", symbol: "C" },
        ],
      },
    });
    const items = parseChainItems(body, ["symbol", "strike_price", "expiration_date"]);
    expect(items.map((i) => i.symbol)).toEqual(["B", "C", "A"]);
    expect(Object.keys(items[0] ?? {}).sort()).toEqual(["expiration_date", "strike_price", "symbol"]);
  });

  test("option streamer-symbol fallback matches the SDK", () => {
    const base = { underlying_symbol: "SPY", expiration_date: "2026-12-18", option_type: "C" };
    expect(optionStreamerSymbol({ ...base, strike_price: "600.0" })).toBe(".SPY261218C600");
    expect(optionStreamerSymbol({ ...base, strike_price: "605.5" })).toBe(".SPY261218C605.5");
    expect(optionStreamerSymbol({ ...base, strike_price: "2.25" })).toBe(".SPY261218C2.25");
  });
});

describe("session", () => {
  const good = { type: "tastytrade", client_secret: "s", refresh_token: "r", is_test: true, scope: "" };

  test("attach options round-trip; other bytes are ignored", () => {
    const blob = encodeAttachOptions({ account_number: " 5WX00001 " });
    expect(accountNumberFromAttach(blob)).toBe("5WX00001");
    expect(encodeAttachOptions({ account_number: "" })).toBeNull();
    expect(accountNumberFromAttach(new Uint8Array(16))).toBeNull();
    expect(accountNumberFromAttach(null)).toBeNull();
  });

  test("the scope comes from the argument, then the ATTACH default", () => {
    const blob = encodeAttachOptions({ account_number: "A1" });
    expect(secretScope({ account_number: "B2" }, blob)).toBe("tastytrade://B2");
    expect(secretScope({ account_number: "" }, blob)).toBe("tastytrade://A1");
    expect(secretScope({}, null)).toBeNull();
  });

  test("scoped lookups never borrow another account's secret", () => {
    const scoped = { ...good, client_secret: "s2", scope: "tastytrade://A2" };
    const secrets = { tt: good, a2: scoped };
    expect(resolveCredentials(secrets, "tastytrade://A2").clientSecret).toBe("s2");
    expect(resolveCredentials(secrets, "tastytrade://A1").clientSecret).toBe("s");
    expect(resolveCredentials(secrets, null).clientSecret).toBe("s");
    // Only a scoped secret, and an account-less or other-account query: nothing usable.
    expect(() => resolveCredentials({ a2: scoped }, null)).toThrow(CredentialError);
    expect(() => resolveCredentials({ a2: scoped }, "tastytrade://A1")).toThrow(/scope 'tastytrade:\/\/A1'/);
    expect(() => resolveCredentials({ x: { ...good, refresh_token: "" } }, null)).toThrow(/CREATE SECRET/);
  });

  test("credential identity is a hash, never the secret", () => {
    const id = credentialIdentity({ clientSecret: "secret-value", refreshToken: "r", isTest: false });
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(id).not.toContain("secret-value");
  });
});

describe("per-row fan-out", () => {
  const inputs = [
    { row: 0, value: "SPY" },
    { row: 1, value: "aapl" },
    { row: 3, value: "ZZZ" },
    { row: 4, value: "SPY" },
  ];
  const grouped = groupBySymbol([
    { symbol: "SPY", n: 1 },
    { symbol: "AAPL", n: 2 },
    { symbol: "spy", n: 3 },
  ]);

  test("results map back to every input row that asked, case-insensitively", () => {
    const { records, parents, values } = fanOut(inputs, grouped);
    expect(records.map((r) => r.n)).toEqual([1, 3, 2, 1, 3]);
    expect(parents).toEqual([0, 0, 1, 4, 4]);
    expect(values).toEqual(["SPY", "SPY", "aapl", "SPY", "SPY"]);
  });

  test("a batch with any unanswered input is never advertised as cacheable", () => {
    expect(cacheIfComplete(inputs, grouped, { ttl: 60 })).toBeNull();
    expect(cacheIfComplete(inputs.slice(0, 2), grouped, { ttl: 60 })).toEqual({ ttl: 60 });
  });
});

describe("intervals", () => {
  test("MONTH_DAY_NANO arrives as four int32 words", () => {
    // 6 months, 3 days, 2 hours.
    const nanos = 2n * 3600n * 1_000_000_000n;
    const words = new Int32Array([6, 3, Number(nanos & 0xffffffffn) | 0, Number(nanos >> 32n)]);
    expect(parseInterval(words)).toEqual({ months: 6, days: 3, nanoseconds: nanos });
  });

  test("months roll over the calendar and clamp the day", () => {
    const now = new Date("2026-05-31T12:00:00Z");
    expect(windowStartTime(new Int32Array([3, 0, 0, 0]), now).toISOString()).toBe("2026-02-28T12:00:00.000Z");
    expect(windowStartTime(new Int32Array([0, 1, 0, 0]), now).toISOString()).toBe("2026-05-30T12:00:00.000Z");
    expect(windowStartTime(null, now).toISOString()).toBe("2025-05-31T12:00:00.000Z");
  });
});

describe("DXLink", () => {
  test("COMPACT payloads decode against the field list", () => {
    const fields = ["eventSymbol", "bidPrice"];
    const decoded = decodeCompact(["Quote", ["SPY", 1, "QQQ", 2], "Quote", ["IWM", 3]], () => fields);
    expect(decoded.map((d) => d.event)).toEqual([
      { eventSymbol: "SPY", bidPrice: 1 },
      { eventSymbol: "QQQ", bidPrice: 2 },
      { eventSymbol: "IWM", bidPrice: 3 },
    ]);
  });

  test("events are validated like the SDK models", () => {
    const quote: Record<string, unknown> = Object.fromEntries(EVENT_FIELDS.Quote.map((f) => [f, 1]));
    quote.eventSymbol = "SPY";
    expect(validateEvent("Quote", { ...quote, bidSize: "NaN" })?.bidSize).toBe(0);
    expect(validateEvent("Quote", { ...quote, bidPrice: "NaN" })).toBeNull();
    const candle = {
      eventSymbol: "SPY{=5m}",
      eventTime: 0,
      eventFlags: 0,
      index: 1,
      time: 5,
      sequence: 0,
      count: 0,
      open: "NaN",
      vwap: "NaN",
    };
    const valid = validateEvent("Candle", candle);
    expect(valid?.open).toBe(0);
    expect(valid?.vwap).toBeNull();
    expect(valid && isEmptyCandle(valid)).toBe(true);
  });

  test("candle helpers", () => {
    expect(candleBaseSymbol("SPY{=5m,tho=true}")).toBe("SPY");
    expect(eventRecord({ eventSymbol: "X", bidExchangeCode: "Q" })).toEqual({
      event_symbol: "X",
      bid_exchange_code: "Q",
    });
    const capped: DxEvent[] = Array.from({ length: CANDLE_SNAPSHOT_LIMIT }, (_, i) => ({
      eventSymbol: "S",
      time: 1000 + i,
    }));
    expect(snapshotTruncatedBefore(capped, 500)).toBe(1000);
    expect(snapshotTruncatedBefore(capped, 1000)).toBeNull();
    expect(snapshotTruncatedBefore(capped.slice(1), 500)).toBeNull();
    const now = Date.UTC(2026, 0, 2);
    expect(settledCandlesCache(null, now)).toBeNull();
    expect(settledCandlesCache(now - 10 * 60_000, now)).toBeNull();
    expect(settledCandlesCache(now - 60 * 60_000, now)).toEqual({ ttl: 86400, perValue: true });
    expect(timestampArgMs(1795132800000000)).toBe(1795132800000);
    expect(timestampArgMs(1795132800000000n)).toBe(1795132800000);
    expect(timestampArgMs(null)).toBeNull();
  });
});

describe("API errors", () => {
  test("both error shapes are formatted with the status code", async () => {
    const { formatApiError } = await import("../src/api.ts");
    expect(formatApiError(400, '{"error_code":"invalid_grant","error_description":"Invalid JWT"}')).toBe(
      "tastytrade API returned HTTP 400: invalid_grant: Invalid JWT",
    );
    expect(formatApiError(401, '{"error":{"code":"unauthorized","message":"Bad token"}}')).toBe(
      "tastytrade API returned HTTP 401: unauthorized: Bad token",
    );
    expect(formatApiError(403, '"Forbidden"')).toBe('tastytrade API returned HTTP 403: "Forbidden"');
  });
});

describe("orders, customer and other flatteners", () => {
  test("orders summarize legs; legs aggregate fills", async () => {
    const { orderRow, legRows, complexOrderRow } = await import("../src/orders.ts");
    const order = {
      id: 1,
      status: "Filled",
      account_number: "A",
      underlying_symbol: "SPY",
      legs: [
        {
          action: "Buy to Open",
          quantity: "3",
          symbol: "SPY",
          "instrument-type": "Equity",
          fills: [
            { quantity: "1", "fill-price": "10", "filled-at": "2026-01-01T00:00:02Z" },
            { quantity: "2", "fill-price": "13", "filled-at": "2026-01-01T00:00:01Z" },
          ],
        },
        { action: "Sell to Open", quantity: "1", symbol: "SPY 1C", fills: null },
      ],
    };
    expect(orderRow(order).legs).toBe("Buy to Open 3 SPY; Sell to Open 1 SPY 1C");
    expect(orderRow(order).leg_count).toBe(2);
    const legs = legRows(order);
    expect(legs[0]).toMatchObject({
      fill_count: 2,
      filled_quantity: "3.000000000000",
      average_fill_price: "12.000000000000",
      leg_index: 0,
    });
    const firstFill = legs[0]?.first_filled_at as Date;
    expect(firstFill.toISOString()).toBe("2026-01-01T00:00:01.000Z");
    expect(legs[1]).toMatchObject({
      fill_count: 0,
      filled_quantity: "0.000000000000",
      average_fill_price: null,
      first_filled_at: null,
    });
    // An average with more than 12 decimals rounds half-even, as Decimal.quantize does.
    const third = legRows({
      legs: [
        {
          fills: [
            { quantity: "3", "fill-price": "1" },
            { quantity: "1", "fill-price": "2" },
          ],
        },
      ],
    });
    expect(third[0]?.average_fill_price).toBe("1.250000000000");
    const odd = legRows({
      legs: [
        {
          fills: [
            { quantity: "3", "fill-price": "1" },
            { quantity: "0", "fill-price": "0" },
            { quantity: "3", "fill-price": "2" },
            { quantity: "3", "fill-price": "2" },
          ],
        },
      ],
    });
    expect(odd[0]?.average_fill_price).toBe("1.666666666667");
    const complex = complexOrderRow({ id: 9, orders: [{ id: 2, status: "Live" }], trigger_order: { id: 1 } });
    expect(complex).toMatchObject({ order_count: 1, order_ids: ["2"], statuses: ["Live"], trigger_order_id: 1 });
  });

  test("the customer row drops sensitive fields", async () => {
    const { customerRow } = await import("../src/accounts.ts");
    const row = customerRow({
      first_name: "A",
      tax_number: "x",
      birth_date: "y",
      address: {},
      permitted_account_types: [{ name: "IRA" }],
    });
    expect(row.first_name).toBe("A");
    expect(row.permitted_account_types).toEqual(["IRA"]);
    expect(Object.keys(row).some((k) => /tax|birth|address|phone|suitab/.test(k))).toBe(false);
  });

  test("pairs, nested future chains and DXLink field names flatten as expected", async () => {
    const { flattenPairs } = await import("../src/watchlists.ts");
    const { nestedFutureStrikeRows } = await import("../src/chains.ts");
    expect(
      flattenPairs([{ name: "P", pairs_equations: [{ "left-symbol": "A", "right-symbol": "B", "left-quantity": 1 }] }]),
    ).toEqual([
      {
        watchlist: "P",
        left_action: undefined,
        left_symbol: "A",
        left_quantity: 1,
        right_action: undefined,
        right_symbol: "B",
        right_quantity: undefined,
      },
    ]);
    const rows = nestedFutureStrikeRows({
      "option-chains": [
        {
          "underlying-symbol": "/ESZ6",
          expirations: [
            { "expiration-date": "2026-11-20", strikes: [{ "strike-price": "1" }, { "strike-price": "2" }] },
          ],
        },
      ],
    });
    expect(rows.map((r) => [r.underlying_symbol, r.strike_price])).toEqual([
      ["/ESZ6", "1"],
      ["/ESZ6", "2"],
    ]);
    expect(eventRecord({ eventSymbol: "X", high52WeekPrice: 1, prevDayClosePrice: 2 })).toEqual({
      event_symbol: "X",
      high_52_week_price: 1,
      prev_day_close_price: 2,
    });
  });
});
