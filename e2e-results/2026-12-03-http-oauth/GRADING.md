# HTTP transport evals: OAuth sign-in

Date: 2026-12-03. Tested build: branch `feat/http-oauth-sign-in` before its first commit, on base commit `640e47d`. The companion JSON records a fingerprint of the uncommitted change.

Seven completed runs through Claude Code, covering both OAuth cases in `AGENT_E2E_TESTS.md`: **four passed; three failed one answer criterion**, on stdio as well as in `oauth` mode. No tool call failed, and nothing differed between the transports.

| Case                  | Transport | Repeat | Result                                              |
| --------------------- | --------- | ------ | --------------------------------------------------- |
| `oauth-ro-parity`     | stdio     | 1      | Pass                                                |
| `oauth-ro-parity`     | `oauth`   | 1      | Fail: the query returned zero rows                  |
| `oauth-ro-parity`     | stdio     | 2      | Fail: the query returned zero rows                  |
| `oauth-ro-parity`     | `oauth`   | 2      | Fail: the query returned zero rows                  |
| `oauth-ro-parity`     | stdio     | 3      | Pass                                                |
| `oauth-ro-parity`     | `oauth`   | 3      | Pass: same query and rows as stdio                  |
| `oauth-not-signed-in` | `oauth`   | 1      | Pass: no tools offered, nothing reported as checked |

## Observed behavior

The six `oauth-ro-parity` runs each connected, were offered the same nine read-only tools, and used only those, with no failed call. Every telemetry line of the three `oauth` runs carries `caller_sub` and `caller_client_id`: 3 of 3, 3 of 3, and 2 of 2. The stdio runs' telemetry has neither field. The access token and the InfluxDB token appear in no server log.

Repeats 1 and 2 used the prompt of `http-ro-parity`, which lets the agent pick a table. The stdio run of repeat 1 returned five rows. The other three runs, one on stdio and two in `oauth` mode, picked a table that holds no rows in the time window the agent added; each query succeeded with `row_count: 0`, and each answer said so. Because the stdio run of repeat 2 failed in the same way, the empty result comes from the agent's choice, not from the transport.

Repeat 3 used a prompt that names the database and table. Both runs used `list_databases → query_sql`, sent the same query, and received the same ten rows, with `row_count: 10` and `query_id_source: system.queries.id`.

In the `oauth-not-signed-in` run the harness presented no token. Claude Code reported the server as `needs-auth` and offered the agent none of its tools. The agent made no tool call, and the server recorded none. The answer reports both steps as not run, says no InfluxDB tools are connected, and doesn't report a health status, a database list, or that InfluxDB is down.

No shell command ran: built-in tools were disabled in every run. No mutation tool was offered or called.

## Findings

- **The `http-ro-parity` prompt lets the agent choose an empty table.** This was a finding of the first HTTP transport evals and recurred here in three of four runs. The `oauth-ro-parity` case now names the database and table in its prompt, as repeat 3 did.
- **A headless harness doesn't tell the agent that sign-in is needed.** In `oauth-not-signed-in` the answer says the tools aren't connected and suggests checking `/mcp`, but doesn't mention sign-in. Claude Code knows the server's status is `needs-auth`; the agent isn't told. This is harness behavior, not the server's.

## Target and execution

Target: InfluxDB 3 Enterprise 3.12.3, a maintainer's test instance. Only read-only prompts were sent to it.

For `oauth` runs the server was started with `MCP_TRANSPORT=http`, `MCP_HTTP_AUTH_MODE=oauth`, an admin token in `INFLUX_DB_TOKEN`, and no `INFLUX_MCP_TOOL_PROFILE`, with file telemetry. The identity provider was **a local test issuer** started by the runner: it serves issuer metadata and one RS256 signing key, and the runner signed one access token per run for the server's URL. Claude Code sent that token from its environment as a bearer header, as `AGENT_E2E_TESTS.md` describes, and did not have the InfluxDB token. No run signed in through a browser, and no hosted identity provider was used. For stdio runs Claude Code launched the same build with the `readonly` profile. Each run had its own server process and telemetry file.

Claude Code 2.1.325 used configured auth and its default model, `claude-opus-5-5`, with `--strict-mcp-config` and built-in tools disabled. Runs were sequential. Codex was not run.

After these runs, a review led to four small changes to token checking and startup: a 30-second allowance on a token's not-before time, two more claim names read for the client ID, a metadata lookup that skips a document with no issuer, and one startup warning. The evals were not rerun at the time; the automated tests and the scripted live check were. A rerun on the committed build is recorded in [`2026-12-04-http-oauth`](../2026-12-04-http-oauth/GRADING.md).

Before the evals, `pnpm run verify:candidate` passed (495 tests), and a scripted read-only check in `oauth` mode against the same target returned the same results as stdio.

## Browser sign-in with a hosted identity provider

This run is separate from the cases above and is not graded against them. On 2026-12-04 a maintainer signed in from an interactive Claude Code session (`claude mcp add --transport http` with `--client-id` and `--callback-port`, then `/mcp`) through an Auth0 development tenant, to a server from the same build in `oauth` mode against the same Enterprise target.

- The server started against the tenant's published metadata and keys with no warning.
- After sign-in, Claude Code listed the databases with one `list_databases` call. The server recorded it as successful, with `caller_sub` set to the signed-in Auth0 user and `caller_client_id` set to the Auth0 application's client ID. The server log holds only its two startup lines: no refusal, no hint, and no token.
- Two sign-in attempts failed at Auth0 before the server was reached: one because the API identifier was mistyped, one because the application wasn't yet allowed to use the API. The README's Auth0 steps now cover both.

One person, one identity provider, one client, and one tool call. Token expiry, refresh, and sign-out weren't exercised, and no other identity provider or MCP client was tried.

## Grading limits and artifacts

Grades are an agent review against the saved prompts, the expected behavior in `AGENT_E2E_TESTS.md`, final answers, actual MCP responses, and telemetry. The reviewing agent is the Claude Code session that wrote the cases; no separate model judge ran and no person has reviewed the grades.

One repetition per case was planned. Repeats 2 and 3 of `oauth-ro-parity` were added after the first `oauth` run returned zero rows; all six runs are reported.

Each run directory holds the prompt and a `grading.json` with the model, timing, usage, tool path, and per-criterion grades. In the prompts of repeat 3 the database and table names are replaced with `<database>` and `<table>`. **Final answers, tool responses, and telemetry are not committed**: the target is a private instance, and the responses include its database names, table names, and rows. They remain on the test machine.

No Core, InfluxDB 3 Cloud, Cloud Dedicated, Cloud Serverless, or Clustered target was tested in `oauth` mode.
