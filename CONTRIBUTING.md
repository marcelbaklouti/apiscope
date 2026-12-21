# Contributing

## Setup

pnpm 12 and Node 24+ are required. Bun is optional (Hono smoke test).

    pnpm install
    pnpm build
    pnpm test

## Workflow

Work happens in feature branches against `main`. Every change that affects a published package needs a changeset:

    pnpm changeset

Conventional commits are required. CI must be green (build, typecheck, tests on Node 24 and 26, Bun smoke) before merge.

## Testing

Every package uses Vitest. Adapter packages contain end-to-end tests against a real collector; run a single package with:

    pnpm --filter @apiscope/<name> test

Packages use each other's build output, so run `pnpm build` after changing a package another one depends on. Tests that need Docker are skipped with `APISCOPE_SKIP_CONTAINERS=true`. The Helm chart tests run when `helm` is installed.

## Releases

1. Changes with a changeset land on `main`. The release workflow then updates the branch `changeset-release/main` with the new versions and changelogs.
2. Open a pull request from that branch. The workflow is not allowed to open it itself.
3. A maintainer with npm access checks the branch out and publishes:

       pnpm install --frozen-lockfile
       pnpm release
       git push origin --tags

4. Merge the pull request.

Release notes live in `docs/releases/<version>.md` and are written for users: what changed, who is affected, what to do.
