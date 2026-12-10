import { AsyncLocalStorage } from "node:async_hooks";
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
import {
  createTokenExchanger,
  loadTokenExchangeSettings,
} from "./http-token-exchange.js";
import { createServerWithConfig } from "./server/index.js";
import { withPerUserToken } from "./services/error-resolution.service.js";
import { runWithToolCaller } from "./services/telemetry.service.js";
import type { ToolCaller } from "./services/telemetry.service.js";

const MCP_PATH = "/mcp";
const LIVENESS_PATH = "/healthz";
const CONFIG_VALIDATION_TOKEN = "startup-configuration-check";

export const PASSTHROUGH_AUTH_MODE = "influxdb-token-passthrough";

type HttpAuthMode = typeof PASSTHROUGH_AUTH_MODE | typeof OAUTH_AUTH_MODE;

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

function requireAuthMode(): HttpAuthMode {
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

function loadHttpConfig(
  authMode: HttpAuthMode,
  perUserInfluxdbTokens = false,
): McpServerConfig {
  const base = loadConfig();
  const usesServerCredentials =
    authMode === OAUTH_AUTH_MODE && !perUserInfluxdbTokens;
  return {
    ...base,
    influx: {
      ...base.influx,
      token: usesServerCredentials ? base.influx.token : undefined,
      management_token: usesServerCredentials
        ? base.influx.management_token
        : undefined,
    },
    tools: {
      profile: process.env.INFLUX_MCP_TOOL_PROFILE
        ? base.tools.profile
        : "readonly",
    },
  };
}

function configForRequest(
  config: McpServerConfig,
  forwardedCallerToken?: string,
): McpServerConfig {
  return {
    ...config,
    influx: {
      ...config.influx,
      token: forwardedCallerToken ?? config.influx.token,
    },
  };
}

function bearerToken(header: string | undefined): string | undefined {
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
  sendJson(res, status, rpcError(rpcCode, message), headers);
}

function rpcError(code: number, message: string) {
  return { jsonrpc: "2.0", error: { code, message }, id: null };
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

  const usesConfiguredInfluxUrl =
    exposure.productType !== InfluxProductType.CloudDedicated;
  if (usesConfiguredInfluxUrl && exposure.influxUrl) {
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

function checkHttpStartup(
  settings: HttpSettings,
  config: McpServerConfig,
  exposure: Pick<PlaintextExposure, "influxUrl" | "listenerCredentialLabel">,
): string[] {
  validateConfig(config);
  const plaintext = findPlaintextExposure({
    listenHost: settings.host,
    productType: config.influx.type,
    allowPlaintextListener: settings.allowPlaintextListener,
    allowPlaintextInfluxdb: settings.allowPlaintextInfluxdb,
    ...exposure,
  });
  if (plaintext.errors.length > 0) {
    throw new Error(
      `Refusing to start the HTTP transport:\n${plaintext.errors.join("\n")}`,
    );
  }
  return plaintext.warnings;
}

interface HttpAuthentication {
  authenticate(authorizationHeader: string | undefined): Promise<
    | {
        caller: AuthInfo;
        config: McpServerConfig;
        identity?: ToolCaller;
        perUserToken?: boolean;
      }
    | { refusal: Response }
  >;
  metadataForPath?(path: string): Record<string, unknown> | undefined;
  reportListening?(): void;
  plaintextWarnings: string[];
}

async function configureHttpAuthentication(
  mode: HttpAuthMode,
  settings: HttpSettings,
): Promise<HttpAuthentication> {
  if (mode === OAUTH_AUTH_MODE) {
    const oauthSettings = loadOAuthSettings();
    const oauth = createOAuthGate(oauthSettings);
    const exchangeSettings = loadTokenExchangeSettings();
    const exchanger = exchangeSettings
      ? createTokenExchanger(oauthSettings, exchangeSettings)
      : undefined;
    const config = loadHttpConfig(mode, exchanger !== undefined);
    if (exchanger && config.influx.type !== InfluxProductType.Enterprise) {
      throw new Error(
        `MCP_OAUTH_INFLUXDB_AUDIENCE needs INFLUX_DB_PRODUCT_TYPE=${InfluxProductType.Enterprise} (got "${config.influx.type}"). Per-user access sends each signed-in person's own token to InfluxDB, which only InfluxDB 3 Enterprise with OAuth user authentication accepts. Remove MCP_OAUTH_INFLUXDB_AUDIENCE to reach InfluxDB with the server's own token instead.`,
      );
    }
    const plaintextWarnings = exchanger
      ? checkHttpStartup(
          settings,
          configForRequest(config, CONFIG_VALIDATION_TOKEN),
          {
            influxUrl: config.influx.url,
            listenerCredentialLabel: "access tokens",
          },
        )
      : checkHttpStartup(settings, configForRequest(config), {
          listenerCredentialLabel: "access tokens",
        });
    await oauth.checkIssuerMetadata();
    await exchanger?.checkIssuerMetadata();
    if (
      exchanger &&
      (process.env.INFLUX_DB_TOKEN || process.env.INFLUX_DB_DATABASE_TOKEN)
    ) {
      console.error(
        "[MCP] HTTP transport ignores the InfluxDB token in the environment; each signed-in person reaches InfluxDB with a token issued for them (MCP_OAUTH_INFLUXDB_AUDIENCE is set)",
      );
    }
    return {
      async authenticate(header) {
        const result = await oauth.authenticate(header);
        if ("refusal" in result) return result;
        if (!exchanger) {
          return { ...result, config: configForRequest(config) };
        }
        const exchanged = await exchanger.exchange(result.caller);
        if ("refusal" in exchanged) return exchanged;
        return {
          ...result,
          config: configForRequest(config, exchanged.token),
          perUserToken: true,
        };
      },
      metadataForPath: oauth.metadataForPath,
      reportListening() {
        const { issuer, resource, audience, requiredScopes } = oauthSettings;
        console.error(
          `[MCP] OAuth: accepting tokens from ${issuer} issued for ${audience}${requiredScopes.length > 0 ? ` with scopes ${requiredScopes.join(" ")}` : ""}; ${exchangeSettings ? `InfluxDB is reached as each signed-in person, with a token exchanged for ${exchangeSettings.influxdbAudience}` : "InfluxDB is reached with the server's own token"}`,
        );
        if (
          resource.protocol !== "https:" &&
          !isLoopbackHost(resource.hostname)
        ) {
          console.error(
            `[MCP] WARNING: MCP_OAUTH_RESOURCE_URL (${audience}) is not https://. Clients send access tokens to that address, and some refuse to sign in to an http:// server on another machine.`,
          );
        }
      },
      plaintextWarnings,
    };
  }

  const config = loadHttpConfig(mode);
  const plaintextWarnings = checkHttpStartup(
    settings,
    configForRequest(config, CONFIG_VALIDATION_TOKEN),
    { influxUrl: config.influx.url },
  );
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
  return {
    async authenticate(header) {
      const token = bearerToken(header);
      if (!token) {
        return {
          refusal: Response.json(
            rpcError(
              -32001,
              "Missing credentials: send the InfluxDB token as 'Authorization: Bearer <token>'",
            ),
            {
              status: 401,
              headers: {
                "www-authenticate": 'Bearer realm="influxdb3-mcp-server"',
              },
            },
          ),
        };
      }
      return {
        caller: { token, clientId: mode, scopes: [] },
        config: configForRequest(config, token),
      };
    },
    plaintextWarnings,
  };
}

export async function startHttpServer(): Promise<NodeHttpServer> {
  const settings = loadHttpSettings();
  const authMode = requireAuthMode();
  const authentication = await configureHttpAuthentication(authMode, settings);
  const requestConfig = new AsyncLocalStorage<McpServerConfig>();

  function reportTransportError(error: Error): void {
    console.error(`[MCP] HTTP transport error: ${error.message}`);
  }

  const mcpHandler = createMcpHandler(
    () => {
      const config = requestConfig.getStore();
      if (!config) {
        throw new Error(
          "Request reached the MCP handler without authorization",
        );
      }
      const { server } = createServerWithConfig(config);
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

    const checked = await authentication.authenticate(
      req.headers.authorization,
    );
    if ("refusal" in checked) {
      const { refusal } = checked;
      res.writeHead(refusal.status, Object.fromEntries(refusal.headers));
      res.end(await refusal.text());
      return;
    }

    req.auth = checked.caller;
    const serveAuthorizedRequest = () =>
      requestConfig.run(checked.config, () =>
        checked.perUserToken
          ? withPerUserToken(() => serveMcp(req, res))
          : serveMcp(req, res),
      );
    await (checked.identity
      ? runWithToolCaller(checked.identity, serveAuthorizedRequest)
      : serveAuthorizedRequest());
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

    if (path === LIVENESS_PATH) {
      sendJson(res, 200, { status: "ok" });
      return;
    }
    const publicMetadata = authentication.metadataForPath?.(path);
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
  authentication.reportListening?.();
  for (const warning of authentication.plaintextWarnings) {
    console.error(`[MCP] WARNING: ${warning}`);
  }

  return httpServer;
}
