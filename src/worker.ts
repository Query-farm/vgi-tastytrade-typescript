/**
 * The worker entry point.
 *
 *   bin/vgi-tastytrade-worker                      # stdio: what DuckDB launches by default
 *   bin/vgi-tastytrade-worker --http --port 8000   # HTTP: for Docker / hosted deploys
 *   bin/vgi-tastytrade-worker --help
 *
 * Attach it from DuckDB, then create the credentials secret:
 *
 *   ATTACH 'tastytrade' (TYPE vgi, LOCATION '/abs/path/to/bin/vgi-tastytrade-worker');
 *   CREATE SECRET (TYPE tastytrade, client_secret '...', refresh_token '...');
 *   SELECT account_number, nickname FROM tastytrade.main.accounts();
 */

import { CATALOG, TastytradeCatalog } from "./catalog.ts";
import { serve } from "./cli.ts";
import { CATALOG_DOC_LLM, SOURCE_URL, VERSION } from "./meta.ts";

if (import.meta.main) {
  serve(CATALOG, {
    version: VERSION,
    doc: CATALOG_DOC_LLM,
    repositoryUrl: SOURCE_URL,
    catalogInterface: (catalog, registry) => new TastytradeCatalog(catalog, registry),
  });
}
