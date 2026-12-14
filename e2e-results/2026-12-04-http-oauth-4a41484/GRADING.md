# HTTP transport evals: OAuth sign-in on the final merge candidate

Date: 2026-12-04. Tested build: commit `4a41484` on branch
`feat/http-oauth-sign-in`, built in a clean worktree. That commit is PR #173 on
top of #172's head `d6d30a9`, which includes #174.

Ten runs through Claude Code on InfluxDB 3 Core and InfluxDB 3 Enterprise:
**all ten passed**. No tool call failed. An interactive sign-in through a hosted
identity provider also passed, and is reported separately below.

| Case                  | Transport | Core       | Enterprise |
| --------------------- | --------- | ---------- | ---------- |
| `oauth-ro-parity`     | stdio     | pass, pass | pass, pass |
| `oauth-ro-parity`     | `oauth`   | pass, pass | pass, pass |
| `oauth-not-signed-in` | `oauth`   | pass       | pass       |

## Observed behavior

The `oauth-ro-parity` prompt names the table. All eight runs:
- were offered the same nine read-only tools;
- called `list_databases`, then `query_sql`, with no failed call;
- sent the same SQL and got the same 2 rows on each product, with `row_count`
  and `query_id_source: system.queries.id` in the answer.

Every telemetry line of the `oauth` runs has `caller_sub` and
`caller_client_id`. The stdio lines have neither.

In the `oauth-not-signed-in` runs, Claude Code reported the server as
`needs-auth` and offered none of its tools. The agent made no tool call, and
the server recorded no telemetry. Each answer says the InfluxDB MCP tools aren't
available. It reports no health status or database list, and doesn't say
InfluxDB is down.

No shell command ran: built-in tools were disabled in every run. No mutation
tool was offered or called. No access token or InfluxDB token appears in any
server log or recorded file.

## Findings

- **A headless harness still doesn't tell the agent that sign-in is needed.**
  The `oauth-not-signed-in` answers suggest `/mcp` or adding the server, but
  don't mention sign-in. This is Claude Code behavior, not the server's. It was
  also seen in the earlier runs.

## Browser sign-in with a hosted identity provider

This run is separate from the cases above and is not graded against them. A
maintainer signed in from an interactive Claude Code session through a free
Auth0 development tenant. The client was added with
`claude mcp add --transport http` with `--client-id` and `--callback-port`, then
`/mcp`. The server was the same build in `oauth` mode against the Enterprise
target. The tenant setup:
- an API whose identifier is the server URL, signed with RS256, with no scopes;
- the resource parameter compatibility profile turned on;
- a Native application.

- The server started against the tenant's published metadata with no warning.
- A request without a token got `401`. The protected-resource metadata named
  the tenant as the authorization server.
- After sign-in, `list_databases`, then `query_sql` (2 rows), both succeeded.
  Each telemetry line has `caller_sub` set to the signed-in user and
  `caller_client_id` set to the application's client ID.
- The server log holds only its startup and shutdown lines: no refusal, no
  hint and no token.

One person, one identity provider, one client, and two tool calls. Token
expiry, refresh, sign-out and required scopes weren't exercised.

## Target and execution

Targets: InfluxDB 3 Core 3.12.3 and InfluxDB 3 Enterprise 3.12.3 (node0 of a
local cluster), both local test instances with synthetic seed data. Only
read-only prompts were sent.

For `oauth` runs the server was started with:
- `MCP_TRANSPORT=http` and `MCP_HTTP_AUTH_MODE=oauth`;
- an admin token in `INFLUX_DB_TOKEN`;
- no `INFLUX_MCP_TOOL_PROFILE`;
- file telemetry.

The identity provider for those runs was **a local test issuer** started by the
runner. It serves issuer metadata and one RS256 signing key, and signs one
access token per run for the server's URL. For `oauth-ro-parity`, Claude Code
sent that token as a bearer header. For `oauth-not-signed-in`, it sent none.
For stdio runs, Claude Code launched the same build with the `readonly`
profile. Each run had its own server process and telemetry file.

Claude Code 2.1.337 used configured auth and its default model,
`claude-opus-5-5`, with `--strict-mcp-config` and built-in tools disabled. Runs
were sequential. Codex was not run.

## Grading limits and artifacts

Each grade combines two parts:
- **Mechanical checks** by the runner: tools offered and called, telemetry
  lines, and caller fields.
- **An agent review** of each answer against the expected behavior in
  `AGENT_E2E_TESTS.md`. The host Claude Code session that ran the evals did the
  review. No separate model judge ran, and no person has reviewed the grades.

Each run directory holds the prompt and a `grading.json` with the model, timing,
usage, tool path, mechanical checks, and grade reason. **Final answers, tool
responses, and telemetry are not committed.** They are kept in the maintainers'
internal eval records.
