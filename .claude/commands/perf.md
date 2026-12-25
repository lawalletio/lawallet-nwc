---
description: Benchmark a CPU-bound hot path before and after a change — /perf [bench name filter]
---

Micro-benchmarks live in `apps/web/bench/*.bench.ts` (Vitest bench mode,
config `apps/web/vitest.bench.config.ts`). Background: `docs/BENCHMARK.md`.

1. On the base commit: `pnpm --filter @lawallet-nwc/web bench` — results land
   in `apps/web/bench-results/latest.json` (gitignored). Copy that file aside.
2. Apply the change and run it again.
3. Compare `hz` and `mean` per benchmark and report the ratio. Run twice when
   a difference is under ~10 %: local numbers are noisy, and CI runs the bench
   job as observational only.
4. A new hot path gets its own `apps/web/bench/<area>.bench.ts`: pure,
   CPU-bound functions only, no database and no network.

This measures CPU work only. Request latency and database round-trips are not
covered by these benches.
