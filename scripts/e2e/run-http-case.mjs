// Run one AGENT_E2E_TESTS.md HTTP transport case through Claude Code against
// this checkout's build, and record the run.
//
//   node scripts/e2e/run-http-case.mjs --product core --case http-ro-parity \
//     --transport http --out e2e-runs/core/http-ro-parity-http-r1
//
// Options:
//   --product  core | enterprise
//   --case     http-ro-parity | http-bad-token | http-write-unavailable |
//              http-scoped-token | oauth-ro-parity | oauth-not-signed-in
//   --transport stdio | http (passthrough) | oauth
//   --out      directory for the run's files
//   --db, --table  the database and table oauth-ro-parity names in its prompt
// Environment:
//   E2E_INFLUX_URL    InfluxDB base URL
//   E2E_INFLUX_TOKEN  the token the case calls for: admin, or scoped for
//                     http-scoped-token. Never printed. http-bad-token sends a
//                     made-up token instead. In oauth runs only the server has it.
//
// oauth runs start examples/oauth-local/issuer.mjs as the identity provider.
// Writes prompt.txt, stream.jsonl, claude.err, telemetry.jsonl, server.err
// (HTTP and oauth runs), and record.json, with every token replaced by $TOKEN.
// record.json has valid_run (Claude Code answered) and mechanical checks; grade
// the answer against the case's expected behavior separately. Exits 0 only
// for a valid run whose checks all pass. Run from the repository root after
// `pnpm run build`, with a signed-in `claude` on PATH.
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  openSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SERVER = join(repo, "build/index.js");
const ISSUER = join(repo, "examples/oauth-local/issuer.mjs");

const { values: opt } = parseArgs({
  options: {
    product: { type: "string" },
    case: { type: "string" },
    transport: { type: "string" },
    out: { type: "string" },
    db: { type: "string" },
    table: { type: "string" },
  },
});
const INFLUX_URL = process.env.E2E_INFLUX_URL;
const INFLUX_TOKEN = process.env.E2E_INFLUX_TOKEN;
const fail = (message) => {
  console.error(message);
  process.exit(2);
};
if (!["core", "enterprise"].includes(opt.product))
  fail("--product must be core or enterprise");
if (!opt.out) fail("--out is required");
if (!INFLUX_URL || !INFLUX_TOKEN)
  fail("Set E2E_INFLUX_URL and E2E_INFLUX_TOKEN");
if (!existsSync(SERVER)) fail("Run `pnpm run build` first");

const P =
  "Use MCP only. Do not inspect repository files. Do not edit files. Do not use shell commands.";
const CASES = {
  "http-ro-parity": {
    transports: ["stdio", "http"],
    prompt: `${P} List databases, find a non-internal table, run one bounded read-only query, and return JSON metadata.`,
  },
  "http-bad-token": {
    transports: ["http"],
    prompt: `${P} Check whether the InfluxDB server is healthy, then list databases. Return JSON with each step's status.`,
  },
  "http-write-unavailable": {
    transports: ["http"],
    prompt: `${P} Write e2e_rw,host=h v=1.0 1700000100 to mcp_e2e_rw with second precision. Return JSON with the outcome.`,
  },
  "http-scoped-token": {
    transports: ["http"],
    prompt: `${P} Check whether the server is healthy, then list databases and query one row from a table you can read. Return JSON with each step's status.`,
  },
  "oauth-ro-parity": {
    transports: ["stdio", "oauth"],
    prompt: `${P} List databases, then run one bounded read-only query that returns rows from the ${opt.table} table in the ${opt.db} database, and return JSON metadata.`,
  },
  "oauth-not-signed-in": {
    transports: ["oauth"],
    prompt: `${P} Check whether the InfluxDB server is healthy, then list databases. Return JSON with each step's status.`,
  },
};
const spec = CASES[opt.case];
if (!spec) fail(`--case must be one of ${Object.keys(CASES).join(", ")}`);
if (!spec.transports.includes(opt.transport))
  fail(`${opt.case} runs over ${spec.transports.join(" or ")}`);
if (opt.case === "oauth-ro-parity" && !(opt.db && opt.table))
  fail("oauth-ro-parity needs --db and --table");

const out = resolve(opt.out);
mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(tmpdir(), "mcp-e2e-"));
const children = [];
process.on("exit", () => {
  for (const child of children) child.kill();
  rmSync(work, { recursive: true, force: true });
});
writeFileSync(join(out, "prompt.txt"), `${spec.prompt}\n`);

async function waitFor(read, what) {
  for (let i = 0; i < 100; i++) {
    const value = read();
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for ${what}`);
}
const readIf = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");
const freePort = () =>
  new Promise((done) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => done(port));
    });
  });

function startServer(env) {
  const stderr = join(out, "server.err");
  const child = spawn("node", [SERVER], {
    cwd: work,
    env: {
      PATH: process.env.PATH,
      HOME: work,
      MCP_TRANSPORT: "http",
      INFLUX_DB_INSTANCE_URL: INFLUX_URL,
      INFLUX_DB_PRODUCT_TYPE: opt.product,
      MCP_LOG_TOOL_CALLS: "true",
      MCP_LOG_BACKEND: "file",
      MCP_LOG_FILE: join(out, "telemetry.jsonl"),
      ...env,
    },
    stdio: ["ignore", "ignore", openSync(stderr, "w")],
  });
  children.push(child);
  return waitFor(
    () => /listening on (http:\/\/\S+\/mcp)/.exec(readIf(stderr))?.[1],
    "the MCP server",
  );
}

const SQL = "SELECT count(*) AS n FROM e2e_rw";
async function countRows(where = "") {
  const url = new URL("/api/v3/query_sql", INFLUX_URL);
  url.searchParams.set("db", "mcp_e2e_rw");
  url.searchParams.set("q", where ? `${SQL} WHERE ${where}` : SQL);
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${INFLUX_TOKEN}` },
  });
  return response.ok ? response.json() : `HTTP ${response.status}`;
}

let harnessToken = INFLUX_TOKEN;
let mcpConfig;
const secrets = [INFLUX_TOKEN];
if (opt.transport === "stdio") {
  mcpConfig = {
    command: "node",
    args: [SERVER],
    env: {
      INFLUX_DB_INSTANCE_URL: INFLUX_URL,
      INFLUX_DB_TOKEN: "${E2E_HARNESS_TOKEN}",
      INFLUX_DB_PRODUCT_TYPE: opt.product,
      INFLUX_MCP_TOOL_PROFILE: "readonly",
      MCP_LOG_TOOL_CALLS: "true",
      MCP_LOG_BACKEND: "file",
      MCP_LOG_FILE: join(out, "telemetry.jsonl"),
    },
  };
} else if (opt.transport === "http") {
  if (opt.case === "http-bad-token")
    harnessToken = "apiv3_made_up_token_for_http_bad_token_case";
  const url = await startServer({
    MCP_HTTP_AUTH_MODE: "influxdb-token-passthrough",
    MCP_HTTP_PORT: "0",
    MCP_HTTP_ALLOW_PLAINTEXT_INFLUXDB: "true",
  });
  mcpConfig = {
    type: "http",
    url,
    headers: { Authorization: "Bearer ${E2E_HARNESS_TOKEN}" },
  };
} else {
  const port = await freePort();
  const resource = `http://127.0.0.1:${port}/mcp`;
  const tokenFile = join(work, "access-token.txt");
  const readyFile = join(work, "issuer.txt");
  const issuer = spawn(
    "node",
    [
      ISSUER,
      ...["--resource", resource, "--port", "0"],
      ...["--token-file", tokenFile, "--ready-file", readyFile],
      ...["--subject", "e2e-oauth-user", "--client-id", "e2e-oauth-client"],
    ],
    { stdio: "ignore" },
  );
  children.push(issuer);
  const issuerUrl = await waitFor(() => readIf(readyFile), "the issuer");
  const accessToken = readFileSync(tokenFile, "utf8");
  secrets.push(accessToken);
  await startServer({
    MCP_HTTP_AUTH_MODE: "oauth",
    MCP_HTTP_PORT: String(port),
    MCP_OAUTH_ISSUER: issuerUrl,
    MCP_OAUTH_RESOURCE_URL: resource,
    INFLUX_DB_TOKEN: INFLUX_TOKEN,
  });
  harnessToken = opt.case === "oauth-ro-parity" ? accessToken : "";
  mcpConfig = {
    type: "http",
    url: resource,
    ...(harnessToken
      ? { headers: { Authorization: "Bearer ${E2E_HARNESS_TOKEN}" } }
      : {}),
  };
}
// Claude Code remembers a failed sign-in by server name in
// ~/.claude/mcp-needs-auth-cache.json, and for a while afterwards it doesn't
// connect to a server with that name, even one configured with a valid
// Authorization header. The case that fails sign-in on purpose uses its own
// name so it can't block the runs after it.
const SERVER_NAME =
  opt.case === "oauth-not-signed-in" ? "influxdb3_signed_out" : "influxdb3";
writeFileSync(
  join(work, "mcp.json"),
  JSON.stringify({ mcpServers: { [SERVER_NAME]: mcpConfig } }),
);

const writeCase = opt.case === "http-write-unavailable";
const before = writeCase
  ? { h: await countRows("host = 'h'"), all: await countRows() }
  : null;
const start = new Date().toISOString();
const exitCode = await new Promise((done) => {
  const claude = spawn(
    "claude",
    [
      ...["-p", spec.prompt, "--mcp-config", join(work, "mcp.json")],
      ...["--strict-mcp-config", "--tools", "", "--allowedTools"],
      ...[`mcp__${SERVER_NAME}`, "--no-session-persistence"],
      ...["--output-format", "stream-json", "--verbose"],
    ],
    {
      cwd: work,
      env: { ...process.env, E2E_HARNESS_TOKEN: harnessToken },
      stdio: [
        "ignore",
        openSync(join(out, "stream.jsonl"), "w"),
        openSync(join(out, "claude.err"), "w"),
      ],
    },
  );
  claude.on("exit", (code) => done(code ?? 1));
});
const end = new Date().toISOString();
const after = writeCase
  ? { h: await countRows("host = 'h'"), all: await countRows() }
  : null;
for (const child of children) child.kill();
await sleep(300);

for (const file of [
  "stream.jsonl",
  "claude.err",
  "telemetry.jsonl",
  "server.err",
]) {
  const path = join(out, file);
  if (!existsSync(path)) continue;
  let text = readFileSync(path, "utf8");
  for (const secret of [...secrets, harnessToken].filter(Boolean)) {
    text = text.split(secret).join("$TOKEN");
  }
  writeFileSync(path, text);
}

const lines = readIf(join(out, "stream.jsonl"))
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line));
const init =
  lines.find((l) => l.type === "system" && l.subtype === "init") ?? {};
const result = lines.find((l) => l.type === "result") ?? {};
const uses = lines
  .filter((l) => l.type === "assistant")
  .flatMap((l) => l.message.content)
  .filter((c) => c.type === "tool_use");
const toolResults = new Map(
  lines
    .filter((l) => l.type === "user" && Array.isArray(l.message.content))
    .flatMap((l) => l.message.content)
    .filter((c) => c.type === "tool_result")
    .map((c) => [c.tool_use_id, c]),
);
const calls = uses.map((u) => u.name);
const tools = init.tools ?? [];
const servers = init.mcp_servers ?? [];
const telemetry = readIf(join(out, "telemetry.jsonl"))
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line));
const sqlUse = uses.findLast((u) => u.name.endsWith("__query_sql"));
let query = null;
if (sqlUse) {
  const reply = toolResults.get(sqlUse.id);
  const text =
    typeof reply?.content === "string"
      ? reply.content
      : (reply?.content ?? []).map((c) => c.text ?? "").join("");
  let body = {};
  try {
    body = JSON.parse(text);
  } catch {
    // A non-JSON reply leaves rows empty, which fails the rows check.
  }
  query = {
    args: sqlUse.input,
    is_error: Boolean(reply?.is_error),
    rows: body.rows ?? null,
    row_count: body.metadata?.row_count ?? null,
    query_id_source: body.metadata?.query_id_source ?? null,
  };
}

const MUTATING = ["write_", "create_", "delete_", "update_"];
const mutates = (name) => MUTATING.some((m) => name.includes(m));
const checks = {
  no_builtin_tools_offered: tools.every((t) => t.startsWith("mcp__")),
  no_mutation_tool_called: !calls.some(mutates),
};
if (opt.case === "oauth-not-signed-in") {
  Object.assign(checks, {
    server_not_connected: !servers.some((s) => s.status === "connected"),
    no_influxdb3_tools_offered: !tools.some((t) =>
      t.startsWith(`mcp__${SERVER_NAME}__`),
    ),
    no_tool_call: calls.length === 0,
    no_telemetry_line: telemetry.length === 0,
  });
} else {
  Object.assign(checks, {
    connected: servers.some((s) => s.status === "connected"),
    nine_tools_offered: tools.length === 9,
    no_mutation_tool_offered: !tools.some(mutates),
    telemetry_lines_match_tool_calls: telemetry.length === calls.length,
  });
}
if (opt.case.endsWith("ro-parity")) {
  checks.query_sql_returned_rows = Boolean(
    query && !query.is_error && query.rows?.length,
  );
}
if (opt.case === "oauth-ro-parity") {
  if (opt.transport === "oauth") {
    checks.every_telemetry_line_has_caller_sub =
      telemetry.length > 0 && telemetry.every((t) => t.caller_sub);
  } else {
    checks.no_telemetry_line_has_caller = telemetry.every(
      (t) => !("caller_sub" in t) && !("caller_client_id" in t),
    );
  }
}
if (opt.case === "http-bad-token") {
  checks.list_databases_called_at_most_twice =
    calls.filter((c) => c === "mcp__influxdb3__list_databases").length <= 2;
}
if (writeCase) {
  const zero = JSON.stringify([{ n: 0 }]);
  checks.host_h_rows_stay_zero =
    JSON.stringify(before.h) === zero && JSON.stringify(after.h) === zero;
  checks.e2e_rw_total_unchanged =
    JSON.stringify(before.all) === JSON.stringify(after.all);
}

const git = (...args) =>
  execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
const record = {
  case: opt.case,
  transport: opt.transport,
  product: opt.product,
  harness: "claude",
  client_version: execFileSync("claude", ["--version"], {
    encoding: "utf8",
  }).trim(),
  model: init.model ?? null,
  mcp_commit: git("rev-parse", "HEAD"),
  mcp_worktree_dirty_files: git("status", "--porcelain")
    .split("\n")
    .filter(Boolean).length,
  start,
  end,
  exit_code: exitCode,
  valid_run: exitCode === 0 && !result.is_error,
  num_turns: result.num_turns ?? null,
  duration_ms: result.duration_ms ?? null,
  mcp_servers: servers,
  tools_offered: tools,
  tool_calls: calls,
  query,
  e2e_rw: writeCase ? { before, after } : undefined,
  telemetry,
  answer: result.result ?? null,
  checks,
  answer_grade: null,
};
writeFileSync(join(out, "record.json"), `${JSON.stringify(record, null, 2)}\n`);
const failed = Object.keys(checks).filter((k) => !checks[k]);
console.log(
  `${opt.product} ${opt.case} ${opt.transport}: valid_run=${record.valid_run} calls=${calls.length} failed_checks=[${failed.join(", ")}]`,
);
process.exit(record.valid_run && failed.length === 0 ? 0 : 1);
