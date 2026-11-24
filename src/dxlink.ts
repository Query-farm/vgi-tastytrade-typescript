/**
 * A minimal, read-only DXLink client for one-shot market-data captures.
 *
 * DXLink is tastytrade's websocket market-data feed (dxFeed). A capture:
 *
 *  1. GET /api-quote-tokens for a streamer token and websocket URL;
 *  2. SETUP, then AUTH when the server reports UNAUTHORIZED, until AUTHORIZED;
 *  3. CHANNEL_REQUEST a FEED channel, wait for CHANNEL_OPENED, FEED_SETUP it
 *     with the event fields we want in COMPACT format;
 *  4. FEED_SUBSCRIPTION the symbols, then read FEED_DATA until the window ends.
 *
 * Connect and subscribe are each bounded by {@link STREAM_CONNECT_TIMEOUT_MS} and
 * the close by {@link STREAM_CLOSE_TIMEOUT_MS}; a function's own collection
 * window starts only after it subscribed, so a slow tail degrades to a partial
 * snapshot (NULL rows) rather than a failed query.
 *
 * Events are validated like the Python SDK's models: an event missing a
 * required field (dxFeed sends "NaN" for absent values) is skipped, e.g. a quote
 * without a bid or ask. Candle OHLC values that are absent become 0.
 */

import { log } from "./log.ts";
import { quoteToken } from "./reads.ts";
import type { Credentials } from "./session.ts";

export const DXLINK_VERSION = "0.1-DXF-JS/0.3.0";
export const STREAM_CONNECT_TIMEOUT_MS = 10_000;
export const STREAM_CLOSE_TIMEOUT_MS = 3_000;
/** Worst-case connect + subscribe + close, added to a capture's window for its overall bound. */
export const STREAM_BUFFER_MS = 2 * STREAM_CONNECT_TIMEOUT_MS + STREAM_CLOSE_TIMEOUT_MS + 2_000;
const KEEPALIVE_MS = 30_000;

export type EventType =
  | "Quote"
  | "Greeks"
  | "Candle"
  | "TimeAndSale"
  | "Summary"
  | "Profile"
  | "Underlying"
  | "TheoPrice"
  | "Trade";

/** One decoded DXLink event, keyed by dxFeed's camelCase field names. */
export type DxEvent = Record<string, unknown> & { eventSymbol: string };

/** Fields requested per event type (the SDK's model fields, in its order). */
export const EVENT_FIELDS: Record<EventType, readonly string[]> = {
  Quote: [
    "eventSymbol",
    "eventTime",
    "sequence",
    "timeNanoPart",
    "bidTime",
    "bidExchangeCode",
    "askTime",
    "askExchangeCode",
    "bidPrice",
    "askPrice",
    "bidSize",
    "askSize",
  ],
  Greeks: [
    "eventSymbol",
    "eventTime",
    "eventFlags",
    "index",
    "time",
    "sequence",
    "price",
    "volatility",
    "delta",
    "gamma",
    "theta",
    "rho",
    "vega",
  ],
  Candle: [
    "eventSymbol",
    "eventTime",
    "eventFlags",
    "index",
    "time",
    "sequence",
    "count",
    "volume",
    "vwap",
    "bidVolume",
    "askVolume",
    "impVolatility",
    "openInterest",
    "open",
    "high",
    "low",
    "close",
  ],
  TimeAndSale: [
    "eventSymbol",
    "eventTime",
    "eventFlags",
    "index",
    "time",
    "timeNanoPart",
    "sequence",
    "exchangeCode",
    "price",
    "size",
    "bidPrice",
    "askPrice",
    "tradeThroughExempt",
    "aggressorSide",
    "spreadLeg",
    "extendedTradingHours",
    "validTick",
    "type",
  ],
  Summary: [
    "eventSymbol",
    "eventTime",
    "dayId",
    "dayClosePriceType",
    "prevDayId",
    "prevDayClosePriceType",
    "openInterest",
    "dayOpenPrice",
    "dayHighPrice",
    "dayLowPrice",
    "dayClosePrice",
    "prevDayClosePrice",
    "prevDayVolume",
  ],
  Profile: [
    "eventSymbol",
    "eventTime",
    "description",
    "shortSaleRestriction",
    "tradingStatus",
    "haltStartTime",
    "haltEndTime",
    "exDividendDayId",
    "statusReason",
    "beta",
    "shares",
    "highLimitPrice",
    "lowLimitPrice",
    "earningsPerShare",
    "exDividendAmount",
    "dividendFrequency",
    "freeFloat",
    // Not in the Python SDK's model, but part of dxFeed's Profile event.
    "high52WeekPrice",
    "low52WeekPrice",
  ],
  Underlying: [
    "eventSymbol",
    "eventTime",
    "eventFlags",
    "index",
    "time",
    "sequence",
    "volatility",
    "frontVolatility",
    "backVolatility",
    "callVolume",
    "putVolume",
    "optionVolume",
    "putCallRatio",
  ],
  TheoPrice: [
    "eventSymbol",
    "eventTime",
    "eventFlags",
    "index",
    "time",
    "sequence",
    "price",
    "underlyingPrice",
    "delta",
    "gamma",
    "dividend",
    "interest",
  ],
  Trade: [
    "eventSymbol",
    "eventTime",
    "time",
    "timeNanoPart",
    "sequence",
    "exchangeCode",
    "dayId",
    "tickDirection",
    "extendedTradingHours",
    "price",
    "change",
    "size",
    "dayVolume",
    "dayTurnover",
  ],
};

/** Fields an event must carry to be kept (the SDK model's required fields). */
const REQUIRED: Record<EventType, readonly string[]> = {
  Quote: EVENT_FIELDS.Quote.filter((f) => f !== "bidSize" && f !== "askSize"),
  Greeks: EVENT_FIELDS.Greeks,
  Candle: ["eventSymbol", "eventTime", "eventFlags", "index", "time", "sequence", "count"],
  TimeAndSale: EVENT_FIELDS.TimeAndSale,
  Summary: [
    "eventSymbol",
    "eventTime",
    "dayId",
    "dayClosePriceType",
    "prevDayId",
    "prevDayClosePriceType",
    "openInterest",
  ],
  Profile: [
    "eventSymbol",
    "eventTime",
    "description",
    "shortSaleRestriction",
    "tradingStatus",
    "haltStartTime",
    "haltEndTime",
    "exDividendDayId",
  ],
  Underlying: EVENT_FIELDS.Underlying,
  TheoPrice: EVENT_FIELDS.TheoPrice,
  Trade: [
    "eventSymbol",
    "eventTime",
    "time",
    "timeNanoPart",
    "sequence",
    "exchangeCode",
    "dayId",
    "tickDirection",
    "extendedTradingHours",
    "price",
  ],
};

/** Fields whose absent value takes a default instead of dropping the event. */
const DEFAULTS: Record<EventType, Record<string, unknown>> = {
  Quote: { bidSize: 0, askSize: 0 },
  Greeks: {},
  Candle: { open: 0, high: 0, low: 0, close: 0 },
  TimeAndSale: {},
  Summary: {},
  Profile: {},
  Underlying: {},
  TheoPrice: {},
  Trade: {},
};

const ABSENT = new Set(["NaN", "Infinity", "-Infinity"]);

/** Normalize and validate one raw event; null when the SDK would have skipped it. */
export function validateEvent(type: EventType, raw: Record<string, unknown>): DxEvent | null {
  const event: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    const absent = value === null || value === undefined || (typeof value === "string" && ABSENT.has(value));
    event[key] = absent ? (DEFAULTS[type][key] ?? null) : value;
  }
  for (const [key, value] of Object.entries(DEFAULTS[type])) if (event[key] === undefined) event[key] = value;
  for (const field of REQUIRED[type]) if (event[field] === null || event[field] === undefined) return null;
  if (typeof event.eventSymbol !== "string") return null;
  return event as DxEvent;
}

/** Decode a COMPACT FEED_DATA payload: `[type, [v1, v2, ...], type, [...], ...]`. */
export function decodeCompact(
  data: unknown[],
  fieldsFor: (type: string) => readonly string[] | undefined,
): { type: string; event: Record<string, unknown> }[] {
  const out: { type: string; event: Record<string, unknown> }[] = [];
  for (let i = 0; i + 1 < data.length; i += 2) {
    const type = data[i];
    const values = data[i + 1];
    if (typeof type !== "string" || !Array.isArray(values)) continue;
    const fields = fieldsFor(type);
    if (!fields || fields.length === 0) continue;
    for (let offset = 0; offset + fields.length <= values.length; offset += fields.length) {
      const event: Record<string, unknown> = {};
      fields.forEach((field, j) => {
        event[field] = values[offset + j];
      });
      out.push({ type, event });
    }
  }
  return out;
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** One DXLink websocket session. Construct with {@link DXLinkStreamer.open}. */
export class DXLinkStreamer {
  private readonly queues = new Map<EventType, DxEvent[]>();
  private readonly waiters = new Map<EventType, () => void>();
  private readonly channels = new Map<EventType, number>();
  private readonly opened = new Map<number, () => void>();
  private readonly feedFields = new Map<string, readonly string[]>();
  private nextChannel = 1;
  private failure: Error | null = null;
  private keepalive: ReturnType<typeof setInterval> | undefined;

  private constructor(private readonly ws: WebSocket) {}

  /** Connect and authorize, bounded by {@link STREAM_CONNECT_TIMEOUT_MS}. */
  static async open(creds: Credentials): Promise<DXLinkStreamer> {
    const connect = async (): Promise<DXLinkStreamer> => {
      const { token, dxlinkUrl } = await quoteToken(creds);
      const ws = new WebSocket(dxlinkUrl);
      const streamer = new DXLinkStreamer(ws);
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => {
          streamer.send({
            type: "SETUP",
            channel: 0,
            keepaliveTimeout: 60,
            acceptKeepaliveTimeout: 60,
            version: DXLINK_VERSION,
          });
        });
        ws.addEventListener("message", (ev) => {
          let message: Record<string, unknown>;
          try {
            message = JSON.parse(String(ev.data));
          } catch {
            return;
          }
          if (message.type === "AUTH_STATE") {
            if (message.state === "UNAUTHORIZED") streamer.send({ type: "AUTH", channel: 0, token });
            else if (message.state === "AUTHORIZED") resolve();
          } else if (message.type === "ERROR") {
            const err = new Error(`Fatal streamer error: ${message.message ?? message.error ?? "unknown"}`);
            streamer.fail(err);
            reject(err);
          } else {
            streamer.handle(message);
          }
        });
        ws.addEventListener("error", () => {
          const err = new Error(`DXLink websocket error (${dxlinkUrl})`);
          streamer.fail(err);
          reject(err);
        });
        ws.addEventListener("close", (ev) => {
          const err =
            ev.code === 1009
              ? new Error("Subscription message too long! Try reducing the number of symbols.")
              : new Error(`DXLink websocket closed (code ${ev.code})`);
          streamer.fail(err);
          reject(err);
        });
      });
      streamer.keepalive = setInterval(() => streamer.send({ type: "KEEPALIVE", channel: 0 }), KEEPALIVE_MS);
      return streamer;
    };
    const pending = connect();
    try {
      return await withTimeout(
        pending,
        STREAM_CONNECT_TIMEOUT_MS,
        `DXLink streamer did not connect within ${STREAM_CONNECT_TIMEOUT_MS / 1000}s`,
      );
    } catch (err) {
      // A late connect must not leak its socket.
      pending.then((s) => s.close()).catch(() => {});
      throw err;
    }
  }

  private send(message: Record<string, unknown>): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
  }

  private fail(err: Error): void {
    if (!this.failure) this.failure = err;
    for (const wake of this.waiters.values()) wake();
    this.waiters.clear();
  }

  private handle(message: Record<string, unknown>): void {
    switch (message.type) {
      case "CHANNEL_OPENED": {
        const wake = this.opened.get(Number(message.channel));
        if (wake) wake();
        break;
      }
      case "FEED_CONFIG": {
        // The server states the field order it actually uses.
        const fields = message.eventFields as Record<string, string[]> | undefined;
        if (fields) for (const [type, list] of Object.entries(fields)) this.feedFields.set(type, list);
        break;
      }
      case "FEED_DATA": {
        const data = message.data;
        if (!Array.isArray(data) || data.length === 0) break;
        const decoded =
          typeof data[0] === "object" && data[0] !== null && !Array.isArray(data[0])
            ? (data as Record<string, unknown>[]).map((event) => ({ type: String(event.eventType ?? ""), event }))
            : decodeCompact(data, (type) => this.feedFields.get(type) ?? EVENT_FIELDS[type as EventType]);
        for (const { type, event } of decoded) {
          if (!(type in EVENT_FIELDS)) continue;
          const valid = validateEvent(type as EventType, event);
          if (!valid) continue;
          const queue = this.queues.get(type as EventType) ?? [];
          queue.push(valid);
          this.queues.set(type as EventType, queue);
          const wake = this.waiters.get(type as EventType);
          if (wake) {
            this.waiters.delete(type as EventType);
            wake();
          }
        }
        break;
      }
      case "CHANNEL_CLOSED":
      case "SETUP":
      case "KEEPALIVE":
        break;
      default:
        log.debug(`DXLink: unhandled message ${JSON.stringify(message).slice(0, 200)}`);
    }
  }

  private async channel(type: EventType): Promise<number> {
    const existing = this.channels.get(type);
    if (existing !== undefined) return existing;
    const channel = this.nextChannel;
    this.nextChannel += 2;
    this.channels.set(type, channel);
    const opened = new Promise<void>((resolve) => this.opened.set(channel, resolve));
    this.send({ type: "CHANNEL_REQUEST", channel, service: "FEED", parameters: { contract: "AUTO" } });
    await opened;
    this.send({
      type: "FEED_SETUP",
      channel,
      acceptAggregationPeriod: 0.1,
      acceptDataFormat: "COMPACT",
      acceptEventFields: { [type]: EVENT_FIELDS[type] },
    });
    return channel;
  }

  private async bounded(work: Promise<void>): Promise<void> {
    await withTimeout(
      work,
      STREAM_CONNECT_TIMEOUT_MS,
      `DXLink subscribe did not complete within ${STREAM_CONNECT_TIMEOUT_MS / 1000}s`,
    );
    if (this.failure) throw this.failure;
  }

  /** Subscribe `symbols` to an event type. */
  async subscribe(type: EventType, symbols: readonly string[]): Promise<void> {
    await this.bounded(
      (async () => {
        const channel = await this.channel(type);
        this.send({ type: "FEED_SUBSCRIPTION", channel, add: symbols.map((symbol) => ({ symbol, type })) });
      })(),
    );
  }

  /**
   * Subscribe to candles: `SYMBOL{=period}` (extended hours) or
   * `SYMBOL{=period,tho=true}` (regular hours only), replaying from `fromTimeMs`.
   */
  async subscribeCandle(
    symbols: readonly string[],
    period: string,
    fromTimeMs: number,
    extendedHours: boolean,
  ): Promise<void> {
    await this.bounded(
      (async () => {
        const channel = await this.channel("Candle");
        this.send({
          type: "FEED_SUBSCRIPTION",
          channel,
          add: symbols.map((ticker) => ({
            symbol: extendedHours ? `${ticker}{=${period}}` : `${ticker}{=${period},tho=true}`,
            type: "Candle",
            fromTime: fromTimeMs,
          })),
        });
      })(),
    );
  }

  /** The next event of `type`, or null when none arrives within `timeoutMs`. */
  async next(type: EventType, timeoutMs: number): Promise<DxEvent | null> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const queue = this.queues.get(type);
      if (queue && queue.length > 0) return queue.shift() ?? null;
      if (this.failure) throw this.failure;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return null;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.waiters.delete(type);
          resolve();
        }, remaining);
        this.waiters.set(type, () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  /** Close the socket (best effort; never throws). */
  close(): void {
    clearInterval(this.keepalive);
    try {
      this.ws.close();
    } catch {
      // already closed
    }
  }
}

/** Run `body` with a connected streamer, always closing it; bounded overall by `overallMs`. */
async function withStreamer<T>(
  creds: Credentials,
  overallMs: number,
  body: (s: DXLinkStreamer) => Promise<T>,
): Promise<T> {
  const work = (async () => {
    const streamer = await DXLinkStreamer.open(creds);
    try {
      return await body(streamer);
    } finally {
      streamer.close();
    }
  })();
  return withTimeout(work, overallMs, `tastytrade streaming call exceeded ${overallMs / 1000}s`);
}

/**
 * The most recent event per symbol, collected until every symbol reported or
 * `windowMs` elapsed: a partial snapshot rather than blocking on a quiet market.
 */
export function eventSnapshot(
  creds: Credentials,
  type: EventType,
  symbols: readonly string[],
  windowMs: number,
): Promise<Map<string, DxEvent>> {
  return withStreamer(creds, windowMs + STREAM_BUFFER_MS, async (streamer) => {
    const latest = new Map<string, DxEvent>();
    const wanted = new Set(symbols);
    await streamer.subscribe(type, symbols);
    const deadline = Date.now() + windowMs;
    while (latest.size < wanted.size) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const event = await streamer.next(type, remaining);
      if (!event) break;
      latest.set(event.eventSymbol, event);
    }
    return latest;
  });
}

/** Every event of `type` for `symbols` over a fixed `durationMs` window (time & sale prints). */
export function collectEvents(
  creds: Credentials,
  type: EventType,
  symbols: readonly string[],
  durationMs: number,
): Promise<DxEvent[]> {
  return withStreamer(creds, durationMs + STREAM_BUFFER_MS, async (streamer) => {
    const collected: DxEvent[] = [];
    await streamer.subscribe(type, symbols);
    const deadline = Date.now() + durationMs;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const event = await streamer.next(type, remaining);
      if (!event) break;
      collected.push(event);
    }
    return collected;
  });
}

export interface CandleRequest {
  symbols: readonly string[];
  period: string;
  startMs: number;
  /** Inclusive; null runs to the latest candle. */
  endMs: number | null;
  extendedHours: boolean;
  timeoutMs?: number;
  quietMs?: number;
}

/**
 * The historical candles DXLink replays for `symbols` in `[startMs, endMs]`.
 *
 * The subscription's `fromTime` sets the snapshot start; there is no "to", and
 * dxFeed delivers newest-first, so `endMs` is a client-side filter. Reading stops
 * once the stream is quiet for `quietMs` (snapshot delivered) or `timeoutMs`
 * elapses. Each (symbol, bucket) keeps its latest event, so live re-emissions of
 * a forming bar collapse to one row. Sorted by symbol, then time.
 */
export function candleHistory(creds: Credentials, req: CandleRequest): Promise<DxEvent[]> {
  const timeoutMs = req.timeoutMs ?? 20_000;
  const quietMs = req.quietMs ?? 2_000;
  return withStreamer(creds, timeoutMs + STREAM_BUFFER_MS, async (streamer) => {
    const collected = new Map<string, DxEvent>();
    await streamer.subscribeCandle(req.symbols, req.period, req.startMs, req.extendedHours);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const event = await streamer.next("Candle", Math.min(quietMs, remaining));
      if (!event) {
        if (collected.size > 0) break;
        continue;
      }
      const time = Number(event.time);
      if (time < req.startMs || (req.endMs !== null && time > req.endMs)) continue;
      collected.set(`${event.eventSymbol}\u0000${time}`, event);
    }
    return [...collected.values()].sort((a, b) =>
      a.eventSymbol < b.eventSymbol ? -1 : a.eventSymbol > b.eventSymbol ? 1 : Number(a.time) - Number(b.time),
    );
  });
}
