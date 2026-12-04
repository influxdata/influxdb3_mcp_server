# Try OAuth sign-in locally

This example runs the HTTP transport in `oauth` mode on your own machine,
with no identity provider account.
`issuer.mjs` stands in for the identity provider.
It publishes issuer metadata and a signing key,
and it signs one access token for the server.

Use the example to see how the mode behaves:

- the `401` response and the metadata that a client follows
- a tool call with an access token
- the caller in tool-call telemetry

To sign in for real, use a hosted identity provider.
See [OAuth sign-in](../../README.md#oauth-sign-in-oauth) in the README.

> [!WARNING]
> `issuer.mjs` signs a valid token for anyone who runs it.
> Use it only on your own machine.
> The server accepts a plain `http://` issuer only on localhost.

## Run the example

Run these steps from the repository root.
You need Node.js and pnpm.

1. Start the [sensor-temperature demo](../sensor-temperature/README.md),
   and seed it.
   The demo serves InfluxDB 3 Core on port 8181 with the token `apiv3_sensor_demo`.
2. Install and build the server:

   ```sh
   pnpm install && pnpm run build
   ```

3. In one terminal, start the issuer.
   It writes the access token to `access-token.txt`.

   ```sh
   node examples/oauth-local/issuer.mjs --resource http://127.0.0.1:3000/mcp
   ```

4. In a second terminal, start the server in `oauth` mode:

   ```sh
   MCP_TRANSPORT=http MCP_HTTP_AUTH_MODE=oauth MCP_HTTP_PORT=3000 \
     MCP_OAUTH_ISSUER=http://127.0.0.1:9000/ \
     MCP_OAUTH_RESOURCE_URL=http://127.0.0.1:3000/mcp \
     INFLUX_DB_INSTANCE_URL=http://localhost:8181 \
     INFLUX_DB_TOKEN=apiv3_sensor_demo INFLUX_DB_PRODUCT_TYPE=core \
     MCP_LOG_TOOL_CALLS=true \
     node build/index.js
   ```

   The server logs that it accepts tokens from `http://127.0.0.1:9000/`
   issued for `http://127.0.0.1:3000/mcp`.

## Check the behavior

Run these commands from the repository root, in a third terminal.

A request without a token gets a `401` response.
Its `WWW-Authenticate` header points to the server's protected resource metadata.

```sh
curl -si -X POST http://127.0.0.1:3000/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | head -5
```

The metadata names the issuer.
A client starts sign-in at that issuer.

```sh
curl -s http://127.0.0.1:3000/.well-known/oauth-protected-resource/mcp
```

With the access token, a tool call succeeds:

```sh
curl -s -X POST http://127.0.0.1:3000/mcp \
  -H "authorization: Bearer $(cat access-token.txt)" \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_databases","arguments":{}}}'
```

The response lists `sensor_demo`.
The server writes a telemetry line for the call to its stderr.
That line has `"caller_sub":"demo-user"` and `"caller_client_id":"demo-client"`.
The client never receives the InfluxDB token,
and the server never sends the access token to InfluxDB.

## Use an MCP client

To use an MCP client instead of `curl`,
give the client the URL `http://127.0.0.1:3000/mcp`
and the header `Authorization: Bearer <contents of access-token.txt>`.
The token expires after one hour.
Restart the issuer to get a new token.

A client without a token gets the `401` response,
and tries to sign in at the issuer.
`issuer.mjs` has no sign-in pages, so that sign-in fails.

## Clean up

Stop the server and the issuer with Ctrl-C.
Delete `access-token.txt`.
