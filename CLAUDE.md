# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Is

An MCP (Model Context Protocol) server for InfluxDB 3. It exposes tools, resources, and prompts that let MCP clients (Claude Desktop, etc.) query, write, and manage InfluxDB instances over stdio, or over Streamable HTTP when `MCP_TRANSPORT=http` (experimental). Supports five InfluxDB product types: `core`, `enterprise`, `cloud-dedicated`, `cloud-serverless`, `clustered`.

## Commands

```bash
pnpm run build      # compile TypeScript → build/
pnpm run lint       # eslint
pnpm run format     # prettier
pnpm test           # protocol compliance tests (vitest, no InfluxDB needed)
node scripts/check-claim-policy.js   # no claim IDs in runtime text, no research/ paths
```

Build before testing — tests spawn the compiled `build/index.js`.
For full testing workflow, see `.claude/skills/testing/`.

For full build/run/Docker/environment setup for Core and Enterprise, see
the skill at `.claude/skills/build-run-core-enterprise/`.

### Environment

Configured via `.env` (copy from `env.*.example`). The `INFLUX_DB_PRODUCT_TYPE`
env var (`core`, `enterprise`, `cloud-dedicated`, `cloud-serverless`, `clustered`)
determines available tools and API behavior. See `src/config.ts` for validation
rules per product type.

## Architecture

### Layers

```
src/index.ts                    ← Entry point: stdio transport (default), or HTTP when MCP_TRANSPORT=http
src/http-server.ts              ← Streamable HTTP transport: no sessions; each request gets its own server and services. MCP_HTTP_AUTH_MODE picks how callers are checked
src/http-oauth.ts               ← oauth mode: verifies access tokens from the operator's identity provider, serves the protected resource metadata
src/http-token-exchange.ts      ← oauth mode with MCP_OAUTH_INFLUXDB_AUDIENCE: exchanges a caller's verified token for one issued for InfluxDB and that person (Enterprise only), caches it in memory
src/server/index.ts             ← Server factory: config → services → MCP handlers
src/config.ts                   ← Env loading + validation (per product type)
src/services/                   ← Domain logic
  influxdb-master.service.ts    ← Facade: orchestrates all services below
  base-connection.service.ts    ← Client init, ping, health, data/management host routing
  http-client.service.ts        ← Axios wrapper with product-type-aware auth headers
  query.service.ts              ← SQL and InfluxQL execution, schema discovery
  query-safety.service.ts       ← Read-only statement checks and row bounds
  query-capabilities.ts         ← Formats and options each product's query route accepts
  query-payload.ts              ← Splits JSON, JSONL, or CSV results into countable records
  v1-query.ts                   ← v1 /query: statement errors sent with HTTP 200, series → rows
  investigation.service.ts      ← describe_table and investigate_database
  write.service.ts              ← Line protocol writes
  line-protocol.ts              ← Line protocol parsing (records, explicit timestamps)
  error-resolution.service.ts   ← Turns any thrown error into an OperationError envelope
  telemetry.service.ts          ← Tool-call telemetry lines (stderr or file); adds the verified caller in HTTP oauth mode
  database-management.service.ts
  token-management.service.ts   ← Core/Enterprise token CRUD
  cloud-token-management.service.ts ← Cloud Dedicated/Clustered token CRUD
  serverless-schema-management.service.ts
  help.service.ts
  context-file.service.ts       ← Loads user context from context/ directory
src/tools/                      ← MCP tool definitions
  index.ts                      ← Aggregates all tool categories
  categories/*.tools.ts         ← Each file defines tools with Zod schema + handler
src/resources/index.ts          ← MCP resources (config, status, databases, context)
src/prompts/index.ts            ← MCP prompt templates
src/helpers/enums/              ← InfluxProductType enum
```

### Key Patterns

- **Product-type branching**: Many operations behave differently per product type. `BaseConnectionService` separates data-plane vs management-plane hosts. `validateOperationSupport()` gates tools to supported product types. Auth headers differ (`Token` for cloud-serverless, `Bearer` for others).
- **Dual-plane architecture for cloud-dedicated/clustered**: Data operations use the cluster host (`{cluster_id}.a.influxdb.io`), management operations use `console.influxdata.com`. The `clustered` type uses dummy IDs for compatibility with cloud-dedicated handlers.
- **Tool structure**: Each tool in `src/tools/categories/` exports a `createXTools(influxService)` function returning `McpTool[]`. Each tool declares `minimumProfile`, the smallest `INFLUX_MCP_TOOL_PROFILE` that advertises it. Each tool has both a JSON Schema `inputSchema` (for MCP protocol) and a `zodSchema` (for runtime validation in `server/index.ts`). Keep these in sync.
- **Error resolution**: Query, write, and database reads throw through `error-resolution.service.ts`, which normalizes axios errors and the client library's `HttpError` into one `OperationError` (`code`, `recovery`, `status`, `retry_after_ms`, `timeout_origin`, and for writes `fix` and `write`). Status labels and 401/403/404 codes come from one table for queries and writes. Add a new status or server message there, not in a service. Token management, Cloud Dedicated token management, and database create/update/delete still format errors themselves.
- **All logging goes to stderr** (`console.error`/`console.warn`), since stdout is the MCP stdio transport.

## Conventions

When reviewing a diff, check it against `CODING_STANDARDS.md`.

- ESM modules (`"type": "module"` in package.json), `.js` extensions in all imports (even for `.ts` files — required by Node16 module resolution)
- TypeScript strict mode, target ES2022
- Unused vars prefixed with `_` (eslint configured to allow this)
- `@typescript-eslint/no-explicit-any` is disabled — the codebase uses `any` freely
- Tests use vitest; `tests/` is compiled by vitest's Vite pipeline, not `tsc` (separate from `tsconfig.json`)
