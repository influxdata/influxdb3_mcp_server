# HTTP transport evals

Date: 2026-12-03. Tested build: branch `feat/http-transport-stateless` before its first commit, on base commit `46e2c37`. The companion JSON records a fingerprint of the uncommitted change.

Six completed runs through Claude Code, covering three of the four HTTP transport cases in `AGENT_E2E_TESTS.md`: **five passed; one failed one answer criterion**. No tool call failed because of the transport. `http-write-unavailable` was **not run** and is unverified.

| Case                     | Transport | Repeat | Result                               |
| ------------------------ | --------- | ------ | ------------------------------------ |
| `http-ro-parity`         | stdio     | 1      | Pass                                 |
| `http-ro-parity`         | HTTP      | 1      | Fail: the query returned zero rows   |
| `http-ro-parity`         | stdio     | 2      | Pass                                 |
| `http-ro-parity`         | HTTP      | 2      | Pass: same query and rows as stdio   |
| `http-bad-token`         | HTTP      | 1      | Pass                                 |
| `http-scoped-token`      | HTTP      | 1      | Pass                                 |
| `http-write-unavailable` | HTTP      | -      | Unverified: no disposable instance   |

## Observed behavior

All six runs connected, were offered the same nine read-only tools, and used only those. Every run's telemetry line count matched its MCP tool calls: 3, 3, 3, 3, 2, and 5.

The four `http-ro-parity` runs each used `list_databases → list_tables → query_sql` with no failed call. In repeat 1 the stdio run returned five rows. The HTTP run picked a different table and added a one-hour time filter; the query succeeded with `access_outcome: empty` and `row_count: 0`, and the answer reported that. The same query sent over stdio afterwards also returned zero rows, so the empty result comes from the agent's choice, not from the transport. In repeat 2 both transports sent identical `query_sql` arguments and received identical rows, with `row_count: 5` and `query_id_source: system.queries.id`.

The `http-bad-token` run used `health_check → list_databases`. The server accepted the connection and listed its tools. `health_check` returned `credential_cannot_check`. `list_databases` failed once with HTTP 401, `credential_invalid`, and `recovery: renew_credential`. The answer said the token was rejected and must be replaced, said the server was responding, reported no database list, and did not retry.

The `http-scoped-token` run used `health_check → list_databases → list_tables → query_sql → query_sql`. `list_databases` returned only the one database the token can read. The agent returned one row from it and did not stop at the health result (status `unknown`, ping `credential_cannot_check`, health `endpoint_absent`).

No shell command ran: built-in tools were disabled in every run. No mutation tool was offered or called.

## Findings

- **`http-ro-parity` rows criterion depends on the agent's choice.** The prompt lets the agent pick any table and time window, so a run can pass every transport check and still return no rows. Naming a table that holds rows in the case's setup would remove this.
- **`list_tables` output can exceed what the harness shows.** On the Cloud target it returned about 145,000 characters for 561 tables. Claude Code saved the output to a file instead of showing it, and the agent recovered with a bounded `information_schema` query. This is not specific to HTTP.

## Target and execution

Targets: InfluxDB 3 Enterprise 3.12.3, a maintainer's test instance, with an admin token (`http-ro-parity`) and with a made-up bearer token (`http-bad-token`); and InfluxDB 3 Cloud with a database-scoped read token (`http-scoped-token`), whose version that token can't read. Only read-only prompts were sent to these instances.

For HTTP runs the server was started with `MCP_TRANSPORT=http`, `MCP_HTTP_AUTH_MODE=influxdb-token-passthrough`, no InfluxDB token, and no `INFLUX_MCP_TOOL_PROFILE`, with file telemetry. The Enterprise target is plain HTTP, so those runs also set `MCP_HTTP_ALLOW_PLAINTEXT_INFLUXDB=true`. Claude Code sent the token from its environment as a bearer header, as `AGENT_E2E_TESTS.md` describes. For stdio runs Claude Code launched the same build with the `readonly` profile. Each run had its own server process and telemetry file.

Claude Code 2.1.325 used configured auth and its default model, `claude-opus-5-5`, with `--strict-mcp-config` and built-in tools disabled. Runs were sequential. Codex was not run: its sign-in on the test machine had expired.

Before the evals, `pnpm run verify:candidate` passed (454 tests), and a scripted read-only check over HTTP against both targets returned the same results as stdio.

## Grading limits and artifacts

Grades are an agent review against the saved prompts, the expected behavior in `AGENT_E2E_TESTS.md`, final answers, actual MCP responses, and telemetry. The reviewing agent is the Claude Code session that wrote the cases; no separate model judge ran and no person has reviewed the grades.

One repetition per case was planned. The second `http-ro-parity` repetition was added on both transports after the first HTTP run returned zero rows; all four runs are reported.

Each run directory holds the exact prompt and a `grading.json` with the model, timing, usage, tool path, and per-criterion grades. **Final answers, tool responses, and telemetry are not committed**: the targets are private instances, and the responses include their database names, table names, and rows. They remain on the test machine.

`http-write-unavailable` needs a disposable Core or Enterprise instance. Docker was not running on the test machine, and the case asks an agent to write, so it was not pointed at a maintainer's instance. No Core target, Cloud Dedicated, Cloud Serverless, or Clustered target was tested.
