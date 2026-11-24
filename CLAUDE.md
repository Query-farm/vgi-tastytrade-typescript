@AGENTS.md

# Project notes (vgi-tastytrade-typescript)

TypeScript port of the Python `vgi-tastytrade` worker (~/Development/vgi-tastytrade).
All 52 functions keep the same SQL surface as the Python worker (names, arguments, result
columns/types, error behaviour, caching). Both workers gained the 21 newer functions together.
After changes, re-run the cross-worker EXCEPT ALL parity check (59 queries) against your account.

- **Credentials only from a `tastytrade` secret.** Never read credentials from env or
  ATTACH options. The only env read is `VGI_TASTYTRADE_API_URL`, honoured only for a
  loopback URL (the offline mock). Per-account scope = `tastytrade://<account>` from the
  `account_number` arg, else the ATTACH option (carried in `attach_opaque_data`).
- **Two-phase secret bind.** `defineTtTable` returns `lookupSecretTypes`/`lookupScopes`;
  row-transform functions have no lookup hook, so `defineTtRowFunction` wraps `fn.bind`
  to add `lookup_secret_types`/`lookup_scopes` on the first bind.
- **Read-only.** All HTTP goes through `api.ts`; the only non-GET is POST /oauth/token.
  `tests/guard.test.ts` fails on any other method or an order/write endpoint.
- **SDK fix-ups the Python SDK applied** live in `reads.ts`: `<field>-effect: Debit`
  negation (`applySign`), closed accounts filtered, Future instrument_type default,
  option streamer-symbol fallback, watchlist group_name "default".
- **Per-row functions** emit exactly one batch per call with `parent_rows`; an empty
  or incomplete result never advertises `vgi.cache.*`.
- **Argument representations** (verified through Haybarn): DATE → JS `Date`;
  TIMESTAMP → number of *microseconds*; INTERVAL → `Int32Array[months, days, nanosLo, nanosHi]`;
  LIST → array.
- JSON goes through `parseJson` (keeps integers > 2^53 exact via reviver source text).
- DXLink events are validated like the SDK models (NaN required field → event skipped;
  candle OHLC NaN → 0).
- **Cloudflare Workers.** `src/cf.ts` + `wrangler.toml`; `make test-sql-cf` runs the SQL
  suite on workerd via `ci/cf-dev-worker.sh`. Every module (except `cli.ts`) imports the SDK
  from `@query-farm/vgi/worker-cf`, which resolves flechette under `workerd` and arrow-js
  under Bun. Types missing from that facade come in as `import type … from "@query-farm/vgi"`.
  On the facade, `bool`/`int32` are factories: call `bool()`, `int32()`. The root exports
  arrow-js constants with the same names, which flechette rejects ("Unsupported data type").
  Don't wrap the catalog in `CompositeCatalogInterface`: it re-frames `attach_opaque_data`,
  so the ATTACH `account_number` would be lost.
- **Orders are read-only.** The guard allows GET order reads but fails on dry-run/place/
  replace/cancel identifiers or any non-GET method. Order endpoints cap `per-page` at 200
  (transactions accept 250); order `updated-at` arrives as epoch milliseconds.
- **Customer profile** exposes identity and flags only. Never add tax number, birth date,
  addresses, phones or suitability (net worth/income): a SQL test asserts their absence.
- **VGI117 waiver:** 52 functions in one schema, kept so `tastytrade.main.<fn>` stays
  compatible with the Python worker; `vgi.categories` provides navigation.
- `risk_free_rate()` uses `publicGet` (no Authorization header); the mock rejects auth on it.
- DXLink `Underlying` events are accepted but tastytrade's feed publishes none for common
  symbols, so `underlying_stats` is usually NULL. Profile requests dxFeed's
  `high52WeekPrice`/`low52WeekPrice`, which the Python SDK's model omits.
