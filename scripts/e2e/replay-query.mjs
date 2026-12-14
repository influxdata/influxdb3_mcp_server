// Send one query_sql call over stdio and over the HTTP transport, with no
// model involved, and compare the rows. Use it when two http-ro-parity runs
// chose different queries: replay each run's query_sql arguments to check that
// a difference came from the agent's choice, not the transport.
//
//   node scripts/e2e/replay-query.mjs --product core --db host_system \
//     --q "SELECT * FROM metrics LIMIT 5" [--max-rows 5] [--out replay.json]
//
// Environment: E2E_INFLUX_URL and E2E_INFLUX_TOKEN, as for run-http-case.mjs.
// The token is never printed or written. Exits 0 when the rows match.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SERVER = resolve(repo, "build/index.js");
const { values: opt } = parseArgs({
  options: {
    product: { type: "string" },
    db: { type: "string" },
    q: { type: "string" },
    "max-rows": { type: "string" },
    out: { type: "string" },
  },
});
const INFLUX_URL = process.env.E2E_INFLUX_URL;
const INFLUX_TOKEN = process.env.E2E_INFLUX_TOKEN;
if (!opt.product || !opt.db || !opt.q || !INFLUX_URL || !INFLUX_TOKEN) {
  console.error(
    "Usage: E2E_INFLUX_URL=… E2E_INFLUX_TOKEN=… node scripts/e2e/replay-query.mjs --product <core|enterprise> --db <db> --q <sql>",
  );
  process.exit(2);
}
const args = {
  db: opt.db,
  q: opt.q,
  ...(opt["max-rows"] ? { maxRows: Number(opt["max-rows"]) } : {}),
};
const base = {
  PATH: process.env.PATH,
  INFLUX_DB_INSTANCE_URL: INFLUX_URL,
  INFLUX_DB_PRODUCT_TYPE: opt.product,
  MCP_LOG_TOOL_CALLS: "false",
};

async function overStdio() {
  const client = new Client({ name: "replay-stdio", version: "1.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: "node",
      args: [SERVER],
      cwd: tmpdir(),
      stderr: "pipe",
      env: {
        ...base,
        INFLUX_DB_TOKEN: INFLUX_TOKEN,
        INFLUX_MCP_TOOL_PROFILE: "readonly",
      },
    }),
  );
  return { client, stop: () => client.close() };
}

async function overHttp() {
  const child = spawn("node", [SERVER], {
    cwd: tmpdir(),
    stdio: ["ignore", "ignore", "pipe"],
    env: {
      ...base,
      MCP_TRANSPORT: "http",
      MCP_HTTP_AUTH_MODE: "influxdb-token-passthrough",
      MCP_HTTP_PORT: "0",
      MCP_HTTP_ALLOW_PLAINTEXT_INFLUXDB: "true",
    },
  });
  let stderr = "";
  const url = await new Promise((done, fail) => {
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      const match = /listening on (http:\/\/\S+\/mcp)/.exec(stderr);
      if (match) done(match[1]);
    });
    child.once("exit", () => fail(new Error("The HTTP server exited")));
  });
  const client = new Client({ name: "replay-http", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${INFLUX_TOKEN}` } },
    }),
  );
  return {
    client,
    stop: async () => {
      await client.close();
      child.kill();
    },
  };
}

const results = {};
for (const [transport, connect] of [
  ["stdio", overStdio],
  ["http", overHttp],
]) {
  const { client, stop } = await connect();
  const reply = await client.callTool({ name: "query_sql", arguments: args });
  await stop();
  const body = JSON.parse(reply.content?.[0]?.text ?? "{}");
  results[transport] = {
    ok: body.ok ?? false,
    row_count: body.metadata?.row_count ?? null,
    query_id_source: body.metadata?.query_id_source ?? null,
    rows: body.rows ?? null,
  };
}
const rowsEqual =
  JSON.stringify(results.stdio.rows) === JSON.stringify(results.http.rows);
const record = {
  product: opt.product,
  args,
  at: new Date().toISOString(),
  rows_equal: rowsEqual,
  results,
};
if (opt.out) {
  writeFileSync(
    opt.out,
    `${JSON.stringify(record, null, 2).split(INFLUX_TOKEN).join("$TOKEN")}\n`,
  );
}
console.log(
  `${opt.product} ${opt.db}: rows_equal=${rowsEqual} stdio_rows=${results.stdio.row_count} http_rows=${results.http.row_count}`,
);
process.exit(rowsEqual && results.stdio.ok && results.http.ok ? 0 : 1);
