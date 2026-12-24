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
   Nothing is paid again, and no invoice is written off as expired, until the
   reconciler has asked the proxy wallet (`lookup_invoice`) what became of the
   payment:
   - The wallet proves it settled (a preimage matching the payment hash): the
     payment completes.
   - The wallet rules it out (`failed` or `NOT_FOUND`): the same invoice is
     retried, or a new one is requested if it has expired.
   - The wallet only says the invoice expired (`expired`): that is no proof that
     the payment failed. A new invoice is requested only if every attempt on
     the expired one was already known not to have been paid: the wallet refused
     it before sending anything (`PRE_FLIGHT_REJECTIONS`), the listener never
     sent it, or an earlier lookup answered `failed`. Otherwise the payment
     waits.
   - The wallet answers, but not about this payment (it refuses the lookup or
     does not support it, or returns the unpaid invoice it issued itself): a
     failure the wallet reported itself stands and is retried. An attempt whose
     outcome is unknown, expired or not, keeps waiting; that includes a
     resubmission answered with `not_started`, which may come from this app's
     own circuit rather than the listener's journal.
   - The payment is in flight, settled without a provable preimage, or the
     wallet cannot be asked (busy, timeout, listener down): nothing is paid.

   While it waits the payment stays in `FORWARDING` and is checked again on the
   next pass. A wait that follows a lookup is logged as a warning, unless the
   wallet answered a plain `pending`.

   Because a wallet may stop reporting `failed` once the invoice expires, the
   answer is looked for early and stored on the attempt
   (`payment_failed_confirmed`): right after a rejection that proves nothing by
   itself, and on every pass over an unknown attempt whose invoice can still be
   paid. On such an attempt only `failed` or a settlement counts, since the
   request may not have reached the wallet yet. When several attempts used the
   same invoice, `failed` counts for the last one only if the date the wallet
   gives for the payment is closer to it than to the one before. An attempt the listener is still
   waiting on (`pending`) is not looked up until its invoice expires.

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
