import {
  createServer as createNodeHttpServer,
  IncomingMessage,
  Server as NodeHttpServer,
  ServerResponse,
} from "node:http";
import { AddressInfo } from "node:net";
import { createMcpHandler } from "@modelcontextprotocol/server";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { loadConfig, McpServerConfig, validateConfig } from "./config.js";
import { InfluxProductType } from "./helpers/enums/influx-product-types.enum.js";
import {
  createOAuthGate,
  loadOAuthSettings,
  OAUTH_AUTH_MODE,
} from "./http-oauth.js";
import { createServerWithConfig } from "./server/index.js";
import { InfluxDBMasterService } from "./services/influxdb-master.service.js";
import { runWithToolCaller } from "./services/telemetry.service.js";

const MCP_PATH = "/mcp";
const HEALTH_PATH = "/healthz";

/** The caller's InfluxDB token is the credential, and is sent on to InfluxDB. */
export const PASSTHROUGH_AUTH_MODE = "influxdb-token-passthrough";

interface HttpSettings {
  host: string;
  port: number;
  allowedOrigins: Set<string>;
  allowPlaintextListener: boolean;
  allowPlaintextInfluxdb: boolean;
}

function integerSetting(
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(
      `${name} must be an integer between ${min} and ${max} (got "${raw}")`,
    );
  }
  return value;
}

function booleanSetting(name: string): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === "") {
    return false;
  }
  if (raw === "true" || raw === "1") {
    return true;
  }
  if (raw === "false" || raw === "0") {
    return false;
  }
  throw new Error(`${name} must be "true" or "false" (got "${raw}")`);
}

function loadHttpSettings(): HttpSettings {
  return {
    host: process.env.MCP_HTTP_HOST || "127.0.0.1",
    port: integerSetting("MCP_HTTP_PORT", 3000, 0, 65535),
    allowedOrigins: new Set(
      (process.env.MCP_HTTP_ALLOWED_ORIGINS || "")
        .split(",")
        .map((origin) => origin.trim())
        .filter(Boolean),
    ),
    allowPlaintextListener: booleanSetting("MCP_HTTP_ALLOW_PLAINTEXT_LISTENER"),
    allowPlaintextInfluxdb: booleanSetting("MCP_HTTP_ALLOW_PLAINTEXT_INFLUXDB"),
  };
}

/**
 * The HTTP transport never guesses how to authenticate callers: the operator
 * must name the mode. Leaving it unset stops startup.
 */
function requireAuthMode():
  | typeof PASSTHROUGH_AUTH_MODE
  | typeof OAUTH_AUTH_MODE {
  const raw = process.env.MCP_HTTP_AUTH_MODE;
  if (raw === PASSTHROUGH_AUTH_MODE || raw === OAUTH_AUTH_MODE) {
    return raw;
  }
  if (!raw) {
    throw new Error(
      `MCP_HTTP_AUTH_MODE is required for the HTTP transport. Two modes are available. "${OAUTH_AUTH_MODE}": callers sign in with your identity provider, and the server reaches InfluxDB with the token in its own environment. "${PASSTHROUGH_AUTH_MODE}": each caller sends an InfluxDB token as a bearer token and the server forwards it to InfluxDB. The MCP authorization specification does not allow forwarding a caller's token, so set this mode only on a trusted network, such as an air-gapped site.`,
    );
  }
  throw new Error(
    `MCP_HTTP_AUTH_MODE must be "${PASSTHROUGH_AUTH_MODE}" or "${OAUTH_AUTH_MODE}" (got "${raw}")`,
  );
}

/**
 * Build the configuration for one caller. The InfluxDB host, product type and
 * cluster identifiers come from the server's environment. The token comes
 * from the caller and replaces any token in the environment. A management
 * token in the environment is never used, because it would let every caller
 * act with the server's privileges. The tool profile defaults to readonly
 * here; set INFLUX_MCP_TOOL_PROFILE explicitly to widen it.
 */
function configForCallerToken(token: string): McpServerConfig {
  const base = loadHttpConfig();
  return {
    ...base,
    influx: {
      ...base.influx,
      token,
      management_token: undefined,
    },
  };
}

function loadHttpConfig(): McpServerConfig {
  const base = loadConfig();
  return {
    ...base,
    tools: {
      profile: process.env.INFLUX_MCP_TOOL_PROFILE
        ? base.tools.profile
        : "readonly",
    },
  };
}

function bearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (!header) {
    return undefined;
  }
  const match = /^Bearer[ ]+(\S+)$/i.exec(header.trim());
  return match?.[1];
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent) {
    return;
  }
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function sendRpcError(
  res: ServerResponse,
  status: number,
  rpcCode: number,
  message: string,
  headers: Record<string, string> = {},
): void {
  sendJson(
    res,
    status,
    { jsonrpc: "2.0", error: { code: rpcCode, message }, id: null },
    headers,
  );
}

function isLoopbackHost(host: string): boolean {
  const name = host.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    name === "localhost" ||
    name.endsWith(".localhost") ||
    name === "::1" ||
    /^127(\.\d{1,3}){3}$/.test(name)
  );
}

/** Loopback, or Docker's name for the machine the container runs on. */
function isSameMachineHost(host: string): boolean {
  return isLoopbackHost(host) || host.toLowerCase() === "host.docker.internal";
}

export interface PlaintextExposure {
  listenHost: string;
  productType: string;
  influxUrl?: string;
  allowPlaintextListener: boolean;
  allowPlaintextInfluxdb: boolean;
  listenerCredentialLabel?: string;
}

/**
 * Callers' InfluxDB tokens cross two hops: caller to this server, and this
 * server to InfluxDB. Find the hops that would carry them unencrypted to
 * another machine. Each is an error that stops startup, unless the operator
 * has set that hop's override, which turns it into a warning. The overrides
 * exist for deployments where plain HTTP is acceptable: TLS terminated in
 * front of this server, or a trusted network such as an air-gapped site.
 */
export function findPlaintextExposure(exposure: PlaintextExposure): {
  errors: string[];
  warnings: string[];
} {
  const errors: string[] = [];
  const warnings: string[] = [];
  const credential = exposure.listenerCredentialLabel ?? "InfluxDB tokens";

  if (!isLoopbackHost(exposure.listenHost)) {
    if (exposure.allowPlaintextListener) {
      warnings.push(
        `Listening on a non-loopback address over plain HTTP (MCP_HTTP_ALLOW_PLAINTEXT_LISTENER=true). Callers send ${credential} to this endpoint, so terminate TLS in front of it unless the network is trusted.`,
      );
    } else {
      errors.push(
        `MCP_HTTP_HOST=${exposure.listenHost} would accept callers' ${credential} over plain HTTP from other machines. Terminate TLS in front of this server (ingress, load balancer, or service mesh) or run it on a trusted network, then set MCP_HTTP_ALLOW_PLAINTEXT_LISTENER=true to confirm.`,
      );
    }
  }

  // Cloud Dedicated ignores the URL: its hosts are fixed https:// addresses.
  if (
    exposure.productType !== InfluxProductType.CloudDedicated &&
    exposure.influxUrl
  ) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(exposure.influxUrl);
    } catch {
      errors.push("INFLUX_DB_INSTANCE_URL is not a valid URL.");
    }
    if (
      parsed &&
      parsed.protocol !== "https:" &&
      !isSameMachineHost(parsed.hostname)
    ) {
      const target = `${parsed.protocol}//${parsed.host}`;
      if (exposure.allowPlaintextInfluxdb) {
        warnings.push(
          `Sending callers' InfluxDB tokens to ${target} unencrypted (MCP_HTTP_ALLOW_PLAINTEXT_INFLUXDB=true).`,
        );
      } else {
        errors.push(
          `INFLUX_DB_INSTANCE_URL (${target}) is not https://, so every caller's InfluxDB token would cross the network unencrypted. Use an https:// URL, or set MCP_HTTP_ALLOW_PLAINTEXT_INFLUXDB=true if that network is trusted (for example, an air-gapped site).`,
        );
      }
    }
  }

  return { errors, warnings };
}

export async function startHttpServer(): Promise<NodeHttpServer> {
  const settings = loadHttpSettings();
  const authMode = requireAuthMode();
  const oauth =
    authMode === OAUTH_AUTH_MODE
      ? createOAuthGate(loadOAuthSettings())
      : undefined;

  // Fail at startup, not on the first request, when the InfluxDB endpoint or
  // tool profile is misconfigured. The placeholder is never sent anywhere.
  const startupConfig = oauth
    ? loadHttpConfig()
    : configForCallerToken("startup-configuration-check");
  validateConfig(startupConfig);

  const forwardedCallerTokenDestination = oauth
    ? undefined
    : startupConfig.influx.url;
  const plaintext = findPlaintextExposure({
    listenHost: settings.host,
    productType: startupConfig.influx.type,
    influxUrl: forwardedCallerTokenDestination,
    allowPlaintextListener: settings.allowPlaintextListener,
    allowPlaintextInfluxdb: settings.allowPlaintextInfluxdb,
    listenerCredentialLabel: oauth ? "access tokens" : undefined,
  });
  if (plaintext.errors.length > 0) {
    throw new Error(
      `Refusing to start the HTTP transport:\n${plaintext.errors.join("\n")}`,
    );
  }

  if (oauth) {
    await oauth.checkIssuerMetadata();
  } else {
    if (process.env.INFLUX_DB_TOKEN || process.env.INFLUX_DB_DATABASE_TOKEN) {
      console.error(
        "[MCP] HTTP transport ignores the InfluxDB token in the environment; each caller's bearer token is used instead",
      );
    }
    if (process.env.INFLUX_DB_MANAGEMENT_TOKEN) {
      console.error(
        "[MCP] HTTP transport ignores INFLUX_DB_MANAGEMENT_TOKEN; management-plane tools are unavailable in this mode",
      );
    }
  }

  function releaseInfluxClient(influxService: InfluxDBMasterService): void {
    const client = influxService.getClient();
    if (client) {
      void client.close().catch(() => {});
    }
  }

  function reportTransportError(error: Error): void {
    console.error(`[MCP] HTTP transport error: ${error.message}`);
  }

  // One server and one set of InfluxDB services per request, built from the
  // credential handleMcp attached to the request and released when the SDK
  // closes the server at the end of the exchange.
  const mcpHandler = createMcpHandler(
    (context) => {
      const callerToken = context.authInfo?.token;
      if (!callerToken) {
        throw new Error("Request reached the MCP handler without a credential");
      }
      const influxConfig = oauth
        ? loadHttpConfig()
        : configForCallerToken(callerToken);
      const { server, influxService } = createServerWithConfig(influxConfig);
      server.onclose = () => releaseInfluxClient(influxService);
      return server;
    },
    { onerror: reportTransportError },
  );
  const serveMcp = toNodeHandler(mcpHandler, { onerror: reportTransportError });

  async function handleMcp(
    req: IncomingMessage & { auth?: AuthInfo },
    res: ServerResponse,
  ): Promise<void> {
    const origin = req.headers.origin;
    if (origin && !settings.allowedOrigins.has(origin)) {
      sendRpcError(res, 403, -32000, "Origin not allowed");
      return;
    }

    if (oauth) {
      const checked = await oauth.authenticate(req.headers.authorization);
      if ("refusal" in checked) {
        const { status, headers, body } = checked.refusal;
        res.writeHead(status, headers);
        res.end(body);
        return;
      }
      req.auth = checked.caller;
      await runWithToolCaller(checked.identity, () => serveMcp(req, res));
      return;
    }

    const token = bearerToken(req);
    if (!token) {
      sendRpcError(
        res,
        401,
        -32001,
        "Missing credentials: send the InfluxDB token as 'Authorization: Bearer <token>'",
        { "www-authenticate": 'Bearer realm="influxdb3-mcp-server"' },
      );
      return;
    }

    // The SDK adapter hands req.auth to the per-request factory above. The
    // token is not checked here: InfluxDB accepts or refuses it on first use.
    req.auth = { token, clientId: authMode, scopes: [] };
    await serveMcp(req, res);
  }

  const httpServer = createNodeHttpServer((req, res) => {
    // A request target the URL parser rejects, such as "//", must be answered
    // here: a throw in this listener would end the process.
    let path: string;
    try {
      path = new URL(req.url || "/", "http://localhost").pathname;
    } catch {
      sendJson(res, 400, { error: "Bad request: invalid request URL" });
      return;
    }

    if (path === HEALTH_PATH) {
      // Liveness of this process only. It does not contact InfluxDB and
      // needs no credential, so an orchestrator can probe it.
      sendJson(res, 200, { status: "ok" });
      return;
    }
    const publicMetadata = oauth?.metadataForPath(path);
    if (publicMetadata) {
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { error: "Method not allowed" }, { allow: "GET" });
        return;
      }
      sendJson(res, 200, publicMetadata, { "cache-control": "max-age=3600" });
      return;
    }
    if (path !== MCP_PATH) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    handleMcp(req, res).catch((error: unknown) => {
      console.error(
        `[MCP] HTTP request failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      sendRpcError(res, 500, -32603, "Internal server error");
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(settings.port, settings.host, () => {
      httpServer.off("error", reject);
      resolve();
    });
  });

  const { port } = httpServer.address() as AddressInfo;
  const displayHost = settings.host.includes(":")
    ? `[${settings.host}]`
    : settings.host;
  console.error(
    `[MCP] InfluxDB 3 MCP Server listening on http://${displayHost}:${port}${MCP_PATH} (Streamable HTTP, auth mode ${authMode})`,
  );
  if (oauth) {
    const { issuer, resource, requiredScopes } = oauth.settings;
    console.error(
      `[MCP] OAuth: accepting tokens from ${issuer} issued for ${resource.href}${requiredScopes.length > 0 ? ` with scopes ${requiredScopes.join(" ")}` : ""}; InfluxDB is reached with the server's own token`,
    );
    if (resource.protocol !== "https:" && !isLoopbackHost(resource.hostname)) {
      console.error(
        `[MCP] WARNING: MCP_OAUTH_RESOURCE_URL (${resource.href}) is not https://. Clients send access tokens to that address, and some refuse to sign in to an http:// server on another machine.`,
      );
    }
  }
  for (const warning of plaintext.warnings) {
    console.error(`[MCP] WARNING: ${warning}`);
  }

  return httpServer;
}
