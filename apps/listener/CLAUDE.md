# apps/listener — NWC relay bridge (transport-only)

Long-running Node 24 service. Holds one live `NWCClient` (`@getalby/sdk`) per
ACTIVE NWC `RemoteWallet` read from the shared Postgres, forwards NIP-47
notifications to apps/web as HMAC-signed webhooks, and proxies NWC requests
over the open connections (`POST /nwc/request`) so web avoids a relay
handshake per call. Full contract + ops doc: `docs/services/NWC-LISTENER.md`.

## Invariants

- **Transport-only.** Never interpret payments — no invoice matching, no
  receipts, no business logic. That all lives in apps/web.
- **`pg` only, no Prisma.** LISTEN/NOTIFY needs a raw client anyway; every
  query in `src/db.ts` / `src/store.ts` is hand-written SQL against the
  quoted `"RemoteWallet"` table or the service-owned `listener` schema.
- **The `listener` schema is owned HERE** — bootstrapped idempotently by
  `src/store.ts` (`CREATE ... IF NOT EXISTS`). Never add it to web's Prisma
  migrations.
- **Cross-service contracts live in `packages/shared/src/listener.ts`**
  (webhook payload, /nwc/request, /status, header names, NOTIFY channel).
  Change shapes there, never inline.
- **apps/web must run without this service.** Anything new on the web side
  has to stay behind the optional `LISTENER_URL`/`LISTENER_AUTH_SECRET` envs.
- **Only four env vars are the operator's** (`DATABASE_URL`,
  `LISTENER_AUTH_SECRET`, `WEB_ORIGIN`, `NWC_VAULT_SECRET`). Every new one is
  a tunable with a default, declared through `intEnv`/`boolEnv`/`blankIsUnset`
  in `src/env.ts` so a blank `VAR=` (what rendered templates emit for an empty
  field) means unset rather than NaN-at-boot or a silently-false feature flag.
  An upgrade must never require an environment change; `tests/env.test.ts`
  enforces it.
- **Dedup key is derived**, not a Nostr event id (`sha256(walletId|type|`
  `payment_hash)`) — the SDK's `subscribeNotifications` callback never
  exposes raw events. Don't "fix" this without replacing the subscription
  layer. It's also what makes catch-up idempotent.
- **Catch-up synthesizes events through the SAME pipeline** as the live
  stream (dedup → webhook, `recovered: true`). First sighting of a wallet
  seeds its cursor at `now` — recovery covers downtime, it NEVER imports
  pre-existing wallet history. The cursor only advances after a successful
  run.
- **Stay alive.** `GET /status` computes each part (relays, connections,
  recentEvents) defensively — one failure degrades to empty + a `degraded[]`
  entry, it NEVER 500s (a 500 makes a healthy listener read as "unreachable").
  The process installs `unhandledRejection` / `uncaughtException` backstops
  (log, don't exit) and the pg `Pool` has an `error` handler — a relay
  reconnect storm or a dropped idle DB client must never crash the daemon.
- **Auto-archival is transport-only too.** The prober OBSERVES (relays up, no
  `get_info` reply for `DEAD_THRESHOLD_HOURS`; or no sign of life at all for
  `WALLET_ARCHIVE_IDLE_HOURS`, which is the only signal a never-`ready` wallet
  can give) and reports `wallet_dead`; the archival write lives in apps/web
  (`lib/wallet/archive-dead-wallet.ts` — RemoteWallet DEAD + `diedAt`, or
  `ProxyServiceConfig.archivedAt`). Never mark a wallet dead from here.
- **The idle clock is in Postgres, not `WalletConnection`.**
  `listener.wallet_cursors.last_active_at` / `ready_at` /
  `archive_reported_at`, so a restart neither resets idleness nor re-reports a
  wallet (which is also what keeps warmup failures out of Sentry a second
  time). `last_seen_at` stays the catch-up anchor — never write it from a
  liveness path.
- **Downtime is not idleness.** Boot reads `max(updated_at)` over
  `wallet_cursors` (BEFORE the pool writes to it) and discounts the outage from
  every idle measurement, so an outage longer than the archive window can't
  mass-archive the pool on the first sweep. Never "fix" this by resetting
  `last_active_at` at boot — that breaks restart-cannot-reset-idleness. Clocks
  are only reset by a TARGETED reconcile (one NOTIFY), never the bulk one.
- **A 2xx from web is not an archive.** `sendWalletDead` reads
  `walletDeadOutcome` from the ack; only `archived` / `noop` may record the
  report, park the wallet or mute its Sentry errors. `ignored` /
  `unknown_wallet` mean the wallet is still live.

## Module map (src/)

- `index.ts` — startup order, timers, shutdown
- `notification.ts` — the dedup → webhook pipeline shared by the live stream
  and catch-up; never writes the catch-up cursor
- `env.ts` — Zod env (memoized); loads `.env.local` best-effort
- `logger.ts` — pino root + `patchConsole` (SDK logs via console.\*)
- `metrics.ts` — in-memory /status counters
- `db.ts` — pg pool, wallet queries, dedicated LISTEN client w/ reconnect
- `store.ts` — `listener.processed_events` bootstrap, dedup, delivery state
- `nwc/reconcile.ts` — pure `diffWallets` (add/remove/rotate)
- `nwc/pool.ts` — NWCClient lifecycle, backoff, `request()` method map,
  onSubscribed/onReconnected hooks + 30s connectivity watcher
- `nwc/shared-relays.ts` — one relay WebSocket per relay URL for all
  clients (replaces each `NWCClient.pool`); per-client close never kills a
  shared socket; per-socket REQ cap spills to a second socket
- `nwc/catchup.ts` — downtime recovery: pure `planCatchupWindow` +
  `CatchupRunner` (list_transactions pagination primary, relay `since`-replay
  best-effort), anchored on `listener.wallet_cursors`
- `nwc/dead-prober.ts` — `DeadWalletProber`: two report paths, both via a
  `wallet_dead` webhook, neither writing RemoteWallet. (1) a destroyed
  disposable LNCurl wallet (silent past `DEAD_THRESHOLD_HOURS` while relays stay
  up, confirmed by a `get_info` probe). (2) any wallet idle past
  `WALLET_ARCHIVE_IDLE_HOURS` (48h) using the persisted clock — this is the path
  warmup-stuck wallets take, since they never become probe candidates. Reported
  wallets are parked via `NwcPool.parkWallet` so the 60s retry storm ends
- `webhook.ts` — HMAC signing, delivery retry, sweep (web-down recovery)
- `http/` — bearer auth + node:http routes (/health, /status, /nwc/request)

## Build & dev

- Boot waits for Postgres AND for web's `prisma migrate deploy` to create
  `"RemoteWallet"` (`waitForSchema` in src/db.ts, up to ~2 min) — fresh
  installs start both containers together before the schema exists.
- `pnpm dev:setup` at the repo root writes `apps/listener/.env.local`; then
  `pnpm dev:listener` (tsx watch). Tests: `pnpm --filter
@lawallet-nwc/listener test` (vitest, node env, everything mocked — no
  relay or DB needed).
- Build is **tsup**, not tsc: `@lawallet-nwc/shared` ships raw TS and Node
  won't type-strip under node_modules, so the shared package is bundled in
  (`noExternal`). `tsc --noEmit` stays the typecheck.
- `pnpm lint` here is `prettier --check`, resolving the repo-root
  `prettier.config.js`. There is no local copy to keep in sync.
