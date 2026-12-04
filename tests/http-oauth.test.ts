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
import { createHash, randomUUID } from "node:crypto";
import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { exportJWK, generateKeyPair, SignJWT, UnsecuredJWT } from "jose";
import {
  Client,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from "@modelcontextprotocol/client";
import type { OAuthClientProvider } from "@modelcontextprotocol/client";
import { findPlaintextExposure } from "../src/http-server.js";
import {
  issuerMetadataUrls,
  loadOAuthSettings,
  OAUTH_AUTH_MODE,
} from "../src/http-oauth.js";

const SERVER_PATH = resolve(import.meta.dirname, "../build/index.js");
const ENV_TOKEN = "server-env-influxdb-token";
const SUBJECT = "auth0|test-user";
const CLIENT_ID = "preregistered-test-client";

type SigningKey = Awaited<ReturnType<typeof generateKeyPair>>["privateKey"];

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

interface RecordingInfluxDB {
  url: string;
  authorizationHeaders: string[];
  close: () => Promise<void>;
}

/** Answers every request with a healthy reply and records its credential. */
async function startRecordingInfluxDB(): Promise<RecordingInfluxDB> {
  const authorizationHeaders: string[] = [];
  const server = createServer((req, res) => {
    authorizationHeaders.push(req.headers.authorization ?? "");
    req.resume();
    res.writeHead(200, {
      "content-type": "application/json",
      "x-influxdb-version": "3.12.2",
      "x-influxdb-build": "Core",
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

interface TokenOptions {
  /** Sign with this key instead of the issuer's. */
  key?: SigningKey;
  kid?: string;
  /** Seconds from now; null leaves the claim out. */
  expiresIn?: number | null;
}

interface TestIssuer {
  issuer: string;
  /** Paths requested, in order. */
  requests: string[];
  /** While false, every request is answered with HTTP 500. */
  setAvailable: (available: boolean) => void;
  /** An access token for `resource`, with `claims` laid over the defaults. */
  token: (
    resource: string,
    claims?: Record<string, unknown>,
    options?: TokenOptions,
  ) => Promise<string>;
  /** The `resource` parameter of each authorization and token request. */
  resourceParameters: (string | null)[];
  close: () => Promise<void>;
}

/**
 * A local identity provider: metadata, signing keys, and enough of the
 * authorization code flow (with PKCE) for an MCP client to sign in. Like
 * Auth0 with its Resource Parameter Compatibility Profile, it issues the
 * token for the `resource` the client asked for.
 */
async function startTestIssuer(
  options: {
    /** Issuer path, as Keycloak realms have. */
    path?: string;
    /** Where the metadata document is served. Defaults to the first place clients look. */
    metadataPath?: string;
    /** What the metadata calls the issuer, when it should differ. */
    advertisedIssuer?: (issuer: string) => string;
    /** A path answered with `{}`, as a gateway in front of the provider might. */
    emptyDocumentAt?: string;
  } = {},
): Promise<TestIssuer> {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const kid = "test-key-1";
  const jwks = {
    keys: [{ ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" }],
  };

  let issuer = "";
  let available = true;
  const requests: string[] = [];
  const resourceParameters: (string | null)[] = [];
  const codes = new Map<
    string,
    { challenge: string; resource: string; scope: string }
  >();
  const issuerPath = options.path ?? "";
  const metadataPath =
    options.metadataPath ??
    `/.well-known/oauth-authorization-server${issuerPath}`;

  async function token(
    resource: string,
    claims: Record<string, unknown> = {},
    tokenOptions: TokenOptions = {},
  ): Promise<string> {
    const jwt = new SignJWT({
      iss: issuer,
      aud: resource,
      sub: SUBJECT,
      azp: CLIENT_ID,
      ...claims,
    })
      .setProtectedHeader({ alg: "RS256", kid: tokenOptions.kid ?? kid })
      .setIssuedAt();
    if (tokenOptions.expiresIn !== null) {
      jwt.setExpirationTime(
        Math.floor(Date.now() / 1000) + (tokenOptions.expiresIn ?? 300),
      );
    }
    return jwt.sign(tokenOptions.key ?? privateKey);
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", issuer);
    requests.push(url.pathname);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (!available) {
      return json(500, { error: "unavailable" });
    }

    if (url.pathname === options.emptyDocumentAt) {
      return json(200, {});
    }
    if (url.pathname === metadataPath) {
      return json(200, {
        issuer: options.advertisedIssuer?.(issuer) ?? issuer,
        jwks_uri: `${issuer}/jwks`,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        authorization_response_iss_parameter_supported: true,
      });
    }
    if (url.pathname === `${issuerPath}/jwks`) {
      return json(200, jwks);
    }
    if (url.pathname === `${issuerPath}/authorize`) {
      const query = url.searchParams;
      resourceParameters.push(query.get("resource"));
      const code = randomUUID();
      codes.set(code, {
        challenge: query.get("code_challenge") ?? "",
        resource: query.get("resource") ?? "",
        scope: query.get("scope") ?? "",
      });
      const redirect = new URL(query.get("redirect_uri")!);
      redirect.searchParams.set("code", code);
      redirect.searchParams.set("state", query.get("state") ?? "");
      redirect.searchParams.set("iss", issuer);
      res.writeHead(302, { location: redirect.href });
      return res.end();
    }
    if (url.pathname === `${issuerPath}/token` && req.method === "POST") {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
      req.on("end", () => {
        const form = new URLSearchParams(body);
        resourceParameters.push(form.get("resource"));
        const grant = codes.get(form.get("code") ?? "");
        const challenge = createHash("sha256")
          .update(form.get("code_verifier") ?? "")
          .digest("base64url");
        if (!grant || grant.challenge !== challenge) {
          return json(400, { error: "invalid_grant" });
        }
        void token(grant.resource, { scope: grant.scope }).then((accessToken) =>
          json(200, {
            access_token: accessToken,
            token_type: "Bearer",
            expires_in: 300,
          }),
        );
      });
      return;
    }
    json(404, { error: "not_found" });
  });

  const port = await listen(server);
  issuer = `http://127.0.0.1:${port}${issuerPath}`;

  return {
    issuer,
    requests,
    setAvailable: (value) => {
      available = value;
    },
    token,
    resourceParameters,
    close: () => close(server),
  };
}

function serverEnv(env: Record<string, string>): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "",
    MCP_TRANSPORT: "http",
    MCP_HTTP_AUTH_MODE: OAUTH_AUTH_MODE,
    MCP_LOG_TOOL_CALLS: "false",
    INFLUX_DB_PRODUCT_TYPE: "core",
    INFLUX_DB_TOKEN: ENV_TOKEN,
    ...env,
  };
}

interface OAuthMcpServer {
  url: string;
  /** The server's own URL, as configured in MCP_OAUTH_RESOURCE_URL. */
  resource: string;
  origin: string;
  stderr: () => string;
  stop: () => Promise<void>;
}

async function startOAuthMcpServer(
  env: Record<string, string>,
): Promise<OAuthMcpServer> {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const resource = `${origin}/mcp`;
  const child: ChildProcess = spawn("node", [SERVER_PATH], {
    // A scratch working directory keeps a developer's .env out of the test.
    cwd: tmpdir(),
    env: serverEnv({
      MCP_HTTP_PORT: String(port),
      MCP_OAUTH_RESOURCE_URL: resource,
      ...env,
    }),
    stdio: ["ignore", "ignore", "pipe"],
  });

  let stderr = "";
  await new Promise<void>((found, failed) => {
    child.stderr!.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      // The OAuth line follows the "listening" line in the same startup.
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
    origin,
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
    env: serverEnv({ MCP_HTTP_PORT: "0", ...env }),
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

const LIST_TOOLS = { jsonrpc: "2.0", id: 2, method: "tools/list" };

/** A tools/list request, with the given bearer token if any. */
function listTools(url: string, token?: string): ReturnType<typeof fetch> {
  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(LIST_TOOLS),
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

const openClients: Client[] = [];

async function connect(
  url: string,
  token: string,
  mode?: "auto" | { pin: string },
): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client(
    { name: "oauth-test-client", version: "1.0.0" },
    mode ? { versionNegotiation: { mode } } : {},
  );
  await client.connect(transport);
  openClients.push(client);
  return client;
}

afterEach(async () => {
  await Promise.all(openClients.splice(0).map((client) => client.close()));
});

describe("HTTP transport in oauth mode", () => {
  let issuer: TestIssuer;
  let influx: RecordingInfluxDB;
  let mcp: OAuthMcpServer;
  /** Every token sent to the server, to check none is logged or forwarded. */
  const sentTokens: string[] = [];

  async function token(
    claims?: Record<string, unknown>,
    options?: TokenOptions,
  ): Promise<string> {
    const value = await issuer.token(mcp.resource, claims, options);
    sentTokens.push(value);
    return value;
  }

  beforeAll(async () => {
    issuer = await startTestIssuer();
    influx = await startRecordingInfluxDB();
    mcp = await startOAuthMcpServer({
      MCP_OAUTH_ISSUER: issuer.issuer,
      INFLUX_DB_INSTANCE_URL: influx.url,
    });
  });

  afterAll(async () => {
    await mcp.stop();
    await influx.close();
    await issuer.close();
  });

  describe("protected resource metadata", () => {
    it.each([
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-protected-resource",
    ])("is served without a credential at %s", async (path) => {
      const response = await fetch(`${mcp.origin}${path}`);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        resource: mcp.resource,
        authorization_servers: [issuer.issuer],
        bearer_methods_supported: ["header"],
        resource_name: "InfluxDB 3 MCP Server",
      });
    });

    it("refuses methods other than GET", async () => {
      const response = await fetch(
        `${mcp.origin}/.well-known/oauth-protected-resource/mcp`,
        { method: "POST" },
      );

      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("GET");
    });
  });

  describe("a request without a valid token", () => {
    it("is challenged with the metadata address when it has no token", async () => {
      const response = await listTools(mcp.url);

      expect(response.status).toBe(401);
      const challenge = response.headers.get("www-authenticate")!;
      expect(challenge).toMatch(/^Bearer /);
      expect(challenge).toContain(
        `resource_metadata="${mcp.origin}/.well-known/oauth-protected-resource/mcp"`,
      );
      expect((await response.json()).error).toBe("invalid_token");
    });

    const otherKey = generateKeyPair("RS256");
    const refused: [string, () => Promise<string>, string][] = [
      [
        "an expired token",
        () => token({}, { expiresIn: -60 }),
        "Token has expired",
      ],
      [
        "a token with no expiry",
        () => token({}, { expiresIn: null }),
        'Token failed the "exp" check',
      ],
      [
        "a token that isn't valid for another two minutes",
        () => token({ nbf: Math.floor(Date.now() / 1000) + 120 }),
        'Token failed the "nbf" check',
      ],
      [
        "a token issued for another server",
        () => token({ aud: "https://another-api.example.com/" }),
        "Token was not issued for this server",
      ],
      [
        "an ID token, whose audience is the client",
        () => token({ aud: CLIENT_ID }),
        "Token was not issued for this server",
      ],
      [
        "a token with no audience",
        () => token({ aud: undefined }),
        "Token was not issued for this server",
      ],
      [
        "a token naming another issuer",
        () => token({ iss: "https://another-issuer.example.com/" }),
        "Token was issued by a different identity provider",
      ],
      [
        "a token signed by another key under the same key ID",
        async () => token({}, { key: (await otherKey).privateKey }),
        "Token signature could not be verified",
      ],
      [
        "a token signed by a key the issuer does not publish",
        async () =>
          token({}, { key: (await otherKey).privateKey, kid: "unknown" }),
        "Token signature could not be verified",
      ],
      [
        "a token signed with a shared secret",
        async () => {
          const value = await new SignJWT({
            iss: issuer.issuer,
            aud: mcp.resource,
            sub: SUBJECT,
          })
            .setProtectedHeader({ alg: "HS256" })
            .setExpirationTime("5m")
            .sign(Buffer.from("a-shared-secret-of-enough-bytes!"));
          sentTokens.push(value);
          return value;
        },
        "Token signing algorithm is not accepted",
      ],
      [
        "an unsigned token",
        async () => {
          const value = new UnsecuredJWT({
            iss: issuer.issuer,
            aud: mcp.resource,
            sub: SUBJECT,
          })
            .setExpirationTime("5m")
            .encode();
          sentTokens.push(value);
          return value;
        },
        "",
      ],
      [
        "a token that is not a JWT",
        async () => "apiv3_an-influxdb-token-or-other-opaque-value",
        "Token is not a signed JWT",
      ],
    ];

    it.each(refused)("refuses %s", async (_name, makeToken, description) => {
      const response = await listTools(mcp.url, await makeToken());

      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain(
        'error="invalid_token"',
      );
      const body = await response.json();
      expect(body.error).toBe("invalid_token");
      if (description) {
        expect(body.error_description).toBe(description);
      }
    });

    it("tells the operator how to fix the two identity provider mismatches", async () => {
      await listTools(mcp.url, "an-opaque-token");
      await listTools(
        mcp.url,
        await token({ aud: "https://another-api.example.com/" }),
      );

      expect(mcp.stderr()).toContain(
        "refused an access token that is not a signed JWT",
      );
      expect(mcp.stderr()).toContain(
        'refused a token issued for "https://another-api.example.com/"',
      );
      expect(mcp.stderr()).toContain(
        `accepts only tokens issued for ${mcp.resource}`,
      );
    });
  });

  describe("a request with a valid token", () => {
    it("is served, with the read-only tools by default", async () => {
      const response = await listTools(mcp.url, await token());

      expect(response.status).toBe(200);
      const names = (await rpcMessage(response)).result.tools.map(
        (tool: { name: string }) => tool.name,
      );
      expect(names).toContain("query_sql");
      expect(names).not.toContain("write_line_protocol");
      expect(names).not.toContain("create_database");
    });

    it.each([
      [
        "a list of audiences that includes this server",
        () => ({
          aud: [mcp.resource, `${issuer.issuer}/userinfo`],
        }),
      ],
      [
        "this server's URL with a trailing slash",
        () => ({
          aud: `${mcp.resource}/`,
        }),
      ],
      [
        "this server, when the provider's clock is a few seconds ahead",
        () => ({ nbf: Math.floor(Date.now() / 1000) + 5 }),
      ],
    ])("accepts a token issued for %s", async (_name, claims) => {
      const response = await listTools(mcp.url, await token(claims()));

      expect(response.status).toBe(200);
    });

    it.each([
      ["the earlier handshake", undefined, "2025-11-25"],
      ["the 2026-07-28 revision", { pin: "2026-07-28" }, "2026-07-28"],
    ] as const)(
      "reaches InfluxDB with the server's token, never the caller's, over %s",
      async (_name, mode, version) => {
        influx.authorizationHeaders.length = 0;
        const client = await connect(mcp.url, await token(), mode);

        expect(client.getNegotiatedProtocolVersion()).toBe(version);
        const result = await client.callTool({
          name: "health_check",
          arguments: {},
        });

        expect(result.isError).not.toBe(true);
        expect(influx.authorizationHeaders.length).toBeGreaterThan(0);
        expect(new Set(influx.authorizationHeaders)).toEqual(
          new Set([`Bearer ${ENV_TOKEN}`]),
        );
      },
    );
  });

  it("answers 400 to a request URL it can't parse, and keeps serving", async () => {
    const response = await fetch(`${mcp.origin}//`);

    expect(response.status).toBe(400);
    const metadata = await fetch(
      `${mcp.origin}/.well-known/oauth-protected-resource/mcp`,
    );
    expect(metadata.status).toBe(200);
  });

  it("never writes a caller's token to its log", () => {
    expect(sentTokens.length).toBeGreaterThan(10);
    for (const value of sentTokens) {
      expect(mcp.stderr()).not.toContain(value);
    }
    expect(mcp.stderr()).not.toContain(ENV_TOKEN);
  });
});

describe("HTTP transport in oauth mode: signing in with an MCP client", () => {
  class TestSignIn implements OAuthClientProvider {
    readonly redirectUrl = "http://127.0.0.1:9/callback";
    readonly clientMetadata = {
      client_name: "oauth-test-client",
      redirect_uris: [this.redirectUrl],
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
    authorizationUrl?: URL;
    private saved?: any;
    private verifier = "";

    clientInformation() {
      return { client_id: CLIENT_ID };
    }
    tokens() {
      return this.saved;
    }
    saveTokens(tokens: any) {
      this.saved = tokens;
    }
    redirectToAuthorization(url: URL) {
      this.authorizationUrl = url;
    }
    saveCodeVerifier(verifier: string) {
      this.verifier = verifier;
    }
    codeVerifier() {
      return this.verifier;
    }
  }

  it("lets the SDK client find the identity provider, sign in, and call a tool", async () => {
    const issuer = await startTestIssuer();
    const influx = await startRecordingInfluxDB();
    const mcp = await startOAuthMcpServer({
      MCP_OAUTH_ISSUER: issuer.issuer,
      INFLUX_DB_INSTANCE_URL: influx.url,
    });
    try {
      const signIn = new TestSignIn();
      const first = new StreamableHTTPClientTransport(new URL(mcp.url), {
        authProvider: signIn,
      });
      // No token yet: the server's challenge sends the client to the
      // identity provider, and the client asks to open the sign-in page.
      await expect(
        new Client({ name: "oauth-test-client", version: "1.0.0" }).connect(
          first,
        ),
      ).rejects.toBeInstanceOf(UnauthorizedError);
      expect(signIn.authorizationUrl?.origin).toBe(
        new URL(issuer.issuer).origin,
      );

      // Stand in for the browser: follow the sign-in page's redirect back.
      const page = await fetch(signIn.authorizationUrl!, {
        redirect: "manual",
      });
      const callback = new URL(page.headers.get("location")!);
      await first.finishAuth(callback.searchParams);

      const client = new Client({
        name: "oauth-test-client",
        version: "1.0.0",
      });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(mcp.url), {
          authProvider: signIn,
        }),
      );
      openClients.push(client);
      const result = await client.callTool({
        name: "health_check",
        arguments: {},
      });

      expect(result.isError).not.toBe(true);
      // The client asked the identity provider for a token for this server.
      expect(issuer.resourceParameters).toEqual([mcp.resource, mcp.resource]);
      expect(new Set(influx.authorizationHeaders)).toEqual(
        new Set([`Bearer ${ENV_TOKEN}`]),
      );
    } finally {
      await mcp.stop();
      await influx.close();
      await issuer.close();
    }
  });
});

describe("HTTP transport in oauth mode: settings", () => {
  const started: { stop?: () => Promise<void>; close?: () => Promise<void> }[] =
    [];

  afterEach(async () => {
    for (const item of started.splice(0).reverse()) {
      await (item.stop ?? item.close)!();
    }
  });

  async function start(
    env: Record<string, string> = {},
    issuerOptions: Parameters<typeof startTestIssuer>[0] = {},
  ) {
    const issuer = await startTestIssuer(issuerOptions);
    started.push(issuer);
    const mcp = await startOAuthMcpServer({
      MCP_OAUTH_ISSUER: issuer.issuer,
      INFLUX_DB_INSTANCE_URL: "http://127.0.0.1:9/",
      ...env,
    });
    started.push(mcp);
    return { issuer, mcp };
  }

  it("requires the scopes in MCP_OAUTH_REQUIRED_SCOPES", async () => {
    const { issuer, mcp } = await start({
      MCP_OAUTH_REQUIRED_SCOPES: "influxdb:read, influxdb:query",
    });

    const missing = await listTools(
      mcp.url,
      await issuer.token(mcp.resource, { scope: "openid influxdb:read" }),
    );
    expect(missing.status).toBe(403);
    const challenge = missing.headers.get("www-authenticate")!;
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain('scope="influxdb:read influxdb:query"');
    expect(challenge).toContain("resource_metadata=");

    const asString = await listTools(
      mcp.url,
      await issuer.token(mcp.resource, {
        scope: "openid influxdb:read influxdb:query",
      }),
    );
    expect(asString.status).toBe(200);

    const asList = await listTools(
      mcp.url,
      await issuer.token(mcp.resource, {
        scp: ["influxdb:query", "influxdb:read"],
      }),
    );
    expect(asList.status).toBe(200);

    const unauthenticated = await listTools(mcp.url);
    expect(unauthenticated.headers.get("www-authenticate")).toContain(
      'scope="influxdb:read influxdb:query"',
    );
    const metadata = await fetch(
      `${mcp.origin}/.well-known/oauth-protected-resource/mcp`,
    );
    expect((await metadata.json()).scopes_supported).toEqual([
      "influxdb:read",
      "influxdb:query",
    ]);
  });

  it("offers more tools only when INFLUX_MCP_TOOL_PROFILE is set", async () => {
    const { issuer, mcp } = await start({
      INFLUX_MCP_TOOL_PROFILE: "readwrite",
    });

    const response = await listTools(mcp.url, await issuer.token(mcp.resource));
    const names = (await rpcMessage(response)).result.tools.map(
      (tool: { name: string }) => tool.name,
    );

    expect(names).toContain("write_line_protocol");
  });

  const telemetryLines = (stderr: string) =>
    stderr
      .split("\n")
      .filter((entry) => entry.startsWith('{"tool_name"'))
      .map((entry) => JSON.parse(entry));

  it.each([
    ["the earlier handshake", undefined],
    ["the 2026-07-28 revision", { pin: "2026-07-28" }],
  ] as const)(
    "records who made each tool call, and not their token, over %s",
    async (_name, mode) => {
      const { issuer, mcp } = await start({
        MCP_LOG_TOOL_CALLS: "true",
        MCP_LOG_BACKEND: "stderr",
      });
      const token = await issuer.token(mcp.resource);
      const client = await connect(mcp.url, token, mode);

      await client.callTool({ name: "get_help", arguments: {} });

      await vi.waitFor(() =>
        expect(telemetryLines(mcp.stderr())).toHaveLength(1),
      );
      expect(telemetryLines(mcp.stderr())[0]).toMatchObject({
        tool_name: "get_help",
        caller_sub: SUBJECT,
        caller_client_id: CLIENT_ID,
      });
      expect(mcp.stderr()).not.toContain(token);
      expect(mcp.stderr()).not.toContain(ENV_TOKEN);
    },
  );

  it("attributes concurrent calls to the caller who made each", async () => {
    const { issuer, mcp } = await start({
      MCP_LOG_TOOL_CALLS: "true",
      MCP_LOG_BACKEND: "stderr",
    });
    const callers = [
      { sub: "auth0|first", azp: "client-one", tool: "get_help" },
      {
        sub: "auth0|second",
        cid: "client-two",
        azp: undefined,
        tool: "health_check",
      },
    ];
    const clients = await Promise.all(
      callers.map(async ({ tool: _tool, ...claims }) =>
        connect(mcp.url, await issuer.token(mcp.resource, claims)),
      ),
    );

    await Promise.all(
      Array.from({ length: 12 }, (_unused, index) =>
        clients[index % 2].callTool({
          name: callers[index % 2].tool,
          arguments: {},
        }),
      ),
    );

    await vi.waitFor(() =>
      expect(telemetryLines(mcp.stderr())).toHaveLength(12),
    );
    for (const line of telemetryLines(mcp.stderr())) {
      expect([line.caller_sub, line.caller_client_id]).toEqual(
        line.tool_name === "get_help"
          ? ["auth0|first", "client-one"]
          : ["auth0|second", "client-two"],
      );
    }
  });

  it("looks past a document that is not issuer metadata", async () => {
    // A gateway that answers unknown paths with JSON must not hide the
    // provider's real metadata at a later address.
    const { issuer, mcp } = await start(
      {},
      {
        metadataPath: "/.well-known/openid-configuration",
        emptyDocumentAt: "/.well-known/oauth-authorization-server",
      },
    );

    const response = await listTools(mcp.url, await issuer.token(mcp.resource));

    expect(response.status).toBe(200);
    expect(issuer.requests.slice(0, 2)).toEqual([
      "/.well-known/oauth-authorization-server",
      "/.well-known/openid-configuration",
    ]);
  });

  it("answers 503 when the provider's keys can't be fetched, and recovers", async () => {
    // The provider answered at startup, then fails before any key is fetched.
    const { issuer, mcp } = await start();
    const token = await issuer.token(mcp.resource);

    issuer.setAvailable(false);
    const down = await listTools(mcp.url, token);
    expect(down.status).toBe(503);
    expect(down.headers.get("retry-after")).toBe("10");

    issuer.setAvailable(true);
    expect((await listTools(mcp.url, token)).status).toBe(200);
  });

  it("finds the metadata of an issuer that has a path", async () => {
    const { issuer, mcp } = await start(
      {},
      {
        path: "/realms/test",
        metadataPath: "/realms/test/.well-known/openid-configuration",
      },
    );

    const response = await listTools(mcp.url, await issuer.token(mcp.resource));

    expect(response.status).toBe(200);
    expect(issuer.requests.slice(0, 3)).toEqual([
      "/.well-known/oauth-authorization-server/realms/test",
      "/.well-known/openid-configuration/realms/test",
      "/realms/test/.well-known/openid-configuration",
    ]);
  });

  it("warns when its own URL is http:// on another machine", async () => {
    const { mcp } = await start({
      MCP_OAUTH_RESOURCE_URL: "http://mcp.internal:3000/mcp",
    });

    // The warning follows the line the helper waits for.
    await vi.waitFor(() =>
      expect(mcp.stderr()).toContain(
        "WARNING: MCP_OAUTH_RESOURCE_URL (http://mcp.internal:3000/mcp) is not https://",
      ),
    );
  });

  it("starts with an http:// InfluxDB URL, because no caller's token goes there", async () => {
    const { mcp } = await start({
      INFLUX_DB_INSTANCE_URL: "http://influxdb.internal:8181/",
    });

    expect(mcp.stderr()).toContain(
      "InfluxDB is reached with the server's own token",
    );
  });

  it("answers 503 while the identity provider is down, and recovers", async () => {
    const issuer = await startTestIssuer();
    started.push(issuer);
    issuer.setAvailable(false);
    const mcp = await startOAuthMcpServer({
      MCP_OAUTH_ISSUER: issuer.issuer,
      INFLUX_DB_INSTANCE_URL: "http://127.0.0.1:9/",
    });
    started.push(mcp);
    expect(mcp.stderr()).toContain(
      "WARNING: could not reach the identity provider at startup",
    );
    const token = await issuer.token(mcp.resource);

    const down = await listTools(mcp.url, token);
    expect(down.status).toBe(503);
    expect((await down.json()).error).toBe("temporarily_unavailable");
    // A caller with no token is still told where to sign in.
    expect((await listTools(mcp.url)).status).toBe(401);

    issuer.setAvailable(true);
    await vi.waitFor(
      async () => expect((await listTools(mcp.url, token)).status).toBe(200),
      { timeout: 15_000, interval: 1_000 },
    );
  }, 25_000);

  const startable = (env: Record<string, string>) => ({
    MCP_OAUTH_ISSUER: "https://issuer.example.com/",
    MCP_OAUTH_RESOURCE_URL: "https://mcp.example.com/mcp",
    INFLUX_DB_INSTANCE_URL: "http://127.0.0.1:9/",
    ...env,
  });

  it.each([
    ["no issuer", { MCP_OAUTH_ISSUER: "" }, "MCP_OAUTH_ISSUER is required"],
    [
      "no resource URL",
      { MCP_OAUTH_RESOURCE_URL: "" },
      "MCP_OAUTH_RESOURCE_URL is required",
    ],
    [
      "an http:// issuer on another machine",
      { MCP_OAUTH_ISSUER: "http://issuer.example.com/" },
      "MCP_OAUTH_ISSUER must be an https:// URL",
    ],
    [
      "a resource URL with a fragment",
      { MCP_OAUTH_RESOURCE_URL: "https://mcp.example.com/mcp#x" },
      "MCP_OAUTH_RESOURCE_URL must not have a query string or fragment",
    ],
    [
      "a listener other machines reach over plain HTTP",
      { MCP_HTTP_HOST: "0.0.0.0" },
      "would accept callers' access tokens over plain HTTP",
    ],
  ])("refuses to start with %s", async (_name, env, message) => {
    const { code, stderr } = await runUntilExit(startable(env));

    expect(code).toBe(1);
    expect(stderr).toContain(message);
    expect(stderr).not.toContain("listening on");
  });

  it("refuses to start when the identity provider answers as another issuer", async () => {
    const issuer = await startTestIssuer({
      advertisedIssuer: (value) => `${value}/`,
    });
    started.push(issuer);

    const { code, stderr } = await runUntilExit(
      startable({ MCP_OAUTH_ISSUER: issuer.issuer }),
    );

    expect(code).toBe(1);
    expect(stderr).toContain(`calls itself "${issuer.issuer}/"`);
    expect(stderr).toContain("Set MCP_OAUTH_ISSUER to exactly");
  });

  it("names both modes when MCP_HTTP_AUTH_MODE is missing", async () => {
    const { code, stderr } = await runUntilExit(
      startable({ MCP_HTTP_AUTH_MODE: "" }),
    );

    expect(code).toBe(1);
    expect(stderr).toContain('"oauth"');
    expect(stderr).toContain('"influxdb-token-passthrough"');
  });
});

describe("oauth settings", () => {
  it("reads the issuer as written and splits the scopes", () => {
    const settings = loadOAuthSettings({
      MCP_OAUTH_ISSUER: " https://tenant.auth0.com/ ",
      MCP_OAUTH_RESOURCE_URL: "https://mcp.example.com/mcp",
      MCP_OAUTH_REQUIRED_SCOPES: "influxdb:read,influxdb:query  extra",
    });

    expect(settings.issuer).toBe("https://tenant.auth0.com/");
    expect(settings.resource.href).toBe("https://mcp.example.com/mcp");
    expect(settings.requiredScopes).toEqual([
      "influxdb:read",
      "influxdb:query",
      "extra",
    ]);
  });

  it("reports every problem at once", () => {
    expect(() => loadOAuthSettings({})).toThrow(
      /MCP_OAUTH_ISSUER is required[\s\S]*MCP_OAUTH_RESOURCE_URL is required/,
    );
  });

  it.each([
    [
      "https://tenant.auth0.com/",
      [
        "https://tenant.auth0.com/.well-known/oauth-authorization-server",
        "https://tenant.auth0.com/.well-known/openid-configuration",
      ],
    ],
    [
      "https://sso.example.com/realms/prod",
      [
        "https://sso.example.com/.well-known/oauth-authorization-server/realms/prod",
        "https://sso.example.com/.well-known/openid-configuration/realms/prod",
        "https://sso.example.com/realms/prod/.well-known/openid-configuration",
      ],
    ],
  ])("looks for the metadata of %s in the specified order", (issuer, urls) => {
    expect(issuerMetadataUrls(issuer)).toEqual(urls);
  });
});

describe("plain-HTTP exposure check in oauth mode", () => {
  it("names access tokens when no InfluxDB URL is given", () => {
    const result = findPlaintextExposure({
      listenHost: "0.0.0.0",
      productType: "core",
      influxUrl: undefined,
      allowPlaintextListener: true,
      allowPlaintextInfluxdb: false,
      callerCredential: "access tokens",
    });

    expect(result.errors).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("Callers send access tokens");
  });
});
