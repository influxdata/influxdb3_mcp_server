import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryTools } from "../src/tools/categories/query.tools.js";
import {
  DEFAULT_MAX_RESULT_CHARS,
  DEFAULT_MAX_ROWS,
  capQueryResult,
  loadResultCapLimits,
} from "../src/tools/result-cap.js";

const NO_CAP = { maxRows: 0, maxChars: 0 };

const flatRows = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ source: `r${i}`, v: i }));

const v1Body = (seriesSizes: number[]) => ({
  results: [
    {
      statement_id: 0,
      series: seriesSizes.map((size, s) => ({
        name: "m",
        tags: { source: `s${s}` },
        columns: ["time", "v"],
        values: Array.from({ length: size }, (_, i) => [`t${i}`, i]),
      })),
    },
  ],
});

const rowCountOfV1 = (text: string) =>
  JSON.parse(text).results[0].series.reduce(
    (n: number, s: { values: unknown[] }) => n + s.values.length,
    0,
  );

describe("loadResultCapLimits", () => {
  it.each([
    ["defaults", {}, DEFAULT_MAX_ROWS, DEFAULT_MAX_RESULT_CHARS],
    [
      "values from env",
      { INFLUX_MCP_MAX_ROWS: "20", INFLUX_MCP_MAX_RESULT_CHARS: "1000" },
      20,
      1000,
    ],
    [
      "0 disables a limit",
      { INFLUX_MCP_MAX_ROWS: "0", INFLUX_MCP_MAX_RESULT_CHARS: "0" },
      0,
      0,
    ],
    [
      "invalid values fall back to the defaults",
      { INFLUX_MCP_MAX_ROWS: "abc", INFLUX_MCP_MAX_RESULT_CHARS: "-5" },
      DEFAULT_MAX_ROWS,
      DEFAULT_MAX_RESULT_CHARS,
    ],
    [
      "blank values fall back to the defaults",
      { INFLUX_MCP_MAX_ROWS: " ", INFLUX_MCP_MAX_RESULT_CHARS: "" },
      DEFAULT_MAX_ROWS,
      DEFAULT_MAX_RESULT_CHARS,
    ],
  ])("%s", (_name, env, maxRows, maxChars) => {
    expect(loadResultCapLimits(env)).toEqual({ maxRows, maxChars });
  });
});

describe("capQueryResult", () => {
  it("passes a small result through untouched", () => {
    const rows = flatRows(3);
    const capped = capQueryResult(rows, "json", {
      maxRows: 10,
      maxChars: 10_000,
    });
    expect(capped.truncated).toBe(false);
    expect(capped.notice).toBeUndefined();
    expect(JSON.parse(capped.text)).toEqual(rows);
    expect(capped).toMatchObject({ rowsReturned: 3, rowsTotal: 3 });
  });

  it("caps a flat row array at maxRows and says how to narrow the query", () => {
    const capped = capQueryResult(flatRows(1000), "json", {
      maxRows: 100,
      maxChars: 0,
    });
    expect(JSON.parse(capped.text)).toHaveLength(100);
    expect(capped).toMatchObject({
      truncated: true,
      rowsReturned: 100,
      rowsTotal: 1000,
    });
    expect(capped.notice).toContain("RESULT TRUNCATED");
    expect(capped.notice).toContain("Returned 100 of 1000 rows");
    expect(capped.notice).toMatch(/aggregate/i);
    expect(capped.notice).toContain("LIMIT");
    expect(capped.notice).toContain("time range");
  });

  it("caps a v1 /query body across series, keeping the structure", () => {
    const capped = capQueryResult(v1Body([60, 60, 60]), "json", {
      maxRows: 100,
      maxChars: 0,
    });
    const body = JSON.parse(capped.text);
    expect(rowCountOfV1(capped.text)).toBe(100);
    expect(body.results[0].series.map((s: any) => s.values.length)).toEqual([
      60, 40, 0,
    ]);
    expect(body.results[0].series[0]).toMatchObject({
      name: "m",
      tags: { source: "s0" },
      columns: ["time", "v"],
    });
    expect(capped).toMatchObject({ rowsReturned: 100, rowsTotal: 180 });
  });

  it("leaves statements without series alone", () => {
    const body = { results: [{ statement_id: 0 }] };
    const capped = capQueryResult(body, "json", { maxRows: 1, maxChars: 100 });
    expect(capped.truncated).toBe(false);
    expect(JSON.parse(capped.text)).toEqual(body);
  });

  it("drops whole rows until the character budget fits", () => {
    const wide = Array.from({ length: 50 }, (_, i) => ({
      i,
      blob: "x".repeat(200),
    }));
    const capped = capQueryResult(wide, "json", {
      maxRows: 0,
      maxChars: 2000,
    });
    expect(capped.text.length).toBeLessThanOrEqual(2000);
    expect(() => JSON.parse(capped.text)).not.toThrow();
    expect(capped.truncated).toBe(true);
    expect(capped.rowsReturned).toBeGreaterThan(0);
    expect(capped.rowsReturned).toBeLessThan(50);
    expect(JSON.parse(capped.text)).toHaveLength(capped.rowsReturned);
    // The largest fitting count: one more row would overflow.
    expect(
      JSON.stringify(wide.slice(0, capped.rowsReturned + 1)).length,
    ).toBeGreaterThan(2000);
  });

  it("applies the character budget to v1 bodies too", () => {
    const capped = capQueryResult(v1Body([400]), "json", {
      maxRows: 0,
      maxChars: 1500,
    });
    expect(capped.text.length).toBeLessThanOrEqual(1500);
    expect(rowCountOfV1(capped.text)).toBe(capped.rowsReturned);
    expect(capped.truncated).toBe(true);
  });

  it("hard-cuts a result that has no rows to drop and says so", () => {
    const capped = capQueryResult({ blob: "y".repeat(5000) }, "json", {
      maxRows: 500,
      maxChars: 1000,
    });
    expect(capped.text).toHaveLength(1000);
    expect(capped.truncated).toBe(true);
    expect(capped.notice).toContain("cut mid-record");
  });

  it("caps csv by lines and always keeps the header", () => {
    const csv = ["a,b", ...Array.from({ length: 50 }, (_, i) => `${i},x`)].join(
      "\n",
    );
    const capped = capQueryResult(csv, "csv", { maxRows: 10, maxChars: 0 });
    const lines = capped.text.split("\n");
    expect(lines[0]).toBe("a,b");
    expect(lines).toHaveLength(11);
    expect(capped).toMatchObject({ rowsReturned: 10, rowsTotal: 51 - 1 });
  });

  it("applies no limit when both are disabled", () => {
    const capped = capQueryResult(flatRows(5000), "json", NO_CAP);
    expect(capped.truncated).toBe(false);
    expect(JSON.parse(capped.text)).toHaveLength(5000);
  });

  it("handles an empty result", () => {
    const capped = capQueryResult([], "json", {
      maxRows: 5,
      maxChars: 100,
    });
    expect(capped).toMatchObject({
      text: "[]",
      truncated: false,
      rowsTotal: 0,
    });
  });
});

describe("execute_query tool", () => {
  afterEach(() => vi.unstubAllEnvs());

  const runWith = async (result: unknown, format = "json") => {
    const executeQuery = vi.fn().mockResolvedValue(result);
    const tools = createQueryTools({
      query: { executeQuery },
    } as never);
    const tool = tools.find(({ name }) => name === "execute_query")!;
    const response = await tool.handler({
      database: "db",
      query: "SELECT v FROM m",
      format,
    });
    return { response, text: response.content[0].text, executeQuery };
  };

  it("returns small results in full", async () => {
    const { response, text } = await runWith(flatRows(2));
    expect(response.isError).toBeUndefined();
    expect(text).toContain("Query executed successfully:");
    expect(text).not.toContain("RESULT TRUNCATED");
    expect(JSON.parse(text.split("\n").slice(1).join("\n"))).toHaveLength(2);
  });

  it("puts the truncation notice before the data, using the default row cap", async () => {
    const { text } = await runWith(flatRows(DEFAULT_MAX_ROWS + 250));
    expect(text.startsWith("RESULT TRUNCATED")).toBe(true);
    const json = text.slice(text.indexOf("[{"));
    expect(JSON.parse(json)).toHaveLength(DEFAULT_MAX_ROWS);
  });

  it("honours INFLUX_MCP_MAX_ROWS and INFLUX_MCP_MAX_RESULT_CHARS", async () => {
    vi.stubEnv("INFLUX_MCP_MAX_ROWS", "7");
    const rows = await runWith(flatRows(100));
    expect(JSON.parse(rows.text.slice(rows.text.indexOf("[{")))).toHaveLength(
      7,
    );

    vi.stubEnv("INFLUX_MCP_MAX_ROWS", "0");
    vi.stubEnv("INFLUX_MCP_MAX_RESULT_CHARS", "500");
    const chars = await runWith(flatRows(100));
    expect(chars.text).toContain("RESULT TRUNCATED");
    expect(chars.text.length).toBeLessThan(500 + 600);
  });

  it("caps a non-json format result as text", async () => {
    vi.stubEnv("INFLUX_MCP_MAX_ROWS", "3");
    const csv = ["a,b", "1,x", "2,x", "3,x", "4,x", "5,x"].join("\n");
    const { text } = await runWith(csv, "csv");
    expect(text).toContain("RESULT TRUNCATED");
    expect(text).toContain("Query executed successfully (csv format):");
    expect(text).toContain("3,x");
    expect(text).not.toContain("4,x");
  });
});
