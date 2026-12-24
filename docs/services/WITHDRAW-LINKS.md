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
  │  └── proven failure ──┘   (pre-flight rejection, or lookup says failed)
  └──reclaim──▶ REVOKED   (final; only from ACTIVE)
```

`EXPIRED` is **derived**: an `ACTIVE` row with `expiresAt <= now`. No cron
ever flips state, so a claim can't lose a race with an expiry job.

### The gate

Every claim path goes through `claimWithdrawLink()` (`claim.ts`), whatever
the method: landing invoice, Lightning Address, own wallet, or LUD-03
callback. One SQL statement holds a conditional `UPDATE`
(`status=ACTIVE AND revokedAt IS NULL AND expiresAt > now`) that moves the row
to `PENDING` and stores the invoice's `paymentHash`. The request that gets the
row back wins. Every concurrent caller gets no row and loses: one with the
same invoice is answered with the winner's state (`PENDING` or `PAID`), any
other gets `ALREADY_CLAIMED`. Every later transition is guarded on
`status=PENDING AND attempt=<this claim> AND paymentHash=<this claim>`.

The same statement records the winner's invoice hash in `WithdrawLinkAttempt`
(primary key), so the two writes commit or fail together without a
transaction of their own. A wallet lookup by hash can't tell two attempts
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
a new invoice. Reconciliation may own the claim from the reconcile delay
(25 s) on, and there is still work to do before the payment request leaves the
server (settings read, relay connect, the wallet's info lookup), so the cut-off
keeps a full pay wait (20 s) ahead of that delay.

### Timeouts are not failures

The pay call gets a bounded wait (20 s). What happens next:

- **Success**: the preimage is verified against the hash (`markPaid`), then PAID.
- **Pre-flight rejection** (`PRE_FLIGHT_REJECTIONS`: insufficient balance,
  quota, restricted, unauthorized, not implemented, rate limited): the wallet
  refused before sending anything. The claim is released and the link is
  claimable again. A claim the server itself refused before dispatch (nothing
  was sent) is released the same way as a pre-flight rejection.
- **Anything else** (timeout, `PAYMENT_FAILED`, transport error, preimage
  mismatch, process restart): the row stays **PENDING**. LNbits shipped the
  opposite rule as a double-spend
  ([PYSEC-2026-1580](https://osv.dev/vulnerability/PYSEC-2026-1580)): a timed-out
  payment that later settles must never be paid a second time.

A PENDING row resolves through `reconcileWithdrawLink()` (`reconcile.ts`).
It calls the driver's read-only `lookupPayment` (NWC `lookup_invoice`):

- **settled**: PAID, even after expiry, because paid is final.
- **failed**: released to ACTIVE, which reads as EXPIRED if past expiry.
- **otherwise**: untouched.

It runs lazily from the public preview, the owner list/detail, and repeat
claims. An atomic `nextReconcileAt` marker throttles it to one lookup per 15
seconds, however many tabs are polling. The NWC `payment_sent` webhook settles
it immediately when the listener sees the payment.

**Hold invoices.** A recipient can hold the HTLC for hours. The row simply
stays PENDING and nothing else can claim it. We never cancel and never
re-dispatch. Reconcile finishes the job when the HTLC resolves.

### Repeats

The same invoice re-submitted while PENDING or PAID is answered from the row
(after a reconcile) and never pays again. That makes the LUD-03 callback safe
for wallets that retry. A _different_ invoice on a non-ACTIVE link gets
`ALREADY_CLAIMED`. After a claim is released, its invoice is spent for good:
the recipient needs a fresh one.

## Validation before the gate

`validateClaimInvoice()` (`invoice.ts`) runs before anything is consumed:

- a signature-verified bolt11;
- an amount of exactly `amountSats × 1000` msat;
- at least 30 s left before the invoice expires;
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
`{ state: 'settled' | 'failed' | 'pending', preimage?, feesPaidSats? }`. Only
return `failed` when the payment provably can never settle.

## Limits

- Amount: 1 to `CARD_MAX_WITHDRAWABLE_MSATS / 1000` sats.
- Lifetime: 5 minutes to 365 days.
- Note: at most 140 characters.
- Rate limits: `withdrawLink` (preview and LNURL, 60 per minute) and
  `withdrawLinkClaim` (claim and callback, 10 per minute), per IP.
- MCP: `withdrawLinks.list` and `withdrawLinks.reclaim` only. Anything that
  mints, reveals or redeems a link is excluded.
