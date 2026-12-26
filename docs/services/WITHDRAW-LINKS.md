# Withdraw links

Fixed-amount, single-use LUD-03 links. A signed-in user creates one bound to
a wallet they own. Anyone holding the link claims the sats once: on the
landing (`/w/<token>`) or from any LNURL-withdraw wallet. Creating a link moves
no funds. The wallet pays only when a claim wins.

User guide: `apps/docs/content/docs/guides/withdraw-links.mdx`.

## Code map

| Piece                | Where                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------- |
| Model + enum         | `WithdrawLink`, `WithdrawLinkStatus` in `apps/web/prisma/schema.prisma`                     |
| Zod schemas          | `packages/shared/src/schemas.ts` (`createWithdrawLinkSchema`, `claimWithdrawLinkSchema`, …) |
| Server core          | `apps/web/lib/withdraw-links/`                                                              |
| Routes               | `apps/web/app/api/withdraw-links/**`                                                        |
| Dashboard            | `apps/web/app/admin/withdraw-links/`, `components/admin/withdraw-links/`                    |
| Landing              | `apps/web/app/w/[token]/`, `components/withdraw-link/`                                      |
| Shared payment rules | `apps/web/lib/wallet/payment-outcome.ts` (also used by the MCP spend path)                  |

## State machine

```
ACTIVE ──claim gate──▶ PENDING ──preimage verified──▶ PAID   (final)
  │  ▲                    │
  │  └── claim released ───┘   (pre-flight rejection: at once. Or the wallet
  │                            reported failed, the claim is at least 24 h old
  │                            and the invoice has expired)
  └──reclaim──▶ REVOKED   (final; only from ACTIVE)
```

`EXPIRED` is **derived**: an `ACTIVE` row with `expiresAt <= now`. No cron
ever flips state, so a claim can't lose a race with an expiry job.

Links follow the account. A merge moves them as they are. A recovery with a
card revokes the `ACTIVE` ones and sets `revokedAt` on the `PENDING` ones: a
claim in flight still settles, by link id, but if the wallet releases it the
link reads as `REVOKED` and takes no new claim.

A new claim is paid only while the link and its wallet have the same owner.
The lookup of a payment already sent does not depend on the owner.

### The gate

Every claim path goes through `claimWithdrawLink()` (`claim.ts`), whatever
the method: landing invoice, Lightning Address, own wallet, or LUD-03
callback. One SQL statement holds a conditional `UPDATE`
(`status=ACTIVE AND revokedAt IS NULL AND expiresAt > now`, and no earlier
claim of the link known to be paid) that moves the row to `PENDING` and stores the invoice's `paymentHash`. The request that gets the
row back wins. Every concurrent caller gets no row and loses: one with the
same invoice is answered with the winner's state (`PENDING` or `PAID`), any
other gets `ALREADY_CLAIMED`. Every later transition is guarded on
`status=PENDING AND attempt=<this claim> AND paymentHash=<this claim>`.

The statement also requires the paying wallet to be `ACTIVE`, and locks its row
(`FOR SHARE`) before the link's. The wallet was already checked before the gate,
but it can be disabled or removed in between, and the lock makes one wait for
the other. If the wallet goes first, nothing is recorded, the link stays
`ACTIVE` and the claim is refused as `UNAVAILABLE`. If the claim goes first, a
removal finds it PENDING and is refused; disabling the wallet goes through, and
the payment of that claim is still made. Moving or deleting an account also
takes the wallet before its links, so they cannot deadlock.

The same statement records the winner's invoice hash in `WithdrawLinkAttempt`
(primary key), so the two writes commit or fail together. It still runs in a
transaction: if the request stops waiting for it (`query_timeout`, 10 s, which
does not cancel the statement), no `COMMIT` follows, the claim rolls back and
the link stays `ACTIVE`. A wallet lookup by hash can't tell two attempts
apart, so a hash tried once, on any link, is never paid again: a reused
invoice violates the primary key, the whole statement fails, the link stays
`ACTIVE`, and the claim is refused as `INVOICE_ALREADY_USED`. `attempt`
increments on each gate win and is part of every per-attempt guard. The driver
`requestId` is `<linkId>:<attempt>`, so a retry after a released claim is a
new payment, never a replay of an old in-flight one.

The winner pays from what the statement returned; it does not read the row
again. If that reply arrives 5 s or more after the claim's own timestamp
(`RECONCILE_AFTER_MS - PAY_WAIT_MS`), the request does not pay. Nothing was
sent and this request alone holds the claim, so it releases it (`lastError`
`GATE_TIMEOUT`) and answers `UNAVAILABLE`: the link is `ACTIVE` again and takes
a new invoice. Reconciliation starts asking the wallet about the claim after
the reconcile delay (25 s), and there is still work to do before the payment
request leaves the server (settings read, relay connect, the wallet's info
lookup), so the cut-off keeps a full pay wait (20 s) ahead of that delay.

### Timeouts are not failures

The pay call gets a bounded wait (20 s). What happens next:

- **Success**: the preimage is verified against the hash (`markPaid`), then PAID.
- **Pre-flight rejection** (`PRE_FLIGHT_REJECTIONS`: insufficient balance,
  quota, restricted, unauthorized, not implemented, rate limited): the wallet
  refused before sending anything. `NOT_SENT` is ours: no relay of the wallet
  could be reached, so it never got the request. Either way the claim is
  released and the link is claimable again. A claim the server itself refused
  before dispatch (nothing was sent) is released the same way as a pre-flight
  rejection.
- **Anything else** (timeout, `PAYMENT_FAILED`, transport error, preimage
  mismatch, process restart): the row stays **PENDING**. LNbits shipped the
  opposite rule as a double-spend
  ([PYSEC-2026-1580](https://osv.dev/vulnerability/PYSEC-2026-1580)): a timed-out
  payment that later settles must never be paid a second time.

A PENDING row resolves through `reconcileWithdrawLink()` (`reconcile.ts`).
It calls the driver's read-only `lookupPayment` (NWC `lookup_invoice`):

- **settled**: PAID, even after expiry, because paid is final.
- **failed**: noted at once (`lastError = WALLET_REPORTS_FAILED`), and acted on
  only when **both** are true: the claim is old enough (24 hours, or 15 minutes
  per block of the invoice's final timeout if that is longer) and its invoice
  expired more than ten minutes ago (`RELEASE_AFTER_INVOICE_EXPIRY_MS`). Then
  the claim is released to ACTIVE, which reads as EXPIRED if the link's own time
  ran out: `expiresAt` is not extended. A wallet's `failed` is its opinion at
  that moment: a node that restarts with a payment in flight can record it as
  failed and settle it afterwards, and a link freed on that word would be paid
  twice.
- **expired**: about the invoice, not the payment. It never proves a failure.
  It only lets a failure the wallet reported earlier be acted on, under the
  same two conditions.
- **pending**: the payment is in flight, so an earlier `failed` is forgotten.
- **no answer**: untouched. A release always needs an answer at that moment.

Why that wait: the payee picks the invoice's expiry, so the expiry alone could
be a one-minute wait. The invoice also carries the final timeout
(`min_final_cltv_expiry`), the blocks its last hop may take to settle, so the
wait covers it: 24 hours for up to 96 blocks, 36 for 144, and 72 for 288, the
most a claim accepts (`MAX_FINAL_CLTV_BLOCKS`). An invoice that carries the
field more than once counts with its highest value. Known requests: 18 (BOLT-11's
default, Core Lightning), 30 (Eclair), 42 (LDK), 80 (LND), 144 (Phoenix), 147
(Electrum), and about 160 to 180 for a swap service such as Boltz.

So a payment that failed for an ordinary reason (no route) keeps the link in
"Paying" for at least 24 hours, or until its invoice expires if that is later:
up to 8 days, the longest a claim accepts.

The wait gives the wallet time to revise its answer. It is not a proof that
nothing settles later: a hop on the way can pass a settlement back after the
last one took it. That case is handled on the other side: see "Proof after a
release" below.

**When a claim stays in "Paying".** A failure has to be seen to count. The
wallet is asked right after an uncertain error, on every read, and on every
tick. These leave the claim PENDING until the wallet says more, or for good:

- the payment failed, but nobody asked before the invoice expired, and the
  wallet now only answers `expired` (typical with a short invoice);
- the wallet was offline from the claim until the invoice expired: the same;
- the wallet does not know the payment, or never gives a verdict;
- the wallet no longer works (its connection was revoked, its service is gone).
  This also blocks removing it for 30 days (see below);
- the claim is older than this rule: a failure reported before was not noted,
  so it waits for the wallet to report `failed` again.

It runs lazily from the public preview, the owner list/detail, and repeat
claims. An atomic `nextReconcileAt` marker throttles it, however many tabs are
polling: the next lookup is due 15 seconds after this one stops waiting. The
marker also tells lookups apart, because the one after an uncertain error, and the one before a wallet
is removed, do not wait their turn: only the last to start may note a failure or release. The NWC `payment_sent` webhook settles
it immediately when the listener sees the payment.

With the NWC listener enabled, a claim nobody opens again is still resolved:
the internal reconcile tick (`POST /api/internal/lud16-proxy/reconcile`, every
10 minutes from the listener) calls `reconcileDueWithdrawLinks()`, which looks
up the 20 PENDING claims that have waited longest past their
`nextReconcileAt`. It waits up to 20 seconds for each wallet (a read waits 5)
and logs `withdraw_link.sweep` with how many it looked at, paid, released and
left unresolved. Without the listener that route answers 404 and nothing
calls it: a claim is then only resolved when somebody reads it.

The lookup also runs against a wallet that is no longer `ACTIVE` (disabled,
revoked or archived after the claim); only paying requires an active wallet.
A wallet with a PENDING claim cannot be removed, because nothing else can say
what became of the payment. Once the claim is 30 days old its owner can confirm
the removal. The wallet is asked once more first, without waiting for
`nextReconcileAt` and under the same rules; the confirmation does not count while
a lookup was skipped, and it does not release the claim.

A claim leaves PENDING on proof of payment, or on a reported failure under the
two conditions above, and on nothing else. While the wallet cannot be reached, or
answers without a verdict, the link stays PENDING and is asked about again on
a later tick. The owner's list shows since when a claim has been pending and
the last reason.

**Hold invoices.** A recipient can hold the HTLC for hours. The row simply
stays PENDING and nothing else can claim it. We never cancel and never
re-dispatch. Reconcile finishes the job when the HTLC resolves.

**Proof after a release.** A wallet can report a payment failed and settle it
afterwards. The `payment_sent` webhook therefore finds the claim through the
hash ledger (`WithdrawLinkAttempt`), not the link's current claim, and
`markPaid` records the proof on that claim's ledger row. (A claim that is still
the link's own is simply marked PAID; the ledger row is not written.) The
ledger and the link are written in one transaction that holds the link's row
lock, and `releaseClaim` takes the same lock, so once the proof is committed no
claim and no release can win. One that finished just before it is seen by it,
and raised as below.

This depends on the listener: after a release nothing asks the wallet about
that hash again, so without the listener, or if it misses the event, late proof
goes unnoticed.

- **Nobody claimed it again** (ACTIVE, expired or revoked): the link becomes
  PAID for the released claim. Activity log: `WARN`, `paidAfterRelease`.
- **A second claim is in flight**: it is left alone, because its payment is
  already out. If it settles too the link was paid twice, and that is raised
  again as a fact; if it provably fails the link is settled by the first claim
  instead of being freed.
- **A second claim was already paid**: a double payment. Nothing can undo it.

**A card tried the same invoice.** If a card of the same wallet has an attempt
at it that may have been paid, the proof settles that attempt. It is recorded on
the link too, as above, because the link had sent the invoice and must not pay
again. The exception is a claim released on a pre-flight rejection or by the
server itself before dispatch (`notSent` on the ledger row): that one sent
nothing, so only the card is settled.

The two double-claim cases above raise `withdraw_link.paid_after_reclaim`: an
`ERROR` activity entry (with `linkId`, `paymentHash`, `amountSats`,
`linkStatus`) and a Sentry event. The ledger row keeps the preimage either way:
`SELECT * FROM "WithdrawLinkAttempt" WHERE preimage IS NOT NULL`.

### Repeats

The same invoice re-submitted while PENDING or PAID is answered from the row
(after a reconcile) and never pays again. That makes the LUD-03 callback safe
for wallets that retry. A repeat is recognised before the invoice's remaining
lifetime is checked, so a retry that arrives after the invoice ran out still
gets the row's answer instead of `INVOICE_EXPIRED`. A _different_ invoice on a non-ACTIVE link gets
`ALREADY_CLAIMED`. After a claim is released, its invoice is spent for good:
the recipient needs a fresh one.

## Validation before the gate

`validateClaimInvoice()` (`invoice.ts`) runs before anything is consumed:

- a signature-verified bolt11;
- an amount of exactly `amountSats × 1000` msat;
- at least 30 s and at most 8 days left before the invoice expires (not applied
  to a repeat of the claim already on the row, which is never paid). The upper
  bound is there because a failed payment keeps the link closed until the
  invoice expires; the longest default we know of is 7 days (Core Lightning);
- a final timeout of at most 288 blocks, with the same exception. It bounds how
  long a reported failure has to wait, and leaves room for every value listed
  above. A value that cannot be read as a number is refused too;
- mainnet (`lnbc`) in production; `lntb`/`lnbcrt` only outside production.

A claim into the caller's own wallet also refuses the source wallet
(`SAME_WALLET`).

## Secrets

The token is 32 random bytes (base64url, 43 chars) and is the only credential.

- **Lookup**: by `tokenHash` (sha256). A database leak alone gives nothing
  claimable.
- **Re-viewing**: the owner can open a link again, so the token is also stored
  in `tokenEnc`, a vault envelope under `NWC_VAULT_SECRET` with the AAD bound to
  the link id.
- **Logs and analytics**: our logger, rate-limit warnings, the activity log,
  Sentry and Google Analytics (`page_path`, `page_location`, `page_referrer`,
  plus the `lightning` share-URL fallback) all redact `/w/<token>`, `/api/withdraw-links/{claim,lnurl}/<token>` and the `k1`
  query parameter (`lib/observability/pii.ts`).
- **Public responses**: `toPublicDto` is an allowlist (amount, note, expiry,
  status, server time, LNURL). It never includes the owner, wallet, hash or
  error.

**Known limit.** Platform access logs (Vercel, a reverse proxy, `next dev`'s
request line) see raw paths. Every bearer-URL scheme shares this. Treat those
logs as sensitive.

## Funding wallets

Any wallet whose driver implements both `payInvoice` and the optional
`lookupPayment` can fund links (`source-wallet.ts`). Without a lookup, an
uncertain payment could never be resolved safely. An NWC wallet must also hold
`pay_invoice` permission. To make a new driver eligible, implement
`lookupPayment(config, { paymentHash })`, returning
`{ state: 'settled' | 'failed' | 'pending' | 'expired' | 'unknown', preimage?, feesPaidSats? }`.
Only return `failed` when the payment provably can never settle; even then it is
acted on only a day later. Return `unknown`, not `pending`, when there is no
answer: `pending` cancels an earlier `failed`.

## Limits

- Amount: 1 to `CARD_MAX_WITHDRAWABLE_MSATS / 1000` sats.
- Lifetime: 5 minutes to 365 days.
- Note: at most 140 characters.
- Rate limits, per minute: `withdrawLink` (preview and LNURL) allows 600 per
  IP. Claims and callbacks allow 60 per IP (`withdrawLinkClaim`) and 10 per IP
  and link (`withdrawLinkClaimPerLink`). The IP budgets are wide because one
  address can be many people: a venue's NAT, or every outside visitor of an
  Umbrel node, whose gateway replaces `X-Forwarded-For` with the address of the
  tunnel or proxy in front of it. An open claim page reads 20 times a minute.
- MCP: `withdrawLinks.list` and `withdrawLinks.reclaim` only. Anything that
  mints, reveals or redeems a link is excluded.
