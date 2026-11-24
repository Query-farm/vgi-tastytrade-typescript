// The REST client and endpoint wrappers against the offline mock, in process.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { API_URL, API_URL_OVERRIDE_ENV, baseUrl, CACHE, CERT_URL, SESSION_CACHE } from "../src/api.ts";
import { eventSnapshot } from "../src/dxlink.ts";
import * as api from "../src/reads.ts";

const ROOT = join(import.meta.dir, "..");
const creds = { clientSecret: "test-secret", refreshToken: "test-refresh", isTest: true };
let mock: ReturnType<typeof Bun.spawn>;
let saved: string | undefined;

beforeAll(async () => {
  mock = Bun.spawn([process.execPath, join(ROOT, "test", "mock_tastytrade", "server.ts")], {
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = (mock.stdout as ReadableStream<Uint8Array>).getReader();
  let text = "";
  while (!text.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) break;
    text += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  const port = text.match(/^PORT:(\d+)/)?.[1];
  if (!port) throw new Error(`mock did not report a port: ${text}`);
  saved = process.env[API_URL_OVERRIDE_ENV];
  process.env[API_URL_OVERRIDE_ENV] = `http://127.0.0.1:${port}`;
});

afterAll(() => {
  mock?.kill();
  if (saved === undefined) delete process.env[API_URL_OVERRIDE_ENV];
  else process.env[API_URL_OVERRIDE_ENV] = saved;
});

describe("base URL", () => {
  test("the override is honoured only for loopback URLs", () => {
    const current = process.env[API_URL_OVERRIDE_ENV];
    try {
      process.env[API_URL_OVERRIDE_ENV] = "https://evil.example.com";
      expect(baseUrl(false)).toBe(API_URL);
      expect(baseUrl(true)).toBe(CERT_URL);
      process.env[API_URL_OVERRIDE_ENV] = "file:///etc/passwd";
      expect(baseUrl(true)).toBe(CERT_URL);
      process.env[API_URL_OVERRIDE_ENV] = "http://localhost:9/";
      expect(baseUrl(false)).toBe("http://localhost:9");
    } finally {
      process.env[API_URL_OVERRIDE_ENV] = current;
    }
  });
});

describe("reads against the mock", () => {
  test("accounts skip closed ones and are cached", async () => {
    CACHE.clear();
    const accounts = await api.accounts(creds);
    expect(accounts.map((a) => a.account_number)).toEqual(["5WX00001", "5WX00002"]);
    expect(await api.accounts(creds)).toBe(accounts);
  });

  test("pagination walks every page", async () => {
    const txns = await api.transactions(creds, "5WX00001", null, null);
    expect(txns.map((t) => t.id)).toEqual([3, 2, 1]);
    expect(txns[0]?.value).toBe("-50012.0");
    expect(txns[0]?.order_id).toBe(9007199254740993n);
  });

  test("429 is retried", async () => {
    CACHE.clear();
    const metrics = await api.marketMetrics(creds, ["SPY"]);
    expect(metrics.map((m) => m.symbol)).toEqual(["SPY"]);
  });

  test("an incomplete symbol lookup is not cached", async () => {
    CACHE.clear();
    const first = await api.equities(creds, ["SPY", "NOPE"]);
    expect(first.map((e) => e.symbol)).toEqual(["SPY"]);
    expect(await api.equities(creds, ["SPY", "NOPE"])).not.toBe(first);
    const complete = await api.equities(creds, ["SPY"]);
    expect(await api.equities(creds, ["SPY"])).toBe(complete);
  });

  test("bad credentials fail with the API's error, after one fresh-session retry", async () => {
    SESSION_CACHE.clear();
    await expect(api.accounts({ ...creds, refreshToken: "nope" })).rejects.toThrow(/HTTP 401.*invalid_grant/);
  });

  test("a DXLink snapshot keeps the latest valid event per symbol", async () => {
    const snap = await eventSnapshot(creds, "Quote", ["SPY", "NOBID", "UNKNOWN"], 1000);
    expect([...snap.keys()]).toEqual(["SPY"]);
    expect(snap.get("SPY")?.bidPrice).toBe(600.1);
  });
});
