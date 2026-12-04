/**
 * OAuth sign-in for the HTTP transport (MCP_HTTP_AUTH_MODE=oauth).
 *
 * In this mode the server is an OAuth 2.1 resource server, as the MCP
 * authorization specification describes. Callers sign in with the operator's
 * identity provider and present the access token it issued for this server.
 * The server checks every token on every request: its signature against the
 * identity provider's published keys, its issuer, its expiry, its audience
 * (it must have been issued for this server), and any required scopes.
 *
 * The caller's token is never sent to InfluxDB. InfluxDB is reached with the
 * token in the server's own environment, so every signed-in caller has that
 * token's permissions.
 *
 * The server is not an identity provider: it issues no tokens and has no
 * sign-in pages. It publishes one document, the protected resource metadata
 * (RFC 9728), that tells clients which identity provider to use.
 */

import { createRemoteJWKSet, errors as joseErrors, jwtVerify } from "jose";
import type { JWTPayload } from "jose";
import {
  bearerAuthChallengeResponse,
  getOAuthProtectedResourceMetadataUrl,
  OAuthError,
  OAuthErrorCode,
  verifyBearerToken,
} from "@modelcontextprotocol/server";
import type {
  AuthInfo,
  OAuthTokenVerifier,
} from "@modelcontextprotocol/server";

/** Callers sign in with an identity provider; the server holds the InfluxDB token. */
export const OAUTH_AUTH_MODE = "oauth";

const PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource";

/**
 * Signature algorithms a token may use. All are asymmetric: the server only
 * ever holds the identity provider's public keys. "none" and the shared-secret
 * HS* family are refused.
 */
const ACCEPTED_ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
];

const IDENTITY_PROVIDER_TIMEOUT_MS = 5000;
/** After a failed key lookup, wait this long before asking the provider again. */
const KEY_LOOKUP_RETRY_MS = 10_000;
/** Print the same operator hint at most this often. */
const HINT_INTERVAL_MS = 60_000;
/**
 * Allowed difference between this server's clock and the identity provider's
 * when checking a token's "not before" time. Expiry is still enforced to the
 * second by the SDK's bearer check.
 */
const CLOCK_TOLERANCE_SECONDS = 30;

export interface OAuthSettings {
  /** The identity provider's issuer identifier, exactly as it publishes it. */
  issuer: string;
  /** This server's own URL: the audience a token must have been issued for. */
  resource: URL;
  /** Scopes every token must carry. Empty means no scope is required. */
  requiredScopes: string[];
}

function isLocalHostname(hostname: string): boolean {
  const name = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return name === "localhost" || name === "127.0.0.1" || name === "::1";
}

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

/** Read and check the OAuth settings. Throws one error listing every problem. */
export function loadOAuthSettings(
  env: Record<string, string | undefined> = process.env,
): OAuthSettings {
  const problems: string[] = [];

  const issuer = (env.MCP_OAUTH_ISSUER || "").trim();
  const issuerUrl = parseUrl(issuer);
  if (!issuer) {
    problems.push(
      "MCP_OAUTH_ISSUER is required: the issuer URL of your identity provider, exactly as the provider publishes it (for Auth0, https://YOUR_TENANT.auth0.com/ with the trailing slash).",
    );
  } else if (!issuerUrl) {
    problems.push(`MCP_OAUTH_ISSUER is not a valid URL (got "${issuer}").`);
  } else if (issuerUrl.search || issuerUrl.hash) {
    problems.push("MCP_OAUTH_ISSUER must not have a query string or fragment.");
  } else if (
    issuerUrl.protocol !== "https:" &&
    !(issuerUrl.protocol === "http:" && isLocalHostname(issuerUrl.hostname))
  ) {
    problems.push(
      `MCP_OAUTH_ISSUER must be an https:// URL (got "${issuer}"). Plain http:// is accepted only for an identity provider on localhost.`,
    );
  }

  const resource = (env.MCP_OAUTH_RESOURCE_URL || "").trim();
  const resourceUrl = parseUrl(resource);
  if (!resource) {
    problems.push(
      "MCP_OAUTH_RESOURCE_URL is required: the URL clients use to reach this server, ending in /mcp (for example https://mcp.example.com/mcp). Register the same value with your identity provider as the API identifier (audience).",
    );
  } else if (
    !resourceUrl ||
    (resourceUrl.protocol !== "https:" && resourceUrl.protocol !== "http:")
  ) {
    problems.push(
      `MCP_OAUTH_RESOURCE_URL is not a valid http(s) URL (got "${resource}").`,
    );
  } else if (resourceUrl.search || resourceUrl.hash) {
    problems.push(
      "MCP_OAUTH_RESOURCE_URL must not have a query string or fragment.",
    );
  }

  if (problems.length > 0 || !issuerUrl || !resourceUrl) {
    throw new Error(
      `MCP_HTTP_AUTH_MODE=${OAUTH_AUTH_MODE} is not configured:\n${problems.join("\n")}`,
    );
  }

  return {
    issuer,
    resource: resourceUrl,
    requiredScopes: (env.MCP_OAUTH_REQUIRED_SCOPES || "")
      .split(/[\s,]+/)
      .filter(Boolean),
  };
}

/**
 * Where an identity provider may publish its metadata, in the order the MCP
 * authorization specification tells clients to try them.
 */
export function issuerMetadataUrls(issuer: string): string[] {
  const { origin, pathname } = new URL(issuer);
  const path = pathname.replace(/\/+$/, "");
  if (!path) {
    return [
      `${origin}/.well-known/oauth-authorization-server`,
      `${origin}/.well-known/openid-configuration`,
    ];
  }
  return [
    `${origin}/.well-known/oauth-authorization-server${path}`,
    `${origin}/.well-known/openid-configuration${path}`,
    `${origin}${path}/.well-known/openid-configuration`,
  ];
}

/** The identity provider answered, but not as the configured issuer. */
class IssuerConfigurationError extends Error {}

/**
 * Ask the identity provider where its signing keys are. The provider's
 * metadata must name the configured issuer exactly; otherwise a different
 * provider could be answering at that address.
 */
async function discoverKeysUrl(issuer: string): Promise<URL> {
  const tried: string[] = [];
  for (const url of issuerMetadataUrls(issuer)) {
    let metadata: any;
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

    if (typeof metadata?.issuer !== "string") {
      // Not a metadata document: a gateway may answer any path with JSON.
      tried.push(`${url} (no issuer in the document)`);
      continue;
    }
    if (metadata.issuer !== issuer) {
      throw new IssuerConfigurationError(
        `The identity provider at ${url} calls itself ${JSON.stringify(metadata?.issuer)}, not "${issuer}". Set MCP_OAUTH_ISSUER to exactly the provider's value, including any trailing slash.`,
      );
    }
    const keysUrl =
      typeof metadata.jwks_uri === "string"
        ? parseUrl(metadata.jwks_uri)
        : undefined;
    if (
      !keysUrl ||
      (keysUrl.protocol !== "https:" &&
        !(keysUrl.protocol === "http:" && isLocalHostname(keysUrl.hostname)))
    ) {
      throw new IssuerConfigurationError(
        `The identity provider's metadata at ${url} has no usable https:// jwks_uri, so its tokens cannot be verified.`,
      );
    }
    return keysUrl;
  }
  throw new Error(
    `Could not read the identity provider's metadata. Tried: ${tried.join("; ")}`,
  );
}

type IssuerKeys = ReturnType<typeof createRemoteJWKSet>;

/**
 * The identity provider's signing keys, found once and then kept. The key
 * set itself refreshes when a token names a key it has not seen, which is how
 * key rotation at the provider is picked up.
 */
function createIssuerKeyLookup(issuer: string): () => Promise<IssuerKeys> {
  let keys: IssuerKeys | undefined;
  let pending: Promise<IssuerKeys> | undefined;
  let lastFailure: { at: number; error: unknown } | undefined;

  return () => {
    if (keys) {
      return Promise.resolve(keys);
    }
    if (pending) {
      return pending;
    }
    if (lastFailure && Date.now() - lastFailure.at < KEY_LOOKUP_RETRY_MS) {
      return Promise.reject(lastFailure.error);
    }
    pending = discoverKeysUrl(issuer)
      .then((keysUrl) => {
        keys = createRemoteJWKSet(keysUrl, {
          timeoutDuration: IDENTITY_PROVIDER_TIMEOUT_MS,
        });
        return keys;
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

/** The token is not the problem: the provider's keys could not be fetched. */
export class IdentityProviderUnavailableError extends Error {}

function withoutTrailingSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

/**
 * The audience values that mean "this server": its URL with and without one
 * trailing slash. The SDK compares resources the same way.
 */
function acceptedAudiences(resource: URL): string[] {
  const bare = withoutTrailingSlash(resource.href);
  return [bare, `${bare}/`];
}

function scopesOf(payload: JWTPayload): string[] {
  // "scope" is a space-separated string (RFC 9068). Some providers send
  // "scp" instead, as a string or a list.
  const raw = payload.scope ?? payload.scp;
  if (typeof raw === "string") {
    return raw.split(" ").filter(Boolean);
  }
  if (Array.isArray(raw)) {
    return raw.filter((scope): scope is string => typeof scope === "string");
  }
  return [];
}

function stringClaim(payload: JWTPayload, name: string): string | undefined {
  const value = payload[name];
  return typeof value === "string" && value ? value : undefined;
}

function createHintLog(): (key: string, message: string) => void {
  const lastPrinted = new Map<string, number>();
  return (key, message) => {
    const now = Date.now();
    if (now - (lastPrinted.get(key) ?? -Infinity) < HINT_INTERVAL_MS) {
      return;
    }
    lastPrinted.set(key, now);
    console.error(`[MCP] OAuth: ${message}`);
  };
}

function invalidToken(description: string): OAuthError {
  return new OAuthError(OAuthErrorCode.InvalidToken, description);
}

/**
 * Checks access tokens for the SDK's bearer helpers. A token that fails any
 * check is refused with `invalid_token`; the operator hints explain the two
 * failures that usually mean the identity provider is set up differently
 * from this server. Hints never include the token.
 */
export function createAccessTokenVerifier(
  settings: OAuthSettings,
  issuerKeys: () => Promise<IssuerKeys> = createIssuerKeyLookup(
    settings.issuer,
  ),
): OAuthTokenVerifier {
  const audiences = acceptedAudiences(settings.resource);
  const hint = createHintLog();

  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      let keys: IssuerKeys;
      try {
        keys = await issuerKeys();
      } catch (error) {
        throw new IdentityProviderUnavailableError(
          error instanceof Error ? error.message : String(error),
        );
      }

      let payload: JWTPayload;
      try {
        ({ payload } = await jwtVerify(token, keys, {
          issuer: settings.issuer,
          audience: audiences,
          algorithms: ACCEPTED_ALGORITHMS,
          requiredClaims: ["exp"],
          clockTolerance: CLOCK_TOLERANCE_SECONDS,
        }));
      } catch (error) {
        if (error instanceof joseErrors.JWTExpired) {
          throw invalidToken("Token has expired");
        }
        if (error instanceof joseErrors.JWTClaimValidationFailed) {
          // The signature was already verified, so these claims come from
          // the configured identity provider.
          if (error.claim === "aud") {
            hint(
              "audience",
              `refused a token issued for ${JSON.stringify(error.payload?.aud ?? null).slice(0, 300)}. This server accepts only tokens issued for ${settings.resource.href} (MCP_OAUTH_RESOURCE_URL). Register that URL with the identity provider as the API identifier, and check that the provider honours the "resource" parameter MCP clients send.`,
            );
            throw invalidToken("Token was not issued for this server");
          }
          if (error.claim === "iss") {
            throw invalidToken(
              "Token was issued by a different identity provider",
            );
          }
          throw invalidToken(`Token failed the "${error.claim}" check`);
        }
        if (
          error instanceof joseErrors.JWSInvalid ||
          error instanceof joseErrors.JWTInvalid
        ) {
          hint(
            "not-jwt",
            `refused an access token that is not a signed JWT. Identity providers issue such tokens when the sign-in request names no API they know. Register ${settings.resource.href} with the identity provider as an API, and check that the provider honours the "resource" parameter MCP clients send.`,
          );
          throw invalidToken("Token is not a signed JWT");
        }
        if (error instanceof joseErrors.JOSEAlgNotAllowed) {
          throw invalidToken("Token signing algorithm is not accepted");
        }
        if (
          error instanceof joseErrors.JWSSignatureVerificationFailed ||
          error instanceof joseErrors.JWKSNoMatchingKey ||
          error instanceof joseErrors.JWKSMultipleMatchingKeys
        ) {
          throw invalidToken("Token signature could not be verified");
        }
        if (
          error instanceof joseErrors.JWKSTimeout ||
          !(error instanceof joseErrors.JOSEError) ||
          error.code === "ERR_JOSE_GENERIC"
        ) {
          // The keys could not be fetched: a network failure or a non-200
          // answer from the provider's key endpoint.
          throw new IdentityProviderUnavailableError(
            error instanceof Error ? error.message : String(error),
          );
        }
        throw invalidToken("Token could not be verified");
      }

      const audience = (
        Array.isArray(payload.aud) ? payload.aud : [payload.aud]
      ).find((value) => value !== undefined && audiences.includes(value));

      return {
        token,
        clientId:
          stringClaim(payload, "azp") ??
          stringClaim(payload, "client_id") ??
          stringClaim(payload, "cid") ??
          stringClaim(payload, "appid") ??
          "unknown",
        scopes: scopesOf(payload),
        expiresAt: payload.exp,
        resource: audience ? new URL(audience) : undefined,
        extra: { subject: stringClaim(payload, "sub") },
      };
    },
  };
}

/** The RFC 9728 document that tells clients where to sign in. */
export function protectedResourceMetadata(
  settings: OAuthSettings,
): Record<string, unknown> {
  return {
    resource: settings.resource.href,
    authorization_servers: [settings.issuer],
    bearer_methods_supported: ["header"],
    ...(settings.requiredScopes.length > 0
      ? { scopes_supported: settings.requiredScopes }
      : {}),
    resource_name: "InfluxDB 3 MCP Server",
  };
}

/** The HTTP answer that refuses a request. */
export interface OAuthRefusal {
  status: number;
  headers: Record<string, string>;
  body: string;
}

async function refusal(response: {
  status: number;
  headers: Iterable<[string, string]>;
  text(): Promise<string>;
}): Promise<OAuthRefusal> {
  return {
    status: response.status,
    headers: Object.fromEntries(response.headers),
    body: await response.text(),
  };
}

export interface OAuthGate {
  settings: OAuthSettings;
  /** Request paths that answer with the protected resource metadata. */
  metadataPaths: Set<string>;
  metadata: Record<string, unknown>;
  /**
   * Check a request's Authorization header. Resolves to the verified caller,
   * or to the HTTP answer that refuses the request.
   */
  authenticate(
    authorizationHeader: string | undefined,
  ): Promise<{ caller: AuthInfo } | { refusal: OAuthRefusal }>;
  /** Look up the identity provider's keys now, so a mistake shows at startup. */
  warmUp(): Promise<void>;
}

export function createOAuthGate(settings: OAuthSettings): OAuthGate {
  const issuerKeys = createIssuerKeyLookup(settings.issuer);
  const verifier = createAccessTokenVerifier(settings, issuerKeys);
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(
    settings.resource,
  );
  const challenge = {
    requiredScopes: settings.requiredScopes,
    resourceMetadataUrl,
  };
  const hint = createHintLog();

  // RFC 9728 puts the document under the well-known prefix followed by the
  // resource's own path. Clients fall back to the bare prefix, and a proxy
  // may publish this server under another path than the local /mcp.
  const metadataPaths = new Set([
    PROTECTED_RESOURCE_PATH,
    `${PROTECTED_RESOURCE_PATH}/mcp`,
    new URL(resourceMetadataUrl).pathname,
  ]);

  return {
    settings,
    metadataPaths,
    metadata: protectedResourceMetadata(settings),

    async authenticate(authorizationHeader) {
      try {
        const caller = await verifyBearerToken(authorizationHeader, {
          verifier,
          expectedResource: settings.resource,
          ...challenge,
        });
        return { caller };
      } catch (error) {
        if (error instanceof IdentityProviderUnavailableError) {
          hint(
            "provider-unavailable",
            `cannot verify tokens: ${error.message}`,
          );
          return {
            refusal: {
              status: 503,
              headers: {
                "content-type": "application/json",
                "retry-after": "10",
              },
              body: JSON.stringify({
                error: "temporarily_unavailable",
                error_description:
                  "The server cannot reach its identity provider to verify tokens",
              }),
            },
          };
        }
        return {
          refusal: await refusal(bearerAuthChallengeResponse(error, challenge)),
        };
      }
    },

    async warmUp() {
      try {
        await issuerKeys();
      } catch (error) {
        if (error instanceof IssuerConfigurationError) {
          throw error;
        }
        console.error(
          `[MCP] WARNING: could not reach the identity provider at startup; sign-in will fail until it answers. ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  };
}
