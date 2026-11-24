/**
 * Shared plumbing for the tastytrade table functions.
 *
 * Every function has the same shape: a fixed output schema, a two-phase bind
 * that asks DuckDB for the query's `tastytrade` secret (scoped to its account),
 * credential resolution in `process`, one read through `reads.ts`, and one
 * Arrow batch out.
 *
 * - {@link defineTtTable} builds a plain table function: it emits one batch and
 *   finishes (`accounts()`, `search(query => ...)`).
 * - {@link defineTtRowFunction} builds a per-row ("blended" row-transform)
 *   function whose single positional argument is a per-row input column, so
 *   one registration serves `equities('SPY')`, `FROM t, equities(t.sym)` and
 *   `LATERAL`. The extension batches a LATERAL join's input rows, so each call
 *   handles many rows: the distinct values are fetched together and the results
 *   fanned back out with `parent_rows` provenance (mandatory for any 1->N or
 *   1->0 map), in exactly one emitted batch per call.
 *
 * Slow-moving, non-user-scoped reads advertise a client-side result cache
 * (`vgi.cache.*`), never for an empty or incomplete result, which may be a
 * transient upstream gap.
 */

import type { BindRequest, BindResponse, FunctionExample } from "@query-farm/vgi";
import {
  type ArgumentConstraints,
  type CacheControl,
  cacheControlMetadata,
  defineRowTransformFunction,
  defineTableFunction,
  parentRowsMetadata,
  utf8,
  type VgiBatch,
  type VgiDataType,
  type VgiFunction,
} from "@query-farm/vgi/worker-cf";
import { type CachedRead, TTL } from "./api.ts";
import { type ApiRecord, batchFromRecords, columnsMd, columnsSchemaJson, type TableSpec } from "./schemas.ts";
import { type Credentials, resolveCredentials, SECRET_TYPE_NAME, secretScope } from "./session.ts";

/** What a function's body hands back to be emitted. */
export interface Emit {
  records: readonly (ApiRecord | null | undefined)[];
  /** Whole columns (row order) for injected or renamed columns. */
  overrides?: Record<string, readonly unknown[]>;
  /** Client-side cacheability; dropped automatically for an empty result. */
  cache?: CacheControl | null;
}

/** The context a function body runs with. */
export interface TtContext<TArgs> {
  args: TArgs;
  creds: () => Credentials;
  attachOpaqueData: Uint8Array | null;
  log: (level: "WARN" | "INFO", message: string) => void;
}

/** The client-cache advertisement for a cached read (TTL shared with the worker cache). */
export function clientCache(read: CachedRead, perValue = false): CacheControl {
  return perValue ? { ttl: TTL[read], perValue: true } : { ttl: TTL[read] };
}

/** Standard per-function tags: result-column schema plus LLM and Markdown docs. */
export function functionTags(
  description: string,
  spec: TableSpec,
  extra: { title: string; keywords: string; docLlm?: string; docMd?: string },
): Record<string, string> {
  const names = spec.names.join(", ");
  return {
    "vgi.title": extra.title,
    "vgi.keywords": JSON.stringify(
      extra.keywords
        .split(",")
        .map((k) => k.trim())
        .filter(Boolean),
    ),
    "vgi.result_columns_schema": columnsSchemaJson(spec),
    "vgi.doc_llm": extra.docLlm ?? `${description}. Returns one row per result with columns: ${names}.`,
    "vgi.doc_md": extra.docMd ?? `${description}\n\n${columnsMd(spec)}`,
  };
}

/** Add the scoped `tastytrade` secret lookup to a first-phase bind response. */
function withSecretLookup(response: BindResponse, request: BindRequest, args: unknown): BindResponse {
  if (request.resolved_secrets_provided) return response;
  const scope = secretScope(args, request.attach_opaque_data);
  return { ...response, lookup_secret_types: [SECRET_TYPE_NAME], lookup_scopes: [scope ?? ""] };
}

function emitMetadata(
  cache: CacheControl | null | undefined,
  rows: number,
  parents?: number[],
): Map<string, string> | undefined {
  let metadata = parents ? parentRowsMetadata(parents, rows) : undefined;
  if (cache && rows > 0) metadata = cacheControlMetadata(cache, metadata);
  return metadata && metadata.size > 0 ? metadata : undefined;
}

export interface TtTableConfig<TArgs> {
  name: string;
  description: string;
  spec: TableSpec;
  args?: Record<string, VgiDataType>;
  argDefaults?: Record<string, unknown>;
  argDocs?: Record<string, string>;
  argConstraints?: Record<string, ArgumentConstraints>;
  tags: Record<string, string>;
  examples: FunctionExample[];
  run: (ctx: TtContext<TArgs>) => Promise<Emit>;
}

/** A plain table function that emits one batch and finishes. */
export function defineTtTable<TArgs = Record<string, never>>(config: TtTableConfig<TArgs>): VgiFunction {
  const fn = defineTableFunction<TArgs, null>({
    name: config.name,
    description: config.description,
    args: config.args ?? {},
    argDefaults: config.argDefaults,
    argDocs: config.argDocs,
    argConstraints: config.argConstraints,
    onBind: (params) => {
      const response = withSecretLookup(
        { output_schema: config.spec.schema, opaque_data: null },
        params.bindCall,
        params.args,
      );
      return {
        outputSchema: config.spec.schema,
        lookupSecretTypes: response.lookup_secret_types,
        lookupScopes: response.lookup_scopes,
      };
    },
    process: async (params, _state, out) => {
      const attach = params.initCall.bind_call.attach_opaque_data ?? null;
      const ctx: TtContext<TArgs> = {
        args: params.args,
        creds: () => resolveCredentials(params.secrets, secretScope(params.args, attach)),
        attachOpaqueData: attach,
        log: (level, message) => out.clientLog(level, message),
      };
      const result = await config.run(ctx);
      const batch = batchFromRecords(result.records, config.spec, params.outputSchema, result.overrides);
      const metadata = emitMetadata(result.cache, batch.numRows);
      if (metadata) out.emit(batch, metadata);
      else out.emit(batch);
      out.finish();
    },
    tags: config.tags,
    examples: config.examples,
  });
  return fn;
}

/** One non-blank input value and the input row it came from. */
export interface InputRow {
  row: number;
  value: string;
}

/** The per-row inputs of a batch column, skipping NULL and blank values (trimmed). */
export function inputRows(batch: VgiBatch, column: string): InputRow[] {
  const col = batch.getChild(column) ?? batch.getChildAt(0);
  const out: InputRow[] = [];
  if (!col) return out;
  for (let row = 0; row < batch.numRows; row++) {
    const raw = col.get(row);
    if (raw === null || raw === undefined) continue;
    const value = String(raw).trim();
    if (value) out.push({ row, value });
  }
  return out;
}

/** The distinct input values, first-seen order (one API request per batch). */
export function distinctValues(inputs: readonly InputRow[]): string[] {
  return [...new Set(inputs.map((i) => i.value))];
}

/** Normalize a symbol for matching results back to inputs (case-insensitive). */
export function symbolKey(symbol: string): string {
  return symbol.trim().toUpperCase();
}

/** Group records by the normalized value of `attr`. */
export function groupBySymbol<T extends Record<string, unknown>>(
  records: readonly T[],
  attr = "symbol",
): Map<string, T[]> {
  const grouped = new Map<string, T[]>();
  for (const record of records) {
    const key = symbolKey(String(record[attr] ?? ""));
    const bucket = grouped.get(key) ?? [];
    bucket.push(record);
    grouped.set(key, bucket);
  }
  return grouped;
}

/** `cache` only if every input value got at least one result. */
export function cacheIfComplete(
  inputs: readonly InputRow[],
  results: Map<string, readonly unknown[]>,
  cache: CacheControl,
): CacheControl | null {
  return inputs.every((i) => (results.get(symbolKey(i.value))?.length ?? 0) > 0) ? cache : null;
}

/** Map per-symbol results back onto the input rows that asked for them. */
export function fanOut<T>(
  inputs: readonly InputRow[],
  results: Map<string, readonly T[]>,
): { records: T[]; parents: number[]; values: string[] } {
  const records: T[] = [];
  const parents: number[] = [];
  const values: string[] = [];
  for (const { row, value } of inputs) {
    for (const record of results.get(symbolKey(value)) ?? []) {
      records.push(record);
      parents.push(row);
      values.push(value);
    }
  }
  return { records, parents, values };
}

/** What a per-row function's body hands back. */
export interface RowEmit extends Emit {
  /** The input row of each output record. */
  parents: number[];
}

export interface TtRowConfig<TArgs> {
  name: string;
  description: string;
  spec: TableSpec;
  /** The positional per-row input column. */
  input: { name: string; doc: string };
  namedArgs?: Record<string, VgiDataType>;
  argDefaults?: Record<string, unknown>;
  argDocs?: Record<string, string>;
  argConstraints?: Record<string, ArgumentConstraints>;
  tags: Record<string, string>;
  examples: FunctionExample[];
  run: (ctx: TtContext<TArgs>, inputs: InputRow[]) => Promise<RowEmit>;
}

/** A per-row (LATERAL-capable) function keyed by one input column. */
export function defineTtRowFunction<TArgs = Record<string, never>>(config: TtRowConfig<TArgs>): VgiFunction {
  const fn = defineRowTransformFunction<TArgs, null>({
    name: config.name,
    description: config.description,
    args: { [config.input.name]: utf8() },
    namedArgs: config.namedArgs,
    argDefaults: config.argDefaults,
    argDocs: { [config.input.name]: config.input.doc, ...(config.argDocs ?? {}) },
    argConstraints: config.argConstraints,
    onBind: () => ({ outputSchema: config.spec.schema }),
    process: async (params, batch, out) => {
      const attach = params.initCall.bind_call.attach_opaque_data ?? null;
      const ctx: TtContext<TArgs> = {
        args: params.args,
        creds: () => resolveCredentials(params.secrets, secretScope(params.args, attach)),
        attachOpaqueData: attach,
        log: (level, message) => out.clientLog(level, message),
      };
      const inputs = inputRows(batch, config.input.name);
      const result = await config.run(ctx, inputs);
      const out_batch = batchFromRecords(result.records, config.spec, params.outputSchema, result.overrides);
      const metadata = emitMetadata(result.cache, out_batch.numRows, result.parents);
      if (metadata) out.emit(out_batch, metadata);
      else out.emit(out_batch);
    },
    tags: config.tags,
    examples: config.examples,
  });
  // The row-transform bind has no secret-lookup hook: add the scoped lookup here.
  const bind = fn.bind.bind(fn);
  fn.bind = async (request: BindRequest) => {
    const response = await bind(request);
    const args: Record<string, unknown> = {};
    // Named args are on the wire; the scope only needs account_number (none of the per-row functions take one).
    return withSecretLookup(response, request, args);
  };
  return fn;
}

/** Default lookback when an INTERVAL window argument is omitted (1 year). */
const DEFAULT_WINDOW_MONTHS = 12;

export interface IntervalValue {
  months: number;
  days: number;
  nanoseconds: bigint;
}

/** Normalize the SDK's representations of a MONTH_DAY_NANO interval argument. */
export function parseInterval(value: unknown): IntervalValue | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Int32Array && value.length >= 4) {
    const nanos = (BigInt(value[3] ?? 0) << 32n) | BigInt((value[2] ?? 0) >>> 0);
    return { months: value[0] ?? 0, days: value[1] ?? 0, nanoseconds: nanos };
  }
  if (Array.isArray(value) && value.length >= 3) {
    return { months: Number(value[0]), days: Number(value[1]), nanoseconds: BigInt(value[2]) };
  }
  if (typeof value === "object") {
    const v = value as Record<string, unknown>;
    if ("months" in v || "days" in v) {
      const nanos = v.nanoseconds ?? v.nanos ?? 0;
      return {
        months: Number(v.months ?? 0),
        days: Number(v.days ?? 0),
        nanoseconds: typeof nanos === "bigint" ? nanos : BigInt(Math.trunc(Number(nanos))),
      };
    }
  }
  return null;
}

/**
 * The start time `window` before `now`: months with calendar rollover (day
 * clamped to the month's length), then days and nanoseconds. A null window
 * means one year back.
 */
export function windowStartTime(window: unknown, now: Date = new Date()): Date {
  const interval = parseInterval(window);
  const months = interval ? interval.months : DEFAULT_WINDOW_MONTHS;
  const days = interval?.days ?? 0;
  const micros = interval ? interval.nanoseconds / 1000n : 0n;
  let year = now.getUTCFullYear();
  let month = now.getUTCMonth() + 1 - months;
  while (month <= 0) {
    month += 12;
    year -= 1;
  }
  while (month > 12) {
    month -= 12;
    year += 1;
  }
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const anchored = Date.UTC(
    year,
    month - 1,
    Math.min(now.getUTCDate(), lastDay),
    now.getUTCHours(),
    now.getUTCMinutes(),
    now.getUTCSeconds(),
    now.getUTCMilliseconds(),
  );
  return new Date(anchored - days * 86_400_000 - Number(micros / 1000n));
}
