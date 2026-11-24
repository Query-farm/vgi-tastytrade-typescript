/**
 * Offline mock of the tastytrade REST API and the DXLink websocket.
 *
 *   bun test/mock_tastytrade/server.ts      # prints PORT:<n> once listening
 *
 * Point the worker at it with VGI_TASTYTRADE_API_URL=http://127.0.0.1:<n>
 * (the worker honours only loopback overrides). Credentials: client_secret
 * `test-secret` + refresh_token `test-refresh`; anything else is rejected with
 * HTTP 401 `invalid_grant`, which the SQL tests use to prove secret scoping.
 *
 * Deliberate quirks, so the worker's handling is exercised:
 * - money values are decimal strings, some with a `<field>-effect: Debit`;
 * - transactions and active equities come back over several pages;
 * - the first /market-metrics request answers 429 with Retry-After: 0;
 * - option-chain items arrive out of expiration order;
 * - DXLink sends one quote with a NaN bid (the SDK skips such quotes).
 */

import type { ServerWebSocket } from "bun";

const CLIENT_SECRET = "test-secret";
const REFRESH_TOKEN = "test-refresh";
const DX_TOKEN = "dx-token";

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
const data = (body: unknown) => json({ data: body, context: "/mock" });
const items = (list: unknown[]) => data({ items: list });
const notFound = (what: string) => json({ error: { code: "not_found", message: `${what} not found` } }, 404);

// ---------------------------------------------------------------- fixtures

const ACCOUNTS = [
  {
    account: {
      "account-number": "5WX00001",
      nickname: "Main",
      "account-type-name": "Individual",
      "margin-or-cash": "Margin",
      "is-closed": false,
      "day-trader-status": false,
      "is-futures-approved": true,
      "suitable-options-level": "No Restrictions",
      "opened-at": "2019-05-21T19:23:44.000+00:00",
      "created-at": "2019-05-21T19:23:44.123+00:00",
    },
    "authority-level": "owner",
  },
  {
    account: {
      "account-number": "5WX00002",
      nickname: null,
      "account-type-name": "Roth IRA",
      "margin-or-cash": "Cash",
      "is-closed": false,
      "day-trader-status": false,
      "is-futures-approved": false,
      "opened-at": "2021-01-04T15:00:00.000+00:00",
      "created-at": "2021-01-04T15:00:00.000+00:00",
    },
  },
  { account: { "account-number": "5WX00009", nickname: "Old", "is-closed": true } },
];

const balance = (account: string, nlv: string) => ({
  "account-number": account,
  "net-liquidating-value": nlv,
  "cash-balance": "1000.5",
  "equity-buying-power": "2001.0",
  "derivative-buying-power": "1500.25",
  "day-trading-buying-power": "0.0",
  "used-derivative-buying-power": "10.0",
  "maintenance-requirement": "250.0",
  "maintenance-excess": "750.0",
  "cash-available-to-withdraw": "900.0",
  "long-equity-value": "5000.0",
  "short-equity-value": "0.0",
  "long-derivative-value": "120.0",
  "short-derivative-value": "0.0",
  "long-futures-value": "0.0",
  "short-futures-value": "0.0",
  "margin-equity": "6000.0",
  "pending-cash": "12.34",
  "pending-cash-effect": "Debit",
  "snapshot-date": "2026-11-20",
  "updated-at": "2026-11-20T21:00:00.000+00:00",
});

const POSITIONS: Record<string, unknown[]> = {
  "5WX00001": [
    {
      "account-number": "5WX00001",
      symbol: "SPY",
      "instrument-type": "Equity",
      "underlying-symbol": "SPY",
      quantity: "100",
      "quantity-direction": "Long",
      "average-open-price": "500.12",
      "close-price": "600.0",
      mark: "60100.0",
      "mark-price": "601.0",
      multiplier: "1",
      "cost-effect": "Debit",
      "realized-day-gain": "15.5",
      "realized-day-gain-effect": "Debit",
      "realized-today": "0.0",
      "updated-at": "2026-11-20T21:00:00.000+00:00",
    },
    {
      "account-number": "5WX00001",
      symbol: "SPY   261218C00600000",
      "instrument-type": "Equity Option",
      "underlying-symbol": "SPY",
      quantity: "2",
      "quantity-direction": "Short",
      "average-open-price": "12.5",
      "close-price": "11.0",
      multiplier: "100",
      "cost-effect": "Credit",
      "realized-day-gain": "0.0",
      "realized-today": "0.0",
      "expires-at": "2026-12-18T21:15:00.000+00:00",
      "updated-at": "2026-11-20T21:00:00.000+00:00",
    },
  ],
  "5WX00002": [
    {
      "account-number": "5WX00002",
      symbol: "AAPL",
      "instrument-type": "Equity",
      "underlying-symbol": "AAPL",
      quantity: "10",
      "quantity-direction": "Long",
      "average-open-price": "150.0",
      "close-price": "230.0",
      multiplier: "1",
      "cost-effect": "Debit",
      "realized-day-gain": "0",
      "realized-today": "0",
      "updated-at": "2026-11-20T21:00:00.000+00:00",
    },
  ],
};

const TRANSACTIONS = [
  {
    id: 3,
    "account-number": "5WX00001",
    "transaction-type": "Trade",
    "transaction-sub-type": "Buy to Open",
    description: "Bought 100 SPY @ 500.12",
    action: "Buy to Open",
    symbol: "SPY",
    "instrument-type": "Equity",
    "underlying-symbol": "SPY",
    quantity: "100",
    price: "500.12",
    value: "50012.0",
    "value-effect": "Debit",
    "net-value": "50013.5",
    "net-value-effect": "Debit",
    commission: "1.0",
    "commission-effect": "Debit",
    "regulatory-fees": "0.5",
    "regulatory-fees-effect": "Debit",
    "clearing-fees": "0.0",
    // Beyond 2^53: spliced into the JSON text, since a JS number cannot hold it.
    "order-id": "__BIG_ORDER_ID__",
    "executed-at": "2026-11-18T15:30:00.000+00:00",
    "transaction-date": "2026-11-18",
  },
  {
    id: 2,
    "account-number": "5WX00001",
    "transaction-type": "Money Movement",
    "transaction-sub-type": "Deposit",
    description: "ACH deposit",
    value: "60000.0",
    "value-effect": "Credit",
    "net-value": "60000.0",
    "net-value-effect": "Credit",
    "executed-at": "2026-11-10T14:00:00.000+00:00",
    "transaction-date": "2026-11-10",
  },
  {
    id: 1,
    "account-number": "5WX00001",
    "transaction-type": "Money Movement",
    "transaction-sub-type": "Fee",
    description: "Data fee",
    value: "5.0",
    "value-effect": "Debit",
    "net-value": "5.0",
    "net-value-effect": "Debit",
    "executed-at": "2026-01-02T14:00:00.000+00:00",
    "transaction-date": "2026-01-02",
  },
];

const NLV = [
  {
    open: "100.0",
    high: "110.0",
    low: "95.0",
    close: "105.5",
    "total-open": "100.0",
    "total-high": "110.0",
    "total-low": "95.0",
    "total-close": "105.5",
    time: "2026-08-31 07:00:00+00",
  },
  {
    open: "105.5",
    high: "120.0",
    low: "101.0",
    close: "119.25",
    "total-open": "105.5",
    "total-high": "120.0",
    "total-low": "101.0",
    "total-close": "119.25",
    time: "2026-09-30 07:00:00+00",
  },
];

const EQUITIES: Record<string, unknown> = {
  SPY: {
    id: 1,
    symbol: "SPY",
    "instrument-type": "Equity",
    description: "SPDR S&P 500 ETF Trust",
    "is-index": false,
    "is-etf": true,
    "listed-market": "ARCX",
    lendability: "Easy To Borrow",
    "borrow-rate": "0.0",
    active: true,
    "is-illiquid": false,
    cusip: "78462F103",
    "streamer-symbol": "SPY",
  },
  AAPL: {
    id: 2,
    symbol: "AAPL",
    "instrument-type": "Equity",
    description: "Apple Inc. - Common Stock",
    "is-index": false,
    "is-etf": false,
    "listed-market": "XNAS",
    lendability: "Easy To Borrow",
    active: true,
    "is-illiquid": false,
    cusip: "037833100",
    "streamer-symbol": "AAPL",
  },
  QQQ: {
    id: 3,
    symbol: "QQQ",
    "instrument-type": "Equity",
    description: "Invesco QQQ Trust",
    "is-index": false,
    "is-etf": true,
    "listed-market": "XNAS",
    lendability: "Locate Required",
    "borrow-rate": "1.25",
    active: true,
    "is-illiquid": false,
    "streamer-symbol": "QQQ",
  },
};

const OPTION = {
  symbol: "SPY   261218C00600000",
  "instrument-type": "Equity Option",
  active: true,
  "strike-price": "600.0",
  "root-symbol": "SPY",
  "underlying-symbol": "SPY",
  "expiration-date": "2026-12-18",
  "exercise-style": "American",
  "shares-per-contract": 100,
  "option-type": "C",
  "option-chain-type": "Standard",
  "expiration-type": "Regular",
  "settlement-type": "PM",
  "days-to-expiration": 24,
};

const FUTURES: Record<string, unknown> = {
  "/ESZ6": {
    symbol: "/ESZ6",
    "product-code": "ES",
    "tick-size": "0.25",
    "notional-multiplier": "50.0",
    "display-factor": "0.01",
    "last-trade-date": "2026-12-18",
    "expiration-date": "2026-12-18",
    active: true,
    "active-month": true,
    "next-active-month": false,
    "stops-trading-at": "2026-12-18T14:30:00.000+00:00",
    "expires-at": "2026-12-18T14:30:00.000+00:00",
    "product-group": "CME_ES",
    exchange: "CME",
    "is-tradeable": true,
    "streamer-symbol": "/ESZ26:XCME",
  },
};

const CRYPTO: Record<string, unknown> = {
  "BTC/USD": {
    id: 1,
    symbol: "BTC/USD",
    "instrument-type": "Cryptocurrency",
    description: "Bitcoin to USD",
    "short-description": "Bitcoin",
    active: true,
    "is-closing-only": false,
    "tick-size": "0.01",
    "streamer-symbol": "BTC/USD:CXTALP",
  },
  "ETH/USD": {
    id: 2,
    symbol: "ETH/USD",
    "instrument-type": "Cryptocurrency",
    description: "Ethereum to USD",
    "short-description": "Ethereum",
    active: true,
    "is-closing-only": false,
    "tick-size": "0.01",
    "streamer-symbol": "ETH/USD:CXTALP",
  },
};

const chainItem = (exp: string, strike: string, type: string, dte: number) => {
  const yymmdd = exp.slice(2, 4) + exp.slice(5, 7) + exp.slice(8, 10);
  const strikeCode = String(Math.round(Number(strike) * 1000)).padStart(8, "0");
  return {
    "underlying-symbol": "SPY",
    symbol: `SPY   ${yymmdd}${type}${strikeCode}`,
    "root-symbol": "SPY",
    "expiration-date": exp,
    "strike-price": strike,
    "option-type": type,
    "days-to-expiration": dte,
    "shares-per-contract": 100,
    "settlement-type": "PM",
    "expiration-type": "Regular",
    "exercise-style": "American",
    active: true,
    "streamer-symbol": `.SPY${yymmdd}${type}${Number(strike)}`,
    // Nested objects the worker must drop while parsing.
    deliverables: [{ id: 1, "root-symbol": "SPY", amount: "100" }],
  };
};

// Deliberately out of expiration order.
const SPY_CHAIN = [
  chainItem("2027-01-15", "600.0", "C", 52),
  chainItem("2026-12-18", "600.0", "C", 24),
  chainItem("2026-12-18", "600.0", "P", 24),
  chainItem("2026-12-18", "605.5", "C", 24),
];

const ES_CHAIN = [
  {
    "underlying-symbol": "/ESZ6",
    symbol: "./ESZ6 EW3X6 261120C6000",
    "root-symbol": "/ES",
    "option-root-symbol": "EW3",
    "expiration-date": "2026-11-20",
    "strike-price": "6000.0",
    "option-type": "C",
    exchange: "CME",
    "streamer-symbol": "./EW3X26C6000:XCME",
    "days-to-expiration": 0,
    "exercise-style": "American",
    "is-vanilla": true,
    active: true,
    "expires-at": "2026-11-20T21:00:00.000+00:00",
  },
  {
    "underlying-symbol": "/ESZ6",
    symbol: "./ESZ6 EW3X6 261120P6000",
    "root-symbol": "/ES",
    "option-root-symbol": "EW3",
    "expiration-date": "2026-11-20",
    "strike-price": "6000.0",
    "option-type": "P",
    exchange: "CME",
    "streamer-symbol": "./EW3X26P6000:XCME",
    "days-to-expiration": 0,
    "exercise-style": "American",
    "is-vanilla": true,
    active: true,
    "expires-at": "2026-11-20T21:00:00.000+00:00",
  },
];

const NESTED_SPY = [
  {
    "underlying-symbol": "SPY",
    "root-symbol": "SPY",
    "option-chain-type": "Standard",
    "shares-per-contract": 100,
    expirations: [
      {
        "expiration-type": "Regular",
        "expiration-date": "2026-12-18",
        "days-to-expiration": 24,
        "settlement-type": "PM",
        strikes: [
          {
            "strike-price": "600.0",
            call: "SPY   261218C00600000",
            put: "SPY   261218P00600000",
            "call-streamer-symbol": ".SPY261218C600",
            "put-streamer-symbol": ".SPY261218P600",
          },
          {
            "strike-price": "605.5",
            call: "SPY   261218C00605500",
            put: "SPY   261218P00605500",
            "call-streamer-symbol": ".SPY261218C605.5",
            "put-streamer-symbol": ".SPY261218P605.5",
          },
        ],
      },
    ],
  },
];

const METRICS: Record<string, unknown> = {
  SPY: {
    symbol: "SPY",
    "implied-volatility-index": "0.1534",
    "implied-volatility-index-rank": "0.306841046",
    "implied-volatility-percentile": "0.41",
    "implied-volatility-30-day": "15.2",
    "historical-volatility-30-day": "12.1",
    "historical-volatility-60-day": "13.4",
    "historical-volatility-90-day": "14.0",
    "iv-hv-30-day-difference": "3.1",
    beta: "1.0",
    "corr-spy-3month": "1.0",
    "market-cap": "600000000000",
    "dividend-rate-per-share": "6.8",
    "dividend-yield": "0.0113",
    "liquidity-rating": 4,
    "liquidity-rank": "0.95",
    "liquidity-value": "1234.5",
    lendability: "Easy To Borrow",
    "borrow-rate": "0.0",
    "updated-at": "2026-11-20T21:00:00.000+00:00",
    earnings: {
      visible: true,
      "expected-report-date": "2027-01-22",
      estimated: true,
      "time-of-day": "AMC",
      "late-flag": 0,
      "quarter-end-date": "2026-12-31",
      "actual-eps": "1.85",
      "consensus-estimate": "1.98",
      "updated-at": "2026-11-20T21:00:00.000+00:00",
    },
    "option-expiration-implied-volatilities": [
      {
        "expiration-date": "2026-12-18",
        "option-chain-type": "Standard",
        "settlement-type": "PM",
        "implied-volatility": "0.1421",
      },
      {
        "expiration-date": "2027-01-15",
        "option-chain-type": "Standard",
        "settlement-type": "PM",
        "implied-volatility": "0.1533",
      },
      { "expiration-date": "2026-12-19", "option-chain-type": "Non-standard", "settlement-type": "AM" },
    ],
  },
  QQQ: {
    symbol: "QQQ",
    "implied-volatility-index-rank": "0.5",
    beta: "1.2",
    "market-cap": "300000000000.123456789012345",
    "updated-at": "2026-11-20T21:00:00.000+00:00",
  },
};

// ---------------------------------------------------------------- DXLink fixtures

const QUOTE_FIELDS = [
  "eventSymbol",
  "eventTime",
  "sequence",
  "timeNanoPart",
  "bidTime",
  "bidExchangeCode",
  "askTime",
  "askExchangeCode",
  "bidPrice",
  "askPrice",
  "bidSize",
  "askSize",
];
const QUOTES: Record<string, unknown[]> = {
  SPY: ["SPY", 0, 1, 0, 0, "Q", 0, "Q", 600.1, 600.12, 300, "NaN"],
  QQQ: ["QQQ", 0, 2, 0, 0, "Q", 0, "Q", 510.5, 510.55, 100, 200],
  // No bid: the SDK's Quote model rejects it, so the row stays NULL.
  NOBID: ["NOBID", 0, 3, 0, 0, "Q", 0, "Q", "NaN", 1.0, 0, 0],
};

const GREEKS_FIELDS = [
  "eventSymbol",
  "eventTime",
  "eventFlags",
  "index",
  "time",
  "sequence",
  "price",
  "volatility",
  "delta",
  "gamma",
  "theta",
  "rho",
  "vega",
];
const GREEKS: Record<string, unknown[]> = {
  ".SPY261218C600": [".SPY261218C600", 0, 0, 1, 0, 0, 12.75, 0.18, 0.52, 0.01, -0.2, 0.3, 0.9],
};

const CANDLE_FIELDS = [
  "eventSymbol",
  "eventTime",
  "eventFlags",
  "index",
  "time",
  "sequence",
  "count",
  "volume",
  "vwap",
  "bidVolume",
  "askVolume",
  "impVolatility",
  "openInterest",
  "open",
  "high",
  "low",
  "close",
];
// 2026-11-20 14:30 / 14:35 / 14:40 UTC, newest first as dxFeed sends them,
// plus a no-trade placeholder at 14:45 and one bar before the requested range.
const T0 = Date.UTC(2026, 10, 20, 14, 30);
const candleRows = (symbol: string) => [
  [symbol, 0, 0, 4, T0 + 15 * 60_000, 0, 0, "NaN", "NaN", "NaN", "NaN", "NaN", "NaN", "NaN", "NaN", "NaN", "NaN"],
  [
    symbol,
    0,
    0,
    3,
    T0 + 10 * 60_000,
    0,
    40,
    4000,
    601.1234567890124,
    "NaN",
    "NaN",
    "NaN",
    "NaN",
    601.0,
    602.0,
    600.5,
    601.5,
  ],
  [symbol, 0, 0, 2, T0 + 5 * 60_000, 0, 30, 3000, 600.75, "NaN", "NaN", "NaN", "NaN", 600.5, 601.25, 600.0, 601.0],
  [symbol, 0, 0, 1, T0, 0, 20, 2000, 600.25, "NaN", "NaN", "NaN", "NaN", 600.0, 600.75, 599.5, 600.5],
  [symbol, 0, 0, 0, T0 - 24 * 3600_000, 0, 10, 1000, 590.0, "NaN", "NaN", "NaN", "NaN", 590.0, 591.0, 589.0, 590.5],
];

const TNS_FIELDS = [
  "eventSymbol",
  "eventTime",
  "eventFlags",
  "index",
  "time",
  "timeNanoPart",
  "sequence",
  "exchangeCode",
  "price",
  "size",
  "bidPrice",
  "askPrice",
  "tradeThroughExempt",
  "aggressorSide",
  "spreadLeg",
  "extendedTradingHours",
  "validTick",
  "type",
];
const TNS: Record<string, unknown[][]> = {
  SPY: [
    ["SPY", 0, 0, 1, T0 + 1000, 0, 1, "Q", 600.11, 100, 600.1, 600.12, "", "BUY", false, false, true, "NEW"],
    ["SPY", 0, 0, 2, T0 + 2000, 0, 2, "P", 600.1, 50, 600.09, 600.11, "", "SELL", false, false, true, "NEW"],
  ],
};

// ---------------------------------------------------------------- orders, customer & more fixtures

const order = (id: number, status: string, symbol: string, extra: Record<string, unknown> = {}) => ({
  id,
  "account-number": "5WX00001",
  "time-in-force": "Day",
  "order-type": "Limit",
  size: "1",
  "underlying-symbol": symbol,
  "underlying-instrument-type": "Equity",
  status,
  cancellable: false,
  editable: false,
  edited: false,
  "received-at": "2026-11-18T15:29:59.000+00:00",
  // The live API sends updated-at as epoch milliseconds.
  "updated-at": Date.UTC(2026, 10, 18, 15, 30),
  "leg-count": 1,
  source: "WBT",
  legs: [
    {
      "instrument-type": "Equity",
      symbol,
      action: "Buy to Open",
      quantity: "100",
      "remaining-quantity": status === "Filled" ? "0" : "100",
      fills:
        status === "Filled"
          ? [
              { "fill-id": "f1", quantity: "60", "fill-price": "500.0", "filled-at": "2026-11-18T15:30:00.000+00:00" },
              { "fill-id": "f2", quantity: "40", "fill-price": "500.3", "filled-at": "2026-11-18T15:30:02.000+00:00" },
            ]
          : [],
    },
  ],
  ...extra,
});

// 205 history orders, so the 200-per-page cap forces a second page.
const ORDER_HISTORY = [
  order(1001, "Filled", "SPY", {
    price: "500.12",
    "price-effect": "Debit",
    "terminal-at": "2026-11-18T15:30:02.000+00:00",
  }),
  order(1002, "Cancelled", "AAPL", {
    price: "230.0",
    "price-effect": "Credit",
    "cancelled-at": "2026-11-19T15:00:00.000+00:00",
    "replaces-order-id": 999,
  }),
  ...Array.from({ length: 203 }, (_, i) =>
    order(2000 + i, "Expired", "QQQ", { "received-at": "2026-06-01T14:00:00.000+00:00", "order-type": "Market" }),
  ),
];
const LIVE_ORDERS = [
  order(3001, "Live", "SPY", { price: "590.5", "price-effect": "Debit", cancellable: true, editable: true }),
];
const COMPLEX_ORDERS = [
  {
    id: 77,
    "account-number": "5WX00001",
    type: "OTOCO",
    "trigger-order": order(4001, "Filled", "SPY"),
    orders: [order(4002, "Live", "SPY"), order(4003, "Live", "SPY")],
  },
];

const CUSTOMER = {
  id: "me",
  "first-name": "Ada",
  "last-name": "Lovelace",
  email: "ada@example.com",
  "regulatory-domain": "USA",
  "usa-citizenship-type": "Citizen",
  "is-professional": false,
  "has-delayed-quotes": false,
  "agreed-to-margining": true,
  "has-pending-or-approved-application": true,
  "permitted-account-types": [{ name: "Individual" }, { name: "Roth IRA" }],
  // Sensitive fields the worker must never expose.
  "tax-number": "123-45-6789",
  "birth-date": "1815-12-10",
  address: { "street-one": "1 Secret Street" },
  "mobile-phone-number": "+15555550100",
  "customer-suitability": { "net-worth": 1000000 },
};

const FUTURE_OPTION = {
  symbol: "./ESZ6 EW3X6 261120C6000",
  "underlying-symbol": "/ESZ6",
  "product-code": "EW3",
  "root-symbol": "/ES",
  "option-root-symbol": "EW3",
  "option-type": "C",
  "strike-price": "6000.0",
  "expiration-date": "2026-11-20",
  "days-to-expiration": 0,
  "exercise-style": "American",
  "settlement-type": "Future",
  exchange: "CME",
  multiplier: "1.0",
  "notional-value": "50.0",
  "display-factor": "0.01",
  "strike-factor": "1.0",
  "maturity-date": "2026-12-18 00:00:00+00",
  "is-vanilla": true,
  active: true,
  "stops-trading-at": "2026-11-20T21:00:00.000+00:00",
  "expires-at": "2026-11-20T21:00:00.000+00:00",
  "streamer-symbol": "./EW3X26C6000:XCME",
};

const ES_CONTRACTS = ["/ESZ6", "/ESH7", "/ESM7"].map((symbol, i) => ({
  ...(FUTURES["/ESZ6"] as Record<string, unknown>),
  symbol,
  "active-month": i === 0,
  "expiration-date": ["2026-12-18", "2027-03-19", "2027-06-18"][i],
}));

const NESTED_ES = {
  futures: [{ symbol: "/ESZ6", "root-symbol": "/ES" }],
  "option-chains": [
    {
      "underlying-symbol": "/ESZ6",
      "root-symbol": "/ES",
      "exercise-style": "American",
      expirations: [
        {
          "underlying-symbol": "/ESZ6",
          "root-symbol": "/ES",
          "option-root-symbol": "EW3",
          "expiration-date": "2026-11-20",
          "expiration-type": "Weekly",
          "settlement-type": "Future",
          "days-to-expiration": 0,
          "expires-at": "2026-11-20T21:00:00.000+00:00",
          strikes: [
            {
              "strike-price": "6000.0",
              call: "./ESZ6 EW3X6 261120C6000",
              put: "./ESZ6 EW3X6 261120P6000",
              "call-streamer-symbol": "./EW3X26C6000:XCME",
              "put-streamer-symbol": "./EW3X26P6000:XCME",
            },
            {
              "strike-price": "6005.0",
              call: "./ESZ6 EW3X6 261120C6005",
              put: "./ESZ6 EW3X6 261120P6005",
              "call-streamer-symbol": "./EW3X26C6005:XCME",
              "put-streamer-symbol": "./EW3X26P6005:XCME",
            },
          ],
        },
      ],
    },
  ],
};

const SPY_DIVIDENDS = [
  { "occurred-date": "2026-03-20", amount: "1.74" },
  { "occurred-date": "2026-06-19", amount: "1.76" },
  { "occurred-date": "2026-09-18", amount: "1.888834" },
];
const AAPL_EARNINGS = [
  { "occurred-date": "2025-07-31", eps: "1.57", "normalized-eps": "1.57" },
  { "occurred-date": "2025-10-30", eps: "1.85", "normalized-eps": "1.85" },
  { "occurred-date": "2026-01-29", eps: "2.4" },
];

const PAIRS = [
  {
    name: "Index Pairs",
    "pairs-equations": [
      {
        "left-action": "Buy",
        "left-symbol": "SPY",
        "left-quantity": 1,
        "right-action": "Sell",
        "right-symbol": "QQQ",
        "right-quantity": 1,
      },
      {
        "left-action": "Buy",
        "left-symbol": "IWM",
        "left-quantity": 2,
        "right-action": "Sell",
        "right-symbol": "SPY",
        "right-quantity": 1,
      },
    ],
  },
];

/** DXLink snapshots for the newer event types, keyed by field name (sent in the requested order). */
const EVENTS: Record<string, Record<string, Record<string, unknown>>> = {
  Summary: {
    SPY: {
      eventSymbol: "SPY",
      eventTime: 0,
      dayId: 20781,
      dayClosePriceType: "REGULAR",
      prevDayId: 20780,
      prevDayClosePriceType: "FINAL",
      openInterest: 0,
      dayOpenPrice: 715.148,
      dayHighPrice: 720.921,
      dayLowPrice: 712.14,
      dayClosePrice: "NaN",
      prevDayClosePrice: 722.29,
      prevDayVolume: 88420085.5,
    },
    ".SPY261218C600": {
      eventSymbol: ".SPY261218C600",
      eventTime: 0,
      dayId: 20781,
      dayClosePriceType: "REGULAR",
      prevDayId: 20780,
      prevDayClosePriceType: "FINAL",
      openInterest: 15234,
      dayOpenPrice: 12.1,
      dayHighPrice: 13.0,
      dayLowPrice: 11.9,
      dayClosePrice: 12.75,
      prevDayClosePrice: 12.0,
      prevDayVolume: 4410,
    },
  },
  Profile: {
    SPY: {
      eventSymbol: "SPY",
      eventTime: 0,
      description: "SPDR S&P 500 ETF Trust",
      shortSaleRestriction: "INACTIVE",
      tradingStatus: "ACTIVE",
      haltStartTime: 0,
      haltEndTime: 0,
      exDividendDayId: 20714,
      statusReason: "NaN",
      beta: 1.0,
      shares: 1054382116,
      highLimitPrice: "NaN",
      lowLimitPrice: "NaN",
      earningsPerShare: "NaN",
      exDividendAmount: 1.888834,
      dividendFrequency: 4,
      freeFloat: "NaN",
      high52WeekPrice: 781.62,
      low52WeekPrice: 629.28,
    },
  },
  Underlying: {
    SPY: {
      eventSymbol: "SPY",
      eventTime: 0,
      eventFlags: 0,
      index: 0,
      time: T0,
      sequence: 0,
      volatility: 0.15,
      frontVolatility: 0.14,
      backVolatility: 0.17,
      callVolume: 2000000,
      putVolume: 3000000,
      optionVolume: 5000000,
      putCallRatio: 1.5,
    },
  },
  TheoPrice: {
    ".SPY261218C600": {
      eventSymbol: ".SPY261218C600",
      eventTime: 0,
      eventFlags: 0,
      index: 0,
      time: T0,
      sequence: 0,
      price: 12.8,
      underlyingPrice: 600.11,
      delta: 0.52,
      gamma: 0.01,
      dividend: 0,
      interest: 0.04,
    },
  },
  Trade: {
    SPY: {
      eventSymbol: "SPY",
      eventTime: 0,
      time: T0 + 3000,
      timeNanoPart: 0,
      sequence: 9,
      exchangeCode: "Q",
      dayId: 20781,
      tickDirection: "ZERO_UP",
      extendedTradingHours: false,
      price: 600.11,
      change: -1.25,
      size: 100,
      dayVolume: 50000000,
      dayTurnover: 30000000000,
    },
  },
};

// ---------------------------------------------------------------- server

let tokenCounter = 0;
const validTokens = new Set<string>();
let metricsCalls = 0;

function authorized(req: Request): boolean {
  const auth = req.headers.get("Authorization") ?? "";
  return validTokens.has(auth.replace(/^Bearer /, ""));
}

function paged(list: unknown[], url: URL, pageSize: number): Response {
  const offset = Number(url.searchParams.get("page-offset") ?? 0);
  const total = Math.max(1, Math.ceil(list.length / pageSize));
  return json({
    data: { items: list.slice(offset * pageSize, (offset + 1) * pageSize) },
    pagination: { "per-page": pageSize, "page-offset": offset, "total-pages": total, "total-items": list.length },
  });
}

async function handle(req: Request, url: URL, port: number): Promise<Response> {
  const path = decodeURIComponent(url.pathname);
  if (req.method === "POST" && path === "/oauth/token") {
    const body = (await req.json()) as Record<string, string>;
    if (
      body.grant_type !== "refresh_token" ||
      body.client_secret !== CLIENT_SECRET ||
      body.refresh_token !== REFRESH_TOKEN
    ) {
      return json({ error: { code: "invalid_grant", message: "Grant revoked or invalid" } }, 401);
    }
    const token = `access-${++tokenCounter}`;
    validTokens.add(token);
    return json({ access_token: token, expires_in: 900, token_type: "Bearer" });
  }
  if (req.method !== "GET") return json({ error: { code: "read_only", message: "mock is read-only" } }, 405);
  // Public: tastytrade serves the risk-free rate without authentication.
  if (path === "/margin-requirements-public-configuration") {
    if (req.headers.get("Authorization"))
      return json({ error: { code: "unexpected_auth", message: "public endpoint" } }, 400);
    return data({ "risk-free-rate": "0.0425" });
  }
  if (!authorized(req)) return json({ error: { code: "unauthorized", message: "Unauthorized" } }, 401);

  let m: RegExpMatchArray | null;
  if (path === "/customers/me/accounts") return items(ACCOUNTS);
  m = path.match(/^\/accounts\/([^/]+)\/balances\/USD$/);
  if (m) {
    const acct = m[1] ?? "";
    return ACCOUNTS.some((a) => a.account["account-number"] === acct)
      ? data(balance(acct, acct === "5WX00001" ? "61234.567890123456" : "2300.0"))
      : notFound("account");
  }
  m = path.match(/^\/accounts\/([^/]+)\/positions$/);
  if (m) {
    let list = (POSITIONS[m[1] ?? ""] ?? []) as Record<string, unknown>[];
    if (url.searchParams.get("include-marks") === "true")
      list = list.map((p) => ({ ...p, "mark-price": p["mark-price"] ?? "11.5" }));
    if (url.searchParams.get("include-closed-positions") === "true" && m[1] === "5WX00001") {
      list = [
        ...list,
        {
          "account-number": "5WX00001",
          symbol: "TSLA",
          "instrument-type": "Equity",
          quantity: "0",
          "quantity-direction": "Zero",
        },
      ];
    }
    return items(list);
  }
  m = path.match(/^\/accounts\/([^/]+)\/transactions\/total-fees$/);
  if (m) {
    return data({ "total-fees": "3.25", "total-fees-effect": "Debit" });
  }
  m = path.match(/^\/accounts\/([^/]+)\/transactions$/);
  if (m) {
    let list = m[1] === "5WX00001" ? TRANSACTIONS : [];
    const start = url.searchParams.get("start-date");
    const end = url.searchParams.get("end-date");
    if (start) list = list.filter((t) => String(t["transaction-date"]) >= start);
    if (end) list = list.filter((t) => String(t["transaction-date"]) <= end);
    for (const [param, key] of [
      ["symbol", "symbol"],
      ["underlying-symbol", "underlying-symbol"],
      ["type", "transaction-type"],
      ["action", "action"],
    ] as const) {
      const want = url.searchParams.get(param);
      if (want) list = list.filter((t) => (t as Record<string, unknown>)[key] === want);
    }
    const page = paged(list, url, 2);
    return new Response((await page.text()).replace('"__BIG_ORDER_ID__"', "9007199254740993"), {
      headers: { "Content-Type": "application/json" },
    });
  }
  m = path.match(/^\/accounts\/([^/]+)\/net-liq\/history$/);
  if (m) {
    if (!url.searchParams.get("start-time")?.match(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/)) {
      return json({ error: { code: "bad_request", message: "start-time required" } }, 400);
    }
    return items(m[1] === "5WX00001" ? NLV : NLV.slice(0, 1));
  }
  m = path.match(/^\/accounts\/([^/]+)\/trading-status$/);
  if (m) {
    return data({
      "account-number": m[1],
      "options-level": "No Restrictions",
      "is-closed": false,
      "is-frozen": false,
      "is-closing-only": false,
      "is-in-margin-call": false,
      "is-pattern-day-trader": false,
      "day-trade-count": 1,
      "is-futures-enabled": true,
      "is-cryptocurrency-enabled": true,
      "short-calls-enabled": true,
      "updated-at": "2026-11-20T21:00:00.000+00:00",
    });
  }
  m = path.match(/^\/margin\/accounts\/([^/]+)\/requirements$/);
  if (m) {
    return data({
      "account-number": m[1],
      description: "Total",
      "margin-calculation-type": "Reg T",
      "option-level": "No Restrictions",
      "margin-requirement": "250.0",
      "margin-requirement-effect": "Debit",
      "maintenance-requirement": "250.0",
      "maintenance-requirement-effect": "Debit",
      "margin-equity": "6000.0",
      "margin-equity-effect": "Credit",
      "option-buying-power": "5750.0",
      "option-buying-power-effect": "Credit",
      "reg-t-margin-requirement": "250.0",
      "reg-t-option-buying-power": "5750.0",
      "maintenance-excess": "5750.0",
      groups: [],
    });
  }
  m = path.match(/^\/accounts\/([^/]+)\/balance-snapshots$/);
  if (m) {
    const snaps = ["2026-11-18", "2026-11-19", "2026-11-20"].map((day, i) => ({
      "account-number": m?.[1],
      "snapshot-date": day,
      "time-of-day": "EOD",
      "net-liquidating-value": String(1000 + i * 10),
      "cash-balance": "500.0",
      "equity-buying-power": "1000.0",
      "derivative-buying-power": "800.0",
      "maintenance-requirement": "100.0",
      "long-equity-value": "500.0",
      "short-equity-value": "0.0",
    }));
    const start = url.searchParams.get("start-date");
    return paged(start ? snaps.filter((s) => s["snapshot-date"] >= start) : snaps.slice(-1), url, 250);
  }
  if (path === "/watchlists") {
    return items([
      {
        name: "Tech",
        "group-name": "main",
        "watchlist-entries": [
          { symbol: "AAPL", "instrument-type": "Equity" },
          { symbol: "QQQ", "instrument-type": "Equity" },
        ],
      },
      { name: "Empty", "watchlist-entries": null },
    ]);
  }
  if (path === "/public-watchlists") {
    return items([
      { name: "Liquid ETFs", "watchlist-entries": [{ symbol: "SPY", "instrument-type": "Equity" }, { symbol: "QQQ" }] },
      { name: "Crypto", "watchlist-entries": [{ symbol: "BTC/USD", "instrument-type": "Cryptocurrency" }] },
    ]);
  }
  if (path === "/market-time/equities/holidays") {
    return data({ "market-holidays": ["2026-12-25", "2027-01-01"], "market-half-days": ["2026-11-27"] });
  }
  if (path === "/market-time/sessions/current") {
    const wanted = url.searchParams.getAll("instrument-collections[]");
    const sessions = wanted.map((c) => ({
      "instrument-collection": c,
      state: c === "Equity" ? "Closed" : "Open",
      "open-at": c === "Equity" ? null : "2026-11-23T23:00:00.000+00:00",
      "close-at": c === "Equity" ? null : "2026-11-24T22:00:00.000+00:00",
      "next-session": {
        "instrument-collection": c,
        "session-date": "2026-11-24",
        "open-at": "2026-11-24T14:30:00.000+00:00",
        "close-at": "2026-11-24T21:00:00.000+00:00",
        "start-at": "2026-11-24T09:00:00.000+00:00",
      },
    }));
    return items(sessions);
  }
  if (path === "/instruments/equities") {
    const wanted = url.searchParams.getAll("symbol[]");
    return paged(wanted.map((s) => EQUITIES[s.toUpperCase()]).filter(Boolean), url, 250);
  }
  if (path === "/instruments/equities/active") {
    let list = Object.values(EQUITIES) as Record<string, unknown>[];
    const lend = url.searchParams.get("lendability");
    if (lend) list = list.filter((e) => e.lendability === lend);
    return paged(list, url, 2);
  }
  m = path.match(/^\/instruments\/equity-options\/(.+)$/);
  if (m) {
    return m[1] === OPTION.symbol ? data(OPTION) : notFound("option");
  }
  if (path === "/instruments/futures" && url.searchParams.has("product-code[]")) {
    const codes = url.searchParams.getAll("product-code[]");
    return paged(codes.includes("ES") ? ES_CONTRACTS : [], url, 250);
  }
  if (path === "/instruments/futures") {
    return paged(
      url.searchParams
        .getAll("symbol[]")
        .map((s) => FUTURES[s])
        .filter(Boolean),
      url,
      250,
    );
  }
  if (path === "/instruments/cryptocurrencies") {
    const wanted = url.searchParams.getAll("symbol[]");
    return items(wanted.length ? wanted.map((s) => CRYPTO[s]).filter(Boolean) : Object.values(CRYPTO));
  }
  if (path === "/instruments/warrants") {
    const wanted = url.searchParams.getAll("symbol[]");
    const warrant = {
      symbol: "RXRXW",
      "instrument-type": "Warrant",
      "listed-market": "XNAS",
      description: "Recursion Warrant",
      "is-closing-only": false,
      active: true,
    };
    return items(wanted.includes("RXRXW") ? [warrant] : []);
  }
  if (path === "/instruments/future-products") {
    return items([
      {
        "root-symbol": "/ES",
        code: "ES",
        description: "E-Mini S&P 500",
        exchange: "CME",
        "product-type": "Physical",
        "market-sector": "Equity Index",
        "notional-multiplier": "50.0",
        "tick-size": "0.25",
        "display-factor": "0.01",
        "streamer-exchange-code": "XCME",
        "cash-settled": true,
        "small-notional": false,
        "first-notice": false,
        "clearing-code": "ES",
      },
    ]);
  }
  m = path.match(/^\/symbols\/search\/(.+)$/);
  if (m) {
    const q = (m[1] ?? "").toLowerCase();
    if (q === "boom") return json({ error: "search exploded" }, 500);
    return items(
      Object.values(EQUITIES)
        .map((e) => e as Record<string, string>)
        .filter((e) => e.symbol?.toLowerCase().includes(q) || e.description?.toLowerCase().includes(q))
        .map((e) => ({ symbol: e.symbol, description: e.description })),
    );
  }
  // Symbols in paths are matched case-insensitively, as the live API does.
  m = path.match(/^\/option-chains\/([^/]+)\/nested$/);
  if (m) return items(m[1]?.toUpperCase() === "SPY" ? NESTED_SPY : []);
  m = path.match(/^\/option-chains\/([^/]+)$/);
  if (m) return items(m[1]?.toUpperCase() === "SPY" ? SPY_CHAIN : []);
  m = path.match(/^\/futures-option-chains\/([^/]+)$/);
  if (m) return items(m[1]?.toUpperCase() === "ES" ? ES_CHAIN : []);
  if (path === "/market-metrics") {
    if (metricsCalls++ === 0)
      return json({ error: { code: "rate_limited", message: "slow down" } }, 429, { "Retry-After": "0" });
    const wanted = (url.searchParams.get("symbols") ?? "").split(",").filter(Boolean);
    return items(wanted.map((s) => METRICS[s.toUpperCase()]).filter(Boolean));
  }
  if (path === "/market-data/by-type") {
    const symbols = url.searchParams.getAll("equity");
    if (url.searchParams.has("index")) return new Response('"Forbidden"', { status: 403 });
    return items(
      symbols
        .filter((s) => s === "SPY" || s === "AAPL")
        .map((s) => ({
          symbol: s,
          "instrument-type": "Equity",
          "updated-at": "2026-11-20T21:00:00.000",
          bid: s === "SPY" ? "600.1" : "230.0",
          ask: s === "SPY" ? "600.12" : "230.05",
          mark: s === "SPY" ? "600.11" : "230.025",
          last: s === "SPY" ? "600.11" : "230.01",
          "bid-size": "300",
          "ask-size": "200",
          "day-open": "598.0",
          "day-high": "602.0",
          "day-low": "597.5",
          "prev-close": "599.0",
          volume: "50000000",
          "year-high-price": "620.0",
          "year-low-price": "480.0",
        })),
    );
  }
  if (path === "/api-quote-tokens") {
    return data({ token: DX_TOKEN, "dxlink-url": `ws://127.0.0.1:${port}/dxlink`, level: "api" });
  }
  m = path.match(/^\/accounts\/([^/]+)\/orders\/live$/);
  if (m) return items(m[1] === "5WX00001" ? LIVE_ORDERS : []);
  m = path.match(/^\/accounts\/([^/]+)\/orders$/);
  if (m) {
    const perPage = Number(url.searchParams.get("per-page") ?? 10);
    if (perPage > 200)
      return json({ error: { code: "invalid_parameter", message: "per-page: does not have a valid value" } }, 400);
    let list = m[1] === "5WX00001" ? ORDER_HISTORY : [];
    const status = url.searchParams.getAll("status[]");
    if (status.length) list = list.filter((o) => status.includes(o.status));
    const sym = url.searchParams.get("underlying-symbol");
    if (sym) list = list.filter((o) => o["underlying-symbol"] === sym);
    const start = url.searchParams.get("start-date");
    if (start) list = list.filter((o) => String(o["received-at"]).slice(0, 10) >= start);
    return paged(list, url, perPage);
  }
  m = path.match(/^\/accounts\/([^/]+)\/complex-orders(\/live)?$/);
  if (m) {
    if (!m[2] && Number(url.searchParams.get("per-page") ?? 10) > 200) {
      return json({ error: { code: "invalid_parameter", message: "per-page: does not have a valid value" } }, 400);
    }
    const list = m[1] === "5WX00001" ? COMPLEX_ORDERS : [];
    return m[2] ? items(list) : paged(list, url, 200);
  }
  if (path === "/customers/me") return data(CUSTOMER);
  m = path.match(/^\/instruments\/future-options\/(.+)$/);
  if (m) return m[1] === FUTURE_OPTION.symbol ? data(FUTURE_OPTION) : notFound("future option");
  if (path === "/instruments/future-option-products") {
    return items([
      {
        "root-symbol": "EW3",
        code: "EW3",
        exchange: "CME",
        "product-type": "Physical",
        "market-sector": "Equity Index",
        "expiration-type": "Weekly",
        "cash-settled": false,
        "is-rollover": false,
        "settlement-delay-days": 0,
        "display-factor": "0.01",
        "clearing-code": "EW3",
        "clearing-price-multiplier": "1.0",
        "future-product": { "root-symbol": "/ES", description: "E-Mini S&P 500" },
      },
      {
        "root-symbol": "LO",
        code: "LO",
        exchange: "NYMEX",
        "product-type": "Physical",
        "market-sector": "Energy",
        "expiration-type": "Regular",
        "cash-settled": false,
        "is-rollover": false,
        "settlement-delay-days": 0,
        "display-factor": "0.01",
        "clearing-code": "LO",
        "clearing-price-multiplier": "1.0",
        "future-product": { "root-symbol": "/CL", description: "Crude Oil" },
      },
    ]);
  }
  m = path.match(/^\/futures-option-chains\/([^/]+)\/nested$/);
  if (m) return m[1]?.toUpperCase() === "ES" ? data(NESTED_ES) : data({ futures: [], "option-chains": [] });
  if (path === "/instruments/currency-pairs") {
    return items([
      {
        id: 1,
        description: "Euro / US Dollar",
        "dx-symbol": "EUR/USD:AFX",
        "instrument-type": "Currency Pair",
        symbol: "EUR/USD",
      },
      {
        id: 2,
        description: "US Dollar / Japanese Yen",
        "dx-symbol": "USD/JPY:AFX",
        "instrument-type": "Currency Pair",
        symbol: "USD/JPY",
      },
    ]);
  }
  if (path === "/instruments/quantity-decimal-precisions") {
    return items([
      { "instrument-type": "Cryptocurrency", symbol: "BTC/USD", value: 8, "minimum-increment-precision": 8 },
      { "instrument-type": "Equity", value: 0, "minimum-increment-precision": 0 },
    ]);
  }
  m = path.match(/^\/market-metrics\/historic-corporate-events\/dividends\/(.+)$/);
  if (m) return items(m[1]?.toUpperCase() === "SPY" ? SPY_DIVIDENDS : []);
  m = path.match(/^\/market-metrics\/historic-corporate-events\/earnings-reports\/(.+)$/);
  if (m) {
    const start = url.searchParams.get("start-date") ?? "";
    return items(m[1]?.toUpperCase() === "AAPL" ? AAPL_EARNINGS.filter((e) => e["occurred-date"] >= start) : []);
  }
  if (path === "/pairs-watchlists") return items(PAIRS);
  m = path.match(/^\/market-time\/futures\/holidays\/(CME|CFE)$/);
  if (m) {
    return data(
      m[1] === "CME"
        ? { "market-holidays": ["2026-12-25"], "market-half-days": ["2026-11-27", "2026-12-24"] }
        : { "market-holidays": ["2026-12-25"], "market-half-days": [] },
    );
  }
  return notFound(path);
}

interface WsState {
  authorized: boolean;
  channels: Map<number, string>;
  fields: Map<number, string[]>;
}

function feed(ws: ServerWebSocket<WsState>, channel: number, type: string, rows: unknown[][]) {
  if (rows.length) ws.send(JSON.stringify({ type: "FEED_DATA", channel, data: [type, rows.flat()] }));
}

function onMessage(ws: ServerWebSocket<WsState>, raw: string) {
  const msg = JSON.parse(raw) as Record<string, unknown>;
  switch (msg.type) {
    case "SETUP":
      ws.send(
        JSON.stringify({
          type: "SETUP",
          channel: 0,
          keepaliveTimeout: 60,
          acceptKeepaliveTimeout: 60,
          version: "mock",
        }),
      );
      ws.send(JSON.stringify({ type: "AUTH_STATE", channel: 0, state: "UNAUTHORIZED" }));
      break;
    case "AUTH":
      if (msg.token !== DX_TOKEN) {
        ws.send(JSON.stringify({ type: "ERROR", channel: 0, error: "UNAUTHORIZED", message: "bad token" }));
        break;
      }
      ws.data.authorized = true;
      ws.send(JSON.stringify({ type: "AUTH_STATE", channel: 0, state: "AUTHORIZED", userId: "mock" }));
      break;
    case "CHANNEL_REQUEST":
      ws.send(
        JSON.stringify({
          type: "CHANNEL_OPENED",
          channel: msg.channel,
          service: "FEED",
          parameters: { contract: "AUTO" },
        }),
      );
      break;
    case "FEED_SETUP": {
      const fields = msg.acceptEventFields as Record<string, string[]>;
      const [type] = Object.keys(fields);
      ws.data.channels.set(Number(msg.channel), type ?? "");
      ws.data.fields.set(Number(msg.channel), (type && fields[type]) || []);
      ws.send(
        JSON.stringify({ type: "FEED_CONFIG", channel: msg.channel, dataFormat: "COMPACT", eventFields: fields }),
      );
      break;
    }
    case "FEED_SUBSCRIPTION": {
      const channel = Number(msg.channel);
      for (const sub of (msg.add as { symbol: string; type: string; fromTime?: number }[]) ?? []) {
        if (sub.type === "Quote" && QUOTES[sub.symbol]) feed(ws, channel, "Quote", [QUOTES[sub.symbol] as unknown[]]);
        if (sub.type === "Greeks" && GREEKS[sub.symbol]) feed(ws, channel, "Greeks", [GREEKS[sub.symbol] as unknown[]]);
        const event = EVENTS[sub.type]?.[sub.symbol];
        if (event) {
          // Build the COMPACT row in the order the client asked for; unknown fields are NaN.
          const order = ws.data.fields.get(channel) ?? [];
          feed(ws, channel, sub.type, [order.map((f) => (f in event ? event[f] : "NaN"))]);
        }
        if (sub.type === "TimeAndSale" && TNS[sub.symbol])
          feed(ws, channel, "TimeAndSale", TNS[sub.symbol] as unknown[][]);
        if (sub.type === "Candle") {
          const base = sub.symbol.split("{")[0] ?? "";
          if (base === "SPY" || base === "QQQ") {
            // dxFeed replays from fromTime, newest first.
            const rows = candleRows(sub.symbol).filter((r) => Number(r[4]) >= (sub.fromTime ?? 0));
            feed(ws, channel, "Candle", rows);
          }
        }
      }
      break;
    }
    default:
      break;
  }
}

// Field lists the mock assumes when it builds COMPACT rows; the worker requests the same.
void [QUOTE_FIELDS, GREEKS_FIELDS, CANDLE_FIELDS, TNS_FIELDS];

const server = Bun.serve<WsState>({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT ?? 0),
  fetch(req, srv) {
    const url = new URL(req.url);
    if (url.pathname === "/dxlink") {
      if (srv.upgrade(req, { data: { authorized: false, channels: new Map(), fields: new Map() } })) return undefined;
      return new Response("upgrade failed", { status: 400 });
    }
    return handle(req, url, srv.port ?? 0);
  },
  websocket: {
    message(ws, message) {
      onMessage(ws, String(message));
    },
  },
});

process.stdout.write(`PORT:${server.port}\n`);
