# Third-party integrations (Admin → Integrations)

Admins switch on third-party services from **Admin → Integrations**
(`/admin/integrations`, `integrations:manage`, ADMIN-only). Each integration is
a set of flat `Settings` keys; API keys are write-only and sealed with
`NWC_VAULT_SECRET` when it is set.

Code: `apps/web/lib/integrations/` (`catalog.ts` is the registry, one client
module per provider). Adding one = a catalog entry + a client module.

| Integration  | Kind     | Settings keys                                                       | What users get                                            |
| ------------ | -------- | ------------------------------------------------------------------- | --------------------------------------------------------- |
| Bull Bitcoin | cash-out | `bullbitcoin_enabled`, `bullbitcoin_api_key`                        | Lightning → ARS to a CBU/CVU                              |
| Wapu         | cash-out | `wapu_enabled`, `wapu_api_key`                                      | Lightning → ARS to a CBU/CVU/alias                        |
| Gorilla API  | lookup   | `alias_enabled`, `alias_api_url`                                    | Alias/CBU → owner name + bank                             |
| FixedFloat   | swap     | `fixedfloat_enabled`, `fixedfloat_api_key`, `fixedfloat_api_secret` | Swaps between Lightning, BTC, USDT, TRX and POL (Android) |

Clients (webapp, Android) read `integration_bullbitcoin`, `integration_wapu`,
`integration_alias` and `integration_fixedfloat` (`'true'` when enabled **and**
configured) from the public `GET /api/settings`.

## Cash-out flow (Bull Bitcoin, Wapu)

Users get two front-ends: **Dashboard → Swaps** (`/admin/swaps`, every
user, listed only while a cash-out provider is enabled) — a step wizard
(alias → amount → review with the pay-from wallet picker → live progress),
a live status tracker with the bank receipt, and a paginated history; and the
mobile wallet's **Cash out** screen (`/wallet/cash-out`).

Orders are placed with the **community's** provider account; the user pays the
provider's invoice from their **own** wallet.

1. `GET /api/wallet/swaps/quote?amountArs=` — sats per available provider.
2. `POST /api/wallet/swaps` `{provider, amountArs, destination, holderName?}`
   → `{id, bolt11, amountSats, …}`. The invoice must be within 3% of the
   quote or the order is refused.
3. The client pays `bolt11` over NWC after showing `amountSats`.
4. `POST /api/wallet/swaps/{id}/paid` `{preimage}` — proof of payment
   (`sha256(preimage)` = invoice hash); sets `paidAt` so tracking can tell
   "awaiting payment" from "transfer in progress".
5. Poll `GET /api/wallet/swaps/{id}` until `status` is `COMPLETED`,
   `FAILED`, `EXPIRED` or `CANCELED` (refreshed from the provider at most
   every 10s), or listen for the `swaps:updated` SSE event.

**Status cron.** In-flight swaps are refreshed without anyone watching. Each
pass asks the provider (Wapu `my_transactions`, Bull Bitcoin
`getOrderSummary`) and updates the local status: payment it saw (Wapu
deposit completed / Bull Bitcoin `payinStatus: Completed`), delivered,
failed, and **expired**. Changes push `swaps:updated`.

An order is closed as unpaid, by the provider, the timer or the user, only while
nothing speaks of a payment: no proof of it, no USDT transfer on chain, and no
pay-in the provider has started. If the answer does not tell (an unfamiliar
status, a deposit missing from the list, a chain scan that did not reach the
latest block) the order stays open and a cancel answers `503`. A payment found
on an order that was just closed reopens it.

- **Lightning**: expires one hour after its invoice does, not at the provider's
  deadline (Bull Bitcoin gives ~5 min, `confirmationDeadline`; Wapu ~15 min on a
  24 h invoice), because the invoice can still be paid.
- **On-chain Bitcoin and USDT**: expires when the provider says so.
- **Provider disabled or unreachable**: expires 24 h after it could last be paid
  (14 days for on-chain Bitcoin). Its status says that nobody could check it.

Every pending order is followed until it ends: on every pass for its first 7
days, then once a day. The activity log gets a `user.swap_needs_review` warning
for an order that was closed unchecked, and for one with a payment that its
provider failed, closed or cannot confirm.

Two schedulers run the same pass (`reconcilePendingSwaps`):

- **In-process**, every minute, on long-running servers (Docker, Umbrel,
  Start9, `next dev`) — started from `instrumentation.ts` unless `VERCEL` is
  set.
- **The NWC listener** HMAC-signs `POST /api/internal/swaps/reconcile` every
  `SWAP_RECONCILE_INTERVAL_MS` (default 1 min) while web reports a swap in
  flight, backing off to `SWAP_RECONCILE_MAX_INTERVAL_MS` (default 5 min).
  This is the cron on serverless.

When both run, the per-swap 10 s throttle keeps provider calls from doubling.

Full request/response shapes: `/api/openapi.json`, tag **Cash-out**.

### Bull Bitcoin

- **Auth:** an API key. Mint it once while logged in at
  app.bullbitcoin.com — copy the `bb_session` cookie, then:

  ```bash
  curl -X POST https://accounts.bullbitcoin.com/api/generate-api-key \
    -H "cookie: bb_session=<value>" -H 'content-type: application/json' \
    -d '{"apiKeyName":"lawallet"}'
  ```

  Paste `apiKey.key` into the admin card and press **Test connection**.

- Pays only to 22-digit CBU/CVU. An alias works when the Gorilla API
  integration is on (it is resolved to the CVU first).
- Each new CBU is saved as a recipient in the community's account.
- **Receipt:** Bull Bitcoin sends none, so for a completed swap
  `GET /api/wallet/swaps/{id}/receipt` returns a one-page Spanish PDF
  ("Comprobante de transferencia") with Bull Bitcoin's logo, built from the
  live `getOrderSummary`: recipient (alias lookup adds bank and CUIT),
  amounts, rate, dates, and Bull Bitcoin's order id / number / statuses plus
  any payout reference it returns, for verification. Its footer says it is
  issued by LaWallet, not Bull Bitcoin. If Bull Bitcoin is unreachable it is
  built from the stored order. `?variant=share` returns a **shareable**
  version for the recipient: pesos only, like a regular bank transfer — no
  sats, rate, BTC price or Lightning payment. The swap page previews either
  (Full / Shareable), downloads it, and offers the system share sheet where
  the browser can share files.

### Wapu

- **Auth:** an API key from Wapu.
- Minimum ARS 10,000.
- **Wapu blocks datacenter IPs** (CloudFront firewall) until it allowlists the
  server — **Test connection** reports it.
- **Bank transfer:** taken only from Wapu's own link, the
  `executed_transaction_id` of the order, never by amount or time. Until Wapu
  names it, a paid order stays pending as "Sats received" or "USDT received",
  without a transfer id or a receipt.
- **Transfer to be reviewed:** the status of an order paid more than 4 hours ago
  whose transfer Wapu has not named, or whose transfer is recorded on another
  order. The user is asked to contact the admin. What to do:
  1. Open the `user.swap_needs_review` entry in the activity log. `externalId`
     is the id of the deposit at Wapu.
  2. Look for that deposit in the community's Wapu account, and for the transfer
     to the CBU or alias of the order. The same amount is not enough: other
     customers' transfers are in that account too.
  3. If the pesos were sent, tell the user and give them the receipt from Wapu. If
     not, ask Wapu's support with the deposit id.

  The order completes on its own if Wapu names the transfer later. There is no
  button to close it by hand.

## Gorilla API (alias lookup)

`GET /api/wallet/alias/{query}` (authenticated) proxies
`GET {alias_api_url}/v1/alias/{query}` from
[gorilla-api](https://github.com/agustinkassis/gorilla-api), default
`https://api.masize.com`. Deploying gorilla-api (Upstash Redis, `PUBLIC_URL`,
Fiwind session import) happens outside this repo.

## FixedFloat (swaps)

The Android app talks to swap providers itself. FixedFloat wants every request
signed with the account's secret, which cannot ship in an app, so the instance
signs and forwards, and does nothing else: it keeps no order, and the deposit
goes from the user's wallet straight to FixedFloat.

`POST /api/wallet/convert/fixedfloat/{method}` (authenticated) checks the body,
signs the exact bytes it sends (HMAC-SHA256, hex) and returns the answer of
`https://ff.io/api/v2/{method}` (`{code,msg,data}`) as it came. A refusal by
FixedFloat is a `code` other than 0 in a `200`.

| Method      | Body                                                                                    |
| ----------- | --------------------------------------------------------------------------------------- |
| `price`     | `type` (`fixed`), `fromCcy`, `toCcy`, `direction` (`from` or `to`), `amount` (a number) |
| `create`    | the same, plus `toAddress`                                                              |
| `order`     | `id`, `token`                                                                           |
| `emergency` | `id`, `token`, `choice` (`EXCHANGE` or `REFUND`), `address` (only with `REFUND`)        |

- **Currencies:** `BTC`, `BTCLN`, `USDTTRC`, `USDTMATIC`, `TRX`, `POL`.
- **Errors of the instance:** `400` for a body with a wrong, missing or extra
  field; `404` for another method or while the integration is off; `429` over a
  budget; `503` when FixedFloat does not answer. After a `503` on `create` the
  order may exist at FixedFloat. Nobody has its address, so it expires unpaid.
- **Auth:** the API key and secret of the community's FixedFloat account.
  **Test connection** asks for a price, which opens nothing.
- **Budget:** FixedFloat allows a key 250 weight units a minute (`create` weighs
  50, the rest 1) and blocks it for longer each time it goes over. The instance
  sends at most 2 `create` a minute and 6 other calls every 10 seconds, for all
  its users together, also with `RATE_LIMIT_ENABLED=false`. Use the key for
  nothing else.
- **Serverless:** set `UPSTASH_REDIS_URL` and `UPSTASH_REDIS_TOKEN`. Without
  them each server process counts alone and together they can go over.
- **Privacy:** bodies, answers, tokens, addresses and amounts are never logged.

## Known limits

- Gorilla API allows 30 requests/min per IP, and every request from this
  instance shares one IP.
- No provider webhooks: status comes from the cron (above) or a watching
  client. On serverless without a listener there is no cron.
- Sell only (Lightning → ARS). Buying and onchain are not implemented.
