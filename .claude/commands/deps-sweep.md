---
description: Dependency sweep — list outdated packages and advisories, upgrade the safe ones one at a time, re-run the gates
---

Scope: $ARGUMENTS (empty = report only, change nothing).

1. Report: `pnpm outdated -r` and `pnpm audit --prod` (the CI gate runs it
   with `--audit-level=high`). Group the result into patch/minor, majors, and
   advisories with the path that pulls each one in (`pnpm why <pkg>`).
2. Never run `pnpm update --latest`. For each package to upgrade: confirm the
   target version exists on the registry, read its changelog, raise the floor
   in the manifest and run `pnpm install`. For Next.js, read the upgrade notes
   under `apps/web/node_modules/next/dist/docs/` afterwards.
3. Majors are a decision for a person: list them with what breaks, do not
   apply them unless the scope names them.
4. A transitive advisory is fixed with an override in `pnpm-workspace.yaml`,
   in the range-scoped form (`pkg@<x: y`) with a comment naming the advisory.
   A range-scoped override rewrites every request that overlaps the range, so
   raise the manifest's own floor too. Remove an override once nothing asks
   for the vulnerable range.
5. After the lockfile changes check that only the intended packages moved:
   `git diff --stat pnpm-lock.yaml` and the list of added/removed versions.
6. Gates: `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm build`,
   `pnpm audit --prod --audit-level=high`; `pnpm e2e` when a runtime
   dependency of `apps/web` moved (stop any dev server first).
7. Report: what moved, what was left and why, and the audit summary.
