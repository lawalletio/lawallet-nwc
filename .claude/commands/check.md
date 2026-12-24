---
description: Pre-PR gate — typecheck + lint + format + tests + docs and deployment-env drift checks
---

Run the full pre-PR verification gate and report a pass/fail summary per step:

1. `pnpm turbo run typecheck`
2. `pnpm turbo run lint`
3. `pnpm format:check` — Prettier over the whole tree, md, mdx and json
   included. CI's Lint job runs it, and the edit hook only formats ts/js
   files, so `pnpm format` is what fixes a failure here
4. `pnpm turbo run test`
5. `pnpm docs:check` — OpenAPI snapshot, MCP route manifest and docs sidebar
   are current (`/docs-sync` fixes it)
6. `pnpm deploy:check` — every deployment template carries the env the code
   needs (`/deploy-check`)

Typecheck, lint and test are turbo-cached — unchanged packages replay
instantly. If anything
fails, show only the failing output, fix it if the fix is obvious and within
the current task's scope, and re-run the failed step. Do not mark the gate
passed while any step is red.
