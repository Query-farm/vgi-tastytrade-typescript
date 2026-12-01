<p align="center">
  <a href="https://query.farm">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://query.farm/media-kit/logo/wordmark-dark.svg">
      <img src="https://query.farm/media-kit/logo/wordmark-light.svg" alt="Query.Farm" width="300">
    </picture>
  </a>
</p>

<h1 align="center">Query tastytrade Accounts, Option Chains & Live Quotes in DuckDB</h1>

<p align="center">
  <a href="https://github.com/Query-farm/vgi-tastytrade-typescript/actions/workflows/ci.yml"><img src="https://github.com/Query-farm/vgi-tastytrade-typescript/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="https://github.com/Query-farm/vgi-tastytrade-typescript/releases/latest"><img src="https://img.shields.io/github/v/release/Query-farm/vgi-tastytrade-typescript?sort=semver&color=45632F" alt="Latest release"></a>
  <a href="https://query.farm/products/orchard/connectors/tastytrade/"><img src="https://img.shields.io/badge/docs-Orchard-D9A441" alt="Documentation on Orchard"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="License: MIT"></a>
  <a href="https://query.farm/vgi/"><img src="https://query.farm/media-kit/shields/vgi-worker.svg" alt="vgi worker: query.farm" height="20"></a>
</p>

<p align="center"><b>vgi-tastytrade-typescript</b> · a <a href="https://query.farm/vgi/">VGI</a> worker by <a href="https://query.farm">Query.Farm</a></p>

A **read-only** [VGI](https://query.farm/vgi) worker that exposes the
[tastytrade](https://developer.tastytrade.com) brokerage API to DuckDB SQL: your
accounts, balances, positions and transaction history, instrument reference data,
option chains, market metrics, and live quotes, greeks, candles and trade prints.

<p align="center">
  <a href="https://query.farm/products/orchard/connectors/tastytrade/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://query.farm/media-kit/products/orchard/orchard-banner-dark.png">
      <img src="https://query.farm/media-kit/products/orchard/orchard-banner-light.png" alt="Documentation and hosting on Orchard: every function and table with runnable examples; run it yourself or let Query.Farm host it" width="640">
    </picture>
  </a>
</p>

## Quick start

```sql
SET allow_extension_repositories = 'allowed';

CREATE EXTENSION REPOSITORY IF NOT EXISTS query_farm
    WITH PREFIX 'https://duckdb-extensions.query.farm';

INSTALL vgi FROM query_farm;
LOAD vgi FROM query_farm;

ATTACH 'tastytrade' AS tastytrade (
  TYPE vgi,
  LOCATION 'github-auto://Query-farm/vgi-tastytrade-typescript'
);

-- List the accounts available to the session
SELECT account_number, nickname, account_type_name
FROM tastytrade.main.accounts();

-- Net liquidating value and buying power for the default account
SELECT net_liquidating_value, equity_buying_power
FROM tastytrade.main.balances();

-- Open positions for the default account
SELECT symbol, quantity, mark FROM tastytrade.main.positions();
```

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

## Documentation

- **[Orchard: Query tastytrade Accounts, Option Chains & Live Quotes](https://query.farm/products/orchard/connectors/tastytrade/)**: every function and table, with examples you can run, and setup for each way to run the worker (release binary, signed Docker image, or your own server).
- [Catalog reference](https://query.farm/products/orchard/connectors/tastytrade/#catalog): the full list of functions and tables with their arguments and columns.
- [What is VGI?](https://query.farm/vgi/): the protocol that connects workers like this one to DuckDB.

<p align="center">
  <a href="https://query.farm/vgi/"><img src="https://query.farm/media-kit/products/vgi/vgi-logo.png" alt="VGI: Vector Gateway Interface" width="160"></a>
</p>

## Development

```bash
TASTYTRADE_CLIENT_SECRET=… TASTYTRADE_REFRESH_TOKEN=… TASTYTRADE_IS_TEST=true make test-live
```

## License

MIT, see [LICENSE](LICENSE). Written by [Query.Farm](https://query.farm).

Copyright 2026 Query Farm LLC - https://query.farm
