# Changelog

This changelog records all notable changes to the official InfluxDB 3 MCP Server.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.2.0]

### Added

- `query_sql` and `query_influxql` limit the size of the rows they return, in
  addition to `maxRows`. `INFLUX_MCP_QUERY_MAX_CHARS` sets the limit in
  characters of the serialized rows (default `50000`, `0` turns it off). The
  server drops whole rows from the end, never part of a row. The result then
  reports `metadata.completeness: "capped"` with the new
  `metadata.cap_source: "size_bound"`, `metadata.cap` set to the character
  limit, and a `result_size_limit` warning. When the first row alone is over
  the limit, `rows` is empty and `access_outcome` is `data`. Clients that
  switch on `cap_source` must accept the new value.
- Optional result size cap for the deprecated `execute_query`. It is off by
  default, and `execute_query` returns exactly what it did before.
  `INFLUX_MCP_EXECUTE_QUERY_MAX_ROWS` and `INFLUX_MCP_EXECUTE_QUERY_MAX_CHARS`
  turn it on. A cut result starts with a `RESULT TRUNCATED` notice.

- Per-user InfluxDB access in the HTTP transport's `oauth` mode, for InfluxDB
  3 Enterprise with OAuth user authentication. When
  `MCP_OAUTH_INFLUXDB_AUDIENCE` is set, the server exchanges each caller's
  verified access token at the identity provider for one issued for InfluxDB
  and for the same person (RFC 8693 token exchange), and reaches InfluxDB
  with that token, so each person's Enterprise role applies. It needs
  `MCP_OAUTH_CLIENT_ID` and `MCP_OAUTH_CLIENT_SECRET`, and takes optional
  `MCP_OAUTH_INFLUXDB_SCOPES`. The server ignores `INFLUX_DB_TOKEN` in this
  configuration and never falls back to a shared token: a failed exchange
  refuses the request with `503`, `401`, or `403`. Exchanged tokens are kept
  in memory until shortly before they expire. Without
  `MCP_OAUTH_INFLUXDB_AUDIENCE`, `oauth` mode behaves as before. See
  "Per-user InfluxDB access" in the README.
- With per-user InfluxDB access, InfluxDB's refusals name the person's own
  InfluxDB user. A `401` is `influxdb_identity_rejected` with
  `recovery: "none"`, not `credential_invalid`: InfluxDB has no user with the
  person's OAuth ID, or its issuer or audience doesn't match the server's.
  A `403` keeps `not_found_or_denied`, and `error.fix` says that InfluxDB
  checked the person's roles. Tests answer from responses recorded from
  InfluxDB 3 Enterprise 3.12.3 (`tests/fixtures/oauth-roles-3.12.3.json`).
- OAuth sign-in for the HTTP transport: `MCP_HTTP_AUTH_MODE=oauth`. The
  server acts as an OAuth resource server, as the MCP authorization
  specification describes. Clients sign in with your identity provider, named
  by `MCP_OAUTH_ISSUER`, and the server accepts only signed JWT access tokens
  that the provider issued for `MCP_OAUTH_RESOURCE_URL`. It checks signature,
  issuer, expiry, audience, and any `MCP_OAUTH_REQUIRED_SCOPES` on every
  request, and serves the protected resource metadata that tells clients
  where to sign in. A client's token is never sent to InfluxDB: the server
  uses the InfluxDB token in its own environment, so every signed-in person
  has that token's permissions. Tool-call telemetry records `caller_sub`
  when the token includes a subject and sets `caller_client_id` to
  `unknown` when the token has no recognized client ID claim. See "OAuth
  sign-in" in the README.
- Runtime dependency `jose` 6.2.19, which verifies token signatures.
- `examples/oauth-local`: try `oauth` mode on your own machine with a local
  test issuer instead of an identity provider account. The README's Auth0
  steps now include the same setup with the Auth0 CLI.
- `scripts/e2e/run-http-case.mjs` runs one HTTP transport or OAuth agent
  eval case through Claude Code and records it, and
  `scripts/e2e/replay-query.mjs` compares one query over stdio and HTTP. See
  "Scripted HTTP and OAuth runs" in `AGENT_E2E_TESTS.md`.
- Experimental Streamable HTTP transport, selected with `MCP_TRANSPORT=http`,
  so that MCP clients on other machines can connect to one shared server at
  `/mcp`. The server keeps no session and serves each request on its own. It
  serves clients of the MCP `2026-07-28` revision and of earlier revisions.
  `MCP_HTTP_AUTH_MODE` is required. In the `influxdb-token-passthrough` mode
  each client sends its own InfluxDB token as a
  bearer token, and the server keeps no InfluxDB credential and ignores tokens
  in its environment. This mode doesn't follow the MCP authorization
  specification, and is for trusted networks such as air-gapped sites. The
  tool profile defaults to `readonly` in HTTP mode. The server refuses to
  start if tokens would travel unencrypted to another machine, unless
  `MCP_HTTP_ALLOW_PLAINTEXT_LISTENER` or `MCP_HTTP_ALLOW_PLAINTEXT_INFLUXDB`
  allows it. The stdio transport is unchanged and remains the default. See
  "Optional HTTP transport" in the README.
- Runtime dependency `@modelcontextprotocol/node` 2.1.2, which connects the
  MCP SDK's HTTP handler to Node's HTTP server.

### Changed

- `write_line_protocol` rejects `data` that has no line protocol records, such
  as an empty string or only comments, with `invalid_arguments`. Before, it
  sent the request and reported success, and InfluxDB 3 Enterprise created the
  named database if it didn't exist.
- `write_line_protocol` resends a write that InfluxDB refused
  (`write_unavailable` for a 429 or 503, and `write_connection_refused`)
  unless InfluxDB reports rejected lines. It waits 1 second, then 2 seconds, or uses a
  `Retry-After` of up to 5 seconds. Nothing was stored, so a resend can't
  store a second copy. An agent can't wait between calls, and in the 2.1.0
  evals it resent at once. When every attempt is refused, these errors now
  have `recovery: "none"` and say not to resend in the same turn
  ([#163](https://github.com/influxdata/influxdb3_mcp_server/issues/163)).
- Every write error now has a `write` object with `stored`: `none` when
  InfluxDB refused the request, `unknown` when the outcome isn't known.
  Before, only errors that listed rejected lines had one, and an agent read
  `access_outcome: "unknown"` as an unknown write outcome. `write.attempts`
  is new, and present when the server resent the request
  ([#164](https://github.com/influxdata/influxdb3_mcp_server/issues/164)).
- Write errors that say to check which rows arrived now name `query_sql`
  and what to match: the table, tag values, and time. For lines without a
  timestamp they say a query can't prove which rows came from this write,
  and to ask the user. The `write_line_protocol` description and `get_help`
  recommend a timestamp on every line
  ([#160](https://github.com/influxdata/influxdb3_mcp_server/issues/160)).
- The MCP SDK moved from `@modelcontextprotocol/sdk` 1.32.0 to its 2.x
  packages: `@modelcontextprotocol/server` 2.4.0 at runtime, and
  `@modelcontextprotocol/client` 2.4.0 for tests and the smoke script.
  The server still speaks MCP protocol versions up to `2025-11-25` over
  stdio. Tools, resources, prompts, and their responses are unchanged.
- A `tools/call` request with no tool `name` now gets JSON-RPC error
  `-32602` (invalid params) instead of `-32603` (internal error).

### Fixed

- `get_help` now describes its zero-argument interface. For a missing Cloud
  Serverless DBRP mapping, `error.fix` explains when to use SQL and when
  to ask an operator for a mapping.
- Updated the locked `follow-redirects` dependency to 1.16.2.

## [2.1.0]

### Added

- When `write_line_protocol` fails, `structuredContent` uses the same error
  envelope as the query tools.
  It includes `ok: false`, `error.code`, `error.recovery`,
  `error.retryable`, `error.fix`, and `error.status`.
  When the server sends `Retry-After`, the envelope includes `error.retry_after_ms`.
  The first text block keeps its `Error: <message>` format, followed by a
  line that says what to do next. A second text block holds the envelope as
  JSON, for clients that don't pass `structuredContent` to the model.
- When a write rejects specific lines, the envelope includes a `write` object.
  Its `rejected_lines` field lists line numbers and errors for up to 100 lines.
  Its `stored` field reports whether the server wrote the other lines
  (`some`), wrote nothing (`none`), or gave too little information to tell
  (`unknown`).
- Cloud Dedicated and Cloud Serverless partial writes get the same `write`
  object. Both products store the valid lines of an `/api/v2/write` batch
  and return a `400` with `influxdata-partial-write: true`, naming each
  rejected line in the message. That `400` is now `write_lines_rejected`
  with `stored: "some"`, so an agent resends only the rejected lines instead
  of the whole batch. When the message names no `line N:`, `stored` is
  `unknown`, because the rejected lines can't be told apart from the stored ones.
- The `acceptPartial` and `noSync` descriptions of `write_line_protocol` say
  that only Core and Enterprise use them.
- Write failures return the following error codes.
  - `write_lines_rejected`
  - `write_schema_not_declared` for Enterprise explicit schema mode.
  - `write_node_not_ingest` for a node without ingest mode.
  - `write_unavailable` for HTTP 429 or 503. The server refused the write, so you can retry it.
  - `write_connection_refused` when the connection fails with a refusal. The server stored nothing, so you can retry the write.
  - `write_outcome_unknown` for a connection that closes or resets before a reply, a client timeout, or HTTP 504.
    The server might have stored the write.
    Retry only when every line has a timestamp.
    The server assigns its own time to each line without a timestamp, so resending a stored write adds a second point.
    For batches with missing timestamps, the recovery is `none`.
  - `write_too_large` for HTTP 413.
  - `write_failed`

  As with query errors, HTTP 401 returns `credential_invalid` and HTTP 403 returns `not_found_or_denied`.

- `health_check` and the status resource report `ping.cluster_uuid` when the
  server sends a `cluster-uuid` header, including on a 403 from a
  database-scoped token. It shows which cluster a run reached.

### Changed

- `INFLUX_MCP_TOOL_PROFILE=readwrite` now advertises the `readonly` tools plus
  `write_line_protocol`. Previously it exposed every operator tool, including
  database and token administration.
- The server refuses to start when `INFLUX_MCP_TOOL_PROFILE` is not
  `readonly`, `readwrite`, or `operator`. Previously any other value fell back
  to the full operator tool set. The bundled Codex development profile used
  `default` and now sets `operator`.
- Query and write errors share one set of status labels. A write `403` reads
  `Access denied or not found:`, like a query `403`, matching its
  `not_found_or_denied` code. A write `429` or `503` drops ", retry the
  write" from the label; `error.fix` says when to resend. A query `413`,
  `429`, `503`, or `504` is labelled by status instead of `Query failed:`.

### Fixed

- InfluxQL on Cloud Dedicated, Cloud Serverless, and Clustered reported a
  failed statement as success. The v1 `/query` endpoint returns a statement
  error with HTTP 200, in `results[].error`. `query_influxql` returned that
  body as one row, and schema discovery returned an empty list. Both now
  fail with the server's error.
- On Cloud Serverless, an InfluxQL `database not found` error returns
  `influxql_bucket_not_mapped`.
  Either the bucket doesn't exist or it lacks a database and retention
  policy (DBRP) mapping.
  The `/query` endpoint requires a mapping.
  The `/api/v2/write` endpoint that `write_line_protocol` uses doesn't
  create one.
  The error suggests checking the bucket name with `list_databases` or
  using `query_sql`, which requires no mapping.
  It also explains how to create a default mapping with the required
  `retention_policy`.
- `query_influxql` on Cloud Dedicated, Cloud Serverless, and Clustered
  returned the whole v1 `/query` body as one row, so `row_count` was always
  1, an empty result counted as data, and `max_rows` capped nothing. Each
  value in each series is now a row, shaped like the rows Core and
  Enterprise return: `iox::measurement`, the series tags, then the columns.
- A write that rejected several lines reported only the first. The error
  message now lists up to five, and the envelope lists up to 100.
- `write_line_protocol` error text adds a second line saying what to do
  next, such as resending only the rejected lines or pointing at an ingest
  node.
- `health_check` reports a 404 from `/health` as `endpoint_absent` instead of
  `unreachable`. InfluxDB 3 Cloud has no `/health` endpoint, so a server that
  answered was reported as unreachable. `/ping` still decides health.
- `write_line_protocol` on Cloud Dedicated failed for every write with
  "Unsupported precision". The server passed the long precision name
  (`second`) to the InfluxDB 3 client library, which accepts only `ns`, `us`,
  `ms`, and `s`. It now converts the name, as the Cloud Serverless path does.
- `query_sql` on Cloud Dedicated and Cloud Serverless dropped integer
  results such as `COUNT(*)`, and returned `ok: true` with an empty row.
  The server read results with the client library's `queryPoints()`, which
  drops a computed Int64 column
  ([influxdb3-js#979](https://github.com/InfluxCommunity/influxdb3-js/issues/979)).
  It now uses `query()`, and rows are flat, as on Core and Enterprise:
  - Integers are numbers, or strings when too large to represent exactly.
  - `time` is an ISO 8601 string.
  - Before, rows were the library's point objects, with `_time`, `_tags`,
    and `_fields` as `[type, value]` pairs.
  - The library gives timestamps in milliseconds, so they have millisecond
    precision. Only the `time` column becomes a string. Any other timestamp
    column, such as a `date_bin` result, is a number of epoch milliseconds.
    The `query_sql` description says so. Full precision is tracked in
    [#165](https://github.com/influxdata/influxdb3_mcp_server/issues/165).
- Credential redaction no longer garbles error text. It treated any word
  after "token" or "bearer" as a credential, so the 403 write advice "The
  token can't write to this database" reached the agent as "The token
  [REDACTED]'t write to this database". The same rule garbled server messages
  such as "Invalid token provided". Only a value of 20 or more characters
  after `Bearer` or `Token` is now redacted. Configured token values are
  still redacted wherever they appear.

### Known issues

- For InfluxDB Clustered, the MCP server's HTTP client skips Transport Layer
  Security (TLS) certificate verification. An intermediary could impersonate
  the server and intercept credentials or data.
- For InfluxDB Clustered, `query_sql` sends SQL to the v1 `/query` endpoint,
  which takes InfluxQL. Clustered hasn't been tested against a live cluster
  ([#166](https://github.com/influxdata/influxdb3_mcp_server/issues/166)).
- The `cloud_*_database_token` tools are listed on every product, but work
  only on Cloud Dedicated and Clustered
  ([#168](https://github.com/influxdata/influxdb3_mcp_server/issues/168)).
- The token-management tools haven't been tested on InfluxDB 3 Cloud
  ([#167](https://github.com/influxdata/influxdb3_mcp_server/issues/167)).

## [2.0.1]

### Security

- Upgrade Zod to 4.6.6 for GHSA-mrhx-c7xc-m3w5 and use its explicit string-key
  record schema for read-only query parameters.
- Update MCP SDK transitive dependencies for audit advisories: body-parser
  2.4.0 (GHSA-27r3-jxmh-p828), qs 6.17.1, fast-uri 3.1.9, and
  @hono/node-server 2.1.5. The server uses only the stdio transport and does
  not load the affected HTTP code.
- Base the Docker image on `node:24-alpine`. Node.js 24.22.1 and later update
  the built-in root store to NSS 3.131.1. The update removes "emSign ECC Root
  CA - G3" and "AAA Certificate Services", the roots that chain to eight
  eMudhra/emSign intermediate CAs with compromised keys. It also rejects chains
  that contain those intermediates' public keys.
- Require Node.js 22.23.4 or a later 22.x, 24.22.1 or a later 24.x, or 26.12.1
  or newer in `engines`. Node.js 20 is end of life and has no fixed release.
  npm/npx users must update their local Node.js.

## [2.0.0]

### Migration

- Version 2.0.0 is a major release because it changes existing tool response
  contracts, including query result envelopes, health-check output, and
  validation errors. Clients that parse these responses must adapt to the
  structured results and [read-only output contract](docs/read-only-output-contract.md).
  Telemetry consumers must also adapt to the changed event fields described below.
  These breaking contract changes require a major version under Semantic
  Versioning. InfluxDB 3.12.1 compatibility alone would not require a major release.
- Read-only query results report completeness and caps. A successful request
  does not by itself establish a complete answer.
- Dependency updates include MCP SDK 1.32.0, Hono 4.13.13,
  follow-redirects 1.16.1, and Vite 8.3.5. Vitest 4.1.12 and
  ip-address 10.7.4 resolve the remaining dependency audit findings.

### Deprecated

- `execute_query` is deprecated in 2.0.0. Use `query_sql` for bounded,
  read-only SQL queries with structured results and completeness metadata.
  `execute_query` remains available with unchanged behavior for existing clients.
  Removal requires a future major release after at least 90 days or two
  InfluxDB 3 minor releases, whichever is longer.

### Changed

- Development, CI, Docker builds, and release packaging use the pinned pnpm
  version and `pnpm-lock.yaml`. Packages continue to publish to the npm registry.
- Core and Enterprise table descriptions and investigations report observed
  column roles from `system.influxdb_schema`. When the credential can read
  `_internal`, they also report schema mode and deletion flags with catalog
  provenance. Unavailable metadata remains `unknown`. Tombstone warnings
  recognize the observed `-YYYYMMDDTHHMMSS` suffix and remain advisory.
  Investigation reserves up to three schema requests per table.
- `query_sql` and `query_influxql` report `metadata.completeness` as
  `complete`, `capped`, or `interrupted`. A capped result also carries `cap`
  and `cap_source` (`server_bound` or `query_limit`). `truncated` remains and
  equals `completeness !== "complete"`.
- A result cut by `maxRows` is now reported as capped. The server asks for
  one row more than `maxRows` to detect it. Before, a capped result always
  read as complete.
- A response that ends before the result is complete now returns
  `ok: false` with the `query_interrupted` code, plus the whole rows received
  for JSON. This includes a connection dropped right after the `200`
  headers, which Core and Enterprise 3.11.7 do when a query runs out of
  memory, and an empty JSON body. Before, a response cut off mid-row could
  return `ok: true` with no rows.
- The `format` field reports the format the server returned. A
  `format_mismatch` warning says when it differs from the one requested.
- The read-only query tools return `json`, `jsonl`, or `csv` on Core and
  Enterprise, and `json` elsewhere. Other formats are refused before the
  query runs with `unsupported_query_format` and a `supported_formats` list.
  CSV and JSONL results are bounded and counted by record.
- `query_influxql` on Cloud Serverless, Cloud Dedicated, and Clustered
  refuses non-JSON formats instead of returning JSON labeled with the
  requested format (#84).
- `timeoutMs` on Flight SQL queries, and Flight parameters the client can't
  send, are refused with `unsupported_query_option`.
- `get_help` gains a "READING QUERY RESULTS" section, and the query tool
  descriptions point to it (#131).
- The `query_influxql` description shows the regex field form the parser
  accepts, `SELECT /pattern/ FROM m`. A type suffix such as
  `/pattern/::field` fails to parse on 3.11.7 and 3.12.1.
- Query and discovery errors retain structured access and recovery outcomes.
  A `403` reports `not_found_or_denied`, because a token without access gets
  `403` whether or not the database exists. A `404` reports `not_found`. A
  SQL query that names an unknown table (`400`) reports
  `recovery: fix_reference`. A query sent to an Enterprise ingest-only node reports
  `recovery: change_endpoint`. A query that runs out of server memory
  (`500` on Core 3.12.1, `429` on Enterprise) reports `recovery: narrow`,
  with a hint to shorten the time range, select fewer columns, or
  aggregate. Health checks return JSON and distinguish
  credential denial from endpoint failure. SDK initialization alone no
  longer establishes server health.
- Telemetry events log `completeness` and `cap_source` in place of
  `truncated`, so a result that filled its own `LIMIT` no longer reads as
  cut off.
- Investigation preserves per-table failures, reports table truncation and a
  request budget, and samples the newest rows within a configurable time window.
  Unknown metadata remains explicit; possible tombstones stay visible with a
  warning. Cardinality estimation returns `unsupported_option`.
- Read-only query tools accept `database` and `query` aliases. Argument
  validation returns structured, logged `invalid_arguments` tool errors.
- `EXPLAIN ANALYZE` applies query bounds and reports that it executes the query.

### Fixed

- `query_sql` and `query_influxql` advertise input schemas without top-level
  combinators so Claude Code can load both tools.
  Both canonical and alias argument names remain accepted.
  Runtime validation rejects missing or conflicting alias pairs before querying.
- The read-only safety check no longer refuses queries whose string literals
  or quoted identifiers contain a write keyword or a semicolon, for example
  `SELECT 'DROP TABLE metrics' AS note`. A `--` inside a string literal no
  longer hides the rest of the line from the check.
- An error response with an empty body, such as a 3.12.1 `403`, now carries
  the HTTP client's message instead of an empty one.

### Verification limits

- Other server failures report `recovery: none` until each one's recovery
  is classified.
- User JWT roles and catalog metadata were verified on Enterprise and Core
  3.12.1 as applicable. Server timeout/backpressure classifications, partial
  per-table denial, and failures after streaming begins retain their documented
  verification limits. Synthetic protocol cases establish contracts only.

## [1.4.2] - 2026-09-28

### Fixed

- Core connections no longer advertise `create_resource_token` or
  `list_resource_tokens`.
  InfluxDB 3 Core doesn't support resource tokens.
- Resource-token service validation now accepts only InfluxDB 3 Enterprise.
- `get_help` now states that InfluxDB 3 supports SQL and InfluxQL.
  Flux is not supported.
- `get_help` distinguishes MCP query tool names from HTTP endpoint paths.
  The server selects the transport and endpoint for the configured product.
- InfluxQL endpoint guidance now identifies both `/api/v3/query_influxql`
  and the v1-compatible `/query` endpoint for Core, Enterprise, and InfluxDB 3 Cloud.
  Cloud Serverless, Cloud Dedicated, and Clustered use the v1 `/query` endpoint.

### Added

- `create_admin_token` accepts an optional `expiry_secs` value for Core and
  Enterprise named admin tokens.
- Core integration CI now runs against the fixed `influxdb:3.11.5-core` image.
- Stable releases register the npm package in the official MCP Registry as
  `io.github.influxdata/influxdb3-mcp-server` after npm publishing succeeds.
- CI validates registry metadata and checks package identity and version
  consistency. The release job verifies the exact registered version.

### Release verification

Complete these checks before declaring `v1.4.2` fully published:

- [ ] Before tagging, pass CI's metadata validation and version checks.
- [ ] **npm:** Verify `@influxdata/influxdb3-mcp-server@1.4.2` is public and
      includes `mcpName: io.github.influxdata/influxdb3-mcp-server` with
      `pnpm view @influxdata/influxdb3-mcp-server@1.4.2 version mcpName`.
- [ ] **Docker Hub:** Verify the `influxdata/influxdb3-mcp-server:1.4.2` image
      is available with
      `docker manifest inspect influxdata/influxdb3-mcp-server:1.4.2`.
- [ ] **MCP Registry:** Confirm the release job's exact-version check passes.
      The [registry version endpoint](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.influxdata%2Finfluxdb3-mcp-server/versions/1.4.2)
      must return the expected server name and version `1.4.2`.
- [ ] **Published-package smoke test:** With valid database configuration,
      use MCP Inspector to initialize the published npm package and list its
      tools. A local build or successful metadata validation does not verify
      the published package's runtime behavior.

If registry publishing fails after npm succeeds, rerun only the failed registry
job. The npm version has already been published and cannot be republished.

### Verified

- Core and Enterprise MCP behavior against InfluxDB 3.11.5, including a
  three-node Enterprise cluster.
- Named admin token creation, expiration, authorization, deletion, and
  post-deletion rejection on Core and Enterprise 3.11.5.
- Core and Enterprise writes continue to use `POST /api/v3/write_lp`.
- Query and schema discovery continue to work on Core and Enterprise 3.11.5.
- Claude and Codex live InfluxQL recovery evals pass after calling `get_help`.
- All six Cloud Serverless, Cloud Dedicated, and Clustered help-interpretation
  evals pass routing and query-language checks.
  They fail the check requiring the overall help heading.
  The agents report a section heading instead.
  See the [targeted eval results](e2e-results/2026-10-08-pr128-get-help/GRADING.md).

## [1.4.1] - 2026-09-01

### Fixed

- **Write-path errors now preserve InfluxDB's error body.**
  `write_line_protocol` discarded InfluxDB's response body on 400/401/403/413/422 and threw a fixed generic string instead.
  A duplicate-tag-key write (rejected by InfluxDB 3.11+ before it reaches storage) now returns an error naming the tag.
  For example, `Bad request: invalid line protocol - multiple instances of 'region' tag found`, instead of `Bad request: Invalid line protocol format or parameters`.
  Verified against live Core and Enterprise 3.11.2.
- **Added a 503 arm to the write error handler**, phrased as retryable (`Service temporarily unavailable, retry the write: ...`), so callers can distinguish a transient failure from a bad request.
  Previously any unhandled status, including 503, fell through to the generic fallback.
- **The write error fallback now serializes a parsed JSON body** instead of interpolating it directly.
  The unserialized version previously rendered as `Failed to write data to database 'x': [object Object]`.
- **Cloud Dedicated/Serverless write errors now classify correctly.**
  The InfluxDB SDK throws `HttpError` (`error.statusCode`, `error.json`/`error.body`), a different shape than the axios-based Core/Enterprise/Clustered path (`error.response.status`/`.data`).
  Every status branch previously missed on the SDK shape, so cloud writes always fell through to the generic fallback even for a 400 or 401.
  Both shapes now normalize to one internal form before branching.
- **`zod` moved from `devDependencies` to `dependencies`.**
  It's imported at runtime by `src/tools/index.ts` and every tool category module.
  A clean `npm i --omit=dev` install, or any consumer installing the published package, previously got a server that failed to start.
- **8 transitive dependency vulnerabilities resolved** via `npm audit fix` (2 moderate, 6 high), all transitive through `eslint`/`vitest`.
  No direct runtime dependency was affected.

### Added

- `src/services/error-resolution.service.ts`: shared error normalization (`normalizeError`, `resolveErrorMessage`) extracted from the write-path fix.
  It follows the same body-resolution order `handleQueryError` already used.
  It's available for the query path and the other services with their own ad hoc body-preserving variants (`token-management.service.ts`, `database-management.service.ts`, `cloud-token-management.service.ts`) to adopt in a later pass.

## [1.4.1-test.1] - 2026-07-30

### Changed

- Test release: no functional changes. Cut to verify the environment-gated
  release-publish workflow (#95, #96) publishes under the npm `prerelease`
  dist-tag and skips the Docker `latest` tag, without moving `latest` on
  either registry.

## [1.4.0] - 2026-07-30

### Added

- **Read-only query tools** (Phase 1): `query_sql`, `query_influxql`, `list_tables`, `describe_table`, and `investigate_database`, each enforcing read-only access at the tool boundary
  - New `QuerySafetyService` validates queries against an allow list (`SELECT`, `SHOW`, `EXPLAIN`, `WITH` for SQL; `SELECT`, `SHOW` for InfluxQL) and rejects write/DDL statements before they reach InfluxDB
  - Row limit enforcement: default 1000 rows, hard max 5000, applied consistently across query paths including outer-query limits on wrapped queries
  - Query routing options forwarded through to the underlying query execution (e.g. per-request timeout, query parameters)
  - New `TelemetryService` logs tool-boundary events (request id, query id, duration, row count, truncation, success/error code) to a local telemetry file
- **Enterprise/Core Retention Policy Support**: Added database retention policy configuration for Core/Enterprise instances via `update_database` tool
  - New method `updateDatabaseCoreEnterprise()` in `DatabaseManagementService` for PUT `/api/v3/configure/database`
  - Support for `retentionPeriod` parameter on Core/Enterprise (sent as `retention_period`, a humantime duration string such as `"60d"`)
  - Warning when unsupported parameters (maxTables, maxColumnsPerTable) are provided for Core/Enterprise
  - Enhanced tool description to indicate Core/Enterprise support for retention configuration

### Fixed

- Query routing options (timeout, parameters) are now forwarded correctly instead of being dropped
- Outer query limits are now enforced on wrapped/nested queries, not just top-level queries

### Enhanced

- **Tool Availability**: Updated `update_database` from "Cloud Dedicated only" to "All versions"
  - Cloud Dedicated: supports maxTables, maxColumnsPerTable, retentionPeriod
  - Core/Enterprise: supports retentionPeriod only
- **Documentation**: Added retention policy examples for Enterprise and common retention period reference table

## [1.3.0] - 2026-05-18

### Added

- **E2E test suite**: Protocol compliance tests (vitest) that verify server startup, MCP handshake, tool/resource/prompt registration, and error handling — no InfluxDB required
- **Integration tests**: Live InfluxDB tests for `health_check`, `list_databases`, and `execute_query`, gated behind `INFLUX_TEST_ENABLED`
- **Error-path unit tests**: Tests with recorded error fixtures from live Core and Cloud Serverless instances covering JSON, plain-text, and `{code, message}` error formats
- **CI workflow**: GitHub Actions with protocol tests on every PR, integration tests against InfluxDB 3 Core via Docker, and Cloud Serverless integration tests via GitHub environment secrets
- **Docker test infrastructure**: `docker-compose.test.yml` for local Core testing with preconfigured admin token
- **Version consistency CI check**: Verifies `package.json`, `config.ts`, and `CHANGELOG.md` versions match on every PR
- **CLAUDE.md**: Architecture overview and codebase conventions for Claude Code
- **Claude Code skills**: Build/run workflow for Core/Enterprise and testing workflow

### Fixed

- Server-level error catch now sets `isError: true`, consistent with handler-level error responses
- Plain-text error responses from InfluxDB Core (HTTP 500) are now surfaced in all 4 services instead of falling through to generic "Internal Server Error"
- Query error handler now checks `data.message` for Cloud Serverless `{code, message}` JSON error format, matching the other 3 services

### Changed

- Minimum Node.js version raised to v20.11 (Node 18 is EOL; vitest 4.x and `import.meta.dirname` require v20.11+)
- `@modelcontextprotocol/sdk` updated from `^1.12.1` to `1.27.1`
- `@influxdata/influxdb3-client` updated from `^1.1.0` to `1.4.0`
- All dependencies updated to latest within semver ranges
- Version aligned across `package.json`, `config.ts`, and `CHANGELOG.md` (previously divergent)
- npm package renamed from `influxdb-mcp-server` to `@influxdata/influxdb3-mcp-server`
- Scoped package configured for public publish (`publishConfig.access: "public"`)
- All dependencies pinned to exact versions (no caret ranges)

## [1.2.0] - 2025-11-05

### Added

- **InfluxDB Cloud Serverless Support**: Complete support for InfluxDB Cloud Serverless instances
  - Full database management with Cloud Serverless specific parameters: `description`, `retentionPeriod`
  - Support for bucket operations (Cloud Serverless databases are called "buckets")
  - Enhanced `create_database` and `update_database` tools with Cloud Serverless configuration
  - Bucket renaming support via `newName` parameter in `update_database`
  - Specialized response parsing for Cloud Serverless `_fields` array format
  - Schema exploration via `information_schema` queries compatible with Cloud Serverless
  - New configuration files: `env.cloud-serverless.example` and `example-cloud-serverless.mcp.json`

- **Custom Context System**: Optional user-provided database context and documentation
  - New `ContextFileService` for flexible context file discovery
  - `context-file` MCP resource exposing custom documentation via `influx://context`
  - `load-context` MCP prompt for one-click context loading
  - `load_database_context` tool for agents to access user-provided context
  - Support for multiple context file formats: JSON, Markdown, and plain text
  - Flexible file placement: `/context/` folder or files with "context" in name

### Enhanced

- **Query Operations**:
  - Universal CAST requirements documentation for both Cloud Dedicated and Cloud Serverless
  - Enhanced query tools with product-specific guidance for aggregation functions
  - Proper handling of Cloud Serverless response format with `_fields` arrays
  - Updated query examples with correct CAST syntax for v3 cloud products

- **Database Management**:
  - Cloud Serverless bucket lifecycle management (create, update, delete, list)
  - Retention period enforcement awareness and error handling
  - Product-specific parameter validation and configuration
  - Enhanced database listing with Cloud Serverless metadata

- **Write Operations**:
  - Retention period violation handling for cloud instances
  - Improved error messages for timestamp-related write failures
  - Enhanced line protocol validation and troubleshooting guidance

- **Help System**:
  - Updated help content with Cloud Serverless specific requirements
  - Added retention period error guidance for cloud instances
  - Enhanced query documentation with CAST requirements for cloud products
  - Context system usage documentation

### Technical Improvements

- Product type detection and response parsing for Cloud Serverless
- Enhanced error handling for retention period violations
- Improved type safety for multi-product database operations
- Context file service with flexible discovery patterns
- Better separation of cloud-specific vs universal query requirements

## [1.1.0] - 2025-06-23

### Added

- **InfluxDB Cloud Dedicated Support**: Complete support for InfluxDB Cloud Dedicated clusters
  - New `update_database` tool for Cloud Dedicated database configuration management
  - Support for Cloud Dedicated specific parameters: `maxTables`, `maxColumnsPerTable`, `retentionPeriod`
  - Enhanced `create_database` tool with optional Cloud Dedicated configuration parameters
  - Dual token support: separate database tokens and management tokens for Cloud Dedicated
  - New cloud token management tools: `cloud_list_database_tokens`, `cloud_get_database_token`, `cloud_create_database_token`, `cloud_update_database_token`, `cloud_delete_database_token`
  - New configuration files: `env.cloud-dedicated.example` and `example-cloud-dedicated.mcp.json`

- **Enhanced Validation System**: Comprehensive operation validation based on product type and configuration
  - All operations now validate required capabilities before execution
  - Product type-specific operation restrictions (e.g., token management only for Core/Enterprise)
  - Configuration validation ensures proper credentials for each operation type
  - Descriptive error messages for invalid operations and missing configuration

- **Improved Documentation**:
  - Updated README with Cloud Dedicated configuration examples
  - New environment variable examples for all supported InfluxDB types
  - Tool availability matrix showing Core/Enterprise vs Cloud Dedicated compatibility
  - Enhanced help content with Cloud Dedicated specific guidance

### Enhanced

- **Database Management**:
  - `create_database` tool now supports Cloud Dedicated configuration parameters
  - `list_databases` returns Cloud Dedicated specific database metadata
  - All database operations now properly validate management capabilities

- **Connection Management**:
  - Improved health checking with flexible endpoint assessment
  - Better connection status reporting for different InfluxDB product types
  - Enhanced error handling for Cloud Dedicated authentication scenarios

- **Configuration Flexibility**:
  - Support for multiple token types (database vs management)
  - Intelligent host selection for data operations vs management operations
  - Proper credential validation for each operation type

### Technical Improvements

- Refactored BaseConnectionService with comprehensive validation methods
- Enhanced HTTP client with better error handling for management API calls
- Improved type safety and error messages throughout the codebase
- Better separation of data plane and control plane operations
- Refactored MCP tools into modular category-based files for improved maintainability and organization

## [1.0.0] - 2025-06-13

### Added

- Initial release of official InfluxDB MCP Server
- Full support for InfluxDB v3 Core and Enterprise
- Complete set of MCP tools for database operations:
  - Database management (create, list, delete)
  - Data querying with SQL support
  - Line protocol data writing
  - Token management (admin and resource tokens)
  - Health checking and diagnostics
- MCP resources for real-time status monitoring:
  - `influx-status`: Comprehensive health and connection status
  - `influx-config`: Current configuration details
- MCP prompts for common operations:
  - `list-databases`: Generate database listing prompts
  - `check-health`: Generate health check prompts
  - `query-recent-data`: Generate recent data query prompts
- Comprehensive help system with detailed guidance
- Support for multiple deployment methods:
  - Local development
  - NPM package
  - Docker container
- Example MCP configuration files for easy setup
- Complete TypeScript implementation with proper error handling
- Modular architecture with specialized services

### Features

- **Query Service**: Simplified response processing for InfluxDB v3 arrays
- **Write Service**: Direct line protocol support with comprehensive examples
- **Token Management**: Full CRUD operations for admin and resource tokens
- **Database Management**: Complete database lifecycle management
- **Help Service**: In-memory help content for optimal LLM performance
- **Health Monitoring**: Real-time status checking with detailed diagnostics

### Technical details

- Built with @modelcontextprotocol/sdk v1.12.1
- Uses @influxdata/influxdb3-client for InfluxDB connectivity
- TypeScript with strict mode enabled
- ESM module support
- Comprehensive error handling and validation
- Supports stdio transport
