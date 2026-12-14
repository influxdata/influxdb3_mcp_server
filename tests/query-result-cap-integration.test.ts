import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestClient, type TestClient } from "./helpers/mcp-client.js";

const RUN = ["true", "1"].includes(process.env.INFLUX_TEST_ENABLED ?? "");
const PRODUCT = process.env.INFLUX_DB_PRODUCT_TYPE ?? "core";

describe.skipIf(!RUN || !["core", "enterprise"].includes(PRODUCT))(
  "query result caps through MCP against a live product (PR #182)",
  () => {
    const database = `mcp_e2e_query_caps_${Date.now()}`;
    const clients: TestClient[] = [];
    let setup: TestClient;

    async function connect(extra: Record<string, string> = {}) {
      const client = await createTestClient({
        INFLUX_DB_INSTANCE_URL: process.env.INFLUX_DB_INSTANCE_URL!,
        INFLUX_DB_TOKEN: process.env.INFLUX_DB_TOKEN!,
        INFLUX_DB_PRODUCT_TYPE: PRODUCT,
        INFLUX_MCP_TOOL_PROFILE: "operator",
        ...extra,
      });
      clients.push(client);
      return client;
    }

    beforeAll(async () => {
      setup = await connect();
      const created = await setup.client.callTool({
        name: "create_database",
        arguments: { name: database },
      });
      expect(created.isError).not.toBe(true);
    });

    afterAll(async () => {
      try {
        if (setup) {
          const deleted = await setup.client.callTool({
            name: "delete_database",
            arguments: { name: database },
          });
          expect(deleted.isError).not.toBe(true);
        }
      } finally {
        await Promise.all(clients.map((client) => client.close()));
      }
    });

    it("returns CSV unchanged when it fits an enabled legacy row cap", async () => {
      const original = await setup.client.callTool({
        name: "execute_query",
        arguments: { database, query: "SELECT 1 AS v", format: "csv" },
      });
      expect(original.isError, JSON.stringify(original.content)).not.toBe(true);
      expect(original.content).toEqual([
        {
          type: "text",
          text: "Query executed successfully (csv format):\nv\n1\n",
        },
      ]);
      const capped = await connect({ INFLUX_MCP_EXECUTE_QUERY_MAX_ROWS: "10" });
      const result = await capped.client.callTool({
        name: "execute_query",
        arguments: { database, query: "SELECT 1 AS v", format: "csv" },
      });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      expect(result.content).toEqual(original.content);
    });

    it.each(["csv", "jsonl", "pretty"])(
      "returns %s unchanged when it fits an enabled legacy character cap",
      async (format) => {
        const args = { database, query: "SELECT 1 AS v", format };
        const original = await setup.client.callTool({
          name: "execute_query",
          arguments: args,
        });
        expect(original.isError, JSON.stringify(original.content)).not.toBe(
          true,
        );
        const capped = await connect({
          INFLUX_MCP_EXECUTE_QUERY_MAX_CHARS: "10000",
        });
        const result = await capped.client.callTool({
          name: "execute_query",
          arguments: args,
        });
        expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
        expect(result.content).toEqual(original.content);
      },
    );

    it("returns an empty legacy CSV result unchanged under an enabled cap", async () => {
      const capped = await connect({ INFLUX_MCP_EXECUTE_QUERY_MAX_ROWS: "10" });
      const result = await capped.client.callTool({
        name: "execute_query",
        arguments: {
          database,
          query: "SELECT 1 AS v WHERE false",
          format: "csv",
        },
      });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      expect(result.content).toEqual([
        {
          type: "text",
          text: "Query executed successfully (csv format):\n",
        },
      ]);
    });

    it("keeps a quoted multiline CSV field whole when dropping later records", async () => {
      const capped = await connect({ INFLUX_MCP_EXECUTE_QUERY_MAX_ROWS: "1" });
      const result = await capped.client.callTool({
        name: "execute_query",
        arguments: {
          database,
          query:
            "SELECT 1 AS a, 'hello\nworld' AS b UNION ALL SELECT 2 AS a, 'end' AS b ORDER BY a",
          format: "csv",
        },
      });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      const text = (result.content as Array<{ text: string }>)[0].text;
      expect(text).toContain('a,b\n1,"hello\nworld"');
      expect(text).toContain("RESULT TRUNCATED: Returned 1 of 2 rows");
      expect(text).not.toContain("2,end");
    });

    it("omits a CSV payload whose header alone exceeds the supported size cap", async () => {
      const bounded = await connect({ INFLUX_MCP_QUERY_MAX_CHARS: "50000" });
      const result = await bounded.client.callTool({
        name: "query_sql",
        arguments: {
          db: database,
          q: `SELECT 1 AS "${"x".repeat(60000)}"`,
          format: "csv",
        },
      });
      expect(
        result.isError,
        JSON.stringify(result.content).slice(0, 500),
      ).not.toBe(true);
      const body = JSON.parse(
        (result.content as Array<{ text: string }>)[0].text,
      );
      expect(body.metadata).toMatchObject({
        completeness: "capped",
        cap_source: "size_bound",
        cap: 50000,
        row_count: 0,
      });
      expect(body.access_outcome).toBe("data");
      expect(JSON.stringify(body.rows, null, 2).length).toBeLessThanOrEqual(
        50000,
      );
      expect(body.rows).toEqual([]);
    });

    it("keeps an empty CSV query complete when the product returns no header", async () => {
      const result = await setup.client.callTool({
        name: "query_sql",
        arguments: {
          db: database,
          q: `SELECT 1 AS "${"x".repeat(60000)}" WHERE false`,
          format: "csv",
        },
      });
      expect(
        result.isError,
        JSON.stringify(result.content).slice(0, 500),
      ).not.toBe(true);
      const body = JSON.parse(
        (result.content as Array<{ text: string }>)[0].text,
      );
      expect(body.access_outcome).toBe("empty");
      expect(body.metadata).toMatchObject({
        completeness: "complete",
        truncated: false,
        row_count: 0,
      });
      expect(body.metadata.cap_source).toBeUndefined();
    });
  },
);
