# Changelog

## 0.1.2

First public release with signed binaries and image. Docker health check uses
`HEAD /health` (hosted mode answers GET with 401). The nightly keeps one tracking issue,
and README-only pushes skip CI. No SQL surface change.

## 0.1.1

VGI protocol 3.4: @query-farm/vgi ~0.52.4, @query-farm/vgi-rpc ^0.30.3, tested on
Haybarn 2.0.1rc3. @query-farm/flechette forced to ^2.7.2 (per-batch dictionaries),
so enum-like columns are dictionary-encoded on Cloudflare too. No SQL surface change.

## 0.1.0

TypeScript port of the Python [vgi-tastytrade](https://github.com/Query-farm/vgi-tastytrade)
worker (0.2.x): the same 31 read-only table functions, argument names, result
schemas, credential handling (tastytrade secrets only, per-account scopes, the
`account_number` ATTACH option) and caching rules. Talks to the tastytrade REST API
and DXLink directly instead of through the Python SDK.

Extended read API (21 more functions, also added to the Python worker, same read-only guarantee):
orders, order_legs, complex_orders, customer, future_contracts, future_options,
nested_future_option_chain, all_future_option_products, currency_pairs,
quantity_precisions, dividends, earnings, earnings_report, option_expiration_iv,
risk_free_rate, summaries, profiles, underlying_stats, theo_prices, trades,
pairs_watchlists; filters on positions and transactions; futures calendars via
market_calendar(exchange => 'CME' | 'CFE'). Also runs as a Cloudflare Worker.

Targets: @query-farm/vgi 0.50 · VGI protocol 3.3 · Haybarn 2.0.0rc11 · vgi-lint-check 2.x (unpinned).
Built from vgi-starter-typescript v1.3.6.
