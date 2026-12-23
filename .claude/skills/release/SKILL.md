---
name: Release
description: >-
  This skill should be used when the user asks to "cut a release", "publish a
  new version", "tag vX.Y.Z", "release the MCP server", or needs to bump the
  version and ship it. Covers the version-bump PR, tagging, and publishing the
  GitHub release; npm and Docker Hub publish run automatically from there.
version: 0.1.0
---

# Releasing influxdb3_mcp_server

Decide whether to release, and which version number, using
`docs/release-criteria.md`. This skill covers only the mechanics.

Publishing to npm and Docker Hub is automated by
`.github/workflows/release-publish.yml`, triggered when a GitHub release is
published. Both jobs are gated behind a protected GitHub Environment
(`npm-publish`, `docker-publish`) — nothing publishes until the assigned
reviewer approves that job in the Actions tab. There are no manual
`npm publish` / `docker push` steps; don't run them by hand.

## npm trusted publisher

The npm job signs in with GitHub OIDC. There is no npm token.
The package's settings on npmjs.com need a GitHub Actions trusted publisher
with these exact, case-sensitive values:

- Organization or user: `influxdata`
- Repository: `influxdb3_mcp_server`
- Workflow filename: `release-publish.yml`
- Environment name: `npm-publish`
- Allowed actions: select `npm publish`. The default allows only staged publishing.

A new trusted publisher expires unless its first publish succeeds within 2 days,
so add it when the release is ready. npm doesn't check the values until then.
See the [npm documentation](https://docs.npmjs.com/trusted-publishers).

## Steps

1. **CI green on `main`.** Don't proceed past a red `main`.
2. **One PR: version bump + changelog + README.** Bump `version` in
   `package.json` and `src/config.ts` (`server.version`) — CI's
   version-consistency check fails the PR if these two and the top
   `CHANGELOG.md` entry don't all match. Also check `README.md` (tool table,
   usage examples) against what actually shipped — easy to forget, has been
   missed before. Merge to `main` before tagging.
3. **Tag** the merge commit from a clean `main` checkout:
   ```
   git fetch origin && git checkout main && git pull --ff-only
   git tag -a vX.Y.Z <merge-commit-sha> -m "vX.Y.Z"
   git push origin vX.Y.Z
   ```
   Check `git remote -v` first: `origin` must fetch from GitHub.
   A local fetch URL leaves `origin/main` stale, and the tag lands on the wrong commit.
4. **Publish the release:**
   ```
   gh release create vX.Y.Z --verify-tag --title "vX.Y.Z" --notes-file <path>
   ```
   This fires the release-publish workflow.
   `--verify-tag` fails if the tag isn't on GitHub, instead of creating one.
5. **Rebase PRs stacked on the release branch.**
   The release PR is squash-merged, so a PR based on its branch still carries the release commits.
   Cherry-pick only that PR's own commits onto the merge commit,
   run `pnpm run verify:candidate`,
   and force-push with `--force-with-lease=<branch>:<old-sha>`.
6. **Approve the environment gates** in the Actions run: one for npm, one
   for Docker Hub. **Docker Hub publish requires sign-off from Platform
   Services Team** — ping them instead of approving that gate directly.

## Test releases

Use a prerelease version (e.g. `vX.Y.Z-test.1`) to exercise the pipeline
without touching production `latest`: npm publishes under the `prerelease`
dist-tag, and Docker Hub only gets the `<version>` tag — `latest` is
untouched on both registries for any version containing a `-`.
