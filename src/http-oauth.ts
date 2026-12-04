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

export const OAUTH_AUTH_MODE = "oauth";

const PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource";

const ACCEPTED_PUBLIC_KEY_ALGORITHMS = [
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
const ISSUER_DISCOVERY_RETRY_MS = 10_000;
const MIN_OPERATOR_HINT_INTERVAL_MS = 60_000;
const JWT_CLOCK_TOLERANCE_SECONDS = 30;

export interface OAuthSettings {
  issuer: string;
  resource: URL;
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

class IssuerConfigurationError extends Error {}

async function discoverKeysUrl(issuer: string): Promise<URL> {
  const tried: string[] = [];
  for (const url of issuerMetadataUrls(issuer)) {
    let metadata: { issuer?: unknown; jwks_uri?: unknown } | null;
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

type SigningKeyResolver = ReturnType<typeof createRemoteJWKSet>;

function createIssuerKeyResolverLookup(
  issuer: string,
): () => Promise<SigningKeyResolver> {
  let resolver: SigningKeyResolver | undefined;
  let pending: Promise<SigningKeyResolver> | undefined;
  let lastFailure: { at: number; error: unknown } | undefined;

  return () => {
    if (resolver) {
      return Promise.resolve(resolver);
    }
    if (pending) {
      return pending;
    }
    if (
      lastFailure &&
      Date.now() - lastFailure.at < ISSUER_DISCOVERY_RETRY_MS
    ) {
      return Promise.reject(lastFailure.error);
    }
    pending = discoverKeysUrl(issuer)
      .then((keysUrl) => {
        resolver = createRemoteJWKSet(keysUrl, {
          timeoutDuration: IDENTITY_PROVIDER_TIMEOUT_MS,
        });
        return resolver;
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

class IdentityProviderUnavailableError extends Error {}

function withoutTrailingSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

function acceptedAudiences(resource: URL): string[] {
  const bare = withoutTrailingSlash(resource.href);
  return [bare, `${bare}/`];
}

function scopesOf(payload: JWTPayload): string[] {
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
    if (
      now - (lastPrinted.get(key) ?? -Infinity) <
      MIN_OPERATOR_HINT_INTERVAL_MS
    ) {
      return;
    }
    lastPrinted.set(key, now);
    console.error(`[MCP] OAuth: ${message}`);
  };
}

function invalidToken(description: string): OAuthError {
  return new OAuthError(OAuthErrorCode.InvalidToken, description);
}

function createAccessTokenVerifier(
  settings: OAuthSettings,
  getSigningKeyResolver: () => Promise<SigningKeyResolver>,
): OAuthTokenVerifier {
  const audiences = acceptedAudiences(settings.resource);
  const hint = createHintLog();

  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      let resolveSigningKey: SigningKeyResolver;
      try {
        resolveSigningKey = await getSigningKeyResolver();
      } catch (error) {
        throw new IdentityProviderUnavailableError(
          error instanceof Error ? error.message : String(error),
        );
      }

      let payload: JWTPayload;
      try {
        ({ payload } = await jwtVerify(token, resolveSigningKey, {
          issuer: settings.issuer,
          audience: audiences,
          algorithms: ACCEPTED_PUBLIC_KEY_ALGORITHMS,
          requiredClaims: ["exp"],
          clockTolerance: JWT_CLOCK_TOLERANCE_SECONDS,
        }));
      } catch (error) {
        if (error instanceof joseErrors.JWTExpired) {
          throw invalidToken("Token has expired");
        }
        if (error instanceof joseErrors.JWTClaimValidationFailed) {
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

function protectedResourceMetadata(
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

interface OAuthRefusal {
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

interface OAuthGate {
  settings: OAuthSettings;
  metadataForPath(path: string): Record<string, unknown> | undefined;
  authenticate(
    authorizationHeader: string | undefined,
  ): Promise<
    | { caller: AuthInfo; identity: { subject?: string; clientId: string } }
    | { refusal: OAuthRefusal }
  >;
  checkIssuerMetadata(): Promise<void>;
}

export function createOAuthGate(settings: OAuthSettings): OAuthGate {
  const getSigningKeyResolver = createIssuerKeyResolverLookup(settings.issuer);
  const verifier = createAccessTokenVerifier(settings, getSigningKeyResolver);
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(
    settings.resource,
  );
  const challenge = {
    requiredScopes: settings.requiredScopes,
    resourceMetadataUrl,
  };
  const hint = createHintLog();

  const metadataPaths = new Set([
    PROTECTED_RESOURCE_PATH,
    `${PROTECTED_RESOURCE_PATH}/mcp`,
    new URL(resourceMetadataUrl).pathname,
  ]);
  const metadata = protectedResourceMetadata(settings);

  return {
    settings,
    metadataForPath(path) {
      return metadataPaths.has(path) ? metadata : undefined;
    },

    async authenticate(authorizationHeader) {
      try {
        const caller = await verifyBearerToken(authorizationHeader, {
          verifier,
          expectedResource: settings.resource,
          ...challenge,
        });
        const subject = caller.extra?.subject;
        return {
          caller,
          identity: {
            subject: typeof subject === "string" ? subject : undefined,
            clientId: caller.clientId,
          },
        };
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

    async checkIssuerMetadata() {
      try {
        await getSigningKeyResolver();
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
