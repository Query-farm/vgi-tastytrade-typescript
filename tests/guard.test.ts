// Structural guarantees: the worker is read-only, and every function carries
// the metadata vgi-lint and agents rely on.

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FUNCTIONS } from "../src/catalog.ts";
import { SCHEMA_CATEGORIES } from "../src/meta.ts";

const SRC = join(import.meta.dir, "..", "src");
const sources = readdirSync(SRC)
  .filter((f) => f.endsWith(".ts"))
  .map((f) => ({ file: f, text: readFileSync(join(SRC, f), "utf8") }));

describe("read-only guard", () => {
  test("no order, write or account-mutation endpoint is named anywhere", () => {
    // Reading orders is allowed (GET-only, enforced below); nothing may place,
    // preview, replace or cancel one, or delete/modify watchlists.
    const forbidden = [
      /dry-run/,
      /place_?order/i,
      /new_?order/i,
      /delete_?order/i,
      /replace_?order/i,
      /cancel_?order/i,
      /method:\s*"(PUT|PATCH|DELETE)"/,
    ];
    for (const { file, text } of sources) {
      for (const pattern of forbidden) expect({ file, hit: pattern.test(text) }).toEqual({ file, hit: false });
    }
  });

  test("the only non-GET request is the OAuth token refresh", () => {
    for (const { file, text } of sources) {
      const methods = [...text.matchAll(/method:\s*"([A-Z]+)"/g)].map((m) => m[1]);
      if (file === "api.ts") expect(methods).toEqual(["POST"]);
      else expect({ file, methods }).toEqual({ file, methods: [] });
    }
    const api = sources.find((s) => s.file === "api.ts")?.text ?? "";
    expect(api).toMatch(/fetch\(`\$\{this\.base\}\/oauth\/token`, \{\s*method: "POST"/);
  });
});

describe("metadata", () => {
  const categories = new Set<string>(SCHEMA_CATEGORIES.map((c) => c.name));

  test("every function has a category, docs, result columns and qualified examples", () => {
    expect(FUNCTIONS.length).toBe(52);
    const names = new Set<string>();
    for (const fn of FUNCTIONS) {
      const tags = fn.meta.tags ?? {};
      names.add(fn.meta.name);
      expect(categories.has(tags["vgi.category"] ?? "")).toBe(true);
      for (const key of [
        "vgi.title",
        "vgi.doc_llm",
        "vgi.doc_md",
        "vgi.result_columns_schema",
        "vgi.example_queries",
      ]) {
        expect({ fn: fn.meta.name, key, present: Boolean(tags[key]) }).toEqual({
          fn: fn.meta.name,
          key,
          present: true,
        });
      }
      expect((fn.meta.examples ?? []).length).toBeGreaterThan(0);
      for (const ex of fn.meta.examples ?? []) expect(ex.sql).toContain(`tastytrade.main.${fn.meta.name}(`);
    }
    expect(names.size).toBe(FUNCTIONS.length);
  });
});
