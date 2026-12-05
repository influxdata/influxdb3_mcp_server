import { createHash } from "node:crypto";
import { decodeJwt } from "jose";
import {
  bearerAuthChallengeResponse,
  getOAuthProtectedResourceMetadataUrl,
  OAuthError,
  OAuthErrorCode,
} from "@modelcontextprotocol/server";
import type { AuthInfo } from "@modelcontextprotocol/server";
import {
  createHintLog,
  isLocalHostname,
  issuerMetadataUrls,
  OAUTH_AUTH_MODE,
} from "./http-oauth.js";
import type { OAuthSettings } from "./http-oauth.js";

const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";

const IDENTITY_PROVIDER_TIMEOUT_MS = 5000;
const TOKEN_ENDPOINT_DISCOVERY_RETRY_MS = 10_000;
const STOP_USING_BEFORE_EXPIRY_MS = 60_000;
const MAX_CACHED_TOKENS = 1000;

// The only text from a provider's error answer that reaches the log. Anything
// else it sends, such as a description that echoes the request, is dropped,
// because that text could carry the caller's token or the client secret.
const LOGGABLE_PROVIDER_ERRORS = new Set([
  "access_denied",
  "consent_required",
  "interaction_required",
  "invalid_client",
  "invalid_grant",
  "invalid_request",
  "invalid_scope",
  "invalid_target",
  "login_required",
  "server_error",
  "temporarily_unavailable",
  "too_many_requests",
  "unauthorized_client",
  "unsupported_grant_type",
]);

const CALLER_NOT_ALLOWED_ERRORS = new Set([
  "access_denied",
  "invalid_target",
  "consent_required",
  "unauthorized_client",
]);

export interface TokenExchangeSettings {
  influxdbAudience: string;
  clientId: string;
  clientSecret: string;
  scopes: string[];
}

export function loadTokenExchangeSettings(
  env: Record<string, string | undefined> = process.env,
): TokenExchangeSettings | undefined {
  const influxdbAudience = (env.MCP_OAUTH_INFLUXDB_AUDIENCE || "").trim();
  const clientId = (env.MCP_OAUTH_CLIENT_ID || "").trim();
  const clientSecret = (env.MCP_OAUTH_CLIENT_SECRET || "").trim();
  const scopes = (env.MCP_OAUTH_INFLUXDB_SCOPES || "")
    .split(/[\s,]+/)
    .filter(Boolean);

  if (!influxdbAudience) {
    const setWithoutAudience = [
      clientId && "MCP_OAUTH_CLIENT_ID",
      clientSecret && "MCP_OAUTH_CLIENT_SECRET",
      scopes.length > 0 && "MCP_OAUTH_INFLUXDB_SCOPES",
    ].filter(Boolean);
    if (setWithoutAudience.length === 0) {
      return undefined;
    }
    throw new Error(
      `MCP_HTTP_AUTH_MODE=${OAUTH_AUTH_MODE} is not configured:\n${setWithoutAudience.join(", ")} set without MCP_OAUTH_INFLUXDB_AUDIENCE. Per-user InfluxDB access is on only when MCP_OAUTH_INFLUXDB_AUDIENCE is set; without it every signed-in person would use the server's own InfluxDB token. Set it to the audience InfluxDB validates tokens against, or remove the other settings.`,
    );
  }

  const problems: string[] = [];
  if (!clientId) {
    problems.push(
      "MCP_OAUTH_CLIENT_ID is required when MCP_OAUTH_INFLUXDB_AUDIENCE is set: the client ID this server uses at the identity provider to exchange tokens.",
    );
  }
  if (!clientSecret) {
    problems.push(
      "MCP_OAUTH_CLIENT_SECRET is required when MCP_OAUTH_INFLUXDB_AUDIENCE is set: the secret of that client.",
    );
  }
  if (problems.length > 0) {
    throw new Error(
      `MCP_HTTP_AUTH_MODE=${OAUTH_AUTH_MODE} is not configured:\n${problems.join("\n")}`,
    );
  }

  return { influxdbAudience, clientId, clientSecret, scopes };
}

class TokenEndpointConfigurationError extends Error {}

async function discoverTokenEndpoint(issuer: string): Promise<URL> {
  const tried: string[] = [];
  for (const url of issuerMetadataUrls(issuer)) {
    let metadata: { issuer?: unknown; token_endpoint?: unknown } | null;
    try {
      const response = await fetch(url, {
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(IDENTITY_PROVIDER_TIMEOUT_MS),
      });
      if (!response.ok) {
        tried.push(`${url} (HTTP ${response.status})`);
        continue;
      }
      metadata = await response.json();
    } catch (error) {
      tried.push(
        `${url} (${error instanceof Error ? error.message : String(error)})`,
      );
      continue;
    }
    if (metadata?.issuer !== issuer) {
      tried.push(`${url} (not this issuer's metadata)`);
      continue;
    }

    let endpoint: URL | undefined;
    try {
      endpoint = new URL(String(metadata.token_endpoint));
    } catch {
      endpoint = undefined;
    }
    if (
      typeof metadata.token_endpoint !== "string" ||
      !endpoint ||
      (endpoint.protocol !== "https:" &&
        !(endpoint.protocol === "http:" && isLocalHostname(endpoint.hostname)))
    ) {
      throw new TokenEndpointConfigurationError(
        `The identity provider's metadata at ${url} has no usable https:// token_endpoint, so this server cannot exchange tokens for per-user InfluxDB access (MCP_OAUTH_INFLUXDB_AUDIENCE).`,
      );
    }
    return endpoint;
  }
  throw new Error(
    `Could not read the identity provider's metadata. Tried: ${tried.join("; ")}`,
  );
}

function createTokenEndpointLookup(issuer: string): () => Promise<URL> {
  let endpoint: URL | undefined;
  let pending: Promise<URL> | undefined;
  let lastFailure: { at: number; error: unknown } | undefined;

  return () => {
    if (endpoint) {
      return Promise.resolve(endpoint);
    }
    if (pending) {
      return pending;
    }
    if (
      lastFailure &&
      Date.now() - lastFailure.at < TOKEN_ENDPOINT_DISCOVERY_RETRY_MS
    ) {
      return Promise.reject(lastFailure.error);
    }
    pending = discoverTokenEndpoint(issuer)
      .then((found) => {
        endpoint = found;
        return found;
      })
      .catch((error: unknown) => {
        lastFailure = { at: Date.now(), error };
        throw error;
      })
      .finally(() => {
        pending = undefined;
      });
    return pending;
  };
}

type ExchangeFailure = "provider-unavailable" | "sign-in-again" | "not-allowed";

type ExchangeOutcome =
  | { token: string; usableUntil?: number }
  | { failure: ExchangeFailure };

function expiryOf(
  body: { expires_in?: unknown },
  token: string,
): number | undefined {
  if (typeof body.expires_in === "number" && body.expires_in > 0) {
    return Date.now() + body.expires_in * 1000;
  }
  try {
    const { exp } = decodeJwt(token);
    return typeof exp === "number" ? exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

export interface TokenExchanger {
  exchange(
    caller: AuthInfo,
  ): Promise<{ token: string } | { refusal: Response }>;
  checkIssuerMetadata(): Promise<void>;
}

/**
 * Trades a caller's verified access token for one the identity provider issues
 * for InfluxDB, for the same person (RFC 8693 token exchange). The caller's own
 * token is never sent to InfluxDB.
 */
export function createTokenExchanger(
  oauth: OAuthSettings,
  settings: TokenExchangeSettings,
): TokenExchanger {
  const getTokenEndpoint = createTokenEndpointLookup(oauth.issuer);
  const challenge = {
    requiredScopes: oauth.requiredScopes,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(oauth.resource),
  };
  const hint = createHintLog();
  const cache = new Map<string, { token: string; usableUntil: number }>();
  const inFlight = new Map<string, Promise<ExchangeOutcome>>();

  function remember(key: string, token: string, usableUntil: number): void {
    if (cache.size >= MAX_CACHED_TOKENS) {
      const now = Date.now();
      for (const [cachedKey, entry] of cache) {
        if (entry.usableUntil <= now) cache.delete(cachedKey);
      }
      for (const oldestKey of cache.keys()) {
        if (cache.size < MAX_CACHED_TOKENS) break;
        cache.delete(oldestKey);
      }
    }
    cache.set(key, { token, usableUntil });
  }

  async function requestExchange(caller: AuthInfo): Promise<ExchangeOutcome> {
    let endpoint: URL;
    try {
      endpoint = await getTokenEndpoint();
    } catch (error) {
      hint(
        "token-endpoint",
        `cannot exchange tokens: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { failure: "provider-unavailable" };
    }

    const form = new URLSearchParams({
      grant_type: TOKEN_EXCHANGE_GRANT,
      subject_token: caller.token,
      subject_token_type: ACCESS_TOKEN_TYPE,
      requested_token_type: ACCESS_TOKEN_TYPE,
      audience: settings.influxdbAudience,
      client_id: settings.clientId,
      client_secret: settings.clientSecret,
    });
    if (settings.scopes.length > 0) {
      form.set("scope", settings.scopes.join(" "));
    }

    let status: number;
    let body: Record<string, unknown>;
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { accept: "application/json" },
        body: form,
        redirect: "error",
        signal: AbortSignal.timeout(IDENTITY_PROVIDER_TIMEOUT_MS),
      });
      status = response.status;
      const parsed: unknown = await response.json().catch(() => null);
      body =
        parsed && typeof parsed === "object"
          ? (parsed as Record<string, unknown>)
          : {};
    } catch (error) {
      hint(
        "exchange-unreachable",
        `could not reach the identity provider's token endpoint to exchange a token: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { failure: "provider-unavailable" };
    }

    const token = body.access_token;
    const tokenType = body.token_type;
    if (
      status >= 200 &&
      status < 300 &&
      typeof token === "string" &&
      token &&
      typeof tokenType === "string" &&
      tokenType.toLowerCase() === "bearer"
    ) {
      const expiry = expiryOf(body, token);
      if (expiry === undefined) {
        return { token };
      }
      const callerExpiry =
        caller.expiresAt === undefined ? Infinity : caller.expiresAt * 1000;
      return {
        token,
        usableUntil:
          Math.min(expiry, callerExpiry) - STOP_USING_BEFORE_EXPIRY_MS,
      };
    }

    if (status >= 200 && status < 300) {
      hint(
        "exchange-no-bearer-token",
        `the identity provider answered a token exchange without an access_token whose token_type is Bearer, so nothing was sent to InfluxDB. Callers get 503 until this is fixed.`,
      );
      return { failure: "provider-unavailable" };
    }

    const code =
      typeof body.error === "string" && LOGGABLE_PROVIDER_ERRORS.has(body.error)
        ? body.error
        : `HTTP ${status}`;

    if (status === 429 || status >= 500) {
      hint(
        "exchange-provider-error",
        `the identity provider answered ${code} to a token exchange. Callers get 503 until it recovers.`,
      );
      return { failure: "provider-unavailable" };
    }
    if (code === "invalid_grant") {
      hint(
        "exchange-invalid_grant",
        `the identity provider did not accept a caller's token for exchange: ${code}. The caller is asked to sign in again.`,
      );
      return { failure: "sign-in-again" };
    }
    if (CALLER_NOT_ALLOWED_ERRORS.has(code)) {
      hint(
        `exchange-${code}`,
        `the identity provider refused to exchange a caller's token for one issued for ${settings.influxdbAudience}: ${code}. Check that the client in MCP_OAUTH_CLIENT_ID has token exchange turned on, that it is allowed to request tokens for the InfluxDB API on a user's behalf, and that MCP_OAUTH_INFLUXDB_AUDIENCE is that API's identifier.`,
      );
      return { failure: "not-allowed" };
    }
    hint(
      `exchange-${code}`,
      `the identity provider rejected this server's token exchange request: ${code}. Check MCP_OAUTH_CLIENT_ID and MCP_OAUTH_CLIENT_SECRET, and that the provider supports the token exchange grant (RFC 8693). Callers get 503 until this is fixed.`,
    );
    return { failure: "provider-unavailable" };
  }

  function refusalFor(failure: ExchangeFailure): Response {
    if (failure === "sign-in-again") {
      return bearerAuthChallengeResponse(
        new OAuthError(
          OAuthErrorCode.InvalidToken,
          "The identity provider no longer accepts this token",
        ),
        challenge,
      );
    }
    if (failure === "not-allowed") {
      return Response.json(
        {
          error: "access_denied",
          error_description:
            "The identity provider does not allow this server to reach InfluxDB on your behalf",
        },
        { status: 403 },
      );
    }
    return Response.json(
      {
        error: "temporarily_unavailable",
        error_description:
          "The server could not get an InfluxDB token for you from its identity provider",
      },
      { status: 503, headers: { "retry-after": "10" } },
    );
  }

  return {
    async exchange(caller) {
      const key = createHash("sha256").update(caller.token).digest("hex");
      const cached = cache.get(key);
      if (cached) {
        if (cached.usableUntil > Date.now()) {
          return { token: cached.token };
        }
        cache.delete(key);
      }

      let pending = inFlight.get(key);
      if (!pending) {
        pending = requestExchange(caller)
          .then((outcome) => {
            if (
              "token" in outcome &&
              outcome.usableUntil !== undefined &&
              outcome.usableUntil > Date.now()
            ) {
              remember(key, outcome.token, outcome.usableUntil);
            }
            return outcome;
          })
          .finally(() => {
            inFlight.delete(key);
          });
        inFlight.set(key, pending);
      }

      const outcome = await pending;
      return "token" in outcome
        ? { token: outcome.token }
        : { refusal: refusalFor(outcome.failure) };
    },

    async checkIssuerMetadata() {
      try {
        await getTokenEndpoint();
      } catch (error) {
        if (error instanceof TokenEndpointConfigurationError) {
          throw error;
        }
      }
    },
  };
}
