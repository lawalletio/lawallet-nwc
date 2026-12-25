---
description: Regenerate the OpenAPI snapshot and MCP route manifest after a route or schema change, then run the drift gate
---

Run after adding, moving or deleting an API route, or after changing a schema
in `packages/shared/src/schemas.ts` or an operation in
`packages/openapi/src/paths/*`.

1. `pnpm docs:sync` — rewrites `packages/openapi/openapi.snapshot.json` and
   `apps/web/lib/mcp/route-manifest.ts`. Never edit either by hand.
2. If the snapshot gained an operation, classify it in `OPERATION_POLICY`
   (`apps/web/lib/mcp/policy.ts`) as read, write or excluded. Exclude anything
   that moves funds or changes where they go.
3. `pnpm docs:check` — must pass. It also fails on a route with no OpenAPI
   operation and on an MDX page missing from its section's `meta.json`. Add
   the operation or the `meta.json` entry; do not grow
   `scripts/docs-sync.allowlist.json`.
4. `pnpm --filter @lawallet-nwc/openapi test` and
   `pnpm --filter @lawallet-nwc/web exec vitest run tests/unit/lib/mcp`.
5. Show `git diff --stat` and summarize which operations changed.
