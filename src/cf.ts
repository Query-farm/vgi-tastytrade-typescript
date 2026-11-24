/**
 * Cloudflare Workers entry point.
 *
 * Serves the same catalog as `worker.ts` in the `export default { fetch }`
 * shape the Workers runtime expects. Every module imports the SDK through
 * `@query-farm/vgi/worker-cf`, whose `workerd` export condition selects the
 * flechette Arrow backend, so arrow-js is never bundled for the edge.
 *
 * The Worker is stateless across requests: exchange state and the ATTACH
 * payload round-trip in tokens sealed with VGI_SIGNING_KEY (a Wrangler
 * secret), which must be stable because isolates share nothing. It holds no
 * tastytrade credentials: each caller's own `tastytrade` secret arrives with
 * the query.
 *
 *   wrangler dev                      # local, on workerd
 *   wrangler secret put VGI_SIGNING_KEY && wrangler deploy
 */

import { createVgiFetch, FunctionRegistry } from "@query-farm/vgi/worker-cf";
import { CATALOG, TastytradeCatalog } from "./catalog.ts";
import { CATALOG_DOC_LLM, CATALOG_NAME, SOURCE_URL, VERSION } from "./meta.ts";

export interface Env {
  /** Stable secret, SHA-256'd to the 32-byte state-token key. */
  VGI_SIGNING_KEY?: string;
  /** State-token TTL in seconds (default 3600). */
  VGI_TOKEN_TTL?: string;
  /** CORS allowed origins (default `*`). */
  VGI_HTTP_CORS_ORIGINS?: string;
}

async function sha256(secret: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret)));
}

// One handler per isolate, rebuilt only if the signing key changes.
let cached: { key: string; handler: (req: Request) => Promise<Response> } | null = null;

async function getHandler(env: Env): Promise<(req: Request) => Promise<Response>> {
  const keyMaterial = env.VGI_SIGNING_KEY ?? "";
  if (cached && cached.key === keyMaterial) return cached.handler;
  const signingKey = keyMaterial ? await sha256(keyMaterial) : crypto.getRandomValues(new Uint8Array(32));

  const registry = new FunctionRegistry();
  for (const schema of CATALOG.schemas) for (const fn of schema.functions ?? []) registry.register(fn);
  // Not wrapped in a CompositeCatalogInterface: the composite re-frames
  // attach_opaque_data, which hides the ATTACH account_number from the functions.
  const catalogInterface = new TastytradeCatalog(CATALOG, registry);

  const handler = createVgiFetch({
    protocol: { registry, catalogInterface },
    signingKey,
    signingKeyConfigured: keyMaterial.length > 0,
    tokenTtl: env.VGI_TOKEN_TTL ? Number(env.VGI_TOKEN_TTL) : 3600,
    prefix: "",
    corsOrigins: env.VGI_HTTP_CORS_ORIGINS,
    serverId: "vgi-tastytrade-typescript",
    repositoryUrl: SOURCE_URL,
    landingInfo: { name: CATALOG_NAME, doc: CATALOG_DOC_LLM, version: VERSION },
  });
  cached = { key: keyMaterial, handler };
  return handler;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return (await getHandler(env))(request);
  },
};
