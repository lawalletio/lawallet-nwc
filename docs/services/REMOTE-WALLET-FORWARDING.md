# RemoteWallet receive forwarding

RemoteWallet receive forwarding is an owner-scoped action in `lawallet-web`.
It is separate from the operator-managed LUD-16 deferred proxy: any
authenticated user can attach one `FORWARD` action to an active NWC wallet
whose mode is `SEND_RECEIVE`.

## Money model

Each immutable configuration revision snapshots a percentage fee, a fixed
base fee and one or more Lightning Address destinations. Destination
allocations must total exactly 10,000 bps. Defaults are 50 bps (0.5%) and one
sat.

All calculations use millisatoshis:

```text
retained = ceil(gross * feeBps / 10,000) + baseFeeMsats
target   = max(0, gross - retained)
```

The target is split with deterministic largest-remainder allocation, so the
legs always sum exactly to the target. Before requesting each destination
invoice, the engine reserves **1% + 1 sat** from that leg (the percentage is
rounded up to whole sats), plus whatever sub-sat remainder is left, so the
invoice is requested for a whole number of sats. The
planned reserve, actual routing fee, unused reserve and any fee overage are
stored separately. A destination invoice may be up to a tenth below that
reduced request and never more than 10 sats (dropping only the sub-sat part is
always fine), never above it; this separate shortfall remains in the wallet
and is recorded on the leg.

Routing usually costs less than the reserve. The leftover is still owed to the
destination, so it is **carried forward as pending balance** rather than kept
in the source wallet: on completion the engine parks it on a _residual_ leg of
the same receipt — one per paid leg — which the next batch to that destination
picks up. A residual leg is real pending balance and shows up in the pending amount,
but it never holds the originating receipt open, so a forward still reports
`COMPLETED` (and fires its notification and zap receipt) as soon as the
destination has been paid. A residual leg is never sent on its own: without
another payment to that destination it stays in the source wallet.

## Durable workflow

The listener webhook first inserts a receipt keyed by
`(walletId, paymentHash)`, preserving its listener `eventKey`, and only then
returns. Paused and pre-activation events are ignored. Events whose amount is
missing are retained as `BLOCKED` records and recovered with `lookup_invoice`.
This capture does not replace normal LaWallet `Invoice` settlement; both
paths continue for known invoices.

Workers claim receipts with short per-wallet action leases using `FOR UPDATE
SKIP LOCKED`. Only one receipt from a RemoteWallet can be processed at a time,
even with multiple workers. Each destination attempt is persisted before
payment and uses the listener journal request ID:

```text
sha256(walletId|destinationPaymentHash|legId|attemptNo)
```

An ambiguous `PENDING` or `UNKNOWN` result is never paid again until a
listener journal result, `payment_sent` notification, or wallet lookup proves
success or rejection/expiry. A `not_started` answer to a resubmission is
ambiguous too: it may come from this app's own circuit rather than the
listener's journal, and it only says that submission was not dispatched, so
the wallet is asked first.

A `payment_sent` notification can settle an attempt while a pass is working on
it, or settle an older attempt after a newer one was created. The pass looks
for a settled attempt again right before creating another one: if it finds one
it completes the legs that attempt covers and pays nothing.

Each attempt stores the legs it covers (`coveredLegIds`) before it is sent. The
batch can change afterwards, so everything is decided by covered leg:

- An attempt that settles completes its legs and no other.
- A leg is paid only when every attempt that covers it is ruled out. Another
  attempt settling does not rule one out.
- When two attempts that cover a leg settle, both proofs are kept and the receipt
  says so in its last error, also when it is `COMPLETED`. An attempt whose legs
  are all paid or replaced is still looked up, for 30 days.
- For an attempt from before this column the legs are worked out once: the latest
  one covers its whole batch, and an earlier one is matched by date and amount. If
  that leaves a doubt, or its first leg has left the batch, it may cover every
  unpaid leg for the same destination that was there when it was sent. Those are
  held as `UNKNOWN` with a reason until it is ruled out, and later ones go on.

Legs run sequentially within a receipt; separate
receipts may run concurrently. Succeeded legs are never reversed.

Database triggers serialize ownership of every destination payment hash
across RemoteWallet legs and the operator LUD-16 proxy, preventing the same
invoice from satisfying two forwarding obligations.

## Configuration and retries

Changing destinations or fees is atomic and does not require pausing the
action. It is rejected while an attempt that covers an open leg is not ruled
out. Paid legs
stay immutable; non-residual open legs are superseded and the remaining
amount is allocated under the new revision, while residual legs stay
payable. A revision is rejected if its new target is less than the amount
already paid plus outstanding residual balances.

Disabling or archiving a wallet pauses its action. While an action is paused
nothing is sent, but the payments already made are still looked up, so that the
owner can change the destination once they are resolved. Automatic retries use the
listener's existing ten-minute reconciliation wake-up. Manual retry only
advances safe `READY`, `REJECTED`, or `EXPIRED` legs; it cannot re-dispatch an
uncertain payment.

A terminal `INSUFFICIENT_BALANCE` response is safe to retry. The next attempt
requests a fresh, lower invoice and doubles the previous routing reserve. A
`PENDING` or `UNKNOWN` result never changes the reserve or creates another
payment.

## Forwarding to an address on this instance

A destination may be a Lightning Address hosted here. It is resolved internally
against the instance's own API origin instead of being fetched over the public
internet, so it works even when the public host is not reachable from the
server (a development instance answers on `http://localhost:<port>`, which the
outbound fetcher deliberately refuses).

Because a local destination can forward again, two independent guards keep a
payment from circling:

- **Config time.** Saving a destination walks the forwarding graph — deferred
  proxy redirects, the address-to-wallet binding, and wallet forward
  destinations — and refuses anything that leads back to the source. The walk
  runs on every route that writes a destination, so no single edit can complete
  a ring. `ALIAS` redirects are not part of the walk: they hand the payer the
  destination's own payRequest, so no funds pass through us.
- **Run time.** Each local hop stamps the invoice it is about to pay with
  `parent + 1`. The paying side reads that depth first and stops at
  `MAX_FORWARD_HOPS` (3), before minting anything. This is what covers the
  cases config-time detection cannot see: two concurrent edits racing a cycle
  into existence, or a restored backup.

A blocked chain leaves the funds in the source wallet and reports the hop limit
on the leg; nothing is lost.

## Owner API and live UI

- `GET|PUT|PATCH /api/remote-wallets/{id}/receive-action`
- `POST /api/remote-wallets/{id}/receive-action/force` moves every pending
  receipt forward and wakes the reconciler at once; it does not replace
  attempts whose result is `PENDING` or `UNKNOWN`.
- `GET /api/remote-wallets/{id}/forwarding-receipts`
- `GET /api/remote-wallets/{id}/forwarding-activity`
- `GET /api/remote-wallets/{id}/forwarding-receipts/{receiptId}`
- `POST /api/remote-wallets/{id}/forwarding-receipts/{receiptId}/retry`

Every route resolves the authenticated account and returns 404 for a wallet
or receipt owned by someone else. The wallet and admin details share an
Overview, Payments received, Forwarding, and receipt-audit interface. Payments
received combines ordinary incoming NWC transactions with forwarding receipts,
deduplicated by payment hash, while Forwarding shows the attempt/retry journal. The
payload-free `remote-wallet-forwarding:updated` SSE event invalidates only
owner-scoped API queries; no user data is broadcast in the event. The event
bus is in-process, so on a multi-instance host the event may not reach an open
page (see `docs/ARCHITECTURE.md`, "Real-time updates").
Payments and attempt activity use independent cursor pagination.

## Operator and wallet-owner runbook

### Prerequisites

1. Run the additive Prisma migrations before enabling an action:

   ```bash
   pnpm --filter @lawallet-nwc/web exec prisma migrate deploy
   ```

2. Keep the NWC Listener enabled, configured with the same vault secret as
   the web service, and healthy. The listener is the authoritative incoming
   settlement signal. It stores the receipt before the webhook response, then
   wakes the forwarding and notification reconcilers. Its recurring sweep
   provides recovery after a restart or missed relay notification.
3. Choose an active NWC RemoteWallet with `SEND_RECEIVE` capability. A wallet
   which cannot receive, pay invoices, and resolve a destination safely stays
   usable as a wallet but cannot enable this action.
4. Create a **Forward on receive** action in the RemoteWallet detail (or use
   **Create proxy wallet**), select one or more destinations, and make their
   allocations add up to exactly 10,000 bps. The action starts enabled only
   when the user chooses to enable it; existing wallets are not opted in by a
   migration.

The UI is the preferred configuration surface. Integrations can use the
owner-scoped endpoints listed above. A `PUT` configuration body contains
`feeBps`, `baseFeeSats`, `enabled`, and
`destinations: [{ address, allocationBps }]`. Percentage fees are capped at
10%. A `PATCH` body of `{ "enabled": false }` pauses the action; `{ "enabled":
true }` resumes it and immediately wakes a safe reconciliation pass.

### How to operate a pending balance

`Force Forward` does not invent a new payment or bypass safety checks. It
moves all open receipts for that wallet to the front of the safe work queue
and switches the UI to **Forwarding**. It can be used after adding funds, a
destination recovery, or an operator intervention. The worker still refuses
to replace a `PENDING` or `UNKNOWN` attempt until its original outcome has
been proven.

Small incoming receipts are intentionally kept in the pending balance. When
the accumulated amount cannot pay a destination after the routing reserve,
the affected receipt is shown as `BLOCKED` with the reason:

> Pending amount is too small to forward. It will be retried when more funds arrive.

This is a recoverable blocked state, not a loss of funds. It remains eligible
as later receipts increase the pending amount. The next safe attempt uses the
full pending amount for its destination instead of sending a succession of
uneconomic micro-payments. The receipt detail shows the retained fee, planned
routing reserve, actual fee, unused reserve, destination shortfall, and the
last error so an operator can distinguish this case from a real payment
failure.

For a delivery failure, first inspect **Forwarding** and the receipt detail:

- `RECEIVED` / `FORWARDING` means the durable worker has it queued or leased.
- `PARTIAL` means at least one destination was paid. Paid legs are final; only
  unpaid legs are retried.
- `BLOCKED` contains the actionable last error and stays visible in the
  pending balance. This includes amounts that are too small and recoverable
  destination failures.
- `COMPLETED` means every leg succeeded. `RETAINED` means no positive amount
  remained after the configured entry fee.
- `PENDING` and `UNKNOWN` attempts deliberately block replacement payment
  attempts. Resolve them through the listener journal, `payment_sent`, or a
  wallet lookup; never retry by hand just to make the status disappear.

`Retry` on an individual receipt only advances safe, unpaid legs. It is useful
for a corrected address or a rejected/expired invoice. A configuration change
creates a new immutable revision: paid legs remain attached to their original
revision and non-residual open legs are superseded then redistributed, while
residual legs stay payable. The change is rejected while a payment result is
uncertain, or if it would make the new target lower than what has already
been sent plus outstanding residual balances.

### Wallet notifications

Every RemoteWallet can add multiple outbound notification channels from its
detail page. They are separate from forwarding and may be paused/resumed
independently:

- **Webhook** — HTTPS only, no embedded credentials, DNS-pinned after a
  public-address check to prevent SSRF and DNS rebinding. LaWallet posts JSON
  with `Idempotency-Key` (the deterministic attempt request ID) and
  `X-LaWallet-Event` (the stable event key). A non-2xx response is retried.
  An outcome which may have written bytes but cannot be verified becomes
  `UNKNOWN` and is never automatically sent again.
- **Nostr** — set an event kind, recipient `p` tag, relays, content template,
  and optional NIP-44 encryption. The same signed event is used for retries,
  which makes relay publication safe to retry. Templates support
  `{{payload}}`, `{{action}}`, `{{eventKey}}`, `{{walletId}}`,
  `{{walletName}}`, `{{paymentHash}}`, and `{{amountMsats}}`.

Both channels support `RECEIVED` and `FORWARDED` actions. The JSON payload is
versioned and includes the action, a wallet id/name/user id, a stable event
key, and the action-specific data. The delivery journal persists every
attempt, response/error, Nostr event id, and timestamps. It uses leases and a
deterministic request ID to prevent concurrent double delivery. After a retry
or state change the `remote-wallet-notifications:updated` SSE event refreshes
only owner-scoped client queries.

Notification APIs:

- `GET|POST /api/remote-wallets/{id}/notifications`
- `PATCH /api/remote-wallets/{id}/notifications/{notificationId}`
- `GET /api/remote-wallets/{id}/notification-deliveries?cursor=&limit=`
- `POST /api/remote-wallets/{id}/notification-deliveries/{deliveryId}/retry`

### Public Lightning and Nostr protocols

Local RemoteWallet-backed addresses expose LUD-21 payment verification. They
also advertise and accept NIP-57 zap requests only when the listener is
enabled and the instance receipt signer is available; this avoids promising a
zap receipt that cannot be observed and published. The receipt signer is
created at install, can be rotated by the operator, and is published as the
NIP-05 root-domain identity (`/.well-known/nostr.json?name=_`). It is shown as
an `npub` in the wallet UI, while NIP-05 correctly returns its hex public key.

For every normal address, NIP-05 resolves the public key of the address owner
(preferring that account's primary Nostr identity). LUD-16 callback validation
uses the same resolved identity, so a valid NIP-57 `p` tag cannot fail due to
an old `npub`-formatted development seed. Malformed zap requests return a
validation error instead of an internal error.

`/.well-known/nostr.json`, `/.well-known/lnurlp/{username}`, the LUD-16
callback, and the LUD-21 verifier are intentionally public and reply with
`Access-Control-Allow-Origin: *` plus read-only preflight headers. Do not add
authentication or origin restrictions to these protocol endpoints.

### Development and diagnosis

The Codex session hook at `.codex/hooks/start-dev-server.sh` starts the
worktree-local web process and listener on session start without killing an
existing process. It honours `WEB_PORT` and `LISTENER_PORT` from
`.env.development.local`; logs go to `.dev/codex-web.log` and
`.dev/codex-listener.log`. It is safe to rerun:

```bash
bash .codex/hooks/start-dev-server.sh
curl -fsS "http://127.0.0.1:${LISTENER_PORT:-4196}/health"
```

For a production incident, check listener health first, then the receipt's
last error and the attempt journal. Do not delete receipts, legs, or journal
rows to force a retry: those records are the idempotency boundary. Use the
safe Retry/Force Forward controls after the underlying wallet balance or
destination issue is corrected.
