<p align="center">
  <img src="https://query.farm/media-kit/products/vgi/vgi-logo.png" alt="Vector Gateway Interface (VGI)" width="320">
</p>

<p align="center"><em>A Query.Farm VGI worker for DuckDB.</em></p>

# Query tastytrade Accounts, Option Chains & Live Quotes in DuckDB

> **vgi-tastytrade-typescript** · a [Query.Farm](https://query.farm) VGI worker, written in TypeScript

[![CI](https://github.com/Query-farm/vgi-tastytrade-typescript/actions/workflows/ci.yml/badge.svg)](https://github.com/Query-farm/vgi-tastytrade-typescript/actions/workflows/ci.yml)
[![vgi worker: query.farm](https://query.farm/media-kit/shields/vgi-worker.svg)](https://query.farm)

A **read-only** [VGI](https://query.farm/vgi) worker that exposes the
[tastytrade](https://developer.tastytrade.com) brokerage API to DuckDB SQL: your
accounts, balances, positions and transaction history, instrument reference data,
option chains, market metrics, and live quotes, greeks, candles and trade prints.

This is the TypeScript ([Bun](https://bun.sh), [`@query-farm/vgi`](https://query.farm/vgi/docs/typescript/))
port of the Python [vgi-tastytrade](https://github.com/Query-farm/vgi-tastytrade)
worker, with the same SQL surface: all 52 functions (names, arguments, result columns and
types, credential handling and caching rules), covering tastytrade's read-only API. It talks to the tastytrade REST API
and the DXLink websocket directly, so it needs no tastytrade SDK.

> **Read-only by design.** Every request goes through one module (`src/api.ts`)
> whose only non-GET request is the OAuth token refresh. Orders can be read but
> never placed, previewed, replaced or cancelled; `tests/guard.test.ts` enforces it.

## Install / run

Prerequisites: [Bun](https://bun.sh) 1.3+ (and [uv](https://docs.astral.sh/uv/) for the test tooling).

```bash
make build                                   # bun install
bin/vgi-tastytrade-worker                    # stdio (what DuckDB launches)
bin/vgi-tastytrade-worker --http --port 8000 # HTTP (GET /health)
```

Attach from DuckDB 2.0 or [Haybarn](https://query.farm/products/haybarn) with the
signed `vgi` extension (protocol 3.3):

```sql
INSTALL vgi FROM community;
LOAD vgi;
-- stdio: DuckDB spawns the worker (use an absolute path)
ATTACH 'tastytrade' (TYPE vgi, LOCATION '/abs/path/to/bin/vgi-tastytrade-worker');
-- or HTTP
ATTACH 'tastytrade' (TYPE vgi, LOCATION 'http://localhost:8000');
```

### Cloudflare Workers

The same code also runs as a Cloudflare Worker on workerd, with the flechette Arrow
backend (`src/cf.ts`, `wrangler.toml`):

```bash
bun x wrangler dev                                   # local, http://localhost:8787
bun x wrangler secret put VGI_SIGNING_KEY && bun x wrangler deploy
```

```sql
ATTACH 'tastytrade' (TYPE vgi, LOCATION 'https://vgi-tastytrade-typescript.<account>.workers.dev');
```

The Worker is stateless: query state and the ATTACH payload travel in tokens
sealed with `VGI_SIGNING_KEY`, which must be stable across deploys. It holds no
tastytrade credentials. `make test-sql-cf` runs the SQL suite against `wrangler dev`.

## Credentials

Credentials come from **one place only: a DuckDB secret of type `tastytrade`**.
The worker never reads them from its own environment or from ATTACH options, on
any transport. A deployed worker therefore holds no brokerage credentials, and
every caller brings their own. Create the secret **after** attaching, because the
attached worker is what registers the `tastytrade` secret type:

```sql
CREATE SECRET tt (TYPE tastytrade,
                  client_secret '...',     -- OAuth provider secret
                  refresh_token '...',     -- OAuth refresh token
                  is_test false);          -- true => certification/sandbox
```

### Several accounts in one session: scoped secrets

Scope each secret to an account with `SCOPE 'tastytrade://<account_number>'`, and
attach the worker once per account with its `account_number`:

```sql
ATTACH 'tastytrade' AS acct1 (TYPE vgi, LOCATION '…', account_number '5WX00001');
ATTACH 'tastytrade' AS acct2 (TYPE vgi, LOCATION '…', account_number '5WX00002');
CREATE SECRET s1 (TYPE tastytrade, client_secret '…', refresh_token '…', SCOPE 'tastytrade://5WX00001');
CREATE SECRET s2 (TYPE tastytrade, client_secret '…', refresh_token '…', SCOPE 'tastytrade://5WX00002');

SELECT * FROM acct1.main.positions();   -- uses s1
SELECT * FROM acct2.main.positions();   -- uses s2
```

Each query resolves its secret for the path `tastytrade://<account>`. The account is
the function's `account_number => …` argument if given, else the ATTACH
`account_number`. DuckDB picks the longest matching scope and falls back to an
**unscoped** secret, so an unscoped secret serves as a default. If a query's account
matches no scoped secret and there is no unscoped default, it fails with
`No tastytrade credentials for scope …`; it never borrows another account's secret.

Secret values are redacted in `SHOW SECRETS`. Without a secret, every function
fails with an error that shows the `CREATE SECRET` to run. See the tastytrade
[OAuth guide](https://developer.tastytrade.com/open-source-sdks/) for creating an
application and a refresh token.

## Multiple accounts

Account-scoped functions resolve the account from the `account_number => '…'`
argument, then from the `account_number` ATTACH option (the only ATTACH option,
and not a secret). Without either, they query **every account on the session**.
Every row carries `account_number`, so filter with a `WHERE`.

## Functions

| Function | Returns |
| --- | --- |
| `accounts()` | Accounts available to the session |
| `balances([account_number])` | Cash/margin/buying-power balances (1 row per account) |
| `positions([account_number])` | Open positions |
| `transactions([account_number], [start_date], [end_date])` | Transaction history |
| `nlv_history([account_number], [lookback])` | Net-liquidating-value OHLC history (`lookback` is an `INTERVAL`) |
| `trading_status([account_number])` | Trading permissions/status (levels, PDT, margin call) |
| `margin_requirements([account_number])` | Current margin report |
| `balance_snapshots([account_number], [start_date], [end_date])` | Historical daily balance snapshots |
| `total_fees([account_number], [day])` | Total fees for a day |
| `equities(symbol)` | Equity reference data |
| `options(symbol)` | Option reference data (OCC symbols) |
| `futures(symbol)` | Futures reference data |
| `cryptocurrencies(symbol)` | Cryptocurrency reference data |
| `warrants(symbol)` | Warrant reference data |
| `all_equities([lendability])` | All active equities |
| `all_cryptocurrencies()` | All tradeable cryptocurrencies |
| `all_future_products()` | All future products (families like /ES) |
| `search(query => '…')` | Search instruments by symbol or name |
| `option_chain(underlying_symbol)` | Flattened option chain (one row per contract) |
| `future_option_chain(underlying_symbol)` | Flattened future-option chain |
| `nested_option_chain(underlying_symbol)` | One row per (expiration, strike) with call and put |
| `market_metrics(symbol)` | IV rank/percentile, beta, HV, liquidity, dividends |
| `market_snapshot(symbol, [instrument_type])` | REST bid/ask/mark/last and day OHLC/volume (works in sandbox) |
| `quotes(streamer_symbol)` | Live bid/ask snapshot; one row per input symbol (NULLs if no tick) |
| `greeks(streamer_symbol)` | Live option-greeks snapshot; one row per input symbol |
| `time_and_sales(streamer_symbol, [duration])` | Live trade prints captured over a window |
| `candles(symbol, [period], [start_time], [end_time], [extended_hours], [include_empty])` | Historical OHLC bars |
| `watchlists()` / `public_watchlists()` | Private / public watchlist entries (one row per symbol) |
| `market_calendar([exchange])` | Market holidays and half-days: `'Equity'` (default), `'CME'` or `'CFE'` |
| `market_sessions([exchanges])` | Current market status and session timing per exchange |
| `orders([account_number], [start_date], [end_date], [underlying_symbol], [status], [live])` | Order history (or today's live orders), one row per order, read-only |
| `order_legs(…same arguments…)` | Order legs with fills aggregated (filled quantity, average fill price) |
| `complex_orders([account_number], [live])` | OCO / OTOCO / OTO orders with their child order ids and statuses |
| `customer()` | The customer's name, email and account flags (never tax, address or financial data) |
| `future_contracts(product_code)` | Every listed futures contract of a product, e.g. `'ES'` |
| `future_options(symbol)` | Future-option reference data |
| `nested_future_option_chain(underlying_symbol)` | Compact future-option chain: one row per (expiration, strike) |
| `all_future_option_products()` | All option products on futures, with their underlying future product |
| `currency_pairs()` | Currency pairs and their streamer symbols |
| `quantity_precisions()` | Decimal places allowed in order quantities |
| `dividends(symbol)` | Dividend history |
| `earnings(symbol, [start_date])` | Reported EPS history |
| `earnings_report(symbol)` | Next (or latest) earnings date, time of day, consensus and actual EPS |
| `option_expiration_iv(symbol)` | Implied volatility per option expiration (IV term structure) |
| `risk_free_rate()` | tastytrade's risk-free rate (public; needs no credentials) |
| `summaries(streamer_symbol)` | Live day open/high/low/close, previous close, open interest |
| `profiles(streamer_symbol)` | Live trading status, halts, 52-week range, shares, dividends |
| `underlying_stats(streamer_symbol)` | Live option volume and put/call ratio (NULL where the feed publishes none) |
| `theo_prices(streamer_symbol)` | Live theoretical option price with the model's underlying price, delta, gamma |
| `trades(streamer_symbol)` | Live last trade: price, size, change, day volume |
| `pairs_watchlists()` | tastytrade's public pairs watchlists (one row per pair) |

`positions` also takes `include_closed`, `net_positions` and `include_marks`; `transactions`
also takes `symbol`, `underlying_symbol`, `transaction_type` and `action` filters.

All 52 functions, and the extra arguments, match the Python worker exactly. The
original 31 came first; the other 21 cover the rest of tastytrade's read API and were
added to both workers together.
Single-record endpoints (one order, one transaction) are covered by filtering the list
functions; the account alert stream is not exposed.

Optional arguments in `[brackets]` are passed by name (`period => '5m'`). The
symbol argument of the instrument, chain, metrics and streaming functions is
**positional and per-row**. Pass a literal for one symbol (`equities('SPY')`), or a
column to look up one symbol per input row, including `LATERAL`:

```sql
SELECT e.symbol, e.description
FROM (VALUES ('SPY'), ('AAPL')) t(sym), LATERAL tastytrade.main.equities(t.sym) e;

SELECT p.symbol, p.quantity, q.bid_price, q.ask_price
FROM tastytrade.main.positions() p, LATERAL tastytrade.main.quotes(p.symbol) q
WHERE p.instrument_type = 'Equity';
```

DuckDB hands a LATERAL join's input rows to the worker in batches. Each batch's
distinct symbols are fetched together: one REST request, or one DXLink capture for
the streaming functions. NULL or blank symbols, and symbols the API does not
recognize, produce no rows.

`quotes`, `greeks` and `time_and_sales` take **DXLink streamer symbols** (the
`streamer_symbol` column of `equities`, `options` and `option_chain`), which differ
from instrument symbols for options and futures. Live DXLink data needs a production
(`is_test false`) session with market-data entitlements. In the sandbox the
snapshot is empty and the worker sends a warning.

### Freshness & caching

Account data and live market data are always fetched fresh. Slow-moving reference
data is cached in the worker for a TTL (instruments 6–12 h, nested chains 1 h,
`market_metrics` 10 min, `accounts` 1 h). Non-user-scoped results also advertise
DuckDB's client-side result cache (`vgi.cache.*`) with the same TTLs. An empty or
incomplete result is never cached, since it may be a transient upstream gap.
Money and price columns are `DECIMAL(38,12)` and parsed from the API's decimal text
without passing through a float. Ratios, sizes and greeks are `DOUBLE`.

### Recipes

```sql
-- IV rank for every symbol on your watchlists
SELECT m.symbol, m.implied_volatility_index_rank, m.beta
FROM (SELECT DISTINCT symbol FROM tastytrade.main.watchlists()) w,
     LATERAL tastytrade.main.market_metrics(w.symbol) m
ORDER BY m.implied_volatility_index_rank DESC;

-- Today's 5-minute QQQ bars (incl. pre/post-market)
SELECT time, open, high, low, close, volume
FROM tastytrade.main.candles('QQQ', period => '5m') ORDER BY time;

-- Live greeks for SPY calls at the nearest expiration
SELECT c.strike_price, g.delta, g.theta, g.volatility
FROM tastytrade.main.option_chain('SPY') c,
     LATERAL tastytrade.main.greeks(c.streamer_symbol) g
WHERE c.expiration_date = (SELECT min(expiration_date) FROM tastytrade.main.option_chain('SPY'))
  AND c.option_type = 'C'
ORDER BY c.strike_price;
```

## Development

`make check` runs everything CI runs: biome and `tsc --noEmit`, the bun unit tests,
the SQL suite over the stdio, launch and HTTP transports, and the metadata check
(vgi-lint at `fail_on = "info"`).

The SQL suite (`test/sql`) runs **offline** against `test/mock_tastytrade/server.ts`,
a Bun mock of the tastytrade REST API and the DXLink websocket. `ci/run-integration.sh`
starts it and points the worker at it with `VGI_TASTYTRADE_API_URL`. The worker
honours that variable **only for a loopback URL**, so it can never redirect a
caller's credentials elsewhere.

`test/sql-live` holds the live-account tier ported from the Python worker. It needs a
sandbox or example account in your shell environment:

```bash
TASTYTRADE_CLIENT_SECRET=… TASTYTRADE_REFRESH_TOKEN=… TASTYTRADE_IS_TEST=true make test-live
```

Layout:

```
src/
  worker.ts      entry point (stdio, --unix, --http)
  cf.ts          Cloudflare Workers entry (export default { fetch })
  catalog.ts     catalog, secret type, ATTACH option, TastytradeCatalog
  api.ts         THE chokepoint: OAuth session, GET/paginate, retries, caches
  reads.ts       one function per tastytrade endpoint (records + SDK fix-ups)
  dxlink.ts      minimal read-only DXLink websocket client
  base.ts        table / per-row function plumbing, fan-out, cache metadata
  schemas.ts     Arrow schemas and value coercion per column kind
  accounts.ts instruments.ts chains.ts metrics.ts streaming.ts watchlists.ts market.ts
tests/           bun unit tests (logic, API against the mock, read-only guard)
test/sql/        offline SQL suite; test/sql-live/ live-account tier
test/mock_tastytrade/  mock REST + DXLink server
```

## Authorship & License

Written by [Query.Farm](https://query.farm). Released under the [MIT License](LICENSE).

Copyright 2026 Query Farm LLC - https://query.farm
