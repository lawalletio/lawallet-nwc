---
description: Find the least-covered files in an area and write the missing tests — /coverage-gaps [path under apps/web]
---

Area: $ARGUMENTS (empty = the whole web app).

1. `pnpm --filter @lawallet-nwc/web test:coverage` — writes
   `apps/web/coverage/lcov.info` and an HTML report in `apps/web/coverage/`.
   The thresholds are in `apps/web/vitest.config.ts`.
2. From `lcov.info`, list the files of the area with the most uncovered lines
   (`LF` minus `LH` per `SF` record). Rank by uncovered lines, not by
   percentage.
3. Prioritize by risk, not by size: money paths (payments, claims, swaps,
   vouchers), auth and validation first; error branches before happy paths.
4. For each chosen file hand the `test-writer` agent a brief naming the file,
   the uncovered branches and the helpers to reuse (`tests/helpers/`,
   `tests/mocks/server.ts`). One test file per source file.
5. Re-run step 1 and report before/after for the files touched. Never lower a
   threshold and never exclude a file from coverage to make the gate pass.
