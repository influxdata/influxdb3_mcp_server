# Coding standards

Reviewers check each diff against these rules.
`CLAUDE.md` covers architecture and commands.

## User docs

These rules apply to `README.md`, `CHANGELOG.md`, and other docs a user of the server reads.

- **Repo variable names only.**
  Name the variables the server and its scripts read:
  `INFLUX_DB_*` for the server and `INFLUX_TEST_*` for the test scripts.
  Session tooling (Claire, `clr dev`, `~/.config/claire`) stays in session files.
  CI enforces this for Markdown.
- **Behavior, not code paths.**
  Say what the server does for each product: which endpoint it calls and what the user sees.
  Leave out source files, functions, and internal routing.
- **Tested means tested.**
  Call a product or tool tested only when a run in `e2e-results/` or a linked eval covers it.
  Otherwise say "not tested against a live <product>".
