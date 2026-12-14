import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CORE_SQL_CPU_TABLE,
  Scenario,
  TRUST_DB,
} from "./fixtures/influxdb-scenarios.js";
import { Backend, startBackend } from "./helpers/backend.js";
import {
  callTool,
  createTestClient,
  TestClient,
} from "./helpers/mcp-client.js";
import {
  DEFAULT_QUERY_MAX_CHARS,
  fitRecordsToSize,
  loadQueryMaxChars,
} from "../src/services/result-size.js";

const TIME_RANGE = "time >= '2024-03-09T16:00:00Z'";

function textTable(
  table: string,
  rowCount: number,
  blobChars: number,
  path: "/api/v3/query_sql" | "/api/v3/query_influxql" = "/api/v3/query_sql",
): Scenario {
  return {
    name: `core-${path.split("_").pop()}-${table}`,
    provenance: {
      products: ["core", "enterprise"],
      version: "3.12.1",
      source: "source-inspection",
      detail:
        "Scripted rows with one long text field, to exercise the response size limit.",
    },
    request: {
      method: "POST",
      path,
      db: TRUST_DB,
      q: new RegExp(`\\bFROM\\s+"?${table}"?(?!\\w)`, "iu"),
    },
    response: {
      table: Array.from({ length: rowCount }, (_, i) => ({
        host: `h${i}`,
        time: "2024-03-09T16:00:00",
        blob: "x".repeat(blobChars),
      })),
    },
  };
}

const WIDE_ROWS = 10;
const WIDE_BLOB = 2_000;
const SCENARIOS = [
  CORE_SQL_CPU_TABLE,
  textTable("wide", WIDE_ROWS, WIDE_BLOB),
  textTable("huge", 3, 20_000),
  textTable("wide", WIDE_ROWS, WIDE_BLOB, "/api/v3/query_influxql"),
];

const rowsChars = (body: { rows: unknown[] }) =>
  JSON.stringify(body.rows, null, 2).length;

describe("size limit on query_sql and query_influxql", () => {
  let backend: Backend;
  const clients: TestClient[] = [];

  const connect = async (extraEnv: Record<string, string> = {}) => {
    const client = await createTestClient({ ...backend.env, ...extraEnv });
    clients.push(client);
    return client;
  };

  beforeAll(async () => {
    backend = await startBackend(SCENARIOS);
  });

  afterAll(async () => {
    await Promise.all(clients.map((client) => client.close()));
    await backend?.close();
  });

  it("returns a result inside both limits as complete", async () => {
    const mcp = await connect();
    const { body } = await callTool(mcp, "query_sql", {
      db: TRUST_DB,
      q: `SELECT host, usage FROM cpu WHERE ${TIME_RANGE}`,
    });

    expect(body.rows).toHaveLength(5);
    expect(body.metadata).toMatchObject({
      completeness: "complete",
      truncated: false,
      row_count: 5,
    });
    expect(body.metadata.cap).toBeUndefined();
    expect(body.warnings).not.toContainEqual(
      expect.objectContaining({ code: "result_size_limit" }),
    );
  });

  it("drops whole rows that exceed the size limit and reports the result as capped", async () => {
    const limit = 5_000;
    const mcp = await connect({ INFLUX_MCP_QUERY_MAX_CHARS: String(limit) });
    const { body, isError } = await callTool(mcp, "query_sql", {
      db: TRUST_DB,
      q: "SELECT host, time, blob FROM wide",
    });

    expect(isError).toBe(false);
    expect(body.ok).toBe(true);
    expect(body.rows.length).toBeGreaterThan(0);
    expect(body.rows.length).toBeLessThan(WIDE_ROWS);
    expect(rowsChars(body)).toBeLessThanOrEqual(limit);
    // Rows are cut whole and in order.
    expect(body.rows.map((row: { host: string }) => row.host)).toEqual(
      Array.from({ length: body.rows.length }, (_, i) => `h${i}`),
    );
    expect(
      body.rows.every((row: { blob: string }) => row.blob.length === WIDE_BLOB),
    ).toBe(true);
    expect(body.access_outcome).toBe("data");
    expect(body.metadata).toMatchObject({
      completeness: "capped",
      truncated: true,
      cap: limit,
      cap_source: "size_bound",
      row_count: body.rows.length,
    });
    expect(body.warnings).toContainEqual(
      expect.objectContaining({
        code: "result_size_limit",
        message: expect.stringContaining("select fewer columns"),
      }),
    );
  });

  it("applies the same limit to query_influxql", async () => {
    const limit = 5_000;
    const mcp = await connect({ INFLUX_MCP_QUERY_MAX_CHARS: String(limit) });
    const { body } = await callTool(mcp, "query_influxql", {
      db: TRUST_DB,
      q: "SELECT host, blob FROM wide",
    });

    expect(body.rows.length).toBeGreaterThan(0);
    expect(body.rows.length).toBeLessThan(WIDE_ROWS);
    expect(rowsChars(body)).toBeLessThanOrEqual(limit);
    expect(body.metadata).toMatchObject({
      completeness: "capped",
      cap: limit,
      cap_source: "size_bound",
    });
  });

  it("returns no rows, but still says data matched, when one row exceeds the limit", async () => {
    const limit = 5_000;
    const mcp = await connect({ INFLUX_MCP_QUERY_MAX_CHARS: String(limit) });
    const { body } = await callTool(mcp, "query_sql", {
      db: TRUST_DB,
      q: "SELECT host, time, blob FROM huge",
    });

    expect(body.ok).toBe(true);
    expect(body.rows).toEqual([]);
    // "empty" would read as "no rows matched".
    expect(body.access_outcome).toBe("data");
    expect(body.metadata).toMatchObject({
      completeness: "capped",
      truncated: true,
      cap: limit,
      cap_source: "size_bound",
      row_count: 0,
    });
    expect(body.warnings).toContainEqual(
      expect.objectContaining({
        code: "result_size_limit",
        message: expect.stringContaining("first row is larger"),
      }),
    );
  });

  it("reports the size limit, not the row bound, when both cut the result", async () => {
    const mcp = await connect({ INFLUX_MCP_QUERY_MAX_CHARS: "5000" });
    const { body } = await callTool(mcp, "query_sql", {
      db: TRUST_DB,
      q: "SELECT host, time, blob FROM wide",
      maxRows: 8,
    });

    expect(body.rows.length).toBeLessThan(8);
    expect(body.metadata).toMatchObject({
      completeness: "capped",
      cap_source: "size_bound",
      cap: 5000,
    });
  });

  it("uses the default limit when none is configured", async () => {
    const mcp = await connect();
    const { body } = await callTool(mcp, "query_sql", {
      db: TRUST_DB,
      q: "SELECT host, time, blob FROM wide",
    });

    // 10 rows of ~2.1k characters fit the 50000 default.
    expect(body.rows).toHaveLength(WIDE_ROWS);
    expect(body.metadata.completeness).toBe("complete");

    const huge = await callTool(mcp, "query_sql", {
      db: TRUST_DB,
      q: "SELECT host, time, blob FROM huge",
    });
    // 3 rows of 20000 characters do not.
    expect(huge.body.rows.length).toBeLessThan(3);
    expect(huge.body.metadata).toMatchObject({
      completeness: "capped",
      cap: DEFAULT_QUERY_MAX_CHARS,
      cap_source: "size_bound",
    });
  });

  it("applies no size limit when set to 0", async () => {
    const mcp = await connect({ INFLUX_MCP_QUERY_MAX_CHARS: "0" });
    const { body } = await callTool(mcp, "query_sql", {
      db: TRUST_DB,
      q: "SELECT host, time, blob FROM huge",
    });

    expect(body.rows).toHaveLength(3);
    expect(body.metadata).toMatchObject({
      completeness: "complete",
      truncated: false,
    });
  });
});

describe("loadQueryMaxChars", () => {
  it.each([
    ["default", {}, DEFAULT_QUERY_MAX_CHARS],
    ["value from env", { INFLUX_MCP_QUERY_MAX_CHARS: "1200" }, 1200],
    ["0 is off", { INFLUX_MCP_QUERY_MAX_CHARS: "0" }, 0],
    [
      "invalid falls back",
      { INFLUX_MCP_QUERY_MAX_CHARS: "abc" },
      DEFAULT_QUERY_MAX_CHARS,
    ],
    [
      "negative falls back",
      { INFLUX_MCP_QUERY_MAX_CHARS: "-1" },
      DEFAULT_QUERY_MAX_CHARS,
    ],
    [
      "blank falls back",
      { INFLUX_MCP_QUERY_MAX_CHARS: " " },
      DEFAULT_QUERY_MAX_CHARS,
    ],
  ])("%s", (_name, env, expected) => {
    expect(loadQueryMaxChars(env)).toBe(expected);
  });
});

describe("fitRecordsToSize", () => {
  const identity = (rows: unknown[]) => rows;
  const records = Array.from({ length: 20 }, (_, i) => ({
    i,
    pad: "y".repeat(50),
  }));
  const size = (n: number) =>
    JSON.stringify(records.slice(0, n), null, 2).length;

  it("keeps everything that fits", () => {
    expect(fitRecordsToSize(records, identity, size(20))).toEqual({
      keep: 20,
      limited: false,
    });
  });

  it("finds the largest prefix that fits", () => {
    expect(fitRecordsToSize(records, identity, size(7))).toEqual({
      keep: 7,
      limited: true,
    });
    expect(fitRecordsToSize(records, identity, size(7) - 1)).toEqual({
      keep: 6,
      limited: true,
    });
  });

  it("keeps nothing when the first record is over the limit", () => {
    expect(fitRecordsToSize(records, identity, 10)).toEqual({
      keep: 0,
      limited: true,
    });
  });

  it("does not limit when the limit is 0", () => {
    expect(fitRecordsToSize(records, identity, 0)).toEqual({
      keep: 20,
      limited: false,
    });
  });

  it("measures csv and jsonl records as the single row they render to", () => {
    const lines = Array.from(
      { length: 30 },
      (_, i) => `${i},${"z".repeat(20)}\n`,
    );
    const render = (kept: unknown[]) => [{ value: `a,b\n${kept.join("")}` }];
    const fit = fitRecordsToSize(lines, render, 300);
    expect(fit.limited).toBe(true);
    expect(fit.keep).toBeGreaterThan(0);
    expect(fit.keep).toBeLessThan(30);
    expect(
      JSON.stringify(render(lines.slice(0, fit.keep)), null, 2).length,
    ).toBeLessThanOrEqual(300);
    expect(
      JSON.stringify(render(lines.slice(0, fit.keep + 1)), null, 2).length,
    ).toBeGreaterThan(300);
  });

  it("handles no records", () => {
    expect(fitRecordsToSize([], identity, 10)).toEqual({
      keep: 0,
      limited: false,
    });
  });
});
