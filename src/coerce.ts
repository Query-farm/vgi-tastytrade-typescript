/**
 * Value coercion from tastytrade JSON to the Arrow types the schemas declare.
 *
 * The REST API sends most numbers as decimal strings ("123.45"), timestamps as
 * ISO-8601 strings in a few spellings ("2026-08-31T07:00:00.000+00:00",
 * "2026-08-31 07:00:00+00"), and dates as "YYYY-MM-DD". DXLink sends JSON
 * numbers, or the strings "NaN" / "Infinity" for absent values. Everything here
 * maps an unparseable or non-finite value to `null`, never to a wrong number.
 *
 * Money and price columns are DECIMAL(38,12): {@link parseDecimal} turns the
 * decimal text into an unscaled bigint at that scale with round-half-even, so
 * cash values reconcile exactly instead of passing through a float.
 */

/** Strings DXLink uses for an absent numeric field. */
const NON_FINITE = new Set(["NaN", "Infinity", "-Infinity", "+Infinity"]);

/** Plain decimal or scientific notation, as `Decimal(str)` accepts it. */
const DECIMAL_RE = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;

/**
 * Parse a decimal value to an unscaled bigint at `scale` fractional digits,
 * rounding half to even (Python's `Decimal.quantize(..., ROUND_HALF_EVEN)`).
 *
 * Accepts decimal strings, finite numbers and bigints; returns null for null,
 * blank, non-finite or malformed input.
 */
export function parseDecimal(value: unknown, scale: number): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value * 10n ** BigInt(scale);
  let text: string;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    text = String(value);
  } else if (typeof value === "string") {
    text = value.trim();
  } else {
    return null;
  }
  if (!text || NON_FINITE.has(text)) return null;
  const m = DECIMAL_RE.exec(text);
  if (!m) return null;
  const [, sign = "", intPart = "", fracPart = "", expPart] = m;
  if (!intPart && !fracPart) return null;
  const exponent = expPart ? Number(expPart) : 0;
  const digits = (intPart + fracPart).replace(/^0+(?=\d)/, "") || "0";
  // value = digits * 10^(exponent - fracPart.length); target = value * 10^scale.
  const shift = exponent - fracPart.length + scale;
  let unscaled: bigint;
  if (shift >= 0) {
    unscaled = BigInt(digits) * 10n ** BigInt(shift);
  } else {
    const divisor = 10n ** BigInt(-shift);
    const whole = BigInt(digits);
    const quotient = whole / divisor;
    const remainder = whole % divisor;
    const twice = remainder * 2n;
    let rounded = quotient;
    if (twice > divisor || (twice === divisor && quotient % 2n === 1n)) rounded += 1n;
    unscaled = rounded;
  }
  return sign === "-" ? -unscaled : unscaled;
}

/** A float from a number or numeric string; null when absent or non-finite. */
export function toFloat(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string") {
    const text = value.trim();
    if (!text || NON_FINITE.has(text) || !DECIMAL_RE.test(text)) return null;
    const n = Number(text);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** An integer (truncated toward zero, like `int(Decimal)`); null when absent. */
export function toInt(value: unknown): number | null {
  if (typeof value === "boolean") return value ? 1 : 0;
  const n = toFloat(value);
  return n === null ? null : Math.trunc(n);
}

/** A BIGINT value; null when absent. Integers beyond 2^53 keep full precision. */
export function toBigInt(value: unknown): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value;
  if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) return BigInt(value.trim());
  const n = toInt(value);
  return n === null ? null : BigInt(n);
}

/** A boolean from a JSON boolean or a "true"/"false"-style string. */
export function toBool(value: unknown): boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (["true", "1", "yes", "on", "t", "y"].includes(text)) return true;
    if (["false", "0", "no", "off", "f", "n"].includes(text)) return false;
  }
  return null;
}

/** A string, or null for null/undefined. Non-strings are stringified. */
export function toStr(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === "string" ? value : String(value);
}

const ISO_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?\s*(Z|z|[+-]\d{2}(?::?\d{2})?)?$/;

/**
 * Microseconds since the epoch (UTC) for an ISO-8601 timestamp string, a
 * `Date`, or epoch milliseconds. A string without an offset is UTC, as the
 * Python worker treats naive timestamps.
 */
export function toTimestampMicros(value: unknown): bigint | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : BigInt(value.getTime()) * 1000n;
  if (typeof value === "number") return Number.isFinite(value) ? BigInt(Math.round(value)) * 1000n : null;
  if (typeof value !== "string") return null;
  const m = ISO_RE.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d, h = "0", mi = "0", s = "0", frac = "", tz] = m;
  const ms = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  if (Number.isNaN(ms)) return null;
  let offsetMinutes = 0;
  if (tz && tz !== "Z" && tz !== "z") {
    const sign = tz.startsWith("-") ? -1 : 1;
    const digits = tz.slice(1).replace(":", "");
    offsetMinutes = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4) || "0"));
  }
  const micros = BigInt(ms - offsetMinutes * 60_000) * 1000n + BigInt(`${frac}000000`.slice(0, 6));
  return micros;
}

/**
 * A DATE value (a JS `Date` at UTC midnight) from "YYYY-MM-DD", from the date
 * part of a timestamp string as written, or from a `Date`.
 */
export function toDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
  }
  if (typeof value !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim());
  if (!m) return null;
  const date = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return Number.isNaN(date.getTime()) ? null : date;
}

/** "YYYY-MM-DD" for a Date (UTC). */
export function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** Today's date in New York, as the tastytrade API counts business days. */
export function todayInNewYork(now: Date = new Date()): Date {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  return toDate(parts) ?? toDate(isoDate(now)) ?? now;
}
