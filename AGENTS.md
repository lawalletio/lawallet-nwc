# AGENTS.md

Guidance for coding agents in this repository. This is the single source:
`CLAUDE.md` imports it and adds only what is specific to Claude Code.

Each app and package has its own guide next to the code. Read the one for the
directory you are about to change before you change it:
`apps/web/CLAUDE.md`, `apps/docs/CLAUDE.md`, `apps/listener/CLAUDE.md`,
`apps/cli/CLAUDE.md`, `packages/shared/CLAUDE.md`.

## 1. What this is

LaWallet NWC is an open-source Lightning Address platform with Nostr Wallet
Connect. Communities give members lightning addresses, integrated wallets and
Nostr identity on custom domains, on a progressive self-custody model.

**Status**: Pre-alpha (OpenSats grant, Dec 2025–September 2026). Releases are
versioned (v2.x) and each has notes in `docs/changelogs/`.

## 2. Monorepo map

pnpm workspaces + Turborepo.

```
apps/
  web/          Next.js 16 — frontend, REST API, LUD-16 resolution (main app)
    plugins/    In-codebase plugin system — extend without core edits (docs/PLUGINS.md)
  docs/         Fumadocs — documentation site
  listener/     NWC relay bridge — live NWC pool + webhooks (docs/services/NWC-LISTENER.md)
  cli/          Installer CLI behind the curl|bash bootstrap (install.sh)
packages/
  shared/       Zod schemas + shared types (source of truth: src/schemas.ts)
  openapi/      Zod → OpenAPI 3.1 document generation
```

Courtesy NWC wallets are minted by an external LNCurl server (the
`lncurl_server_url` setting, `apps/web/lib/wallet/lncurl-wallet.ts`); no proxy
is vendored here. `docs/services/NWC-PROXY.md` describes a service that is not
built.

## 3. Environment

- **Node v24.22.1** (`.nvmrc`) and **pnpm 11.26.0** (`packageManager`). A shell
  may start on an older Node: check `node -v` and, with nvm, put
  `$HOME/.nvm/versions/node/v24.22.1/bin` first on `PATH` before running
  anything.
- **Each git worktree provisions itself**: `scripts/dev-worktree.mjs` writes
  isolated env files (own Postgres container, ports, database, JWT secret).
  To work on something in parallel: create or enter a worktree →
  `pnpm start:dev-server` → the printed URL is that worktree's own port.
  Re-runs never wipe data; `pnpm dev:db:reset` does, on purpose.
- **Required env** (`apps/web/.env.example` lists every option):
  `DATABASE_URL` and `JWT_SECRET`, which must be at least 32 characters or the
  app refuses to start.
- **The dev database may be in use by a person.** Never write `Settings` rows
  and never reset the database to make a check pass; stub the call instead.

## 4. Commands

```bash
pnpm start:dev-server   # one-command bootstrap + dev server (isolated DB/ports)
pnpm dev:setup          # same bootstrap without launching the server
pnpm dev:db:reset       # explicit destructive DB reset + reseed
pnpm dev:web            # dev server only (assumes env + DB ready)
pnpm build | lint | typecheck | test | test:coverage   # turbo-cached
pnpm docs:check         # OpenAPI snapshot, route manifest and docs sidebar are current
pnpm deploy:check       # every deployment template carries the env the code needs
pnpm e2e                # Playwright against its own `_e2e` database
pnpm studio             # Prisma Studio
```

One test file or one test name (web):

```bash
pnpm --filter @lawallet-nwc/web exec vitest run tests/unit/lib/jwt.test.ts
pnpm --filter @lawallet-nwc/web exec vitest run -t "encodes userId in the payload"
```

Do not use `pnpm … test -- <file>`: pnpm hands the `--` on to Vitest, which
then ignores the filter and runs the whole suite.

Database commands run from `apps/web/`: `pnpm exec prisma migrate dev --name
<name>`, `pnpm exec prisma migrate deploy`, `pnpm exec prisma generate`,
`pnpm seed`.

Before a PR: `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, the tests of
the workspaces you touched, `pnpm docs:check` and `pnpm deploy:check`.

## 5. Branch and PR flow

Work is **not tracked in GitHub issues**: do not use `gh issue develop` and do
not tell anyone to open one.

1. `git checkout -b feat/<slug>` (or `fix/`, `chore/`, `docs/`, `test/`) from
   the latest `main`.
2. Open a **draft PR** early: `gh pr create --draft --base main …`.
3. Push commits → mark ready → merge. Never push to `main` directly.
4. Do not delete branches with unmerged work.

**No AI attribution.** Never add `Co-Authored-By:` trailers, "Generated with
…" footers, or any agent or tool credit to commits or PR descriptions.
Commits and PRs are authored by the human committer only.

**Commit identity.** Commit with your GitHub noreply address, never a
personal one: `git -c user.email=<id>+<login>@users.noreply.github.com commit
…`. `git merge` writes its commit with the default git identity, so pass the
same `-c user.email=…` to `git merge` and to the `git commit` that concludes a
conflicted merge.

**Code style**: Prettier (no semicolons, single quotes, no trailing commas,
arrow parens avoid) and ESLint (Next.js core-web-vitals). CI checks the
whole tree, md, mdx and json included (`pnpm format:check`); `pnpm format`
fixes it.

## 6. Sources of truth

Change the source, then regenerate. Never edit the derived file.

- **Request and response schemas**: `packages/shared/src/schemas.ts`.
  `apps/web/lib/validation/schemas.ts` only re-exports it.
- **OpenAPI**: the Zod schemas plus `packages/openapi/src/paths/*`. The
  snapshot `packages/openapi/openapi.snapshot.json` is written by
  `pnpm docs:sync`; `pnpm docs:check` fails when it is stale or when a route
  has no operation.
- **MCP route manifest**: `apps/web/lib/mcp/route-manifest.ts` is generated
  from the route files by the same two commands. Classify every new operation
  in `apps/web/lib/mcp/policy.ts`.
- **Database**: `apps/web/prisma/schema.prisma` and `prisma/migrations/`. The
  client in `apps/web/lib/generated/prisma` is generated.
- **Environment variables**: `apps/web/lib/config/env.ts` with
  `apps/web/.env.example`, and `apps/listener/src/env.ts`. The compose files,
  the installer and `apps/docs/content/docs/deploy/environment.mdx` must carry
  the same variables; `pnpm deploy:check` verifies it.
- **Brand kit**: `apps/web/DESIGN.md`, `app/brand/tokens.css`, logos and icons
  are vendored. Refresh them only with `pnpm brand:sync`.
- **Release notes**: `docs/changelogs/v*.md` become the GitHub release body
  and the in-app "What's new" dialog (the web build reads these files).
- **Cross-service contracts**: `packages/shared/src/listener.ts`, imported by
  both web and listener.
- **Deployment templates**: `docker-compose.yml` fails closed when
  `JWT_SECRET` is unset, on purpose. Vercel builds with Root Directory
  `apps/web` (`apps/web/vercel.json`); the root `netlify.toml` must stay in
  step with it. The Umbrel and Start9 packages live in their own repositories
  (`lawalletio/umbrel-app-store`, `lawalletio/lawallet-startos`) and bundle
  web, listener and Postgres.

## 7. Traps

- **`pnpm build` does not type check.** `apps/web` sets
  `typescript.ignoreBuildErrors`, so type errors surface only in
  `pnpm typecheck` (`next typegen && tsc --noEmit`: app code, tests, e2e and
  the generated route validator).
- **Stale `.next` types.** After a route is renamed, moved or deleted (also
  by a merge), `pnpm typecheck` can fail citing the old path. That is a build
  artifact: delete `apps/web/.next/types` and `apps/web/.next/dev/types` and
  run it again.
- **Local e2e.** `pnpm e2e` starts its own `next dev`, and Next refuses a
  second dev server in the same directory: stop yours first. It provisions and
  truncates a separate `<db>_e2e` database and never touches dev data
  (`docs/TESTING-E2E.md`).
- **Names do not survive the production bundle.** Minification renames
  classes and functions, so never branch on `constructor.name`, on a class's
  default `name`, or on a function name. Use `instanceof` against the imported
  class, or a `code` or `name` field the class sets explicitly.
- **Dependencies.** Never run `pnpm update --latest`: a registry `latest` tag
  can point at a pre-release or a major the repo is not ready for. Upgrade one
  package at a time and read its changelog. Overrides live in
  `pnpm-workspace.yaml`; prefer the range-scoped form, and remember that a
  range-scoped override also rewrites any request that merely overlaps the
  range, so raise the manifest's own floor too. `pnpm audit --prod` is the
  gate.
- **Next.js here is newer than most training data.** Before writing Next
  code, read the relevant guide under `apps/web/node_modules/next/dist/docs/`.
- **A behaviour change ships with a test that fails without it.** Coverage
  is a CI gate.
- **Tests.** `vi.clearAllMocks()` only clears calls; `mockReset()` also clears
  return values. The logger reads config at module load, so mock
  `@/lib/config` before importing anything that imports it. The rest is in
  `apps/web/CLAUDE.md`.

## 8. Security invariants

Never trade one of these for a green test.

- **Money.** An outgoing payment is retried only when the wallet has
  positively ruled the earlier attempt out (`PRE_FLIGHT_REJECTIONS` in
  `apps/web/lib/wallet/payment-outcome.ts`, or a lookup that proves failure).
  A timeout or an unknown outcome keeps the attempt pending.
- **Claims.** Every withdraw-link claim path goes through the one atomic gate
  in `apps/web/lib/withdraw-links/claim.ts`. Do not add a second path and do
  not relax the gate, a lease check or an authorization check.
- **API routes.** Every handler is wrapped in `withErrorHandling()`, validates
  its input with the shared Zod schemas, and gates access with
  `authenticateWithRole()` or `authenticateWithPermission()`
  (`apps/web/lib/auth/unified-auth.ts`). A route without a gate must be public
  on purpose.
- **MCP.** Anything that moves funds or changes where funds go is excluded
  from the generic tools in `apps/web/lib/mcp/policy.ts`; the only spend path
  is `wallet_pay_invoice`.
- **Secrets and contacts.** No secret, token or personal email address in
  code, docs, commits or PR text. The public security contact is
  `security@lawallet.io`.
- **Listener.** It is transport only, and `apps/web` must run without it
  (`apps/listener/CLAUDE.md`).

## 9. Which documentation is canonical

- `apps/docs/content/docs/**` is the published site: what operators,
  integrators and users read. Every page is listed in its section's
  `meta.json`.
- `docs/*.md` and `docs/services/*.md` are the contributor reference:
  architecture, testing, releasing, service contracts.
- Some topics exist in both trees with their own text. When you change one,
  update the other or name the drift in the PR.
- `docs/changelogs/` holds the release notes (see section 6).
- The API reference is generated from the OpenAPI document; do not hand-write
  it.

## 10. Agents and commands in this repo

`.claude/agents/<name>.md` are task-scoped briefs that any agent can read as a
checklist. `.claude/commands/<name>.md` are the repeatable procedures.

| Task                            | Brief                  | Procedure                            |
| ------------------------------- | ---------------------- | ------------------------------------ |
| REST API route handlers         | `api-route-author`     |                                      |
| Tests (Vitest, MSW, e2e)        | `test-writer`          | `test`, `coverage-gaps`              |
| Schema, migrations, seed        | `prisma-migrator`      | `migrate-dev`                        |
| UI components                   | `ui-component-builder` | `add-component`                      |
| Auth, RBAC, validation audit    | `security-auditor`     | `audit-auth`                         |
| Wallet drivers and plugins      | `integration-author`   | `add-integration`, `pnpm plugin:new` |
| Docs (Fumadocs, OpenAPI)        | `docs-writer`          | `docs-sync`                          |
| Logs and traces                 | `debug-helper`         | `sentry-triage`                      |
| Start work, pre-PR gate, review |                        | `start-work`, `check`, `review-pr`   |
| Dependencies, deployment env    |                        | `deps-sweep`, `deploy-check`         |
| Benchmarks, release             |                        | `perf`, `release`                    |

Reference skills live in `.agents/skills/<name>/SKILL.md` (Next.js, Vitest,
Prisma, shadcn, Tailwind v4, Node backend patterns, SEO, accessibility; the
`shadcn` one runs the shadcn CLI from npm, so it is not linked into
`.claude/skills/`). Read
the one that matches the task before starting.
