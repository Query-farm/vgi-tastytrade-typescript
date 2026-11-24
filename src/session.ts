/**
 * Credential resolution, per-account secret scoping, and the ATTACH payload.
 *
 * Credentials come from exactly one place: a DuckDB secret of type `tastytrade`
 * (`CREATE SECRET (TYPE tastytrade, client_secret '...', refresh_token '...',
 * is_test false)`), resolved per query. The worker never reads credentials from
 * its environment or from ATTACH options, on any transport, so a hosted worker
 * holds none of its own and every caller brings theirs.
 *
 * Secrets may be scoped per account, so one DuckDB session can hold several
 * accounts and ATTACH the worker once per account:
 *
 *   CREATE SECRET acct1 (TYPE tastytrade, ..., SCOPE 'tastytrade://5WX00001');
 *
 * A query's account is its `account_number` argument, else the ATTACH
 * `account_number` option. With an account, the secret whose scope best matches
 * `tastytrade://<account>` is used (an unscoped secret is the fallback, never
 * another account's scoped secret); without one, only unscoped secrets are used.
 */

import { createHash } from "node:crypto";
import { secretForScopeOfType, secretsOfType } from "@query-farm/vgi/worker-cf";

/** The DuckDB secret type that carries tastytrade credentials. */
export const SECRET_TYPE_NAME = "tastytrade";
/** Scope prefix for per-account secrets: `SCOPE 'tastytrade://<account_number>'`. */
export const SECRET_SCOPE_PREFIX = "tastytrade://";
/** The single (non-secret) ATTACH option. */
export const ATTACH_ACCOUNT_NUMBER = "account_number";

// Marks our attach_opaque_data payload, so it is distinguishable from the
// framework's random attach id and any other bytes. Same framing as the Python worker.
const ATTACH_MARKER = "vgi-tastytrade-attach-v2\u0000";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** No usable credentials could be resolved for a query. */
export class CredentialError extends Error {}

export interface Credentials {
  clientSecret: string;
  refreshToken: string;
  /** Use the certification (sandbox) environment. */
  isTest: boolean;
}

/** A stable, non-reversible cache key for credentials: the raw secret never becomes a key. */
export function credentialIdentity(creds: Credentials): string {
  return createHash("sha256").update(`oauth|${creds.isTest}|${creds.clientSecret}|${creds.refreshToken}`).digest("hex");
}

function asBool(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  return ["1", "true", "yes", "on"].includes(
    String(value ?? "")
      .trim()
      .toLowerCase(),
  );
}

function scalarStr(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

/** Credentials from one resolved `tastytrade` secret, or null when incomplete. */
export function credentialsFromSecret(secret: Record<string, unknown>): Credentials | null {
  const clientSecret = secret.client_secret || secret.provider_secret;
  const refreshToken = secret.refresh_token;
  if (!clientSecret || !refreshToken) return null;
  return {
    clientSecret: String(clientSecret),
    refreshToken: String(refreshToken),
    isTest: asBool(secret.is_test ?? false),
  };
}

/** Encode the ATTACH options into `attach_opaque_data`; null when no option was given. */
export function encodeAttachOptions(options: Record<string, unknown>): Uint8Array | null {
  const account = scalarStr(options[ATTACH_ACCOUNT_NUMBER]).trim();
  if (!account) return null;
  return encoder.encode(ATTACH_MARKER + JSON.stringify({ [ATTACH_ACCOUNT_NUMBER]: account }));
}

/** The default account carried in `attach_opaque_data`, or null for any other bytes. */
export function accountNumberFromAttach(data: Uint8Array | null | undefined): string | null {
  if (!data || data.length <= ATTACH_MARKER.length) return null;
  let text: string;
  try {
    text = decoder.decode(data);
  } catch {
    return null;
  }
  if (!text.startsWith(ATTACH_MARKER)) return null;
  try {
    const payload = JSON.parse(text.slice(ATTACH_MARKER.length));
    const account = payload?.[ATTACH_ACCOUNT_NUMBER];
    return account ? String(account) : null;
  } catch {
    return null;
  }
}

/**
 * The query's account: its `account_number` argument when set, else the ATTACH
 * default. Bind (which asks DuckDB for the secret) and process (which picks it)
 * both call this, so they always agree on the secret a query uses.
 */
export function queryAccount(args: unknown, attachOpaqueData: Uint8Array | null | undefined): string | null {
  const fromArgs = scalarStr((args as Record<string, unknown> | null)?.account_number).trim();
  return fromArgs || accountNumberFromAttach(attachOpaqueData);
}

/** The secret scope path for a query (`tastytrade://<account>`), or null for an unscoped lookup. */
export function secretScope(args: unknown, attachOpaqueData: Uint8Array | null | undefined): string | null {
  const account = queryAccount(args, attachOpaqueData);
  return account ? `${SECRET_SCOPE_PREFIX}${account}` : null;
}

/**
 * Resolve the credentials a query runs with from its resolved secrets.
 *
 * @throws CredentialError when no `tastytrade` secret carries a complete pair.
 */
export function resolveCredentials(
  secrets: Record<string, Record<string, unknown>>,
  scope: string | null,
): Credentials {
  let candidates: Record<string, unknown>[];
  if (scope === null) {
    candidates = secretsOfType(secrets, SECRET_TYPE_NAME).filter((s) => !scalarStr(s.scope));
  } else {
    const best = secretForScopeOfType(secrets, scope, SECRET_TYPE_NAME);
    candidates = best ? [best] : [];
  }
  for (const secret of candidates) {
    const creds = credentialsFromSecret(secret);
    if (creds) return creds;
  }
  const wanted = scope ? ` for scope '${scope}'` : "";
  throw new CredentialError(
    `No tastytrade credentials${wanted}. Create a DuckDB secret of type '${SECRET_TYPE_NAME}': ` +
      `CREATE SECRET (TYPE ${SECRET_TYPE_NAME}, client_secret '...', refresh_token '...', is_test false), ` +
      `optionally with SCOPE '${SECRET_SCOPE_PREFIX}<account_number>' to hold several accounts. ` +
      "Credentials are never read from the worker's environment or ATTACH options.",
  );
}
