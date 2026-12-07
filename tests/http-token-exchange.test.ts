import { afterEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout } from "node:timers";
import { decodeJwt, exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { OAUTH_AUTH_MODE } from "../src/http-oauth.js";
import type { OAuthSettings } from "../src/http-oauth.js";
import {
  createTokenExchanger,
  loadTokenExchangeSettings,
} from "../src/http-token-exchange.js";

const SERVER_PATH = resolve(import.meta.dirname, "../build/index.js");
const ENV_TOKEN = "server-env-influxdb-token";
const CLIENT_ID = "mcp-server-exchange-client";
const CLIENT_SECRET = "exchange-client-secret-value";
const INFLUXDB_AUDIENCE = "https://influxdb.example.test";
const SIGN_IN_CLIENT_ID = "preregistered-test-client";
const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";

async function listen(server: Server): Promise<number> {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return (server.address() as AddressInfo).port;
}

function close(server: Server): Promise<void> {
  return new Promise<void>((done) => {
    server.closeAllConnections();
    server.close(() => done());
  });
}

async function freePort(): Promise<number> {
  const server = createServer();
  const port = await listen(server);
  await close(server);
  return port;
}

interface ExchangeReply {
  status: number;
  body: unknown;
  delayMs?: number;
}

interface ExchangeIssuer {
  issuer: string;
  exchanges: URLSearchParams[];
  issued: string[];
  replyWith: (reply: ((form: URLSearchParams) => ExchangeReply) | null) => void;
  setAvailable: (available: boolean) => void;
  token: (
    audience: string,
    claims?: Record<string, unknown>,
    expiresInSeconds?: number,
  ) => Promise<string>;
  close: () => Promise<void>;
}

/**
 * A stand-in identity provider: publishes metadata and signing keys, and
 * answers the token exchange grant at its token endpoint. By default it issues
 * a token for the requested audience and the same person, as Auth0 does.
 */
async function startExchangeIssuer(
  options: { tokenEndpoint?: string | null } = {},
): Promise<ExchangeIssuer> {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const kid = "test-key-1";
  const jwks = {
    keys: [{ ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" }],
  };

  let issuer = "";
  let available = true;
  let scripted: ((form: URLSearchParams) => ExchangeReply) | null = null;
  const exchanges: URLSearchParams[] = [];
  const issued: string[] = [];

  async function token(
    audience: string,
    claims: Record<string, unknown> = {},
    expiresInSeconds = 300,
  ): Promise<string> {
    return new SignJWT({
      iss: issuer,
      aud: audience,
      sub: "auth0|test-user",
      azp: SIGN_IN_CLIENT_ID,
      ...claims,
    })
      .setProtectedHeader({ alg: "RS256", kid })
      .setIssuedAt()
      .setExpirationTime(Math.floor(Date.now() / 1000) + expiresInSeconds)
      .sign(privateKey);
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", issuer);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    if (!available) {
      return json(500, { error: "unavailable" });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return json(200, {
        issuer,
        jwks_uri: `${issuer}/jwks`,
        ...(options.tokenEndpoint === null
          ? {}
          : { token_endpoint: options.tokenEndpoint ?? `${issuer}/token` }),
      });
    }
    if (url.pathname === "/jwks") {
      return json(200, jwks);
    }
    if (url.pathname === "/token" && req.method === "POST") {
      let raw = "";
      req.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
      req.on("end", () => {
        const form = new URLSearchParams(raw);
        exchanges.push(form);
        if (scripted) {
          const reply = scripted(form);
          setTimeout(() => json(reply.status, reply.body), reply.delayMs ?? 0);
          return;
        }
        if (
          form.get("grant_type") !== TOKEN_EXCHANGE_GRANT ||
          form.get("client_id") !== CLIENT_ID ||
          form.get("client_secret") !== CLIENT_SECRET
        ) {
          return json(401, { error: "invalid_client" });
        }
        let subject: string | undefined;
        try {
          subject = decodeJwt(form.get("subject_token") ?? "").sub;
        } catch {
          subject = undefined;
        }
        void token(form.get("audience") ?? "", {
          sub: subject ?? "opaque-subject",
          azp: CLIENT_ID,
          act: { sub: CLIENT_ID },
        }).then((accessToken) => {
          issued.push(accessToken);
          json(200, {
            access_token: accessToken,
            issued_token_type: ACCESS_TOKEN_TYPE,
            token_type: "Bearer",
            expires_in: 300,
          });
        });
      });
      return;
    }
    json(404, { error: "not_found" });
  });

  const port = await listen(server);
  issuer = `http://127.0.0.1:${port}`;

  return {
    issuer,
    exchanges,
    issued,
    replyWith: (reply) => {
      scripted = reply;
    },
    setAvailable: (value) => {
      available = value;
    },
    token,
    close: () => close(server),
  };
}

interface RecordingInfluxDB {
  url: string;
  authorizationHeaders: string[];
  close: () => Promise<void>;
}

async function startInfluxStub(): Promise<RecordingInfluxDB> {
  const authorizationHeaders: string[] = [];
  const server = createServer((req, res) => {
    authorizationHeaders.push(req.headers.authorization ?? "");
    req.resume();
    res.writeHead(200, {
      "content-type": "application/json",
      "x-influxdb-version": "3.12.3",
      "x-influxdb-build": "Enterprise",
    });
    res.end(JSON.stringify({ status: "pass" }));
  });
  const port = await listen(server);
  return {
    url: `http://127.0.0.1:${port}/`,
    authorizationHeaders,
    close: () => close(server),
  };
}

function spawnMcpInEmptyDirectory(env: Record<string, string>) {
  const cwd = mkdtempSync(join(tmpdir(), "influxdb-mcp-exchange-"));
  const child = spawn(process.execPath, [SERVER_PATH], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      MCP_TRANSPORT: "http",
      MCP_HTTP_AUTH_MODE: OAUTH_AUTH_MODE,
      MCP_LOG_TOOL_CALLS: "false",
      INFLUX_DB_PRODUCT_TYPE: "enterprise",
      INFLUX_DB_TOKEN: ENV_TOKEN,
      MCP_OAUTH_INFLUXDB_AUDIENCE: INFLUXDB_AUDIENCE,
      MCP_OAUTH_CLIENT_ID: CLIENT_ID,
      MCP_OAUTH_CLIENT_SECRET: CLIENT_SECRET,
      ...env,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  child.once("close", () => rmSync(cwd, { recursive: true, force: true }));
  return child;
}

interface PerUserMcpServer {
  url: string;
  resource: string;
  stderr: () => string;
  stop: () => Promise<void>;
}

async function startPerUserMcpServer(
  env: Record<string, string>,
): Promise<PerUserMcpServer> {
  const port = await freePort();
  const resource = `http://127.0.0.1:${port}/mcp`;
  const child = spawnMcpInEmptyDirectory({
    MCP_HTTP_PORT: String(port),
    MCP_OAUTH_RESOURCE_URL: resource,
    ...env,
  });

  let stderr = "";
  await new Promise<void>((found, failed) => {
    child.stderr!.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (/\[MCP\] OAuth: accepting tokens/.test(stderr)) found();
    });
    child.once("exit", (code) =>
      failed(
        new Error(`server exited with ${code} before listening:\n${stderr}`),
      ),
    );
  });

  return {
    url: resource,
    resource,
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
  const child = spawnMcpInEmptyDirectory({ MCP_HTTP_PORT: "0", ...env });
  let stderr = "";
  child.stderr!.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const code = await new Promise<number | null>((done) =>
    child.once("exit", done),
  );
  return { code, stderr };
}

function listTools(url: string, token: string): ReturnType<typeof fetch> {
  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
  });
}

const openClients: Client[] = [];
const started: { stop?: () => Promise<void>; close?: () => Promise<void> }[] =
  [];

async function callHealthCheck(url: string, token: string) {
  const client = new Client({ name: "exchange-test-client", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  openClients.push(client);
  return client.callTool({ name: "health_check", arguments: {} });
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(openClients.splice(0).map((client) => client.close()));
  for (const item of started.splice(0).reverse()) {
    await (item.stop ?? item.close)!();
  }
});

describe("HTTP transport in oauth mode with per-user InfluxDB access", () => {
  async function start(env: Record<string, string> = {}) {
    const issuer = await startExchangeIssuer();
    started.push(issuer);
    const influx = await startInfluxStub();
    started.push(influx);
    const mcp = await startPerUserMcpServer({
      MCP_OAUTH_ISSUER: issuer.issuer,
      INFLUX_DB_INSTANCE_URL: influx.url,
      ...env,
    });
    started.push(mcp);
    return { issuer, influx, mcp };
  }

  it("reaches InfluxDB with the exchanged token, never the caller's or the server's", async () => {
    const { issuer, influx, mcp } = await start();
    const callerToken = await issuer.token(mcp.resource);

    const result = await callHealthCheck(mcp.url, callerToken);

    expect(result.isError).not.toBe(true);
    expect(issuer.issued).toHaveLength(1);
    const [exchanged] = issuer.issued;
    expect(influx.authorizationHeaders.length).toBeGreaterThan(0);
    expect(new Set(influx.authorizationHeaders)).toEqual(
      new Set([`Bearer ${exchanged}`]),
    );
    expect(decodeJwt(exchanged)).toMatchObject({
      aud: INFLUXDB_AUDIENCE,
      sub: "auth0|test-user",
    });

    const log = mcp.stderr();
    expect(log).toContain(
      "ignores the InfluxDB token in the environment; each signed-in person reaches InfluxDB with a token issued for them",
    );
    expect(log).toContain(
      `InfluxDB is reached as each signed-in person, with a token exchanged for ${INFLUXDB_AUDIENCE}`,
    );
    for (const secret of [callerToken, exchanged, CLIENT_SECRET, ENV_TOKEN]) {
      expect(log).not.toContain(secret);
    }
  });

  it("sends the identity provider an RFC 8693 request, once per caller token", async () => {
    const { issuer, mcp } = await start();
    const callerToken = await issuer.token(mcp.resource);

    await callHealthCheck(mcp.url, callerToken);
    await callHealthCheck(mcp.url, callerToken);

    expect(issuer.exchanges).toHaveLength(1);
    expect(Object.fromEntries(issuer.exchanges[0])).toEqual({
      grant_type: TOKEN_EXCHANGE_GRANT,
      subject_token: callerToken,
      subject_token_type: ACCESS_TOKEN_TYPE,
      requested_token_type: ACCESS_TOKEN_TYPE,
      audience: INFLUXDB_AUDIENCE,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    });
  });

  it("asks for the scopes in MCP_OAUTH_INFLUXDB_SCOPES", async () => {
    const { issuer, mcp } = await start({
      MCP_OAUTH_INFLUXDB_SCOPES: "read:data, write:data",
    });

    await listTools(mcp.url, await issuer.token(mcp.resource));

    expect(issuer.exchanges[0].get("scope")).toBe("read:data write:data");
  });

  it("gives each person their own InfluxDB token", async () => {
    const { issuer, influx, mcp } = await start();
    const alice = await issuer.token(mcp.resource, { sub: "auth0|alice" });
    const bob = await issuer.token(mcp.resource, { sub: "auth0|bob" });

    await Promise.all([
      callHealthCheck(mcp.url, alice),
      callHealthCheck(mcp.url, bob),
    ]);

    const subjects = new Set(
      influx.authorizationHeaders.map(
        (header) => decodeJwt(header.replace(/^Bearer /, "")).sub,
      ),
    );
    expect(subjects).toEqual(new Set(["auth0|alice", "auth0|bob"]));
    expect(issuer.exchanges).toHaveLength(2);
  });

  it.each([
    [
      "401 with the sign-in challenge when the provider no longer accepts the caller's token",
      { status: 403, body: { error: "invalid_grant" } },
      401,
      "The caller is asked to sign in again",
    ],
    [
      "403 when the provider does not allow the exchange",
      {
        status: 403,
        body: { error: "access_denied", error_description: "no grant" },
      },
      403,
      "refused to exchange a caller's token",
    ],
    [
      "403 when the provider does not know the InfluxDB audience",
      { status: 400, body: { error: "invalid_target" } },
      403,
      "MCP_OAUTH_INFLUXDB_AUDIENCE is that API's identifier",
    ],
    [
      "503 when the provider rejects the server's own client",
      { status: 401, body: { error: "invalid_client" } },
      503,
      "Check MCP_OAUTH_CLIENT_ID and MCP_OAUTH_CLIENT_SECRET",
    ],
    [
      "503 when the provider fails",
      { status: 500, body: "upstream exploded" },
      503,
      "answered HTTP 500 to a token exchange",
    ],
    [
      "503 when the provider is rate limiting",
      { status: 429, body: { error: "too_many_requests" } },
      503,
      "answered too_many_requests to a token exchange",
    ],
    [
      "503 when the provider answers without a token",
      { status: 200, body: { token_type: "Bearer" } },
      503,
      "without an access_token whose token_type is Bearer",
    ],
  ])("answers %s", async (_name, reply, status, operatorHint) => {
    const { issuer, influx, mcp } = await start();
    issuer.replyWith(() => reply);
    const callerToken = await issuer.token(mcp.resource);

    const response = await listTools(mcp.url, callerToken);

    expect(response.status).toBe(status);
    if (status === 401) {
      expect(response.headers.get("www-authenticate")).toContain(
        'error="invalid_token"',
      );
      expect(response.headers.get("www-authenticate")).toContain(
        "resource_metadata=",
      );
    }
    if (status === 503) {
      expect(response.headers.get("retry-after")).toBe("10");
    }
    if (operatorHint) {
      expect(mcp.stderr()).toContain(operatorHint);
    }
    expect(influx.authorizationHeaders).toEqual([]);
    expect(mcp.stderr()).not.toContain(callerToken);
    expect(mcp.stderr()).not.toContain(CLIENT_SECRET);
  });

  it("answers 503 when the token endpoint can't be reached, and uses no other token", async () => {
    const { issuer, influx, mcp } = await start();
    const callerToken = await issuer.token(mcp.resource);
    issuer.replyWith(() => ({ status: 200, body: {}, delayMs: 7_000 }));

    const response = await listTools(mcp.url, callerToken);

    expect(response.status).toBe(503);
    expect(influx.authorizationHeaders).toEqual([]);
    expect(mcp.stderr()).toContain(
      "could not reach the identity provider's token endpoint",
    );
  }, 15_000);

  it("still refuses a caller whose own token is not valid, without asking the provider", async () => {
    const { issuer, influx, mcp } = await start();

    const response = await listTools(
      mcp.url,
      await issuer.token("https://another-server.example.com/mcp"),
    );

    expect(response.status).toBe(401);
    expect(issuer.exchanges).toEqual([]);
    expect(influx.authorizationHeaders).toEqual([]);
  });
});

describe("per-user InfluxDB access: startup", () => {
  const startable = (env: Record<string, string>) => ({
    MCP_OAUTH_ISSUER: "https://issuer.example.com/",
    MCP_OAUTH_RESOURCE_URL: "https://mcp.example.com/mcp",
    INFLUX_DB_INSTANCE_URL: "http://127.0.0.1:9/",
    ...env,
  });

  it.each([
    [
      "a product other than Enterprise",
      { INFLUX_DB_PRODUCT_TYPE: "core" },
      'MCP_OAUTH_INFLUXDB_AUDIENCE needs INFLUX_DB_PRODUCT_TYPE=enterprise (got "core")',
    ],
    [
      "no client ID",
      { MCP_OAUTH_CLIENT_ID: "" },
      "MCP_OAUTH_CLIENT_ID is required when MCP_OAUTH_INFLUXDB_AUDIENCE is set",
    ],
    [
      "no client secret",
      { MCP_OAUTH_CLIENT_SECRET: "" },
      "MCP_OAUTH_CLIENT_SECRET is required when MCP_OAUTH_INFLUXDB_AUDIENCE is set",
    ],
    [
      "client settings but no InfluxDB audience",
      { MCP_OAUTH_INFLUXDB_AUDIENCE: "" },
      "MCP_OAUTH_CLIENT_ID, MCP_OAUTH_CLIENT_SECRET set without MCP_OAUTH_INFLUXDB_AUDIENCE",
    ],
    [
      "an http:// InfluxDB URL on another machine",
      { INFLUX_DB_INSTANCE_URL: "http://influxdb.internal:8181/" },
      "INFLUX_DB_INSTANCE_URL (http://influxdb.internal:8181) is not https://",
    ],
  ])("refuses to start with %s", async (_name, env, message) => {
    const { code, stderr } = await runUntilExit(startable(env));

    expect(code).toBe(1);
    expect(stderr).toContain(message);
    expect(stderr).not.toContain("listening on");
    expect(stderr).not.toContain(CLIENT_SECRET);
  });

  it("refuses to start when the identity provider publishes no token endpoint", async () => {
    const issuer = await startExchangeIssuer({ tokenEndpoint: null });
    started.push(issuer);

    const { code, stderr } = await runUntilExit(
      startable({ MCP_OAUTH_ISSUER: issuer.issuer }),
    );

    expect(code).toBe(1);
    expect(stderr).toContain("has no usable https:// token_endpoint");
  });

  it("starts with an http:// InfluxDB URL on another machine once the operator confirms it", async () => {
    const issuer = await startExchangeIssuer();
    started.push(issuer);
    const mcp = await startPerUserMcpServer({
      MCP_OAUTH_ISSUER: issuer.issuer,
      INFLUX_DB_INSTANCE_URL: "http://influxdb.internal:8181/",
      MCP_HTTP_ALLOW_PLAINTEXT_INFLUXDB: "true",
    });
    started.push(mcp);

    await vi.waitFor(() =>
      expect(mcp.stderr()).toContain(
        "WARNING: Sending callers' InfluxDB tokens to http://influxdb.internal:8181 unencrypted",
      ),
    );
  });

  it("starts while the identity provider is down, answers 503, and recovers", async () => {
    const issuer = await startExchangeIssuer();
    started.push(issuer);
    const influx = await startInfluxStub();
    started.push(influx);
    issuer.setAvailable(false);
    const mcp = await startPerUserMcpServer({
      MCP_OAUTH_ISSUER: issuer.issuer,
      INFLUX_DB_INSTANCE_URL: influx.url,
    });
    started.push(mcp);
    const callerToken = await issuer.token(mcp.resource);

    expect((await listTools(mcp.url, callerToken)).status).toBe(503);

    issuer.setAvailable(true);
    await vi.waitFor(
      async () =>
        expect((await listTools(mcp.url, callerToken)).status).toBe(200),
      { timeout: 15_000, interval: 1_000 },
    );
    expect(influx.authorizationHeaders).toEqual([]);
  }, 25_000);
});

describe("token exchange settings", () => {
  it("is off when none of its settings are present", () => {
    expect(loadTokenExchangeSettings({})).toBeUndefined();
  });

  it("reads the audience, the client, and the scopes", () => {
    expect(
      loadTokenExchangeSettings({
        MCP_OAUTH_INFLUXDB_AUDIENCE: ` ${INFLUXDB_AUDIENCE} `,
        MCP_OAUTH_CLIENT_ID: CLIENT_ID,
        MCP_OAUTH_CLIENT_SECRET: `${CLIENT_SECRET}\n`,
        MCP_OAUTH_INFLUXDB_SCOPES: "a, b c",
      }),
    ).toEqual({
      influxdbAudience: INFLUXDB_AUDIENCE,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      scopes: ["a", "b", "c"],
    });
  });

  it("reports both missing client settings at once", () => {
    expect(() =>
      loadTokenExchangeSettings({
        MCP_OAUTH_INFLUXDB_AUDIENCE: INFLUXDB_AUDIENCE,
      }),
    ).toThrow(
      /MCP_OAUTH_CLIENT_ID is required[\s\S]*MCP_OAUTH_CLIENT_SECRET is required/,
    );
  });

  it("refuses a client secret without an audience, rather than fall back to the shared token", () => {
    expect(() =>
      loadTokenExchangeSettings({ MCP_OAUTH_CLIENT_SECRET: CLIENT_SECRET }),
    ).toThrow(
      /MCP_OAUTH_CLIENT_SECRET set without MCP_OAUTH_INFLUXDB_AUDIENCE/,
    );
  });
});

describe("token exchanger", () => {
  async function setUp(clientSecret = CLIENT_SECRET) {
    const issuer = await startExchangeIssuer();
    started.push(issuer);
    const oauth: OAuthSettings = {
      issuer: issuer.issuer,
      audience: "http://127.0.0.1:1/mcp",
      resource: new URL("http://127.0.0.1:1/mcp"),
      requiredScopes: [],
    };
    const exchanger = createTokenExchanger(oauth, {
      influxdbAudience: INFLUXDB_AUDIENCE,
      clientId: CLIENT_ID,
      clientSecret,
      scopes: [],
    });
    const hints = vi.spyOn(console, "error").mockImplementation(() => {});
    return { issuer, exchanger, hints };
  }

  const inSeconds = (seconds: number) =>
    Math.floor(Date.now() / 1000) + seconds;

  function caller(token: string, expiresAt = inSeconds(3600)): AuthInfo {
    return { token, clientId: SIGN_IN_CLIENT_ID, scopes: [], expiresAt };
  }

  function issueOpaque(expiresIn?: number) {
    let count = 0;
    return () => ({
      status: 200,
      body: {
        access_token: `opaque-influxdb-token-${++count}`,
        token_type: "Bearer",
        ...(expiresIn === undefined ? {} : { expires_in: expiresIn }),
      },
    });
  }

  async function tokenOf(
    result: { token: string } | { refusal: Response },
  ): Promise<string> {
    if ("refusal" in result) {
      throw new Error(`refused with ${result.refusal.status}`);
    }
    return result.token;
  }

  it("reuses an exchanged token until a minute before it expires", async () => {
    const { issuer, exchanger } = await setUp();
    issuer.replyWith(issueOpaque(600));
    const now = Date.now();

    const first = await tokenOf(await exchanger.exchange(caller("caller-a")));
    vi.spyOn(Date, "now").mockReturnValue(now + 530_000);
    const second = await tokenOf(await exchanger.exchange(caller("caller-a")));
    vi.spyOn(Date, "now").mockReturnValue(now + 545_000);
    const third = await tokenOf(await exchanger.exchange(caller("caller-a")));

    expect(second).toBe(first);
    expect(third).not.toBe(first);
    expect(issuer.exchanges).toHaveLength(2);
  });

  it("stops reusing it when the caller's own token is about to expire", async () => {
    const { issuer, exchanger } = await setUp();
    issuer.replyWith(issueOpaque(3600));
    const now = Date.now();
    const signedIn = caller("caller-a", Math.floor(now / 1000) + 300);

    await exchanger.exchange(signedIn);
    vi.spyOn(Date, "now").mockReturnValue(now + 200_000);
    await exchanger.exchange(signedIn);
    vi.spyOn(Date, "now").mockReturnValue(now + 245_000);
    await exchanger.exchange(signedIn);

    expect(issuer.exchanges).toHaveLength(2);
  });

  it("reads the expiry from the token when the provider gives no expires_in", async () => {
    const { issuer, exchanger } = await setUp();
    const exchanged = await issuer.token(INFLUXDB_AUDIENCE, {}, 600);
    issuer.replyWith(() => ({
      status: 200,
      body: { access_token: exchanged, token_type: "Bearer" },
    }));

    await exchanger.exchange(caller("caller-a"));
    await exchanger.exchange(caller("caller-a"));

    expect(issuer.exchanges).toHaveLength(1);
  });

  it("does not keep a token whose expiry it can't tell", async () => {
    const { issuer, exchanger } = await setUp();
    issuer.replyWith(issueOpaque());

    await exchanger.exchange(caller("caller-a"));
    await exchanger.exchange(caller("caller-a"));

    expect(issuer.exchanges).toHaveLength(2);
  });

  it("makes one exchange for requests that arrive together", async () => {
    const { issuer, exchanger } = await setUp();
    issuer.replyWith(() => ({ ...issueOpaque(600)(), delayMs: 100 }));

    const results = await Promise.all(
      [1, 2, 3].map(() => exchanger.exchange(caller("caller-a"))),
    );

    expect(issuer.exchanges).toHaveLength(1);
    expect(new Set(await Promise.all(results.map(tokenOf))).size).toBe(1);
  });

  it("gives each waiting request its own refusal when a shared exchange fails", async () => {
    const { issuer, exchanger } = await setUp();
    issuer.replyWith(() => ({
      status: 403,
      body: { error: "access_denied" },
      delayMs: 100,
    }));

    const results = await Promise.all(
      [1, 2].map(() => exchanger.exchange(caller("caller-a"))),
    );

    expect(issuer.exchanges).toHaveLength(1);
    for (const result of results) {
      expect("refusal" in result && result.refusal.status).toBe(403);
      expect("refusal" in result && (await result.refusal.json())).toEqual({
        error: "access_denied",
        error_description:
          "The identity provider does not allow this server to reach InfluxDB on your behalf",
      });
    }
  });

  it("does not remember a failure", async () => {
    const { issuer, exchanger } = await setUp();
    issuer.replyWith(() => ({ status: 500, body: {} }));
    expect("refusal" in (await exchanger.exchange(caller("caller-a")))).toBe(
      true,
    );

    issuer.replyWith(issueOpaque(600));

    expect(await tokenOf(await exchanger.exchange(caller("caller-a")))).toBe(
      "opaque-influxdb-token-1",
    );
  });

  it("keeps at most 1000 tokens, dropping the oldest", async () => {
    const { issuer, exchanger } = await setUp();
    issuer.replyWith(issueOpaque(600));

    for (let start = 0; start < 1001; start += 50) {
      await Promise.all(
        Array.from({ length: Math.min(50, 1001 - start) }, (_, offset) =>
          exchanger.exchange(caller(`caller-${start + offset}`)),
        ),
      );
    }
    expect(issuer.exchanges).toHaveLength(1001);

    await exchanger.exchange(caller("caller-1000"));
    expect(issuer.exchanges).toHaveLength(1001);
    await exchanger.exchange(caller("caller-0"));
    expect(issuer.exchanges).toHaveLength(1002);
  }, 30_000);

  it.each([
    ["names a token type other than Bearer", { token_type: "N_A" }],
    ["names no token type", {}],
  ])("refuses an answer that %s", async (_name, tokenType) => {
    const { issuer, exchanger, hints } = await setUp();
    issuer.replyWith(() => ({
      status: 200,
      body: { access_token: "something", expires_in: 600, ...tokenType },
    }));

    const result = await exchanger.exchange(caller("caller-a"));

    expect("refusal" in result && result.refusal.status).toBe(503);
    expect(hints.mock.calls.flat().join("\n")).toContain(
      "without an access_token whose token_type is Bearer",
    );
  });

  it("logs none of the provider's own text when its error echoes the request", async () => {
    const secret = "s3cr+et/=";
    const { issuer, exchanger, hints } = await setUp(secret);
    issuer.replyWith((form) => ({
      status: 400,
      body: {
        error: `bad_request&${form.toString()}`,
        error_description: `could not parse ${form.toString()}`,
      },
    }));

    const result = await exchanger.exchange(caller("caller token/value+1"));

    expect("refusal" in result && result.refusal.status).toBe(503);
    const logged = hints.mock.calls.flat().join("\n");
    expect(logged).toContain("token exchange request: HTTP 400");
    for (const leaked of [
      secret,
      encodeURIComponent(secret),
      "caller token/value+1",
      "caller+token",
      "could not parse",
      "bad_request",
    ]) {
      expect(logged).not.toContain(leaked);
    }
  });

  it("keeps the caller's token and the client secret out of the operator log", async () => {
    const { issuer, exchanger, hints } = await setUp();
    issuer.replyWith((form) => ({
      status: 400,
      body: {
        error: "invalid_request",
        error_description: `bad request for ${form.get("subject_token")} with ${form.get("client_secret")}`,
      },
    }));

    await exchanger.exchange(caller("caller-token-value"));

    const logged = hints.mock.calls.flat().join("\n");
    expect(logged).toContain("invalid_request");
    expect(logged).not.toContain("caller-token-value");
    expect(logged).not.toContain(CLIENT_SECRET);
  });
});

interface RecordedCase {
  principal: string;
  sub: string | null;
  token: string;
  request: { method: string; path: string; body?: string };
  response: { status: number; content_type: string | null; body: unknown };
}

const ROLE_FIXTURE: { cases: RecordedCase[] } = JSON.parse(
  readFileSync(
    resolve(import.meta.dirname, "fixtures/oauth-roles-3.12.3.json"),
    "utf8",
  ),
);

/** The database a recorded or live request names, from its query or body. */
function requestedDatabase(path: string, body?: string): string | undefined {
  const query = new URL(path, "http://influxdb").searchParams.get("db");
  if (query) return query;
  try {
    return JSON.parse(body ?? "").db;
  } catch {
    return undefined;
  }
}

/**
 * Answers as InfluxDB 3 Enterprise 3.12.3 answered each OAuth user in
 * tests/fixtures/oauth-roles-3.12.3.json, picked by the exchanged token's
 * sub, the route, and the database.
 */
async function startRecordedEnterprise(): Promise<RecordingInfluxDB> {
  const authorizationHeaders: string[] = [];
  const valid = ROLE_FIXTURE.cases.filter((c) => c.token === "valid");
  const server = createServer((req, res) => {
    const authorization = req.headers.authorization ?? "";
    authorizationHeaders.push(authorization);
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    req.on("end", () => {
      const sub = decodeJwt(authorization.replace(/^Bearer /, "")).sub;
      const principal =
        valid.find((c) => c.sub === sub)?.principal ?? "unknown";
      const path = new URL(req.url || "/", "http://influxdb").pathname;
      const db = requestedDatabase(req.url || "/", raw);
      const match = valid.find(
        (c) =>
          c.principal === principal &&
          c.request.method === req.method &&
          new URL(c.request.path, "http://influxdb").pathname === path &&
          requestedDatabase(c.request.path, c.request.body) === db,
      );
      if (!match) {
        res.writeHead(599, { "content-type": "text/plain" });
        res.end(`no recorded answer for ${principal} ${req.method} ${path}`);
        return;
      }
      const { status, content_type, body } = match.response;
      res.writeHead(status, {
        ...(content_type && { "content-type": content_type }),
        "x-influxdb-version": "3.12.3",
        "x-influxdb-build": "Enterprise",
      });
      res.end(typeof body === "string" ? body : JSON.stringify(body));
    });
  });
  const port = await listen(server);
  return {
    url: `http://127.0.0.1:${port}/`,
    authorizationHeaders,
    close: () => close(server),
  };
}

describe("per-user InfluxDB access: answers recorded from Enterprise 3.12.3", () => {
  async function callAs(sub: string, name: string, args: object) {
    const issuer = await startExchangeIssuer();
    started.push(issuer);
    const influx = await startRecordedEnterprise();
    started.push(influx);
    const mcp = await startPerUserMcpServer({
      MCP_OAUTH_ISSUER: issuer.issuer,
      INFLUX_DB_INSTANCE_URL: influx.url,
      INFLUX_MCP_TOOL_PROFILE: "readwrite",
    });
    started.push(mcp);
    const client = new Client({ name: "roles-test-client", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(mcp.url), {
        requestInit: {
          headers: {
            Authorization: `Bearer ${await issuer.token(mcp.resource, { sub })}`,
          },
        },
      }),
    );
    openClients.push(client);
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as { type: string; text: string }[];
    const text = content.filter((item) => item.type === "text").at(-1)!.text;
    // A successful write answers in plain text, not a JSON envelope.
    return result.isError ? JSON.parse(text) : { ok: true, text };
  }
  const readA = { db: "mcp_roles_a", q: "SELECT host, cpu, time FROM metrics" };

  it("returns the rows a role allows", async () => {
    const body = await callAs("e2e|reader", "query_sql", readA);

    expect(body.ok).toBe(true);
    expect(body.text).toMatch(/"cpu":\s*22/);
  });

  it("explains a denial by the person's own roles", async () => {
    const body = await callAs("e2e|reader", "query_sql", {
      ...readA,
      db: "mcp_roles_b",
    });

    expect(body.ok).toBe(false);
    expect(body.error).toMatchObject({
      code: "not_found_or_denied",
      status: 403,
      recovery: "none",
    });
    expect(body.error.fix).toContain("your own InfluxDB user's roles");
  });

  it("lists no databases for a user with no roles", async () => {
    const body = await callAs("e2e|no-roles", "list_databases", {});

    expect(body.ok).toBe(true);
    expect(body.text).not.toContain("mcp_roles_a");
  });

  it("tells a person InfluxDB doesn't know that signing in again won't help", async () => {
    const body = await callAs("e2e|unknown", "query_sql", readA);

    expect(body.ok).toBe(false);
    expect(body.error).toMatchObject({
      code: "influxdb_identity_rejected",
      access_outcome: "influxdb_identity_rejected",
      recovery: "none",
      retryable: false,
      status: 401,
    });
    expect(body.error.fix).toContain("--oauth-id");
  });

  it("explains a refused write by the person's own roles", async () => {
    const write = {
      database: "mcp_roles_a",
      data: "metrics,host=a cpu=11.5 1796400000",
      precision: "second",
    };

    const refused = await callAs("e2e|reader", "write_line_protocol", write);
    const written = await callAs("e2e|writer", "write_line_protocol", write);

    expect(refused.ok).toBe(false);
    expect(refused.error.code).toBe("not_found_or_denied");
    expect(refused.error.fix).toContain("don't allow writing");
    expect(written.ok).toBe(true);
  });
});
