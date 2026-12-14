import { afterEach, describe, expect, it, vi } from "vitest";
import { createQueryTools } from "../src/tools/categories/query.tools.js";
import {
  capQueryResult,
  loadResultCapLimits,
  resultCapEnabled,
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
    ["nothing set: both limits off", {}, 0, 0],
    [
      "values from env",
      {
        INFLUX_MCP_EXECUTE_QUERY_MAX_ROWS: "20",
        INFLUX_MCP_EXECUTE_QUERY_MAX_CHARS: "1000",
      },
      20,
      1000,
    ],
    ["one limit alone", { INFLUX_MCP_EXECUTE_QUERY_MAX_ROWS: "20" }, 20, 0],
    [
      "0 is off",
      {
        INFLUX_MCP_EXECUTE_QUERY_MAX_ROWS: "0",
        INFLUX_MCP_EXECUTE_QUERY_MAX_CHARS: "0",
      },
      0,
      0,
    ],
    [
      "invalid and blank values leave the limit off",
      {
        INFLUX_MCP_EXECUTE_QUERY_MAX_ROWS: "abc",
        INFLUX_MCP_EXECUTE_QUERY_MAX_CHARS: "-5",
      },
      0,
      0,
    ],
    [
      "the names of the earlier draft do nothing",
      { INFLUX_MCP_MAX_ROWS: "5", INFLUX_MCP_MAX_RESULT_CHARS: "5" },
      0,
      0,
    ],
  ])("%s", (_name, env, maxRows, maxChars) => {
    expect(loadResultCapLimits(env)).toEqual({ maxRows, maxChars });
  });

  it("is enabled when either limit is on", () => {
    expect(resultCapEnabled({ maxRows: 0, maxChars: 0 })).toBe(false);
    expect(resultCapEnabled({ maxRows: 1, maxChars: 0 })).toBe(true);
    expect(resultCapEnabled({ maxRows: 0, maxChars: 1 })).toBe(true);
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
      JSON.stringify(wide.slice(0, capped.rowsReturned + 1), null, 2).length,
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

  it("caps csv by records and keeps the header", () => {
    const csv = ["a,b", ...Array.from({ length: 50 }, (_, i) => `${i},x`)].join(
      "\n",
    );
    const capped = capQueryResult(csv, "csv", { maxRows: 10, maxChars: 0 });
    const lines = capped.text.trimEnd().split("\n");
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

  const rowsOf = (text: string) => JSON.parse(text.slice(text.indexOf("[")));

  describe("without configuration", () => {
    it("returns the uncut result exactly as before the cap existed", async () => {
      const rows = flatRows(2000);
      const { response, text } = await runWith(rows);
      expect(response.isError).toBeUndefined();
      expect(text).toBe(
        `Query executed successfully:\n${JSON.stringify(rows, null, 2)}`,
      );
    });

    it("returns a non-json format uncut and unchanged", async () => {
      const csv = ["a,b", ...Array.from({ length: 2000 }, () => "1,x")].join(
        "\n",
      );
      const { text } = await runWith(csv, "csv");
      expect(text).toBe(`Query executed successfully (csv format):\n${csv}`);
    });
  });

  describe("with a cap configured", () => {
    it("returns a result inside the limits unchanged", async () => {
      vi.stubEnv("INFLUX_MCP_EXECUTE_QUERY_MAX_ROWS", "10");
      const rows = flatRows(2);
      const { text } = await runWith(rows);
      expect(text).toBe(
        `Query executed successfully:\n${JSON.stringify(rows, null, 2)}`,
      );
    });

    it("cuts at the row limit and puts the notice before the data", async () => {
      vi.stubEnv("INFLUX_MCP_EXECUTE_QUERY_MAX_ROWS", "7");
      const { text } = await runWith(flatRows(100));
      expect(text.startsWith("RESULT TRUNCATED")).toBe(true);
      expect(rowsOf(text)).toHaveLength(7);
    });

    it("cuts at the character limit alone", async () => {
      vi.stubEnv("INFLUX_MCP_EXECUTE_QUERY_MAX_CHARS", "500");
      const { text } = await runWith(flatRows(100));
      expect(text).toContain("RESULT TRUNCATED");
      expect(text.length).toBeLessThan(500 + 600);
    });

    it("caps a non-json format result as text", async () => {
      vi.stubEnv("INFLUX_MCP_EXECUTE_QUERY_MAX_ROWS", "3");
      const csv = ["a,b", "1,x", "2,x", "3,x", "4,x", "5,x"].join("\n");
      const { text } = await runWith(csv, "csv");
      expect(text).toContain("RESULT TRUNCATED");
      expect(text).toContain("Query executed successfully (csv format):");
      expect(text).toContain("3,x");
      expect(text).not.toContain("4,x");
    });
  });
});
