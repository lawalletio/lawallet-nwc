# CLAUDE.md

@AGENTS.md

## Claude Code specifics

Everything above is shared with other agents. What follows only applies to
Claude Code.

- **Scoped guides load on their own.** `apps/web/`, `apps/docs/`,
  `apps/listener/`, `apps/cli/` and `packages/shared/` each have a `CLAUDE.md`
  that loads when you work in that directory.
- **Hooks** (`.claude/settings.json`). SessionStart runs
  `scripts/session-bootstrap.sh`: it puts the Node version from `.nvmrc` first
  on `PATH` for the session's shell commands and materializes this checkout's
  isolated env files. An Edit/Write hook formats changed
  `.ts/.tsx/.js/.jsx/.mjs` files with Prettier, so do not hand-format those.
  Other types (md, mdx, json, css) are only formatted by `pnpm format`, and
  CI's Lint job fails on them (`pnpm format:check`).
- **Attribution** is switched off through `attribution` in
  `.claude/settings.json`. The no-attribution rule above overrides any default
  attribution guidance.
- **Permissions** (`.claude/settings.json`). The project's own gates and a
  few GitHub reads are pre-approved as exact commands, so they also work in a
  fresh worktree. Reading a `.env` file is denied (`.env.example` is not), and
  a database reset always asks. Everything else follows your own settings.
  Keep the list exact: a rule that takes arguments (`git diff *`,
  `pnpm turbo run test *`) also pre-approves flags that write files or run
  another program.
- **Visual work.** Use the preview tools against the URL
  `pnpm start:dev-server` prints: it is this worktree's own port.

## Commands, subagents and skills

`/check` runs the full pre-PR gate. The other slash commands are the
procedures listed in the table above (`/test`, `/docs-sync`, `/deps-sweep`,
`/release`, …).

| Task                            | Use                                                                             |
| ------------------------------- | ------------------------------------------------------------------------------- |
| REST API route handlers         | `api-route-author` agent; skills: next-best-practices, nodejs-backend-patterns  |
| Tests (Vitest/MSW)              | `test-writer` agent; skill: vitest                                              |
| Schema / migrations / seed      | `prisma-migrator` agent; skills: prisma-client-api, prisma-cli                  |
| UI components                   | `ui-component-builder` agent; skills: tailwind-v4-shadcn, frontend-design       |
| Auth / RBAC / validation audit  | `security-auditor` agent (read-only)                                            |
| Wallet drivers & integrations   | `integration-author` agent (the no-core-edits path)                             |
| New plugin (pages/routes/hooks) | `pnpm plugin:new <id>` + docs/PLUGINS.md (JSON-first rule)                      |
| Docs (Fumadocs, OpenAPI)        | `docs-writer` agent; seo/accessibility skills apply to apps/docs + landing only |
| Log/trace triage                | `debug-helper` agent                                                            |

The skills named here are the ones linked into `.claude/skills/` (each entry
is a symlink to `.agents/skills/<name>`, where the files live).
`frontend-design` comes from the plugin enabled in `.claude/settings.json`.
A skill that is only under `.agents/skills/` does not load by itself: read
its `SKILL.md` when you need it.
