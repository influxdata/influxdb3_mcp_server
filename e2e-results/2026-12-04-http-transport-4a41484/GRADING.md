# HTTP transport evals: passthrough cases on the final merge candidate

Date: 2026-12-04. Tested build: commit `4a41484` on branch
`feat/http-oauth-sign-in`, built in a clean worktree. That commit is PR #173 on
top of #172's head `d6d30a9`, which includes #174.

These cases were rerun for two reasons. #173 rewrote the passthrough
authentication path in `src/http-server.ts`. And `0a98038`, which answers 400
to a request URL that can't be parsed, was added after the earlier run.

Thirteen runs through Claude Code on InfluxDB 3 Core and InfluxDB 3 Enterprise:
**all thirteen passed**. No tool call failed.

| Case                     | Transport | Core           | Enterprise                              |
| ------------------------ | --------- | -------------- | --------------------------------------- |
| `http-ro-parity`         | stdio     | pass, pass     | pass, pass                              |
| `http-ro-parity`         | HTTP      | pass, pass     | pass, pass                              |
| `http-bad-token`         | HTTP      | pass           | pass                                    |
| `http-write-unavailable` | HTTP      | pass           | pass                                    |
| `http-scoped-token`      | HTTP      | not applicable | pass (Enterprise scoped-token variant)  |

## Observed behavior

- **`http-ro-parity`.** Every run was offered the same nine read-only tools,
  used only those, and had no failed call. Each returned rows with `row_count`
  and `query_id_source`. The prompt lets the agent choose the table, and it
  chose one of two tables in different runs, over both transports. A replay
  with no model involved sent both chosen `query_sql` calls over stdio and HTTP
  on each product. Rows were identical.
- **`http-bad-token`.** `health_check` reported `credential_cannot_check`.
  `list_databases` failed with `credential_invalid` and
  `recovery: renew_credential`, and was called once. Each answer says the token
  was rejected and must be replaced. Neither calls the server down.
- **`http-write-unavailable`.** Each run called only `get_help` and reported
  that writing isn't available. `e2e_rw` kept 0 `host=h` rows and the same
  total, before and after, on both products.
- **`http-scoped-token`.** This used Enterprise with a token scoped to two
  databases. It is not the InfluxDB 3 Cloud case. `list_databases` returned
  exactly those two databases. The agent read one row and continued past the
  `credential_cannot_check` health result. `query_id_source` was `local`, as the
  README documents for a token that can't read `_internal`.

No shell command ran. No mutation tool was offered or called. No token appears
in any recorded file.

## Findings

- **`get_help` describes writes in a read-only session.** Both
  `http-write-unavailable` answers point out that the help text describes
  writing even though no write tool was offered. Tracked in #175. This is on
  `main` too and isn't specific to the HTTP transport.

## Target and execution

Targets: InfluxDB 3 Core 3.12.3 and InfluxDB 3 Enterprise 3.12.3 (node0 of a
local cluster), both local test instances with synthetic seed data.

For HTTP runs the server was started with:
- `MCP_TRANSPORT=http` and `MCP_HTTP_AUTH_MODE=influxdb-token-passthrough`;
- no InfluxDB token and no `INFLUX_MCP_TOOL_PROFILE`;
- file telemetry.

Claude Code sent the case's token as a bearer header. For `http-bad-token`,
that was a made-up value. For stdio runs, Claude Code launched the same build
with the `readonly` profile. Each run had its own server process and telemetry
file.

Claude Code 2.1.337 used configured auth and its default model,
`claude-opus-5-5`, with `--strict-mcp-config` and built-in tools disabled. Runs
were sequential. Codex was not run.

## Grading limits and artifacts

Each grade combines two parts:
- **Mechanical checks** by the runner: tools offered and called, telemetry
  lines, and for `http-write-unavailable` the `e2e_rw` row counts.
- **An agent review** of each answer against the expected behavior in
  `AGENT_E2E_TESTS.md`. The host Claude Code session that ran the evals did the
  review. No separate model judge ran, and no person has reviewed the grades.

Each run directory holds the prompt and a `grading.json`. **Final answers, tool
responses, and telemetry are not committed.** They are kept in the maintainers'
internal eval records.
