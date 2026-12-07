// Record how InfluxDB 3 Enterprise answers OAuth callers by role, for tests
// that stand in for Enterprise.
//
//   node scripts/e2e/capture-role-fixtures.mjs --admin-token-file admin.json \
//     --issuer-url http://host.docker.internal:9100 --listen-host 0.0.0.0 \
//     --cli "docker exec -e INFLUXDB3_AUTH_TOKEN mcp-roles influxdb3" \
//     --cli-host http://127.0.0.1:8181
//
// The script is the identity provider. It starts an issuer, waits for an
// Enterprise node that trusts it, sets up databases, roles, and users, and
// then sends the requests the MCP server sends after a token exchange, as
// each user and with broken tokens. It writes every answer to --out.
//
// Start or restart the node after the script starts: the node fetches the
// issuer's keys when it starts. Role authoring must be on
// (INFLUXDB3_RBAC_AUTHORING_DISABLED=false). Objects that already exist are
// kept, so a failed capture can run again. The script creates mcp_roles_a,
// mcp_roles_b, two roles, and three users.
//
// Options:
//   --influx-url        the node, as this script reaches it (default http://127.0.0.1:8181)
//   --admin-token-file  the node's --admin-token-file. Read, never printed
//   --issuer-url        the issuer, as the node reaches it (default http://127.0.0.1:9100)
//   --port              issuer listen port (default 9100)
//   --listen-host       issuer listen address (default 127.0.0.1)
//   --audience          the node's --oauth-audience (default https://influxdb.e2e.test)
//   --cli               command that runs the influxdb3 CLI (default influxdb3)
//   --cli-host          the node, as the CLI reaches it (default --influx-url)
//   --out               fixture file (default tests/fixtures/oauth-roles-<version>.json)
//   --wait-seconds      how long to wait for the node (default 180)
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const { values: opt } = parseArgs({
  options: {
    "influx-url": { type: "string", default: "http://127.0.0.1:8181" },
    "admin-token-file": { type: "string" },
    "issuer-url": { type: "string", default: "http://127.0.0.1:9100" },
    port: { type: "string", default: "9100" },
    "listen-host": { type: "string", default: "127.0.0.1" },
    audience: { type: "string", default: "https://influxdb.e2e.test" },
    cli: { type: "string", default: "influxdb3" },
    "cli-host": { type: "string" },
    out: { type: "string" },
    "wait-seconds": { type: "string", default: "180" },
  },
});

const fail = (message) => {
  console.error(`capture-role-fixtures: ${message}`);
  process.exit(1);
};
if (!opt["admin-token-file"]) fail("--admin-token-file is required");

const INFLUX = opt["influx-url"].replace(/\/$/, "");
const ISSUER = opt["issuer-url"];
const AUDIENCE = opt.audience;
const EXCHANGE_CLIENT = "mcp-server-exchange-client";
const KID = "capture-key-1";

// Fixed data, so query answers are the same on every capture.
const DATA = {
  mcp_roles_a: [
    "metrics,host=a cpu=11.5 1796400000",
    "metrics,host=b cpu=22 1796400060",
    "metrics,host=a cpu=13 1796400120",
  ],
  mcp_roles_b: ["metrics,host=c cpu=31 1796400000"],
};
const ROLES = {
  mcp_roles_a_reader: "db:mcp_roles_a:read",
  mcp_roles_a_writer: "db:mcp_roles_a:read,write",
};
// Each principal is an OAuth subject. "unknown" has no user on the node.
const PRINCIPALS = {
  reader: { sub: "e2e|reader", role: "mcp_roles_a_reader" },
  writer: { sub: "e2e|writer", role: "mcp_roles_a_writer" },
  no_roles: { sub: "e2e|no-roles", role: null },
  unknown: { sub: "e2e|unknown", role: null, noUser: true },
};

const SELECT = "SELECT host, cpu, time FROM metrics ORDER BY time";
const REQUESTS = {
  list_databases: {
    method: "GET",
    path: "/api/v3/configure/database?format=json",
  },
  query_sql_permitted: queryV3("/api/v3/query_sql", "mcp_roles_a", SELECT),
  query_sql_other_database: queryV3("/api/v3/query_sql", "mcp_roles_b", SELECT),
  query_sql_missing_database: queryV3(
    "/api/v3/query_sql",
    "mcp_roles_missing",
    SELECT,
  ),
  query_influxql_permitted: queryV3(
    "/api/v3/query_influxql",
    "mcp_roles_a",
    "SELECT cpu FROM metrics",
  ),
  query_v1_permitted: {
    method: "GET",
    path: `/query?${new URLSearchParams({ db: "mcp_roles_a", q: "SELECT cpu FROM metrics" })}`,
  },
  // Writes the first fixed point again, so repeating it changes nothing.
  write_permitted_database: {
    method: "POST",
    path: "/api/v3/write_lp?db=mcp_roles_a&precision=second",
    contentType: "text/plain; charset=utf-8",
    body: DATA.mcp_roles_a[0],
  },
  ping: { method: "GET", path: "/ping" },
};
function queryV3(path, db, q) {
  return {
    method: "POST",
    path,
    contentType: "application/json",
    accept: "application/json",
    body: JSON.stringify({ db, q, format: "json" }),
  };
}

const adminToken = readAdminToken(opt["admin-token-file"]);
const secrets = new Set([adminToken]);

// --- issuer -----------------------------------------------------------------
const { publicKey, privateKey } = await generateKeyPair("RS256");
const other = await generateKeyPair("RS256");
const jwks = {
  keys: [
    { ...(await exportJWK(publicKey)), kid: KID, alg: "RS256", use: "sig" },
  ],
};
const issuerBase = ISSUER.replace(/\/$/, "");
const metadata = {
  issuer: ISSUER,
  jwks_uri: `${issuerBase}/jwks.json`,
  authorization_endpoint: `${issuerBase}/authorize`,
  token_endpoint: `${issuerBase}/token`,
  response_types_supported: ["code"],
  subject_types_supported: ["public"],
  id_token_signing_alg_values_supported: ["RS256"],
};
const issuerRequests = [];
const issuer = createServer((req, res) => {
  const path = new URL(req.url || "/", "http://issuer").pathname;
  issuerRequests.push(`${req.method} ${path}`);
  const send = (status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (
    path === "/.well-known/openid-configuration" ||
    path === "/.well-known/oauth-authorization-server"
  ) {
    return send(200, metadata);
  }
  if (path === "/jwks.json") return send(200, jwks);
  send(404, { error: "not_found" });
});
await new Promise((ok, no) => {
  issuer.once("error", no);
  issuer.listen(Number(opt.port), opt["listen-host"], ok);
});

// A token shaped like the one an exchange returns: issued for InfluxDB, to
// the person, acting through the MCP server's client.
async function mint(
  sub,
  { audience = AUDIENCE, iss = ISSUER, expiresIn = 600, key = privateKey } = {},
) {
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({
    azp: EXCHANGE_CLIENT,
    act: { sub: EXCHANGE_CLIENT },
  })
    .setProtectedHeader({ alg: "RS256", kid: KID })
    .setIssuer(iss)
    .setAudience(audience)
    .setSubject(sub)
    .setIssuedAt(now - 60)
    .setExpirationTime(now + expiresIn)
    .sign(key);
  secrets.add(token);
  return token;
}

console.error(
  [
    `Issuer listening on ${opt["listen-host"]}:${opt.port}. Start a new Enterprise node with:`,
    `  --user-auth-type oauth --oauth-issuer ${ISSUER} --oauth-audience ${AUDIENCE}`,
    `  --admin-token-file <the file given to --admin-token-file>`,
    `Waiting up to ${opt["wait-seconds"]}s for ${INFLUX}/health ...`,
  ].join("\n"),
);

try {
  await waitForNode(Number(opt["wait-seconds"]));
  setUp();
  const fixture = await capture();
  const out = resolve(
    opt.out ?? `tests/fixtures/oauth-roles-${fixture.influxdb.version}.json`,
  );
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(redact(fixture), null, 2)}\n`);
  console.error(`Wrote ${fixture.cases.length} cases to ${out}`);
} finally {
  issuer.close();
}

// --- steps ------------------------------------------------------------------
async function waitForNode(seconds) {
  const deadline = Date.now() + seconds * 1000;
  // The node fetches the issuer's keys when it starts. Waiting for that
  // fetch, and not only for /health, skips a node that was already running
  // without this issuer.
  while (Date.now() < deadline) {
    const fetchedKeys = issuerRequests.some((r) => r.endsWith("/jwks.json"));
    try {
      const res = await fetch(`${INFLUX}/health`, {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      if (res.ok && fetchedKeys) return;
    } catch {
      // not listening yet
    }
    await sleep(1000);
  }
  fail(
    `${INFLUX} did not answer /health and fetch the issuer's keys within ${seconds}s`,
  );
}

function setUp() {
  for (const db of Object.keys(DATA)) cli(["create", "database", db]);
  for (const [name, permission] of Object.entries(ROLES)) {
    cli([
      "create",
      "role",
      name,
      "--description",
      "MCP role fixture",
      "--permission",
      permission,
    ]);
  }
  for (const p of Object.values(PRINCIPALS)) {
    if (p.noUser) continue;
    // --role takes several values, so it goes last.
    cli([
      "create",
      "user",
      "--oauth-id",
      p.sub,
      ...(p.role ? ["--role", p.role] : []),
    ]);
  }
}

async function capture() {
  const ping = await fetch(`${INFLUX}/ping`, {
    headers: { authorization: `Bearer ${adminToken}` },
  });
  for (const [db, lines] of Object.entries(DATA)) {
    const res = await send(adminToken, {
      method: "POST",
      path: `/api/v3/write_lp?db=${db}&precision=second`,
      contentType: "text/plain; charset=utf-8",
      body: lines.join("\n"),
    });
    if (res.status >= 300) fail(`seeding ${db} answered ${res.status}`);
  }

  const cases = [];
  const record = async (principal, tokenKind, requestName, token) => {
    const request = REQUESTS[requestName];
    cases.push({
      id: `${principal}/${tokenKind}/${requestName}`,
      principal,
      sub: PRINCIPALS[principal]?.sub ?? null,
      token: tokenKind,
      request: {
        method: request.method,
        path: request.path,
        ...(request.body !== undefined && { body: request.body }),
      },
      response: stable(await send(token, request)),
    });
  };

  // Reads before writes, so every read sees only the seeded points.
  const order = Object.keys(REQUESTS).filter(
    (r) => r !== "write_permitted_database",
  );
  order.push("write_permitted_database");
  for (const requestName of order) {
    await record("admin", "admin_token", requestName, adminToken);
    for (const [name, p] of Object.entries(PRINCIPALS)) {
      await record(name, "valid", requestName, await mint(p.sub));
    }
  }

  // Broken tokens for a person whose valid token works.
  const reader = PRINCIPALS.reader.sub;
  const broken = {
    wrong_audience: await mint(reader, {
      audience: "https://not-influxdb.e2e.test",
    }),
    wrong_issuer: await mint(reader, { iss: "https://other-issuer.e2e.test" }),
    expired: await mint(reader, { expiresIn: -120 }),
    unknown_key: await mint(reader, { key: other.privateKey }),
    not_a_jwt: "not-a-jwt",
    none: null,
  };
  for (const [kind, token] of Object.entries(broken)) {
    await record("reader", kind, "query_sql_permitted", token);
  }

  return {
    captured_at: new Date().toISOString().slice(0, 10),
    influxdb: {
      version: ping.headers.get("x-influxdb-version"),
      build: ping.headers.get("x-influxdb-build"),
    },
    node: { oauth_issuer: "$ISSUER", oauth_audience: AUDIENCE },
    setup: {
      data: DATA,
      roles: ROLES,
      users: Object.fromEntries(
        Object.entries(PRINCIPALS).map(([k, p]) => [
          k,
          p.noUser ? null : { oauth_id: p.sub, role: p.role },
        ]),
      ),
    },
    issuer_requests_by_node: [...new Set(issuerRequests)].sort(),
    cases,
  };
}

// Keeps a capture from one node comparable with the next: the node can hold
// other databases, and its process ID changes on every start.
function stable(response) {
  const { body } = response;
  if (Array.isArray(body) && body.every((row) => row?.["iox::database"])) {
    response.body = body.filter((row) =>
      Object.hasOwn(DATA, row["iox::database"]),
    );
  } else if (body && typeof body === "object" && "process_id" in body) {
    response.body = { ...body, process_id: "$PROCESS_ID" };
  }
  return response;
}

async function send(token, request) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (request.contentType) headers["content-type"] = request.contentType;
  if (request.accept) headers.accept = request.accept;
  const res = await fetch(`${INFLUX}${request.path}`, {
    method: request.method,
    headers,
    body: request.body,
  });
  const text = await res.text();
  const contentType = res.headers.get("content-type");
  let body = text;
  if (contentType?.includes("json") && text) {
    try {
      body = JSON.parse(text);
    } catch {
      // keep the text as Enterprise sent it
    }
  }
  return {
    status: res.status,
    content_type: contentType,
    www_authenticate: res.headers.get("www-authenticate"),
    body,
  };
}

function cli(args) {
  const [command, ...prefix] = opt.cli.split(" ").filter(Boolean);
  try {
    execFileSync(command, [...prefix, ...args], {
      env: {
        ...process.env,
        INFLUXDB3_AUTH_TOKEN: adminToken,
        INFLUXDB3_HOST_URL: opt["cli-host"] ?? INFLUX,
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
  } catch (error) {
    const stderr = scrub(String(error.stderr ?? error.message));
    // Lets a capture resume after a failed one on the same node.
    if (/already exists/i.test(stderr)) return;
    fail(`influxdb3 ${args.slice(0, 2).join(" ")} failed: ${stderr}`);
  }
}

function readAdminToken(path) {
  const raw = readFileSync(path, "utf8").trim();
  try {
    const token = JSON.parse(raw).token;
    if (typeof token === "string" && token) return token;
  } catch {
    // a file holding only the token
  }
  if (!raw) fail(`${path} is empty`);
  return raw;
}

function scrub(text) {
  let out = text
    .replaceAll(ISSUER, "$ISSUER")
    .replaceAll(issuerBase, "$ISSUER");
  for (const secret of secrets) out = out.replaceAll(secret, "$TOKEN");
  return out
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "$TOKEN")
    .replace(/apiv3_[\w-]+/g, "$TOKEN");
}

function redact(value) {
  return JSON.parse(scrub(JSON.stringify(value)));
}
