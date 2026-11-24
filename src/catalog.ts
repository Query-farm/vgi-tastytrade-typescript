/**
 * Assemble the functions into the `tastytrade` catalog DuckDB attaches.
 *
 * Each domain module's functions get that domain's `vgi.category`, and each
 * function's examples are mirrored into a `vgi.example_queries` tag (the
 * extension surfaces `examples` without their descriptions).
 *
 * `TastytradeCatalog` adds the one ATTACH option, a default `account_number`,
 * carried in `attach_opaque_data` (never credentials, which come only from a
 * `tastytrade` secret), and advertises the worker's implementation/data version.
 */

import type { SecretTypeDescriptor } from "@query-farm/vgi";
import {
  type AttachOptionSpec,
  bool,
  type CatalogAttachResult,
  type CatalogDescriptor,
  type CatalogInfo,
  type FunctionRegistry,
  field,
  ReadOnlyCatalogInterface,
  schema,
  utf8,
  type VgiFunction,
} from "@query-farm/vgi/worker-cf";
import { ACCOUNT_FUNCTIONS } from "./accounts.ts";
import { CHAIN_FUNCTIONS } from "./chains.ts";
import { INSTRUMENT_FUNCTIONS } from "./instruments.ts";
import { MARKET_FUNCTIONS } from "./market.ts";
import {
  CATALOG_COMMENT,
  CATALOG_NAME,
  CATALOG_TAGS,
  type Category,
  SCHEMA_COMMENT,
  SCHEMA_EXAMPLE_QUERIES,
  SCHEMA_TAGS,
  SOURCE_URL,
  VERSION,
} from "./meta.ts";
import { MARKET_METRIC_FUNCTIONS } from "./metrics.ts";
import { ORDER_FUNCTIONS } from "./orders.ts";
import { ATTACH_ACCOUNT_NUMBER, encodeAttachOptions, SECRET_TYPE_NAME } from "./session.ts";
import { STREAMING_FUNCTIONS } from "./streaming.ts";
import { WATCHLIST_FUNCTIONS } from "./watchlists.ts";

const BY_CATEGORY: [VgiFunction[], Category][] = [
  [ACCOUNT_FUNCTIONS, "account"],
  [ORDER_FUNCTIONS, "account"],
  [INSTRUMENT_FUNCTIONS, "instruments"],
  [CHAIN_FUNCTIONS, "options"],
  [MARKET_METRIC_FUNCTIONS, "market-data"],
  [STREAMING_FUNCTIONS, "market-data"],
  [WATCHLIST_FUNCTIONS, "watchlists"],
  [MARKET_FUNCTIONS, "calendar"],
];

for (const [functions, category] of BY_CATEGORY) {
  for (const fn of functions) {
    fn.meta.tags = {
      ...fn.meta.tags,
      "vgi.category": category,
      "vgi.example_queries": JSON.stringify(
        (fn.meta.examples ?? []).map((ex) => ({ sql: ex.sql, description: ex.description })),
      ),
    };
  }
}

export const FUNCTIONS: VgiFunction[] = BY_CATEGORY.flatMap(([functions]) => functions);

const redacted = (doc: string) =>
  new Map([
    ["redact", "true"],
    ["vgi_doc", doc],
  ]);

/** The DuckDB secret type carrying tastytrade OAuth credentials: the only credential source. */
export const TASTYTRADE_SECRET: SecretTypeDescriptor = {
  name: SECRET_TYPE_NAME,
  description: "Tastytrade OAuth credentials (client_secret, refresh_token, optional is_test)",
  schema: schema(
    [
      field(
        "client_secret",
        utf8(),
        true,
        redacted("OAuth client (provider) secret of your tastytrade API application."),
      ),
      field("refresh_token", utf8(), true, redacted("Long-lived OAuth refresh token for your tastytrade login.")),
      field(
        "is_test",
        bool(),
        true,
        new Map([["vgi_doc", "true for the certification (sandbox) environment; defaults to false (production)."]]),
      ),
    ],
    new Map([["vgi_doc_url", `${SOURCE_URL}#credentials`]]),
  ),
};

export const ATTACH_OPTIONS: AttachOptionSpec[] = [
  {
    name: ATTACH_ACCOUNT_NUMBER,
    description: "Default account number for account-scoped functions (else all accounts are queried)",
    type: utf8(),
    default: "",
  },
];

export const CATALOG: CatalogDescriptor = {
  name: CATALOG_NAME,
  comment: CATALOG_COMMENT,
  sourceUrl: SOURCE_URL,
  tags: CATALOG_TAGS,
  secretTypes: [TASTYTRADE_SECRET],
  attachOptions: ATTACH_OPTIONS,
  schemas: [
    {
      path: ["main"],
      comment: SCHEMA_COMMENT,
      functions: FUNCTIONS,
      tags: { ...SCHEMA_TAGS, "vgi.example_queries": JSON.stringify(SCHEMA_EXAMPLE_QUERIES) },
    },
  ],
};

/** Read-only catalog that carries the ATTACH account default and reports versions. */
export class TastytradeCatalog extends ReadOnlyCatalogInterface {
  constructor(descriptor: CatalogDescriptor, registry: FunctionRegistry) {
    super(descriptor, registry);
  }

  override catalogsInfo(): CatalogInfo[] {
    return super.catalogsInfo().map((info) => ({
      ...info,
      implementation_version: VERSION,
      data_version_spec: `==${VERSION}`,
    }));
  }

  override async attach(
    name: string,
    options?: Record<string, unknown>,
    dataVersionSpec?: string | null,
    implementationVersion?: string | null,
    clientCapabilities?: Uint8Array | null,
  ): Promise<CatalogAttachResult> {
    const base = await super.attach(name, options, dataVersionSpec, implementationVersion, clientCapabilities);
    const payload = encodeAttachOptions(options ?? {});
    return {
      ...base,
      resolved_data_version: VERSION,
      resolved_implementation_version: VERSION,
      ...(payload ? { attach_opaque_data: payload } : {}),
    };
  }
}
