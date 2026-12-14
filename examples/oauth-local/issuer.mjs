// A local test identity provider for trying the HTTP transport's oauth mode.
// Not for production: it signs a token for anyone who runs it.
//
// It serves issuer metadata and one RS256 signing key on 127.0.0.1, signs one
// access token for --resource, and writes it to --token-file. It never prints
// the token. It runs until stopped.
//
//   node examples/oauth-local/issuer.mjs --resource http://127.0.0.1:3000/mcp
//
// Options:
//   --resource URL     the server's MCP_OAUTH_RESOURCE_URL (required)
//   --port N           port to listen on; 0 picks a free one (default 9000)
//   --token-file PATH  where to write the access token (default access-token.txt)
//   --ready-file PATH  where to write the issuer URL once listening (optional)
//   --subject S        the token's sub claim (default demo-user)
//   --client-id C      the token's azp claim (default demo-client)
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

const { values } = parseArgs({
  options: {
    resource: { type: "string" },
    port: { type: "string", default: "9000" },
    "token-file": { type: "string", default: "access-token.txt" },
    "ready-file": { type: "string" },
    subject: { type: "string", default: "demo-user" },
    "client-id": { type: "string", default: "demo-client" },
  },
});
if (!values.resource) {
  console.error("--resource is required: the server's MCP_OAUTH_RESOURCE_URL");
  process.exit(2);
}

const { publicKey, privateKey } = await generateKeyPair("RS256");
const jwk = {
  ...(await exportJWK(publicKey)),
  kid: "local-key-1",
  alg: "RS256",
  use: "sig",
};

let issuer = "";
const server = createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://localhost").pathname;
  const send = (body) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (
    path === "/.well-known/oauth-authorization-server" ||
    path === "/.well-known/openid-configuration"
  ) {
    send({ issuer, jwks_uri: `${issuer}jwks.json` });
    return;
  }
  if (path === "/jwks.json") {
    send({ keys: [jwk] });
    return;
  }
  res.writeHead(404).end();
});

server.listen(Number(values.port), "127.0.0.1", async () => {
  issuer = `http://127.0.0.1:${server.address().port}/`;
  const token = await new SignJWT({ azp: values["client-id"] })
    .setProtectedHeader({ alg: "RS256", kid: jwk.kid })
    .setIssuer(issuer)
    .setAudience(values.resource)
    .setSubject(values.subject)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(privateKey);
  writeFileSync(values["token-file"], token, { mode: 0o600 });
  if (values["ready-file"]) {
    writeFileSync(values["ready-file"], issuer);
  }
  console.error(
    `Issuer ${issuer} is running. An access token for ${values.resource}, valid for 1 hour, is in ${values["token-file"]}. Stop with Ctrl-C.`,
  );
});
