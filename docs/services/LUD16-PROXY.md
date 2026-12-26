# Deferred LUD-16 Proxy Settlement

LaWallet can opt an address into `PROXY_ALIAS` mode. The public address
advertises local LUD-12, LUD-21, and NIP-57 support, receives into an
operator-owned NWC account, retains a fee, and forwards the net amount to the
configured destination only after the payer invoice settles.

This is separate from courtesy wallet provisioning through LNCurl, described in
`apps/docs/content/docs/architecture/nwc-proxy.mdx`.

## Pipeline

1. Metadata resolution reads the destination LNURL-pay metadata only. It never
   calls the destination callback.
2. The local callback snapshots the destination constraints and fee, persists
   any canonical zap request, and asks the proxy NWC account for the
   payer-facing invoice.
3. A signed listener webhook marks that source invoice paid and wakes the web
   reconciler without waiting for forwarding. A source invoice the wallet does
   not report as settled expires with its payment. If the wallet does not know
   the invoice at all, it is asked for another day before the payment expires,
   with a warning in the activity log. A webhook that proves the payment later,
   or an administrator's retry, sends it back to the first stage: it is
   forwarded only when the proxy wallet configured at that moment confirms that
   it received the money. A payment proven paid that the wallet does not confirm
   stays `BLOCKED` with that reason, and does not prevent changing the proxy
   credential.
4. The reconciler claims the row with `FOR UPDATE SKIP LOCKED`, moves it to
   `FORWARDING`, requests the exact net destination invoice, persists it, and
   submits it through the listener's idempotent payment journal.
5. Pending or unknown outgoing results retain the same invoice and request id.
   Nothing is paid again, and no invoice is written off as expired, until every
   attempt made so far is ruled out. Each attempt stores what is known about it:
   - **A proof that no money left** (`unpaidProof`), never removed: the listener
     never sent it (`NOT_DISPATCHED`); the wallet refused it before sending
     anything (`REJECTED_BEFORE_SENDING`, the codes in `PRE_FLIGHT_REJECTIONS`);
     `lookup_invoice` found no such payment after the wallet had answered
     (`NO_RECORD`); or it answered `failed` about this attempt
     (`CONFIRMED_FAILED`).
   - **A doubt that it may still settle** (`inDoubt`): the wallet said `pending`,
     whatever the proof. On an attempt without a proof, also: it said `expired`,
     or it could not say (it refuses the lookup, is busy or out of reach,
     returns the invoice it issued itself, or reports a settlement without a
     valid preimage). Only `failed` or "no such payment" removes a doubt.

   An attempt is ruled out when it has a proof and no doubt. The forward is paid
   again, on the same invoice while it is live or on a new one, only when every
   attempt of the forward is ruled out. Anything else is `UNKNOWN` in the same pass, and its owner
   cannot change the destination. A settlement the wallet proves completes the
   payment at any point. Wallet forwarding applies the same rule, in
   `apps/web/lib/wallet/outgoing-payment-lookup.ts`.

   Because a wallet may stop reporting `failed` once the invoice expires, it is
   asked early: right after a rejection that proves nothing by itself, and on
   every pass over an unknown attempt whose invoice can still be paid. On such an
   attempt "no such payment" proves nothing until its invoice expires, since the
   request may not have reached the wallet yet. When several attempts used the same invoice, `failed`
   counts only for the one the wallet's date can be matched to, and for none when
   it cannot. An attempt the listener is still waiting on (`pending`) is not
   looked up until its invoice expires.

   An attempt is created and submitted only while the worker holds its lease. Each
   submission marks the attempt (`updatedAt`) before it leaves, and
   `NOT_DISPATCHED` is stored only if nobody has touched the row since: a slow
   worker cannot rule out what another one has sent.

   While it waits the payment stays in `FORWARDING` and is checked again on the
   next pass. A wait that follows a lookup is logged as a warning, unless the
   wallet answered a plain `pending`. A wait has no end of its own when the wallet
   never gives a usable answer: for instance a wallet that refuses
   `lookup_invoice`, or one that only says `expired` about an attempt nobody could
   check in time.

6. A successful NIP-57 payment publishes its kind `9735` receipt. Receipt
   retries never repeat the Lightning payment.

The listener wakes reconciliation at startup and every 10 minutes. Its normal
notification catch-up also recovers source settlements missed during downtime.

## Configuration

Set the same `NWC_VAULT_SECRET` (at least 32 characters) on web and listener.
Keep it stable across upgrades and backups: existing NWC credentials cannot be
decrypted after it changes.

Then open **Admin → Settings → NWC Services → Lightning Address proxy**:

- save a send/receive NWC URI with `make_invoice`, `pay_invoice`,
  `lookup_invoice`, and `get_balance`;
- save an `nsec` used only for NIP-57 receipts (this is a write-only Admin
  Setting, not an environment variable);
- choose the service fee (default 0.50%);
- test capabilities and balance; and
- enable deferred forwarding.

Secrets are stored in the same `lwrw1:` AES-256-GCM envelope as RemoteWallet
NWC URIs (`NWC_VAULT_SECRET`, field AAD `default:nwc` /
`default:receipt-nsec`). Startup converts leftover `LWPX01` proxy blobs when
they still decrypt. They are write-only in the API and are not part of generic
Settings backups. They cannot be removed or rotated while an invoice intent or
settlement remains outstanding.

Startup guarantees a usable receipt signer, because a broken one disables
NIP-57 for every NWC wallet on the instance: it generates one when the row has
none, derives a missing pubkey from a readable key, and replaces a key
`NWC_VAULT_SECRET` cannot open. On a replacement, `receiptPubkey` is rewritten
in the same statement so `.well-known/nostr.json` and every advertised
`nostrPubkey` keep matching the signing key. Receipts already published stay
verifiable against the key that signed them.

## Routes

- `GET/PUT /api/settings/lud16-proxy`
- `POST /api/settings/lud16-proxy/test`
- `GET /api/settings/lud16-proxy/payments`
- `POST /api/settings/lud16-proxy/payments/[id]/retry`
- `POST /api/internal/lud16-proxy/reconcile` (listener HMAC only)

The public LUD-16 callback exposes only the payer invoice and LUD-21 verifier.
Destination invoices and forwarding state are administrator-only.
