import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { ChildProcess, spawn } from "node:child_process";
import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  findPlaintextExposure,
  PASSTHROUGH_AUTH_MODE,
  PlaintextExposure,
} from "../src/http-server.js";

const SERVER_PATH = resolve(import.meta.dirname, "../build/index.js");
const ENV_TOKEN = "server-env-token-must-never-be-sent";
const ENV_MANAGEMENT_TOKEN = "server-env-management-token-must-never-be-sent";

interface RecordingInfluxDB {
  url: string;
  authorizationHeaders: string[];
  close: () => Promise<void>;
}

/** Answers every request with a healthy reply and records its credential. */
async function startRecordingInfluxDB(): Promise<RecordingInfluxDB> {
  const authorizationHeaders: string[] = [];
  const server: Server = createServer((req, res) => {
    authorizationHeaders.push(req.headers.authorization ?? "");
    req.resume();
    res.writeHead(200, {
      "content-type": "application/json",
      "x-influxdb-version": "3.12.2",
      "x-influxdb-build": "Core",
    });
    res.end(JSON.stringify({ status: "pass" }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/`,
    authorizationHeaders,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

interface HttpMcpServer {
  url: string;
  stderr: () => string;
  stop: () => Promise<void>;
}

async function startHttpMcpServer(
  env: Record<string, string>,
): Promise<HttpMcpServer> {
  const child: ChildProcess = spawn("node", [SERVER_PATH], {
    // A scratch working directory keeps a developer's .env out of the test.
    cwd: tmpdir(),
    env: {
      PATH: process.env.PATH ?? "",
      MCP_TRANSPORT: "http",
      MCP_HTTP_PORT: "0",
      MCP_HTTP_AUTH_MODE: PASSTHROUGH_AUTH_MODE,
      MCP_LOG_TOOL_CALLS: "false",
      INFLUX_DB_PRODUCT_TYPE: "core",
      ...env,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });

  let stderr = "";
  const url = await new Promise<string>((found, failed) => {
    child.stderr!.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      const match = /listening on (http:\/\/\S+\/mcp)/.exec(stderr);
      if (match) found(match[1]);
    });
    child.once("exit", (code) =>
      failed(new Error(`server exited with ${code} before listening`)),
    );
  });

  return {
    url,
    stderr: () => stderr,
    stop: () =>
      new Promise<void>((done) => {
        if (child.exitCode !== null) return done();
        child.once("exit", () => done());
        child.kill("SIGTERM");
      }),
  };
}

async function runUntilExit(
  env: Record<string, string>,
): Promise<{ code: number | null; stderr: string }> {
  const child = spawn("node", [SERVER_PATH], {
    cwd: tmpdir(),
    env: { PATH: process.env.PATH ?? "", ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr!.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const code = await new Promise<number | null>((done) =>
    child.once("exit", done),
  );
  return { code, stderr };
}

const openClients: Client[] = [];

/**
 * An SDK client. By default it uses the 2025-era handshake, which the server
 * answers without opening a session. With `mode` it asks for the 2026-07-28
 * revision: "auto" probes with server/discover, `pin` accepts nothing else.
 */
async function connect(
  url: string,
  token: string,
  mode?: "auto" | { pin: string },
): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client(
    { name: "http-test-client", version: "1.0.0" },
    mode ? { versionNegotiation: { mode } } : {},
  );
  await client.connect(transport);
  openClients.push(client);
  return client;
}

function rpc(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): ReturnType<typeof fetch> {
  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

/** The JSON-RPC message of a reply, sent as JSON or as one SSE event. */
async function rpcMessage(response: Awaited<ReturnType<typeof fetch>>) {
  const text = await response.text();
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const data = text
      .split("\n")
      .find((line) => line.startsWith("data: "))!
      .slice("data: ".length);
    return JSON.parse(data);
  }
  return JSON.parse(text);
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "raw-test-client", version: "1.0.0" },
  },
};

const LIST_TOOLS = { jsonrpc: "2.0", id: 2, method: "tools/list" };

const MODERN_VERSION = "2026-07-28";

/**
 * A request of the 2026-07-28 revision: no handshake, with the protocol
 * version and client details in `_meta` and mirrored in headers.
 */
function modernRpc(
  url: string,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  headerOverrides: Record<string, string | undefined> = {},
): ReturnType<typeof fetch> {
  const headers: Record<string, string | undefined> = {
    authorization: `Bearer ${token}`,
    "mcp-protocol-version": MODERN_VERSION,
    "mcp-method": method,
    "mcp-name": typeof params.name === "string" ? params.name : undefined,
    ...headerOverrides,
  };
  return rpc(
    url,
    {
      jsonrpc: "2.0",
      id: 7,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion":
            headers["mcp-protocol-version"],
          "io.modelcontextprotocol/clientInfo": {
            name: "raw-modern-client",
            version: "1.0.0",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    },
    Object.fromEntries(
      Object.entries(headers).filter(([, value]) => value !== undefined),
    ) as Record<string, string>,
  );
}

afterEach(async () => {
  await Promise.all(
    openClients.splice(0).map((c) => c.close().catch(() => {})),
  );
});

describe("Streamable HTTP transport", () => {
  let influx: RecordingInfluxDB;
  let mcp: HttpMcpServer;

  beforeAll(async () => {
    influx = await startRecordingInfluxDB();
    mcp = await startHttpMcpServer({
      INFLUX_DB_INSTANCE_URL: influx.url,
      INFLUX_DB_TOKEN: ENV_TOKEN,
    });
  });

  afterAll(async () => {
    await mcp.stop();
    await influx.close();
  });

  it("answers /healthz without a credential and without calling InfluxDB", async () => {
    const before = influx.authorizationHeaders.length;
    const response = await fetch(new URL("/healthz", mcp.url));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok" });
    expect(influx.authorizationHeaders.length).toBe(before);
  });

  it("refuses an MCP request that has no bearer token", async () => {
    const response = await rpc(mcp.url, INITIALIZE);

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toMatch(/^Bearer /);
  });

  it("refuses a non-Bearer authorization scheme", async () => {
    const response = await rpc(mcp.url, INITIALIZE, {
      authorization: "Basic dXNlcjpwYXNz",
    });

    expect(response.status).toBe(401);
  });

  it("advertises only read-only tools when no profile is configured", async () => {
    const client = await connect(mcp.url, "caller-token-a");
    const names = (await client.listTools()).tools.map((tool) => tool.name);

    expect(names).toContain("query_sql");
    expect(names).toContain("health_check");
    expect(names).not.toContain("write_line_protocol");
    expect(names).not.toContain("delete_database");
    expect(names).not.toContain("create_admin_token");
  });

  it("sends the caller's token to InfluxDB, never the server's own", async () => {
    const client = await connect(mcp.url, "caller-token-a");
    const before = influx.authorizationHeaders.length;

    await client.callTool({ name: "health_check", arguments: {} });

    const sent = influx.authorizationHeaders.slice(before);
    expect(sent.length).toBeGreaterThan(0);
    expect(new Set(sent)).toEqual(new Set(["Bearer caller-token-a"]));
    expect(influx.authorizationHeaders.join("\n")).not.toContain(ENV_TOKEN);
  });

  it("keeps two callers' tokens separate", async () => {
    const a = await connect(mcp.url, "caller-token-a");
    const b = await connect(mcp.url, "caller-token-b");

    const beforeB = influx.authorizationHeaders.length;
    await b.callTool({ name: "health_check", arguments: {} });
    const sentForB = influx.authorizationHeaders.slice(beforeB);

    const beforeA = influx.authorizationHeaders.length;
    await a.callTool({ name: "health_check", arguments: {} });
    const sentForA = influx.authorizationHeaders.slice(beforeA);

    expect(new Set(sentForB)).toEqual(new Set(["Bearer caller-token-b"]));
    expect(new Set(sentForA)).toEqual(new Set(["Bearer caller-token-a"]));
  });

  it("rejects a browser origin that is not on the allowlist", async () => {
    const response = await rpc(mcp.url, INITIALIZE, {
      authorization: "Bearer caller-token-a",
      origin: "https://attacker.example",
    });

    expect(response.status).toBe(403);
  });

  it("rejects a body that is not JSON", async () => {
    const response = await fetch(mcp.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer caller-token-a",
      },
      body: "{not json",
    });
    const { error } = await rpcMessage(response);

    expect(response.status).toBe(400);
    expect(error.code).toBe(-32700);
  });

  it("rejects a body that is not declared as JSON", async () => {
    const response = await fetch(mcp.url, {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        authorization: "Bearer caller-token-a",
      },
      body: JSON.stringify(LIST_TOOLS),
    });

    expect(response.status).toBe(415);
  });

  it("returns 404 for paths other than /mcp and /healthz", async () => {
    const response = await fetch(new URL("/", mcp.url));

    expect(response.status).toBe(404);
  });

  it("answers 400 to a request URL it can't parse, and keeps serving", async () => {
    const response = await fetch(`${new URL(mcp.url).origin}//`);

    expect(response.status).toBe(400);
    const health = await fetch(new URL("/healthz", mcp.url));
    expect(health.status).toBe(200);
  });

  describe("without sessions", () => {
    it("issues no session ID on initialize", async () => {
      const response = await rpc(mcp.url, INITIALIZE, {
        authorization: "Bearer caller-token-a",
      });
      const message = await rpcMessage(response);

      expect(response.status).toBe(200);
      expect(response.headers.get("mcp-session-id")).toBeNull();
      expect(message.result.protocolVersion).toBe("2025-03-26");
    });

    it("serves a request that no initialize came before", async () => {
      const response = await rpc(mcp.url, LIST_TOOLS, {
        authorization: "Bearer caller-token-a",
      });
      const message = await rpcMessage(response);

      expect(response.status).toBe(200);
      expect(message.result.tools.length).toBeGreaterThan(0);
    });

    it("ignores a session ID a client sends", async () => {
      const response = await rpc(mcp.url, LIST_TOOLS, {
        authorization: "Bearer caller-token-a",
        "mcp-session-id": "00000000-0000-4000-8000-000000000000",
      });

      expect(response.status).toBe(200);
      expect(response.headers.get("mcp-session-id")).toBeNull();
    });

    it.each(["GET", "DELETE"])(
      "answers %s, a session operation, with 405",
      async (method) => {
        const response = await fetch(mcp.url, {
          method,
          headers: { authorization: "Bearer caller-token-a" },
        });

        expect(response.status).toBe(405);
        expect(response.headers.get("allow")).toBe("POST");
      },
    );

    it("still requires a credential for GET", async () => {
      const response = await fetch(mcp.url);

      expect(response.status).toBe(401);
    });

    it("uses each request's own token when callers alternate", async () => {
      const before = influx.authorizationHeaders.length;

      for (const token of ["token-1", "token-2", "token-1", "token-2"]) {
        const response = await rpc(
          mcp.url,
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "health_check", arguments: {} },
          },
          { authorization: `Bearer ${token}` },
        );
        expect(response.status).toBe(200);
        await response.text();
      }

      const sent = influx.authorizationHeaders.slice(before);
      const runs = sent.filter((value, i) => value !== sent[i - 1]);
      expect(runs).toEqual([
        "Bearer token-1",
        "Bearer token-2",
        "Bearer token-1",
        "Bearer token-2",
      ]);
    });
  });

  describe("2026-07-28 protocol revision", () => {
    it("answers server/discover with the revision and capabilities", async () => {
      const response = await modernRpc(
        mcp.url,
        "caller-token-a",
        "server/discover",
      );
      const { result } = await rpcMessage(response);

      expect(response.status).toBe(200);
      expect(result.supportedVersions).toContain(MODERN_VERSION);
      expect(result.capabilities).toEqual({
        tools: {},
        resources: {},
        prompts: {},
      });
      expect(result._meta["io.modelcontextprotocol/serverInfo"].name).toBe(
        "influxdb-mcp-server",
      );
      // What a caller may see depends on the caller, so nothing is shared.
      expect(result.cacheScope).toBe("private");
    });

    it("requires a credential for server/discover", async () => {
      const response = await modernRpc(
        mcp.url,
        "unused",
        "server/discover",
        {},
        {
          authorization: undefined,
        },
      );

      expect(response.status).toBe(401);
    });

    it("lists the read-only tools with no handshake", async () => {
      const response = await modernRpc(mcp.url, "caller-token-a", "tools/list");
      const { result } = await rpcMessage(response);
      const names = result.tools.map((tool: { name: string }) => tool.name);

      expect(response.status).toBe(200);
      expect(response.headers.get("mcp-session-id")).toBeNull();
      expect(result.resultType).toBe("complete");
      expect(names).toContain("query_sql");
      expect(names).not.toContain("write_line_protocol");
    });

    it("lists the same tools as it does for an earlier revision", async () => {
      const modern = await rpcMessage(
        await modernRpc(mcp.url, "caller-token-a", "tools/list"),
      );
      const legacy = await rpcMessage(
        await rpc(mcp.url, LIST_TOOLS, {
          authorization: "Bearer caller-token-a",
        }),
      );

      expect(modern.result.tools).toEqual(legacy.result.tools);
    });

    it("calls a tool with the caller's token", async () => {
      const before = influx.authorizationHeaders.length;
      const response = await modernRpc(mcp.url, "modern-token", "tools/call", {
        name: "health_check",
        arguments: {},
      });
      const { result } = await rpcMessage(response);

      expect(response.status).toBe(200);
      expect(result.resultType).toBe("complete");
      expect(result.content[0].type).toBe("text");
      expect(new Set(influx.authorizationHeaders.slice(before))).toEqual(
        new Set(["Bearer modern-token"]),
      );
    });

    it("serves an SDK client pinned to the revision", async () => {
      const client = await connect(mcp.url, "sdk-modern-token", {
        pin: MODERN_VERSION,
      });
      const before = influx.authorizationHeaders.length;

      const names = (await client.listTools()).tools.map((tool) => tool.name);
      await client.callTool({ name: "health_check", arguments: {} });

      expect(client.getNegotiatedProtocolVersion()).toBe(MODERN_VERSION);
      expect(names).toContain("query_sql");
      expect(names).not.toContain("write_line_protocol");
      expect(new Set(influx.authorizationHeaders.slice(before))).toEqual(
        new Set(["Bearer sdk-modern-token"]),
      );
    });

    it("lets an SDK client that probes settle on the revision", async () => {
      const client = await connect(mcp.url, "caller-token-a", "auto");

      expect(client.getNegotiatedProtocolVersion()).toBe(MODERN_VERSION);
    });

    it("leaves an SDK client that doesn't ask on an earlier revision", async () => {
      const client = await connect(mcp.url, "caller-token-a");

      expect(client.getNegotiatedProtocolVersion()).not.toBe(MODERN_VERSION);
    });

    it("rejects a request whose Mcp-Method header is missing", async () => {
      const response = await modernRpc(
        mcp.url,
        "caller-token-a",
        "tools/list",
        {},
        {
          "mcp-method": undefined,
        },
      );
      const { error } = await rpcMessage(response);

      expect(response.status).toBe(400);
      expect(error.code).toBe(-32020);
    });

    it("rejects a tool call whose Mcp-Name header names another tool", async () => {
      const response = await modernRpc(
        mcp.url,
        "caller-token-a",
        "tools/call",
        { name: "health_check", arguments: {} },
        { "mcp-name": "query_sql" },
      );
      const { error } = await rpcMessage(response);

      expect(response.status).toBe(400);
      expect(error.code).toBe(-32020);
    });

    it("names the revisions it supports when asked for one it does not", async () => {
      const response = await modernRpc(
        mcp.url,
        "caller-token-a",
        "tools/list",
        {},
        {
          "mcp-protocol-version": "2099-01-01",
        },
      );
      const { error } = await rpcMessage(response);

      expect(response.status).toBe(400);
      expect(error.code).toBe(-32022);
      expect(error.data.supported).toContain(MODERN_VERSION);
    });
  });
});

describe("Streamable HTTP transport configuration", () => {
  let influx: RecordingInfluxDB;
  const servers: HttpMcpServer[] = [];

  async function start(env: Record<string, string>): Promise<HttpMcpServer> {
    const server = await startHttpMcpServer({
      INFLUX_DB_INSTANCE_URL: influx.url,
      ...env,
    });
    servers.push(server);
    return server;
  }

  /** The environment of an HTTP server that would start, for failure cases. */
  function startable(env: Record<string, string>): Record<string, string> {
    return {
      MCP_TRANSPORT: "http",
      MCP_HTTP_PORT: "0",
      MCP_HTTP_AUTH_MODE: PASSTHROUGH_AUTH_MODE,
      INFLUX_DB_PRODUCT_TYPE: "core",
      INFLUX_DB_INSTANCE_URL: influx.url,
      ...env,
    };
  }

  beforeAll(async () => {
    influx = await startRecordingInfluxDB();
  });

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.stop()));
  });

  afterAll(async () => {
    await influx.close();
  });

  it("refuses to start until the operator names an authentication mode", async () => {
    const { code, stderr } = await runUntilExit(
      startable({ MCP_HTTP_AUTH_MODE: "" }),
    );

    expect(code).toBe(1);
    expect(stderr).toContain("MCP_HTTP_AUTH_MODE is required");
    expect(stderr).toContain(PASSTHROUGH_AUTH_MODE);
    expect(stderr).not.toContain("listening on");
  });

  it("refuses to start on an authentication mode it does not know", async () => {
    const { code, stderr } = await runUntilExit(
      startable({ MCP_HTTP_AUTH_MODE: "none" }),
    );

    expect(code).toBe(1);
    expect(stderr).toContain(
      `MCP_HTTP_AUTH_MODE must be "${PASSTHROUGH_AUTH_MODE}"`,
    );
  });

  it("names the authentication mode when it starts", async () => {
    const mcp = await start({});

    expect(mcp.stderr()).toContain(`auth mode ${PASSTHROUGH_AUTH_MODE}`);
  });

  it("widens the tool profile only when the operator sets it", async () => {
    const mcp = await start({ INFLUX_MCP_TOOL_PROFILE: "readwrite" });
    const client = await connect(mcp.url, "caller-token-a");
    const names = (await client.listTools()).tools.map((tool) => tool.name);

    expect(names).toContain("write_line_protocol");
    expect(names).not.toContain("delete_database");
  });

  it("never uses a management token from the server's environment", async () => {
    const mcp = await start({
      INFLUX_DB_PRODUCT_TYPE: "clustered",
      INFLUX_DB_MANAGEMENT_TOKEN: ENV_MANAGEMENT_TOKEN,
      INFLUX_MCP_TOOL_PROFILE: "operator",
    });
    const client = await connect(mcp.url, "caller-token-a");

    const result = await client.callTool({
      name: "cloud_list_database_tokens",
      arguments: {},
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("management_token");
    expect(influx.authorizationHeaders.join("\n")).not.toContain(
      ENV_MANAGEMENT_TOKEN,
    );
  });

  it("fails at startup when the InfluxDB endpoint is not configured", async () => {
    const { code, stderr } = await runUntilExit(
      startable({ INFLUX_DB_INSTANCE_URL: "" }),
    );

    expect(code).toBe(1);
    expect(stderr).toContain("INFLUX_DB_INSTANCE_URL is required");
  });

  it("fails at startup on an unknown MCP_TRANSPORT", async () => {
    const { code, stderr } = await runUntilExit(
      startable({ MCP_TRANSPORT: "websocket", INFLUX_DB_TOKEN: ENV_TOKEN }),
    );

    expect(code).toBe(1);
    expect(stderr).toContain('MCP_TRANSPORT must be "stdio" or "http"');
  });

  it("refuses to start when InfluxDB is plain HTTP on another machine", async () => {
    const { code, stderr } = await runUntilExit(
      startable({ INFLUX_DB_INSTANCE_URL: "http://influxdb.invalid:8181/" }),
    );

    expect(code).toBe(1);
    expect(stderr).toContain("Refusing to start the HTTP transport");
    expect(stderr).toContain("MCP_HTTP_ALLOW_PLAINTEXT_INFLUXDB=true");
    expect(stderr).not.toContain("listening on");
  });

  it("starts with a warning when the operator allows plain HTTP to InfluxDB", async () => {
    const mcp = await start({
      INFLUX_DB_INSTANCE_URL: "http://influxdb.invalid:8181/",
      MCP_HTTP_ALLOW_PLAINTEXT_INFLUXDB: "true",
    });

    await vi.waitFor(() =>
      expect(mcp.stderr()).toContain(
        "WARNING: Sending callers' InfluxDB tokens to http://influxdb.invalid:8181 unencrypted",
      ),
    );
    expect((await fetch(new URL("/healthz", mcp.url))).status).toBe(200);
  });

  it("refuses to listen beyond loopback over plain HTTP", async () => {
    const { code, stderr } = await runUntilExit(
      startable({ MCP_HTTP_HOST: "0.0.0.0" }),
    );

    expect(code).toBe(1);
    expect(stderr).toContain("MCP_HTTP_ALLOW_PLAINTEXT_LISTENER=true");
    expect(stderr).not.toContain("listening on");
  });

  it("refuses to start on a misspelled override value", async () => {
    const { code, stderr } = await runUntilExit(
      startable({ MCP_HTTP_ALLOW_PLAINTEXT_INFLUXDB: "yes" }),
    );

    expect(code).toBe(1);
    expect(stderr).toContain(
      'MCP_HTTP_ALLOW_PLAINTEXT_INFLUXDB must be "true" or "false"',
    );
  });
});

describe("plain-HTTP exposure check", () => {
  const SAFE: PlaintextExposure = {
    listenHost: "127.0.0.1",
    productType: "enterprise",
    influxUrl: "https://influxdb.example.com:8181/",
    allowPlaintextListener: false,
    allowPlaintextInfluxdb: false,
  };

  it("accepts a loopback listener and an https:// InfluxDB", () => {
    expect(findPlaintextExposure(SAFE)).toEqual({ errors: [], warnings: [] });
  });

  it.each([
    "http://localhost:8181/",
    "http://127.0.0.1:8181",
    "http://[::1]:8181/",
    "http://host.docker.internal:8181/",
  ])("accepts plain HTTP to InfluxDB on the same machine: %s", (influxUrl) => {
    expect(findPlaintextExposure({ ...SAFE, influxUrl }).errors).toEqual([]);
  });

  it.each(["http://10.0.0.5:8181/", "http://influxdb.internal:8181"])(
    "rejects plain HTTP to InfluxDB on another machine: %s",
    (influxUrl) => {
      const { errors, warnings } = findPlaintextExposure({
        ...SAFE,
        influxUrl,
      });

      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("MCP_HTTP_ALLOW_PLAINTEXT_INFLUXDB=true");
      expect(warnings).toEqual([]);
    },
  );

  it("turns the InfluxDB error into a warning when the operator allows it", () => {
    const { errors, warnings } = findPlaintextExposure({
      ...SAFE,
      influxUrl: "http://10.0.0.5:8181/",
      allowPlaintextInfluxdb: true,
    });

    expect(errors).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  it("leaves credentials in the InfluxDB URL out of its messages", () => {
    const { errors } = findPlaintextExposure({
      ...SAFE,
      influxUrl: "http://user:secret-password@10.0.0.5:8181/",
    });

    expect(errors.join("\n")).not.toContain("secret-password");
  });

  it("rejects an InfluxDB URL it can't parse", () => {
    const { errors } = findPlaintextExposure({
      ...SAFE,
      influxUrl: "influxdb.internal:8181",
    });

    expect(errors).toHaveLength(1);
  });

  it("ignores the URL for Cloud Dedicated, whose hosts are always https://", () => {
    expect(
      findPlaintextExposure({
        ...SAFE,
        productType: "cloud-dedicated",
        influxUrl: "http://10.0.0.5:8181/",
      }).errors,
    ).toEqual([]);
  });

  it.each(["0.0.0.0", "::", "10.0.0.7"])(
    "rejects a plain-HTTP listener on %s",
    (listenHost) => {
      const { errors } = findPlaintextExposure({ ...SAFE, listenHost });

      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("MCP_HTTP_ALLOW_PLAINTEXT_LISTENER=true");
    },
  );

  it("turns the listener error into a warning when the operator allows it", () => {
    const { errors, warnings } = findPlaintextExposure({
      ...SAFE,
      listenHost: "0.0.0.0",
      allowPlaintextListener: true,
    });

    expect(errors).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  it("needs both overrides when both hops are plain HTTP", () => {
    const both = {
      ...SAFE,
      listenHost: "0.0.0.0",
      influxUrl: "http://10.0.0.5:8181/",
    };

    expect(findPlaintextExposure(both).errors).toHaveLength(2);
    expect(
      findPlaintextExposure({ ...both, allowPlaintextListener: true }).errors,
    ).toHaveLength(1);
  });
});
