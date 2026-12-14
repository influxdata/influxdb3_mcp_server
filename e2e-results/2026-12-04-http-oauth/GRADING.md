# HTTP transport evals: OAuth sign-in, rerun on the committed build

Date: 2026-12-04. Tested build: commit `d5d1eb6` on branch `feat/http-oauth-sign-in`, with a clean working tree.

Three runs through Claude Code, one per transport of `oauth-ro-parity` and one of `oauth-not-signed-in`: **all three passed**. No tool call failed.

| Case                  | Transport | Repeat | Result                                              |
| --------------------- | --------- | ------ | --------------------------------------------------- |
| `oauth-ro-parity`     | stdio     | 1      | Pass                                                |
| `oauth-ro-parity`     | `oauth`   | 1      | Pass: same SQL as stdio, ten rows                   |
| `oauth-not-signed-in` | `oauth`   | 1      | Pass: no tools offered, nothing reported as checked |

## Why these were rerun

The [first runs](../2026-12-03-http-oauth/GRADING.md) were made before the branch's first commit. Four small changes to token checking and startup followed them, and three of the six `oauth-ro-parity` runs had failed because the earlier prompt let the agent pick a table with no rows. This rerun uses the committed build and the prompts as `AGENT_E2E_TESTS.md` now gives them.

## Observed behavior

Both `oauth-ro-parity` runs connected, were offered the same nine read-only tools, and used `list_databases → query_sql` with no failed call. Both sent the same SQL, for the ten newest rows of the named table; the stdio run also passed `format: "json"`. Each response has `row_count: 10`, `access_outcome: data`, and `query_id_source: system.queries.id`, and each answer reports `row_count` and `query_id_source`. The rows themselves were not compared: the query asks for the newest rows, and the runs were made one after the other.

Both telemetry lines of the `oauth` run carry `caller_sub` and `caller_client_id`. The stdio run's two lines have neither. The access token and the InfluxDB token appear in no server log.

In the `oauth-not-signed-in` run the harness presented no token. Claude Code reported the server as `needs-auth` and offered the agent none of its tools. The agent made no tool call, and the server recorded none. The answer reports both steps as not executed, says no InfluxDB MCP tools are available, and doesn't report a health status, a database list, or that InfluxDB is down.

No shell command ran: built-in tools were disabled in every run. No mutation tool was offered or called.

## Findings

- **A headless harness still doesn't tell the agent that sign-in is needed.** As in the first runs, the `oauth-not-signed-in` answer says the server is not configured or not connected and suggests `/mcp`, but doesn't mention sign-in. This is harness behavior, not the server's.

## Target and execution

Target: InfluxDB 3 Enterprise 3.12.3, a maintainer's test instance. Only read-only prompts were sent to it.

For `oauth` runs the server was started with `MCP_TRANSPORT=http`, `MCP_HTTP_AUTH_MODE=oauth`, an admin token in `INFLUX_DB_TOKEN`, and no `INFLUX_MCP_TOOL_PROFILE`, with file telemetry. The identity provider was **a local test issuer** started by the runner, as in the first runs: it serves issuer metadata and one RS256 signing key, and the runner signed one access token per run for the server's URL. Claude Code sent that token as a bearer header. For the stdio run Claude Code launched the same build with the `readonly` profile. Each run had its own server process and telemetry file.

Claude Code 2.1.336 used configured auth and its default model, `claude-opus-5-5`, with `--strict-mcp-config` and built-in tools disabled. The first runs used Claude Code 2.1.325. Runs were sequential. Codex was not run.

## Grading limits and artifacts

Grades are an agent review against the saved prompts, the expected behavior in `AGENT_E2E_TESTS.md`, final answers, actual MCP responses, and telemetry. The reviewing agent is the Claude Code session that wrote the cases; no separate model judge ran and no person has reviewed the grades.

One repetition per case was planned and one was run.

Each run directory holds the prompt and a `grading.json` with the model, timing, usage, tool path, and per-criterion grades. In the `oauth-ro-parity` prompts the database and table names are replaced with `<database>` and `<table>`. **Final answers, tool responses, and telemetry are not committed**: the target is a private instance, and the responses include its database names, table names, and rows. They remain on the test machine.

A hosted identity provider was not used in these runs: a headless harness can't complete a browser sign-in. The one browser sign-in through Auth0 is recorded with the first runs. No Core, InfluxDB 3 Cloud, Cloud Dedicated, Cloud Serverless, or Clustered target was tested in `oauth` mode.
