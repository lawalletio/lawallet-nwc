# lawallet-listener: NWC Payment Listener

Transport-only NWC relay bridge. Lives in `apps/listener/`, runs as its own
container next to `lawallet-web`, and exists for one reason: `apps/web` is
built for lambda-style deployments (Vercel), where every NWC operation pays a
full relay-websocket handshake and nothing can _listen_ for incoming events.
The listener has a real runtime, so it keeps the websockets open — both
directions get fast.

**Container**: `listener` (docker compose service) — published multi-arch image: `masize/lawallet-nwc-listener`
**Port**: `LISTENER_PORT` (default 4100)
**Storage**: service-owned `listener` schema in the shared Postgres

All business logic (payment matching, invoice state, receipts, LUD-22
operator webhooks) stays in `apps/web`. The listener moves bytes.

---

## Architecture

```
            ┌──────────────────────────── apps/listener ───────────────────────────┐
            │                                                                      │
Postgres ───┤ LISTEN remote_wallet_changed  ──►  reconcile pool (add/remove/rotate)│
 (shared)   │ SELECT ACTIVE NWC RemoteWallets                                      │
            │                                                                      │
NWC relays ─┤ one live NWCClient per wallet — subscribeNotifications               │
            │   payment_received / payment_sent                                    │
            │        │                                                             │
            │        ▼                                                             │
            │ dedup store (listener.processed_events)                              │
            │        │ new events only                                             │
            │        ▼                                                             │
apps/web ◄──┤ POST /api/webhooks/nwc   (HMAC-signed, retried, swept)               │
            │                                                                      │
apps/web ──►┤ POST /v1/nwc/payments    (idempotent card/proxy payment over warm NWC)│
            │ GET  /v1/nwc/payments/:id (late-result reconciliation)               │
            │ POST /nwc/request        (legacy/general NWC proxy)                  │
            │ GET  /status             (dashboard: relays, connections, events)    │
            │ GET  /ready              (capabilities + ready/not-ready wallets)     │
            │ GET  /health             (compose healthcheck)                       │
            └──────────────────────────────────────────────────────────────────────┘
```

The pool decrypts each encrypted `RemoteWallet.config.connectionString` with
the same `NWC_VAULT_SECRET` used by web (`lwrw1:` envelopes). When deferred
LUD-16 settlement is enabled, it also loads the system wallet from
`ProxyServiceConfig` (`lwrw1:` or leftover `LWPX01` during conversion).
The listener never receives the zap-receipt signer. A
startup/10-minute scheduler HMAC-signs
`POST /api/internal/lud16-proxy/reconcile`, while ordinary
`payment_received`/`payment_sent` notifications continue through the existing
webhook.

A second scheduler HMAC-signs `POST /api/internal/zaps/settle` every
`ZAP_SETTLE_INTERVAL_MS` (default 20s, `0` disables). NIP-47 makes
`notifications` **optional**, so a wallet is free never to emit
`payment_received` — for those wallets a zap invoice would stay pending and its
NIP-57 kind:9735 receipt would never be published. The tick lets web poll those
invoices with `lookup_invoice` instead of waiting to be told. The listener
carries no settlement opinion and names no invoice: web selects the candidates,
bounds the relay traffic with its own per-invoice backoff, and decides what
counts as settled.

The zap tick is **adaptive**. Web answers
`{ accepted, pending, nextPollAt }` (`zapSettleAckSchema` in
`packages/shared/src/listener.ts`): whether any zap invoice is still open and
when the earliest is next due, computed with one indexed query before the sweep
is deferred (the sweep itself only runs when something is due). While
`pending` is true the listener ticks every `ZAP_SETTLE_INTERVAL_MS`, or later
when `nextPollAt` says nothing is due yet; while it is false the gap doubles up
to `ZAP_SETTLE_MAX_INTERVAL_MS` (default 5 min). A `payment_received`
notification or a successful proxied `make_invoice` drops it back to the fast
cadence. A web build that answers only `{ accepted: true }` (or an error)
reads as "unknown" and keeps the fixed `ZAP_SETTLE_INTERVAL_MS` cadence, so
mixed versions behave exactly as before.

A third scheduler is the **cash-out swap cron**: it HMAC-signs
`POST /api/internal/swaps/reconcile`, and web asks each provider (Wapu /
Bull Bitcoin) for the status of every swap still in flight, persists it
(paid, transfer done, expired, failed) and pushes `swaps:updated` over SSE.
It uses the same adaptive scheduler and ack shape (`SwapReconcileAck`, an alias of `ZapSettleAck`):
every `SWAP_RECONCILE_INTERVAL_MS` (default 1 min, `0` disables) while web
reports a swap in flight, doubling up to `SWAP_RECONCILE_MAX_INTERVAL_MS`
(default 5 min) while none is. The 10-minute proxy tick still runs the same
pass as a safety net for listeners that predate this timer.

The proxy reconcile tick also carries web's housekeeping, since web has no
scheduler of its own on serverless: ordinary (non-proxy) invoices still
`PENDING` an hour past `expiresAt` are moved to `EXPIRED` in `LIMIT`ed batches
(`lib/maintenance/expire-invoices.ts`), and at most once an hour
`lib/maintenance/retention.ts` prunes the activity log, forwarding-hop markers,
finished notification deliveries and non-proxy invoices that expired unpaid,
once older than `DATA_RETENTION_DAYS` (web env, default 90, `0` disables). Until
then a late `payment_received` webhook still settles an `EXPIRED` invoice.

A Prisma migration in `apps/web` installs a trigger on `"RemoteWallet"`:
every INSERT/UPDATE/DELETE fires `pg_notify('remote_wallet_changed',
'{"id": "...", "op": "..."}')` on COMMIT. The listener reconciles the
affected wallet; anything unparseable (or a LISTEN reconnect) triggers a full
reconcile, and a periodic full reconcile (default every 5 min) is the safety
net for missed notifications.

Cross-service schemas (webhook payload, idempotent payments, `/nwc/request`,
`/status`, header names, channel name) live in
**`packages/shared/src/listener.ts`** — both sides import the same Zod
definitions.

## Data (dedup + event feed)

The service bootstraps its own schema on startup (idempotent DDL, never part
of web's Prisma migrations):

```sql
CREATE SCHEMA IF NOT EXISTS listener;
CREATE TABLE IF NOT EXISTS listener.processed_events (
  event_key          text PRIMARY KEY,   -- sha256(walletId|type|payment_hash)
  wallet_id          text NOT NULL,
  notification_type  text NOT NULL,
  payment_hash       text,
  amount_msats       bigint,
  settled_at         timestamptz,
  payload            jsonb NOT NULL,     -- raw Nip47Transaction
  received_at        timestamptz NOT NULL DEFAULT now(),
  webhook_status     text NOT NULL DEFAULT 'pending',  -- pending|delivered|failed
  webhook_attempts   integer NOT NULL DEFAULT 0,
  webhook_last_error text,
  delivered_at       timestamptz
);
```

A companion `listener.wallet_cursors` table (wallet_id PK, last_seen_at)
anchors downtime catch-up, and `processed_events.recovered` flags synthesized
recoveries. The main table powers dedup (`INSERT … ON CONFLICT DO NOTHING` —
atomic claim),
the dashboard's recent-events feed, per-wallet `lastEventAt`, and webhook
delivery tracking. Retention: pruned hourly after `EVENT_RETENTION_DAYS`
(default 30); notifications older than retention−1 days are dropped before
storage so pruning can't reopen the dedup window.

The `event_key` is derived rather than a Nostr event id (the SDK's
notification callback doesn't expose one) — which also dedups a wallet
republishing the same notification as different Nostr events.

### Outgoing-payment journal

Card payments use a separate `listener.nwc_requests` journal keyed by the
deterministic `requestId = sha256(walletId|paymentHash)`. Deferred proxy
forward attempts add their persisted attempt number and use
`requestId = sha256(walletId|paymentHash|proxyPaymentId|attemptNo)`, allowing
an explicitly rejected payment to retry the same unexpired invoice without
reusing an ambiguous operation or joining a different source payment. The
journal stores the wallet,
BOLT-11, payment hash, payload hash, dispatch boundary, outcome, preimage,
fees and errors. The journal is claimed before `pay_invoice`, so concurrent
copies of the same callback join one operation instead of publishing twice.
Finished request IDs (`succeeded`, `rejected`, `not_started`) are kept for 30
days as idempotency tombstones — by then every invoice they could pay has long
expired — and pruned with the hourly event prune. `EVENT_RETENTION_DAYS`
applies only to notification/feed history.

States are `pending`, `succeeded`, `rejected`, `unknown` and `not_started`.
On restart, an interrupted row before the dispatch boundary becomes
`not_started`; a row at or beyond that boundary becomes `unknown` and is
**never republished automatically**. `payment_sent` notifications and
read-only `lookup_invoice` calls can move `pending`/`unknown` to `succeeded`
after verifying `sha256(preimage) === paymentHash`. Terminal rows are pruned
after 30 days; `pending` and unresolved `unknown` rows are retained.

RemoteWallet receive actions use the same journal and safety boundary with
`requestId = sha256(walletId|paymentHash|legId|attemptNo)`. The webhook
durably records the source receipt before acknowledging the listener event,
and both the immediate webhook wake-up and the existing startup/10-minute
reconciler call the RemoteWallet forwarding worker. See
[RemoteWallet receive forwarding](./REMOTE-WALLET-FORWARDING.md).

## Connection readiness

Creating a subscription is not enough to serve a low-latency payment. Each
wallet moves through `connecting → negotiating → ready`; negotiation performs
a `get_info` round trip to prove relay connectivity, encryption and wallet
responses before the payment API uses the client. A wallet-level rejection
still proves the transport is alive. Relay loss changes the state to
`disconnected`; connection/warm-up failures use `error` and retry with
backoff. Startup warm-ups are concurrency-limited, while a targeted reconcile
for a newly requested wallet is prioritized.

All pooled clients share **one WebSocket per relay URL** (`src/nwc/shared-relays.ts`
swaps each `NWCClient`'s private `ReconnectingPool` for a shared-socket one),
so 94 wallets on one relay hold one socket, and a dropped socket is redialed
once rather than once per wallet. A client's teardown only closes its own
subscriptions; the socket closes when its last client leaves. Past
`RELAY_MAX_SUBS_PER_SOCKET` REQs on one socket, another socket to the same
relay is opened (relay-nwc.rizful.com allows 100 per connection).

Connect failures that look like relay throttling (`Failed to connect`, 429,
`rate-limited`) open a cooldown on the relay **host**, shared by every wallet
on it: no wallet dials that host until it expires, then exactly one connect
probes it. Success clears it; failure doubles it (`RELAY_COOLDOWN_BASE_MS` →
`RELAY_COOLDOWN_MAX_MS`). While a host cools, `/nwc/request` fails fast with
`relay_error` (card payments with `wallet_not_connected`) so web falls back to
direct NWC, catch-up and dead-wallet probes skip it, and disconnected clients
on it are dropped so the SDK's own per-wallet reconnect loop stops. Connect
starts are also spaced by `CONNECT_STAGGER_MS`, so boot doesn't open every
socket at once.

Foreground card payments take priority: catch-up and dead-wallet maintenance
probes are deferred for that wallet until the payment completes.

## Missed-event recovery (downtime catch-up)

NWC notification kinds (23196/23197) are **ephemeral** — relays don't store
them, and the SDK re-subscribes without `since` after a drop, so anything
published while the listener (or a relay link) was down would be lost. The
listener recovers those events with a **hybrid catch-up**, anchored on a
persisted per-wallet cursor (`listener.wallet_cursors.last_seen_at`):

1. **Wallet path (primary)** — NIP-47 `list_transactions` against the wallet's
   own ledger (paginated, settled-only, `incoming → payment_received`,
   `outgoing → payment_sent`). Works regardless of relay retention. Wallets
   answering `NOT_IMPLEMENTED` are remembered and skipped until the next full
   reconcile.
2. **Relay path (best-effort)** — a one-shot REQ with `since` for kinds
   23196/23197, decrypted via the client's negotiated encryption. Only pays
   off on NWC relays that retain ephemeral events; failures are skipped
   silently.

Catch-up runs on subscribe (startup / wallet added / rotation), when the 30s
connectivity watcher sees a relay link flip back up, and on a periodic safety
timer. Recovered events flow through the SAME dedup + webhook pipeline (the
derived event key makes replays free) and are flagged `recovered: true` in
the store, the `/status` feed and the webhook payload. Rules:

- **First sighting of a wallet seeds the cursor at `now` — no backfill.**
  Recovery covers downtime; it never imports pre-existing wallet history.
- Window: `from = max(cursor − CATCHUP_OVERLAP_SECONDS, now −
CATCHUP_MAX_WINDOW_HOURS)`, `until = now` (after the live subscription is
  re-established, so the overlap is dedup-covered).
- The cursor only advances after a run that covered its whole window —
  failures retry the same window next time. Nothing else moves it: a live
  event says nothing about the events before it, so letting it advance the
  cursor would put an event the relay dropped out of reach of every later run.
- A window with more settled transactions than one run pages through (20 pages
  of 50) does not advance the cursor either. What was read is delivered, and
  the next run reads the newest 1000 again (dedup absorbs them). That only
  helps a wallet that drops back under the cap: the window never starts
  earlier than `now − CATCHUP_MAX_WINDOW_HOURS`, so a wallet that stays above
  1000 settled transactions per window never has its oldest ones read, and
  they are lost once they age out. Each such run logs
  `catchup.pagination_capped`.
- A page ends the scan when the wallet's `total_count` says everything was
  read, or, for a wallet that sends no total, when the page is shorter than
  the 50 asked for. An empty page always ends it.

## Auto-archival (dead and idle wallets)

A wallet that will never answer again must not drive an endless reconnect loop.
The listener detects two flavours of that and asks web to archive the row.
Detection is **transport-only**: the listener observes and reports; **web decides
and writes**.

### Path 1 — probe-confirmed death (`reason: 'unresponsive'`)

Disposable LNCurl wallets are destroyed by their provider when they run out of
sats. Only `provider: 'lncurl'` wallets are archived on this signal — a few
hours of silence from a user's own NWC is not death, and **neither is silence
from the LUD-16 proxy's credential**, which is the operator's own Alby or
self-hosted node. Both take the 48h path instead.

- **The rule:** a wallet is a candidate when it's `ready`, its relays are
  **currently connected** (so this is the wallet going silent, not a network
  outage), and it hasn't shown a sign of life for `DEAD_THRESHOLD_HOURS`
  (default 4). "Sign of life" = a received notification, a successful proxied
  or card-payment request, or a successful liveness probe.
- **Confirmation:** every `DEAD_PROBE_INTERVAL_MS` (default 15 min) the prober
  issues a cheap `get_info` to each candidate under `DEAD_PROBE_TIMEOUT_MS`.
  A reply — even a NIP-47 _error_ reply — means the wallet is alive (the clock
  resets). Only a clean no-reply timeout **with relays still up** confirms
  death; a transport error is inconclusive and retried next sweep. Death is
  declared only after `DEAD_CONFIRMATION_PROBES` (default 3) such timeouts in a
  row — a single slow reply can never archive a live wallet. Total
  time-to-archive ≈ `DEAD_THRESHOLD_HOURS` + `(DEAD_CONFIRMATION_PROBES − 1) ×
DEAD_PROBE_INTERVAL_MS` (~4h30m with the defaults).

### Path 2 — idle past the archive window (`reason: 'idle' | 'warmup_failed'`)

Path 1 can only see `ready` wallets. A wallet whose NWC warm-up keeps failing
never gets there: it stays `state: 'error'`, emits no notifications, and cannot
be probed — so before this path it retried every 60s forever and never reached
archival (issue #279, LAWALLET-LISTENER-1/2).

- **The rule (product policy):** more than `WALLET_ARCHIVE_IDLE_HOURS`
  (**48h**, and web enforces the same 48h independently) with no sign of life at
  all → report. `warmup_failed` when the wallet has never been `ready` in any
  process lifetime, `idle` when it has. Unlike path 1 this applies to **every**
  wallet regardless of provider, and needs no probe.
- **The clock is in Postgres**, not process memory:
  `listener.wallet_cursors.last_active_at` / `ready_at` /
  `archive_reported_at`, written alongside the catch-up cursor (`last_seen_at`
  is untouched — moving it would skip event recovery). A restart therefore
  neither resets the idle clock nor re-reports a wallet, and warmup errors for
  an already-reported wallet stay out of Sentry.
- **Listener downtime is not wallet idleness.** At boot the service reads its own
  liveness watermark (`max(updated_at)` over `listener.wallet_cursors`) and
  discounts the outage from every idle measurement — otherwise a listener that
  was off for three days would see the whole pool as idle on its first sweep
  (~60s after boot) and mass-archive it, primary Lightning Address links
  included. A fast restart discounts ~nothing, so restarting still cannot reset
  idleness. Idleness accrued _before_ the outage still counts, so a wallet only
  needs the remainder of the 48h in observed time. When downtime is unreadable,
  the whole pre-boot stretch is treated as unobserved (fail safe).
- **A reported wallet is parked**: its reconnect backoff jumps from the 60s
  ceiling to `WALLET_ARCHIVE_RETRY_MS` (default 6h), which is also when the
  report is retried if web declined it. A foreground card payment un-parks it.
  Wallets in `connecting` / `negotiating` are never archived — a queued startup
  warm-up looks exactly like that.

A wallet this service does not connect to (`src/nwc/private-relay.ts`: more than
five relays, or every one of them on a private network or without an answer) is
never reported on this path. Its silence is ours, so the sweep skips it and
restarts its idle clock; once a relay can be used it has a fresh window. One
relay that cannot be used is not enough: the others are used. After a refusal
the wallet is reported only once its relays resolve and a connection has failed
since, so an outage that ends just before a sweep archives nothing.

So a wallet whose relay domain is gone for good stays in the list. Its owner
sees it as unreachable, with `reason: 'relay_unresolved'` on the balance
endpoint, and the operator gets one `NWC listener error` activity entry per
listener start.

### Report → archive → reconcile

The listener POSTs a `wallet_dead` webhook (`{ walletId, unresponsiveSeconds,
relaysConnected, reason, lastState?, everReady? }`). Web
(`lib/wallet/archive-dead-wallet.ts`) re-checks the rules and writes:

- **`RemoteWallet`** → `status = DEAD`, `diedAt = now`, `diedReason = reason`,
  `isDefault = false` (idempotent on `status = 'ACTIVE'`). That fires
  `remote_wallet_changed` → the listener reconciles the wallet out of the pool,
  ending the churn. The owner can PATCH it back to `ACTIVE`, which clears
  `diedAt` / `diedReason`.
- **`ProxyServiceConfig`** (the LUD-16 proxy's own wallet id, which is not a
  `RemoteWallet` row) → `archivedAt`, `archivedReason`, `enabled = false`. New
  proxy intake stops; outstanding settlements still finish, since those read the
  stored credential regardless of `enabled`. Re-enabling the proxy — or storing a
  fresh NWC URI — clears the archive. **Only the 48h rule archives the proxy**:
  its credential is operator-owned, so an `unresponsive` probe report is refused
  outright, and the 48h contradiction check is repeated inside the conditional
  update so a payment landing mid-decision cannot lose the race.

Web refuses reports that don't meet its own rules: an `unresponsive` report with
`relaysConnected: false`, an `unresponsive` report about the LUD-16 proxy wallet,
an `idle`/`warmup_failed` report below 48h, or a proxy report contradicted by a
`lastListenerSeenAt` inside the window.

**A 2xx is not an archive.** The ack body carries `walletDeadOutcome`:
`archived` / `noop` mean the wallet is in the reported state, `ignored` /
`unknown_wallet` mean web refused. Only the first two let the listener record the
report, park the wallet and mute its warmup errors; a refusal leaves the wallet on
its normal reconnect cadence with its errors still reaching Sentry, and is only
rate-limited in memory so the same refusal isn't re-asked every sweep.

### Coming back from an archive

A wallet web brings back must not inherit the age that got it archived, or the
Sentry mute. On a **targeted** reconcile (one `remote_wallet_changed` NOTIFY —
never the bulk startup reconcile, which would let a restart erase idleness) the
listener resets `last_active_at` and clears `archive_reported_at`:

- a wallet re-entering the pool or rotating its credential (DEAD → ACTIVE, a new
  NWC URI, an un-archived proxy) gets a fresh 48h window unconditionally;
- a wallet that never left the pool (an archived LUD-16 proxy still settling) is
  only reset if it had actually been reported, so unrelated config writes cost
  nothing;
- a previously-reported wallet that completes warm-up clears its own report, so
  its next failure reaches Sentry instead of being muted forever.

Disable the whole feature per deployment with
`DEAD_WALLET_DETECTION_ENABLED=false`.

## HTTP API

| Endpoint                          | Auth   | Description                                                                                                                               |
| --------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /health`                     | none   | `200` while the service can do its job, `503` once Postgres has gone unanswered for 45s or no full reconcile has run for 3 intervals      |
| `GET /ready`                      | none   | Readiness, `nwc_payments_v1` capability, and ready/not-ready wallet counts. `503` under the same conditions as `/health`                  |
| `GET /status`                     | Bearer | Relays, connections, counters, recent events. **Never 5xx** — each part degrades independently and a failed part is named in `degraded[]` |
| `POST /v1/nwc/payments`           | Bearer | Start or join an idempotent wallet-ID-routed card payment                                                                                 |
| `GET /v1/nwc/payments/:requestId` | Bearer | Read/reconcile a durable payment outcome without publishing                                                                               |
| `POST /nwc/request`               | Bearer | Proxy an NWC call over the pooled connection                                                                                              |

All request and response shapes are Zod schemas in
`packages/shared/src/listener.ts`, imported by both services. `GET /status`
answers `listenerStatusResponseSchema`; web proxies it to the dashboard through
`GET /api/admin/listener/status`.

### Resilience

`GET /status` is built defensively: the relay/connection/counter view is
in-memory and always available, so a transient DB fault only empties the
`recentEvents` feed (and adds `"recentEvents"` to `degraded[]`) — it never 500s
the endpoint. The process also installs `unhandledRejection` /
`uncaughtException` backstops and a pg-pool `error` handler, so a relay
reconnect storm or a dropped idle DB connection is logged, not fatal — the
daemon stays up and answering.

Auth: `Authorization: Bearer <LISTENER_REQUEST_AUTH_SECRET>`, compared
constant-time. `LISTENER_REQUEST_AUTH_SECRET` is optional; when absent the
listener falls back to `LISTENER_AUTH_SECRET`. Webhook signing always uses
`LISTENER_AUTH_SECRET`, which lets deployments separate the two trust
directions without breaking existing installations.

`GET /ready` is unauthenticated for orchestrators and background capability
probes:

```json
{
  "status": "ready",
  "capabilities": ["nwc_payments_v1"],
  "wallets": { "total": 12, "ready": 11, "notReady": 1 }
}
```

Both endpoints answer `503` (`status: "unhealthy"` / `"not_ready"`) when the
service is cut off from its database or its reconcile loop has stopped:
Postgres unanswered for 45 seconds, or no full reconcile for three
`RECONCILE_INTERVAL_MS` (15 minutes by default). `/health` also returns `db`
(this probe's result) and `reconcileAgeSeconds`. Any answer from Postgres
resets the 45 seconds: the probe's own `SELECT 1` (stamped when it arrives,
even after the probe's 750 ms deadline), the `LISTEN` heartbeat every 30
seconds, and a reconcile read. So a database that is slow but answering stays
`200`, and so does a single failed probe. Web reads a non-2xx `/ready` as
"pay direct".

The HTTP server starts only after database/schema bootstrap and the initial
wallet reconcile, so a slow start shows up as a refused connection, never as a
`503`. An individual wallet can still be negotiating or errored;
that is reflected in the counts and does not make the optional service itself
unready.

### Idempotent card payments

`POST /v1/nwc/payments` accepts `nwcPaymentRequestSchema`:

```ts
{
  requestId: string   // 64-hex deterministic operation id
  walletId: string    // RemoteWallet.id; no credential-bearing NWC URI
  invoice: string     // BOLT-11, max 8192 characters
  paymentHash: string // 64-hex
  idempotencyScope?: string // proxy payment ID
  attemptNo?: number  // proxy retry sequence within that scope
  waitMs?: number     // 100–8000; default 8000
}
```

The listener verifies the deterministic request ID, atomically binds it to
the exact payload, and routes by `walletId`. A missing wallet triggers one
targeted database reconcile and a short readiness grace period. Duplicate
requests in the same process share one promise; duplicates after restart read
the durable journal. Reusing an ID with a different payload returns
`409 request_conflict` and never invokes NWC.

The HTTP request long-polls for at most eight seconds. `202` does **not**
cancel the SDK request: the operation continues in the listener and its late
result is journaled. Poll `GET /v1/nwc/payments/:requestId` to recover it; GET
may perform `lookup_invoice`, but never `pay_invoice`.

Responses use one flat contract:

```ts
{ ok: true, status: 'succeeded', requestId, preimage, feesPaidMsats }
| {
    ok: false
    status: 'pending' | 'unknown' | 'rejected' | 'not_started'
    requestId
    error?: { code, message, walletErrorCode? }
  }
```

| Outcome                   | HTTP | Meaning                                              | Web may pay directly? |
| ------------------------- | ---- | ---------------------------------------------------- | --------------------- |
| `succeeded`               | 200  | Verified preimage, terminal success                  | no                    |
| `pending` / `unknown`     | 202  | NWC publication may have happened; reconcile this ID | **no**                |
| `rejected`                | 422  | The wallet answered an error; the journal keeps it   | **no**                |
| `not_started`             | 503  | Listener definitively did not invoke NWC             | **yes**               |
| `request_conflict`        | 409  | ID belongs to another payload                        | **no**                |
| `request_not_found` (GET) | 404  | No durable journal row                               | n/a                   |

`rejected` says what the wallet answered. An ambiguous error is not proof of
failure, so for a card web closes the attempt only when `walletErrorCode` is one
that proves nothing was sent (`PRE_FLIGHT_REJECTIONS` in
`apps/web/lib/wallet/payment-outcome.ts`). Any other error leaves it `UNKNOWN`
with `errorCode` `WALLET_ERROR_UNPROVEN`, and the card pays nothing else. From
then on web does not ask the listener about that attempt, because its journal
row is pruned after 30 days and has nothing to add. Web asks the wallet itself
with `lookup_invoice`, over its own connection: once in the background right
after the error, and again when the same payment is retried or the card is
tapped. The attempt is settled by that lookup or by a `payment_sent` event with
the preimage, also while the listener is down.

An unresolved attempt whose invoice has expired is never posted again. If the
listener has no final answer for it, web asks the wallet, unless the journal
still says `pending`: the listener may be waiting for the wallet's reply.

The journal row is written before anything is sent, so for such an attempt a
`request_not_found` about that request id proves nothing went out. Web then
closes it as `NOT_STARTED` when the invoice expired at least five minutes ago,
the attempt is younger than the journal's retention
(`NWC_REQUEST_RETENTION_DAYS`, with a day to spare) and the wallet has no record
of the payment. An unreachable listener or any other `404` closes nothing.

Network timeout/reset after POST, an unparseable response, and any unexpected
listener response are ambiguous from web's perspective: it must keep the
attempt on `LISTENER` and reconcile rather than opening a direct connection.
Only an explicit `not_started` (or a known pre-dispatch unsupported/auth
response) permits the regular direct-NWC path.

`GET /status` exposes `counters.nwcPayments`,
`counters.nwcPaymentDuplicates`, and the live
`counters.nwcPaymentsPending` gauge for this path.

### Legacy/general proxy

`POST /nwc/request` body (`nwcProxyRequestSchema`): `{ connectionString,
walletId?, method, params, timeoutMs? }` — keyed on the connection string the
caller already holds; `walletId` is correlation-only. Methods: `get_info`,
`get_balance`, `pay_invoice`, `make_invoice`, `lookup_invoice`,
`list_transactions`. Params and results are raw NIP-47 (msats) — unit
conversion stays in web's NWC driver. Request bodies over 64 KB are rejected
with `413`.

This endpoint remains for non-payment methods and compatibility with older
web deployments. New card payments use `/v1/nwc/payments`; they do not send a
connection string and do not use the legacy timeout/fallback semantics.

Error responses (`{ ok: false, error: { code, message, walletErrorCode? } }`):

| Code                   | HTTP | Meaning                              | Web fallback to direct?                   |
| ---------------------- | ---- | ------------------------------------ | ----------------------------------------- |
| `validation_error`     | 400  | Bad request body                     | yes                                       |
| `wallet_not_found`     | 404  | No pooled connection for that string | yes                                       |
| `wallet_not_connected` | 503  | Pool entry connecting / errored      | yes                                       |
| `wallet_error`         | 502  | Wallet's own NIP-47 rejection        | **no — final**                            |
| `timeout`              | 504  | No reply within the window           | yes (bounded by bolt11 single-settlement) |
| `relay_error`          | 502  | Other transport failure              | yes                                       |

## Webhook contract (listener → web)

`POST {WEB_ORIGIN}/api/webhooks/nwc` with headers:

- `X-LaWallet-Timestamp`: unix milliseconds
- `X-LaWallet-Signature`: `sha256=<hex HMAC-SHA256(secret, "<timestamp>.<rawBody>")>`

Web verifies constant-time (the `sha256=` prefix is optional on
verification) and rejects |now − timestamp| > 5 min. Payload is
`nwcWebhookPayloadSchema` — a discriminated union on `type`, all variants
sharing the base `{ eventKey, walletId, receivedAt (unix ms), recovered? }`:

- **`payment_received` / `payment_sent`** — add `payment: { paymentHash
(64-hex), preimage?, amountMsats?, feesPaidMsats?, settledAt? (unix s),
invoice?, description?, transaction }` where `transaction` is the raw
  `Nip47Transaction` passthrough (web owns all business interpretation).
- **`listener_error`** — `walletId` becomes optional (a connection-level
  error may not belong to a single wallet); adds `error: { code, message }`.
- **`wallet_dead`** — the listener wants a wallet archived (see
  "Auto-archival"); adds `unresponsiveSeconds`, `relaysConnected`, `reason`
  (`'unresponsive' | 'idle' | 'warmup_failed'`, defaulting to `'unresponsive'`
  for older listeners) and, for context, `lastState?` / `everReady?`. Web
  re-checks its own rules: `'unresponsive'` archives only an ACTIVE
  LNCurl-provider wallet and only with `relaysConnected: true` (never the LUD-16
  proxy wallet); `'idle'` and `'warmup_failed'` archive any ACTIVE wallet but
  only past 48h. The ack adds `walletDeadOutcome`
  (`'archived' | 'noop' | 'ignored' | 'unknown_wallet'`) — the listener must read
  it rather than inferring an archive from the 2xx.

Web is idempotent on `eventKey` and by invoice/wallet state; replays return
`{received: true}` without side effects. Responses: `200` ok · `401` bad
signature/skew · `400` schema mismatch · `404` integration disabled in
Settings. This endpoint is deliberately absent from the public OpenAPI spec —
it is an internal machine-to-machine contract.

Delivery: up to `WEBHOOK_MAX_ATTEMPTS` (default 5) inline attempts with
backoff (1s→2min); 2xx = delivered, 4xx≠429 = failed-for-now, 5xx/429/network
= retry. Anything not delivered inline
is persisted `failed` with a `webhook_next_attempt_at` gate and picked up by a
sweep every 5 minutes — one attempt per event per round, with exponential
backoff (2min→1h cap) per event. There is **no attempt cap**: a payment
webhook keeps retrying until apps/web accepts it or the event is pruned.
`pruneEvents()` (`store.ts`) deletes events older than `EVENT_RETENTION_DAYS`
(30 by default) whatever their delivery status, so a web outage shorter than
that heals with no data loss and no DLQ, and a longer one loses the events
that aged out.

The backoff only paces retries against a web app that is down. The first 2xx
of a sweep lifts it for the whole backlog, and the sweep keeps taking rounds
(50 events, 8 at a time) until nothing is left or a whole round is refused. A
backlog that is entirely backed off is probed on every sweep, oldest event
first, so recovery starts within five minutes of web coming back. A probe that
web answers with a 4xx says something about that event only, so the next one
is tried (up to 8); any other failure means web is still down and ends the
probe.

A live event always starts its inline delivery. A recovered (catch-up) event
that arrives while 32 deliveries are already in flight is shed: it stays
`pending` and the sweep delivers it. Each shed event logs `webhook.shed` and
counts in `/status` `counters.webhooksShed`.

If Postgres rejects a write for an incoming event (a stall, a failover), it is
retried three times (after 1 s, 5 s and 15 s) before it is given up with a
`notification.store_failed` error naming the event key and the write: `event`
(the insert) or `request` (the journal row that a `payment_sent` preimage
settles). The event is stored and sent to web before the journal row is tried.
Catch-up reads it again later for wallets that support `list_transactions`.

Observability: `/status` `counters.webhooksPending` is a live gauge of
currently-undelivered webhooks (0 = fully caught up). When the oldest
undelivered webhook has been stuck >10 minutes the sweep logs a
`webhook.backlog` warning (with the pending count, oldest age and target URL);
a successful late delivery logs `webhook.recovered`.

## Environment

Four variables are an operator's responsibility: `DATABASE_URL`,
`LISTENER_AUTH_SECRET`, `WEB_ORIGIN` and `NWC_VAULT_SECRET`. Everything below
them is a tunable with a default, and a blank value (`VAR=`, which rendered
templates produce for any field left empty) is treated the same as unset.
Upgrading into a release that adds one never means editing a deployment —
`apps/listener/tests/env.test.ts` holds that line.

| Variable                        | Description                                                                                    | Default                              |
| ------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------ |
| `DATABASE_URL`                  | Shared Postgres (same DB as web)                                                               | (required)                           |
| `LISTENER_PORT`                 | HTTP port                                                                                      | `4100`                               |
| `LISTENER_AUTH_SECRET`          | Webhook HMAC secret and bearer compatibility fallback, min 32 chars                            | (required)                           |
| `LISTENER_REQUEST_AUTH_SECRET`  | Dedicated web→listener bearer secret, min 32 chars                                             | falls back to `LISTENER_AUTH_SECRET` |
| `WEB_ORIGIN`                    | apps/web base URL for webhooks                                                                 | (required)                           |
| `NWC_VAULT_SECRET`              | Decrypts RemoteWallet and proxy NWC URIs, min 32 chars — same value as web                     | (required)                           |
| `LOG_LEVEL` / `LOG_PRETTY`      | Same conventions as web                                                                        | `info` / `false`                     |
| `RECONCILE_INTERVAL_MS`         | Full-reconcile safety net                                                                      | `300000`                             |
| `PROXY_RECONCILE_INTERVAL_MS`   | Deferred LUD-16 proxy recovery sweep                                                           | `600000`                             |
| `ZAP_SETTLE_INTERVAL_MS`        | Zap settlement poll tick — covers wallets with no NIP-47 notifications (0 disables)            | `20000`                              |
| `ZAP_SETTLE_MAX_INTERVAL_MS`    | Longest zap tick gap while web reports no open zap invoice (exponential backoff ceiling)       | `300000`                             |
| `NWC_REQUEST_TIMEOUT_MS`        | Default /nwc/request timeout                                                                   | `30000`                              |
| `RELAY_COOLDOWN_BASE_MS`        | First per-relay-host pause after a 429 / failed connect (doubles per failed probe)             | `5000`                               |
| `RELAY_COOLDOWN_MAX_MS`         | Per-relay-host cooldown ceiling                                                                | `300000`                             |
| `RELAY_MAX_SUBS_PER_SOCKET`     | REQs per shared relay socket before another socket to that relay is opened                     | `100`                                |
| `CONNECT_STAGGER_MS`            | Minimum gap between wallet connect starts (0 disables)                                         | `200`                                |
| `NWC_ALLOW_PRIVATE_RELAYS`      | Connect to relays on a private network (loopback, RFC 1918, link-local); web reads it too      | `false`                              |
| `WEBHOOK_MAX_ATTEMPTS`          | Inline delivery attempts                                                                       | `5`                                  |
| `EVENT_RETENTION_DAYS`          | Dedup/feed retention (values below 2 are raised to 2)                                          | `30`                                 |
| `CATCHUP_ENABLED`               | Missed-event recovery on/off                                                                   | `true`                               |
| `CATCHUP_MAX_WINDOW_HOURS`      | Furthest back a catch-up looks                                                                 | `24`                                 |
| `CATCHUP_OVERLAP_SECONDS`       | Overlap subtracted from the cursor                                                             | `300`                                |
| `CATCHUP_INTERVAL_MS`           | Periodic safety catch-up (0 disables)                                                          | `900000`                             |
| `DEAD_WALLET_DETECTION_ENABLED` | Auto-archival on/off (both the probe path and the idle path)                                   | `true`                               |
| `DEAD_THRESHOLD_HOURS`          | Silence (relays up) before a wallet is declared dead                                           | `4`                                  |
| `DEAD_PROBE_INTERVAL_MS`        | How often the dead-wallet prober sweeps                                                        | `900000`                             |
| `DEAD_PROBE_TIMEOUT_MS`         | Per-probe `get_info` timeout (< `NWC_REQUEST_TIMEOUT_MS`)                                      | `10000`                              |
| `DEAD_CONFIRMATION_PROBES`      | Consecutive failing probes required before archiving (guards against one transient slow reply) | `3`                                  |
| `WALLET_ARCHIVE_IDLE_HOURS`     | Idleness (no sign of life, probe or not) before a wallet is reported for archival              | `48`                                 |
| `WALLET_ARCHIVE_RETRY_MS`       | How long a reported wallet stays parked — its reconnect backoff and report retry               | `21600000`                           |

Web's side of the pairing: `LISTENER_URL`, `LISTENER_AUTH_SECRET`, and
optionally the same `LISTENER_REQUEST_AUTH_SECRET` (+ optional
`LISTENER_REQUEST_TIMEOUT_MS`, default 10000). All are optional to the web
application — it runs fully without the listener.

## Settings-based configuration (web side)

The pairing can also be managed at runtime in **Admin → Settings → NWC
Services**, stored in the Settings DB as `listener_enabled` /
`listener_url` / `listener_auth_secret`. `apps/web/lib/listener-config.ts`
resolves the EFFECTIVE config on every use:

- URL/secret: the DB value wins when set (empty = unset), else the
  `LISTENER_*` env var.
- The stored secret remains a compatibility shared credential for both
  directions, with one exception to "the DB value wins": when
  `LISTENER_REQUEST_AUTH_SECRET` is set in the environment, web→listener HTTP
  uses it even if a secret is stored (`lib/listener-config.ts`). The
  listener→web webhook HMAC still uses the stored secret, else
  `LISTENER_AUTH_SECRET`.
- `listener_enabled` row `'true'` → on (iff url+secret resolve); `'false'`
  → force-off even over env; **no row** → _env-auto_: on iff both env vars
  exist. Docker Compose supplies them only when the optional listener profile
  is configured; appliance bundles may provision them directly.
- Settings DB unreachable → env-only fallback; stored secrets under 32
  chars are ignored.

The toggle gates everything: the webhook receiver (404 when off), the driver
fast-path bridge, the status proxy, and the "NWC Listener" admin menu item.
`POST /api/settings/listener-probe` (settings-write gated) implements the
tab's **Test connection** button — it calls the listener's authenticated
`/status` and distinguishes `unauthorized` (secret mismatch) from
`unreachable` (network). The request is `{ url, secret? }` and the answer is
`{ ok: true, uptimeSeconds, connections, relays }` or
`{ ok: false, code, error }` with `code` one of `unreachable`, `unauthorized`,
`invalid_response` or `no_secret` (`listenerProbeResponseSchema`). When the form leaves the secret blank, the stored/env
secret is used only if the probed URL is the configured listener URL (same
origin); for any other URL the secret must be typed in, so the stored one is
never sent to a server that merely got pasted into the field.

## Hosting the listener separately (Vercel / Netlify deployments)

Serverless hosts can't run a long-lived websocket process, so deploy the
listener container elsewhere and paste its URL + shared secret into
**Settings → NWC Services**:

- **Railway** — New Project → Deploy from GitHub repo → set _Dockerfile
  Path_ to `apps/listener/Dockerfile` (root directory = repo root) → add the
  env vars above → generate a public domain. Healthcheck: `/health`.
- **Render** — Web Service from the repo, environment _Docker_, same
  Dockerfile path + env vars.
- **Fly.io** (recommended) — a committed `apps/listener/fly.toml` describes the
  service and `pnpm deploy:fly` (`scripts/deploy-listener-fly.sh`) stages the
  four required secrets and deploys in one step, adopting `NWC_VAULT_SECRET`
  and `LISTENER_AUTH_SECRET` from a Vercel project via
  `--from-vercel scope/project` so the two hosts cannot drift. Under the hood
  it is `fly deploy --config apps/listener/fly.toml --ha=false` **from the repo
  root**. Full walkthrough, verification and troubleshooting:
  `apps/docs/content/docs/deploy/fly.mdx` (docs site `/docs/deploy/fly`).
- **Any VPS** — `docker build -f apps/listener/Dockerfile .` and run with
  the env vars; put TLS in front if web connects over the public internet.

Requirements: the listener must reach the same Postgres as web (hosted
Postgres like Neon/Supabase/Railway works) and the Nostr relays; web must
reach the listener URL; the listener must reach `WEB_ORIGIN`. Operator-facing
walkthrough: `apps/docs/content/docs/deploy/listener-setup.mdx` (docs site
`/docs/deploy/listener-setup`).

Three constraints bite on managed platforms:

- **`DATABASE_URL` must be a DIRECT connection, not a pooled one.** The
  wallet-change listener holds a dedicated `LISTEN` client, and transaction-
  mode poolers (PgBouncer, Neon's `-pooler` host, Supabase's `:6543`) silently
  drop `LISTEN/NOTIFY`. Use the unpooled host — Neon exposes it as
  `DATABASE_URL_UNPOOLED`. Symptom: wallets only reconcile on the 5-minute
  `RECONCILE_INTERVAL_MS` safety net instead of instantly. The listener
  refuses to boot on an endpoint that looks pooled: a host whose first label
  ends in `-pooler` (Neon), or port `6543` on any host (Supabase's transaction
  pooler; `pnpm deploy:fly` refuses both as well). Neither tells a transaction
  pooler from a session one, so a session-mode pooler behind such a name is
  let through with `LISTENER_ALLOW_POOLED_DATABASE_URL=true`.
- **On Vercel, add the shared secrets with `--no-sensitive`.** `vercel env add`
  defaults Production variables to sensitive/write-only: `vercel env pull`
  returns them empty and the value is unrecoverable. `NWC_VAULT_SECRET` added
  that way encrypts every RemoteWallet under a key the listener can never be
  given, and the only recovery is re-encrypting from a deployment that still
  holds the outgoing key. `pnpm deploy:fly --from-vercel` relies on the value
  being readable.
- **Upgrade the listener before web when the proxy envelope format changes.**
  Web writes the proxy NWC URI in the `lwrw1:` envelope and converts a leftover
  `LWPX01` blob on boot. A listener old enough to only understand `LWPX01`
  cannot open the converted value, so deferred LUD-16 settlement stalls until
  it is redeployed. Both services ship from the same commit, so a merge that
  deploys both is fine; a web-only deploy is not. RemoteWallet connection
  strings are unaffected — every listener version reads `lwrw1:` for those.
- **Disable scale-to-zero and stay at one machine.** The process is a daemon
  holding a relay websocket per ACTIVE wallet; suspending it on HTTP idleness
  drops every subscription while `/health` still looks fine. Two instances
  double-subscribe — the DB dedup absorbs duplicate webhooks, but catch-up
  runs and the dead-wallet prober race on the shared cursors. On Fly this
  needs `fly deploy --ha=false`: `min_machines_running = 1` does not cap the
  count, and a plain deploy silently adds a spare (`fly scale count 1` to
  recover).

## Operations

- **Boot order**: after Postgres answers, the listener waits (up to ~2 min)
  for web's `prisma migrate deploy` to create the `"RemoteWallet"` table
  before starting the pool — on fresh installs both containers start
  together and the schema doesn't exist yet (`waitForSchema` in `src/db.ts`).
- **Dev**: `pnpm dev:setup` provisions `apps/listener/.env.local` per
  worktree; `pnpm dev:listener` runs it (tsx watch). The admin dashboard at
  `/admin/listener` shows live state (it polls the status proxy every 6 seconds
  while the tab is visible).
- **Compose**: plain `docker compose up` is web-only. Opt in with
  `LISTENER_URL=http://listener:4100`, an operator-generated
  `LISTENER_AUTH_SECRET`, and `docker compose --profile listener up`. The
  service is healthchecked via `GET /health`; web has no listener
  `depends_on`.
- **Shutdown**: SIGTERM closes the HTTP server, the LISTEN client, every
  NWC client, and the pg pool (10s force-exit guard).

## Failure modes

- **Listener down** → web fully functional, degraded to per-request relay
  handshakes for new operations whose listener circuit was already open; no
  incoming notifications until restart. A card POST that timed out or reset
  remains listener-owned and is reconciled by request ID — it is never blindly
  repeated over direct NWC. Dashboard shows `unreachable`.
- **Web down** → events keep landing in the dedup store; the sweep delivers
  them when web returns.
- **Relay down / listener down** → the SDK's internal loop resubscribes (1s
  cadence) and the hybrid catch-up recovers events missed during the gap
  (see "Missed-event recovery"): the wallet's `list_transactions` ledger is
  the source of truth, with a relay `since`-replay as best-effort extra.
  `lastEventAt` / `lastCatchupAt` in `/status` make gaps visible.
- **Bad wallet row** (malformed connection string) → skipped with a warning;
  never takes down the pool.
