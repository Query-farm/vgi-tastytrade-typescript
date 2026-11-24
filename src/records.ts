/**
 * Raw API records and the model fix-ups the Python SDK applies on parse.
 *
 * The REST API's JSON keys are kebab-case; the worker's columns use the
 * snake_case attribute names of the Python SDK's models, so a record is keyed by
 * those once (`snakeRecord`). The API also never sends negative amounts: a
 * debit is a positive number plus a sibling `<field>-effect: "Debit"`.
 * `applySign` negates those fields, exactly as the SDK's model validators do,
 * so balances, fees and P/L carry their sign in SQL.
 */

/**
 * `JSON.parse` that keeps integers beyond 2^53 exact (as bigint) instead of
 * rounding them, e.g. 19-digit order ids. Uses the reviver's source text.
 */
export function parseJson(text: string, reviver?: (key: string, value: unknown) => unknown): unknown {
  return JSON.parse(text, function (this: unknown, key: string, value: unknown, context?: { source?: string }) {
    let v = value;
    if (
      typeof v === "number" &&
      Number.isInteger(v) &&
      !Number.isSafeInteger(v) &&
      context?.source &&
      /^-?\d+$/.test(context.source)
    ) {
      v = BigInt(context.source);
    }
    return reviver ? reviver.call(this, key, v) : v;
  } as (key: string, value: unknown) => unknown);
}

/** One API object keyed by column (snake_case) names. */
export type ApiRecord = Record<string, unknown>;

/** Re-key one level of an API object from kebab-case to snake_case. */
export function snakeRecord(obj: Record<string, unknown>): ApiRecord {
  const out: ApiRecord = {};
  for (const [key, value] of Object.entries(obj)) out[key.replaceAll("-", "_")] = value;
  return out;
}

function negateAbs(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  const text = String(value).trim();
  if (!text) return value;
  const abs = text.replace(/^[+-]/, "");
  return /^0*(\.0*)?$/.test(abs) ? abs : `-${abs}`;
}

/**
 * Negate each `field` whose `<field>_effect` is "Debit" (in place; returns the
 * record). Values stay decimal text, so no precision is lost.
 */
export function applySign(record: ApiRecord, fields: readonly string[]): ApiRecord {
  for (const field of fields) {
    if (record[`${field}_effect`] === "Debit" && record[field] !== undefined && record[field] !== null) {
      record[field] = negateAbs(record[field]);
    }
  }
  return record;
}
