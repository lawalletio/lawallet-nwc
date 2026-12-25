# Architecture

How LaWallet NWC is built today. Every statement here names the file that
backs it; paths are relative to the repository root. If the code and this
document disagree, the code is right and this document needs a fix.

LaWallet NWC gives a community Lightning addresses, wallets, BoltCards and a
Nostr identity on its own domain. Payments go through wallets the users or the
operator connect over Nostr Wallet Connect (NWC, NIP-47); the instance has no
Lightning node and no balance of its own. It is not without custody, though.
The server stores those NWC connection strings, which can spend from the
wallets, and the Nostr keys of accounts created by email login. In
`PROXY_ALIAS` mode sats also sit in the operator's wallet from the moment they
are received until they are forwarded.

## System overview

```
 browser / PWA      SDK apps      card apps       MCP clients     payers (LNURL)
      │                │              │                │                │
      └──── HTTPS ─────┴──────────────┴────────────────┴────────────────┘
                                      │
                         ┌────────────▼────────────┐   HMAC webhooks + ticks
                         │        apps/web         │◀──────────────────────┐
                         │  Next.js: UI, REST API, │                       │
                         │  LNURL, MCP, OAuth, SSE │── Bearer HTTP ──┐     │
                         └────────────┬────────────┘                 │     │
                                      │ Prisma                 ┌─────▼─────┴────┐
                         ┌────────────▼────────────┐   pg      │ apps/listener  │
                         │       PostgreSQL        │◀──────────│ (optional)     │
                         │ public + `listener`     │  LISTEN/  │ NWC relay pool │
                         └─────────────────────────┘  NOTIFY   └───────┬────────┘
                                                                       │ WebSocket
                                                                 Nostr relays (NIP-47)
```

Two processes and one database:

- **`apps/web`** is the product: the admin dashboard, the wallet PWA, the REST
  API, the LNURL endpoints, the MCP server and its OAuth server. It runs on
  serverless hosts (Vercel, Netlify) or as a container.
- **`apps/listener`** is optional. It keeps relay WebSockets open, which a
  serverless function cannot, and is also the only scheduler: `apps/web` has
  no cron of its own on serverless. Without it, NWC calls open a relay
  connection per request and incoming payments are not observed.
- **PostgreSQL** is shared. `apps/web` owns the `public` schema through Prisma
  migrations. `apps/listener` reads `"RemoteWallet"` and owns a separate
  `listener` schema it creates itself (`apps/listener/src/store.ts`).

## Workspace

pnpm workspaces and Turborepo (`pnpm-workspace.yaml`, `turbo.json`).

| Path                 | What it is                                                                                   |
| -------------------- | -------------------------------------------------------------------------------------------- |
| `apps/web`           | Next.js 16 App Router application, Prisma 7 schema and migrations                            |
| `apps/listener`      | Node service: NWC relay pool, webhooks, timers (`pg` only, no Prisma)                        |
| `apps/cli`           | Installer CLI in plain Node ESM, run by the repo-root `install.sh`                           |
| `apps/docs`          | Fumadocs site, content in `apps/docs/content/docs/`                                          |
| `apps/domain-tester` | Dev-only reverse proxy and tunnel used by `pnpm e2e:domain` (`e2e/domain-routing.spec.ts`)   |
| `packages/shared`    | Zod schemas and shared types; `src/listener.ts` is the web-listener contract                 |
| `packages/openapi`   | Builds the OpenAPI 3.1 document from the shared Zod schemas (`src/document.ts`, `src/paths`) |

Turborepo tasks (`turbo.json`): `build`, `typecheck` and `test` depend on
`db:generate` (the Prisma client is generated into
`apps/web/lib/generated/prisma`). `dev`, `e2e`, `bench` and `clean` are never
cached.

## Web application

`@/` resolves to `apps/web/`.

| Directory                        | Contents                                                                   |
| -------------------------------- | -------------------------------------------------------------------------- |
| `app/admin`                      | Dashboard pages                                                            |
| `app/wallet`                     | Wallet PWA (`app/manifest.ts`, `public/sw.js`)                             |
| `app/w/[token]`                  | Public withdraw-link landing                                               |
| `app/oauth/authorize`            | OAuth consent page                                                         |
| `app/api`                        | REST route handlers, one `route.ts` per path                               |
| `app/.well-known`                | `nostr.json` (NIP-05), OAuth discovery, `assetlinks.json`, `lawallet.json` |
| `lib`                            | Server and client logic; `lib/client` is browser-only                      |
| `plugins`                        | In-codebase plugin system                                                  |
| `prisma`                         | `schema.prisma`, migrations, seed                                          |
| `proxy.ts`, `instrumentation.ts` | CORS layer and boot hook                                                   |

`/.well-known/lnurlp/:username` is a rewrite to `/api/lud16/:username`
(`next.config.mjs`).

### Request pipeline

1. **`proxy.ts`** adds wildcard CORS headers to `/api/*` and answers
   preflights. It skips `/api/jwt` (session minting stays same-origin) and the
   routes that set their own public CORS headers (`/api/lud16`, card
   `scan`/`write`/`wipe`).
2. **`withErrorHandling()`** (`types/server/error-handler.ts`) wraps every
   handler. It opens the request-logging scope (a `reqId` in
   `AsyncLocalStorage`, echoed as `x-request-id`: `lib/logger.ts`,
   `lib/request-context.ts`), runs the maintenance gate
   (`lib/middleware/maintenance.ts`) and converts any thrown error into the
   JSON error shape.
3. The handler calls what it needs, in this order by convention:
   `checkRequestLimits()` (`lib/middleware/request-limits.ts`), `rateLimit()`
   (`lib/middleware/rate-limit.ts`), an auth helper, then
   `validateBody` / `validateQuery` / `validateParams`
   (`lib/validation/middleware.ts`) with a schema from `packages/shared`.

Rate limits are counted in process memory. When an Upstash Redis REST endpoint
is configured they are counted there instead, falling back to memory on error
(`lib/middleware/rate-limit.ts`).

Errors extend `ApiError` (`types/server/errors.ts`): validation 400,
authentication 401, payment required 402, authorization 403, not found 404,
conflict 409, payload too large 413, too many requests 429, internal 500,
service unavailable 503. `handleApiError()` reports 5xx errors to Sentry when
`SENTRY_DSN` is set, except a 503 thrown on purpose (one with no `cause`).

### Configuration

- **Environment**: validated with Zod in `lib/config/env.ts`, read through
  `getConfig()` (`lib/config/index.ts`).
- **Settings**: a key/value table (`Settings` model) read through
  `getSettings()` (`lib/settings.ts`). Reads marked `cache: 'hot'` are cached
  in process for 15 seconds, so another instance can serve a stale value for
  that long after a change.
- **Boot** (`instrumentation.ts`): initialises Sentry when `SENTRY_DSN` is
  set, converts stored NWC credentials to the current vault format, makes
  sure the NIP-57 receipt signer exists, and starts the swap status timer
  unless `VERCEL` is set.

## Authentication

There is one identity model: an account is a `User` with one or more Nostr
public keys (`NostrIdentity`). Any linked key resolves to the same account
(`resolveAccountByPubkey`, `lib/auth/account.ts`); a session always presents
the account's primary key.

### Credentials the API accepts

| Credential         | Header                             | Verified by                                          | Accepted on                                                                                              |
| ------------------ | ---------------------------------- | ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| NIP-98 event       | `Authorization: Nostr <base64>`    | `lib/nip98.ts`                                       | Authenticated routes, except the two that take a Bearer token only: `/api/mcp` and `GET /api/jwt`        |
| Session JWT        | `Authorization: Bearer <jwt>`      | `lib/jwt.ts`, `lib/auth/unified-auth.ts`             | Authenticated routes, except the two that take NIP-98 only: `POST /api/jwt` and `POST /api/admin/assign` |
| Device token       | `Authorization: Bearer <jwt>`      | `lib/auth/unified-auth.ts`                           | Permission-gated routes only                                                                             |
| OAuth access token | `Authorization: Bearer lwat_…`     | `lib/oauth/access-token.ts`                          | `/api/mcp` only                                                                                          |
| Listener HMAC      | `x-lawallet-signature` + timestamp | `lib/proxy/internal-auth.ts`, `app/api/webhooks/nwc` | `/api/webhooks/nwc`, `/api/internal/*`                                                                   |

`authenticate()` in `lib/auth/unified-auth.ts` picks NIP-98 or JWT from the
header scheme. Routes use `authenticate()`, `authenticateWithRole()` or
`authenticateWithPermission()`.

- **NIP-98**: a kind-27235 event signed by the user's key. The server checks
  the signature, the URL and method, a 60-second window, and the `payload`
  tag against the body hash when there is a body (`lib/nip98.ts`).
- **Session JWT**: `POST /api/jwt` validates a NIP-98 event and returns an
  HS256 JWT (issuer `lawallet-nwc`, audience `lawallet-users`, default
  lifetime 1 hour) with `userId`, `pubkey`, `authPubkey`, `role` and
  `permissions` (`app/api/jwt/route.ts`). The role claim is only a hint:
  `resolveJwtAuth()` reads the role from the database on every request, so a
  demoted account loses access at once.
- **Device token**: `POST /api/auth/qr-jwt/generate` mints a JWT with
  `kind: 'device'`, a `scopes` list and an `apiUrl` (`lib/auth/device-token.ts`).
  An OPERATOR mints for their own account, an ADMIN for any user. The token is
  refused unless `apiUrl` matches this instance's `endpoint` setting. Its
  `scopes` replace the role's permission map. `authenticateWithRole()` always
  refuses a device token, and `authenticate()` refuses it unless the route
  passes `allowDeviceToken`. It expires on its own; there is no revocation
  list.
- **Other JWT kinds** signed with the same secret (`link-challenge`,
  `merge-ticket` in `lib/account/proof.ts`) are single-purpose and are
  rejected as API credentials.

### Ways to sign in

Every method ends in the same step: sign a NIP-98 event, exchange it at
`POST /api/jwt`.

- **Nostr signer**: the client signs with a NIP-07 browser extension, a
  pasted key, or a NIP-46 remote signer (`lib/client/nostr-signer.ts`).
- **Passkey**: the WebAuthn PRF extension derives the Nostr secret key in the
  browser (`lib/client/passkey-prf.ts`). The server records the credential
  (`PasskeyCredential`) and never holds the key
  (`app/api/auth/passkey/registration/verify/route.ts`).
- **Email magic link**: when enabled, `POST /api/auth/email/verify` consumes a
  single-use token and returns the account's secret key once. That key is
  generated and kept by the server, encrypted with `KEY_VAULT_SECRET`, or
  with a key derived from `JWT_SECRET` when that is unset
  (`lib/auth/email-login.ts`, `lib/auth/key-vault.ts`, `ManagedNostrKey`).

### Bootstrap

`resolveRole()` (`lib/auth/resolve-role.ts`) returns the account's role, or
ADMIN for the public key stored in the `root` setting. `POST /api/admin/assign`
sets that key on an instance that has none; afterwards only the current root
can reassign it.

## Authorization

Roles, lowest to highest: `USER`, `VIEWER`, `OPERATOR`, `ADMIN`
(`lib/auth/permissions.ts`). `hasRole()` compares positions in that order;
permissions do not inherit, each role has its own list in `ROLE_PERMISSIONS`.

| Permission                                   | VIEWER | OPERATOR | ADMIN |
| -------------------------------------------- | :----: | :------: | :---: |
| `cards:read`, `card_designs:read`            |   ✓    |    ✓     |   ✓   |
| `addresses:read`, `ntags:read`, `users:read` |   ✓    |    ✓     |   ✓   |
| `activity:read`                              |   ✓    |    ✓     |   ✓   |
| `settings:read`                              |   ✓    |          |   ✓   |
| `cards:write`, `card_designs:write`          |        |    ✓     |   ✓   |
| `addresses:write`, `ntags:write`             |        |    ✓     |   ✓   |
| `settings:write`, `users:write`              |        |          |   ✓   |
| `users:manage_roles`, `remote_wallets:read`  |        |          |   ✓   |
| `integrations:manage`                        |        |          |   ✓   |

`USER` has no permissions: a user reaches only resources they own, through
owner-scoped routes (`requireUserId()` in `lib/auth/account.ts`). There is no
`remote_wallets:write`: changing a wallet stays owner-only.

Published reference:
`apps/docs/content/docs/architecture/roles-and-permissions.mdx`.

## Data model

`apps/web/prisma/schema.prisma` defines 46 models. Grouped by purpose:

| Group                  | Models                                                                                                                                                                                                   |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identity and sign-in   | `User`, `NostrIdentity`, `PasskeyCredential`, `ManagedNostrKey`, `WebAuthnChallenge`, `EmailIdentity`, `EmailLoginToken`, `AccountRecovery`, `OAuthClient`, `OAuthGrant`                                 |
| Addresses and invoices | `LightningAddress`, `Invoice`                                                                                                                                                                            |
| Wallets                | `RemoteWallet`, `RemoteWalletReceiveAction`, `RemoteWalletReceiveActionRevision`, `RemoteWalletForwardDestination`, `RemoteWalletForwardReceipt`, `RemoteWalletForwardLeg`, `RemoteWalletForwardAttempt` |
| Wallet notifications   | `RemoteWalletNotification`, `RemoteWalletNotificationDelivery`, `RemoteWalletNotificationAttempt`                                                                                                        |
| Cards                  | `CardDesign`, `Ntag424`, `Card`, `CardActivationToken`, `CardActivationBonus`, `CardPaymentAttempt`                                                                                                      |
| Address proxy          | `ProxyServiceConfig`, `ProxyInvoiceIntent`, `ProxyPayment`, `ProxyForwardAttempt`, `ForwardingHop`                                                                                                       |
| Money products         | `WithdrawLink`, `WithdrawLinkAttempt`, `Voucher`, `VoucherTransfer`, `Swap`, `McpPayment`                                                                                                                |
| Platform               | `Settings`, `ActivityLog`, `NostrProfileCache`, `NostrProfileImageCache`, `PluginRecord`, `Poll`, `PollResponse`                                                                                         |

Three conventions recur:

- **Attempt tables.** Anything that pays writes a row before it pays
  (`CardPaymentAttempt`, `WithdrawLinkAttempt`, `ProxyForwardAttempt`,
  `RemoteWalletForwardAttempt`, `McpPayment`). A crash or timeout leaves a row
  to reconcile instead of an unknown payment.
- **Secrets at rest.** NWC connection strings and proxy credentials are
  AES-256-GCM envelopes under `NWC_VAULT_SECRET`
  (`lib/wallet/remote-wallet-vault.ts`, `lib/proxy/vault.ts`). Server-held
  Nostr keys use `KEY_VAULT_SECRET` (`lib/auth/key-vault.ts`), which the
  listener never receives.
- **Plugins store JSON.** Plugin state goes in `PluginRecord`, never in new
  models or enum values.

## Wallets

A `RemoteWallet` is a wallet the instance can talk to. It never holds a
balance in the database.

### Driver registry

`lib/wallet/drivers/` is the one integration seam for wallet backends:

- `registry.ts`: a module-level `Map` keyed by `RemoteWalletType`, with
  `registerDriver()`, `getDriver()` and `driverForWallet()`, which decrypts the
  stored config and validates it against the driver's Zod `configSchema`.
- `types.ts`: the `RemoteWalletDriver` interface: `getBalance`, `payInvoice`,
  `makeInvoice`, and the optional `lookupInvoice` and `lookupPayment`.
  Balances and fees are normalised to sats; `makeInvoice` also accepts msats.
- `index.ts`: registers the built-in drivers at import time.

One driver is registered: `nwc` (`nwc-driver.ts`). The `RemoteWalletType` enum
also lists `LND`, `CLN` and `BTCPAY`; nothing implements them. Guide:
`apps/docs/content/docs/guides/add-a-driver.mdx`.

The NWC driver has two transports. With a listener configured it sends the
request over the listener's open relay connection
(`drivers/listener-transport.ts`); otherwise it opens its own. For a payment
it falls back to a direct connection only when the listener reports it never
dispatched it (`not_started`). A wallet's own rejection is final on either
transport.

### Courtesy wallets

`lib/lncurl.ts` and `lib/wallet/lncurl-wallet.ts` mint a disposable NWC wallet
from an LNCurl server (`lncurl_server_url`, default `https://lncurl.lol/`).
This happens on `POST /api/remote-wallets/lncurl`, at account creation when
`lncurl_auto_create` is on (`lib/user.ts`), or on demand when a Lightning
address needs a wallet (`lncurlHealTarget()`).

### Uncertain payments

`lib/wallet/payment-outcome.ts` lists `PRE_FLIGHT_REJECTIONS`: wallet errors
that prove nothing was sent. Every other failure, including a timeout, is
treated as "may have been paid" and is resolved by asking the wallet
(`lookupPayment`), never by paying again.

## Lightning addresses

`GET /api/lud16/[username]` returns the LNURL-pay metadata and
`GET /api/lud16/[username]/cb` returns an invoice. Both call
`resolveWalletRoute()` (`lib/wallet/resolve-payment-route.ts`) on the address's
`mode`:

| Mode          | Behaviour                                                                                          |
| ------------- | -------------------------------------------------------------------------------------------------- |
| `IDLE`        | Disabled; resolution answers 404                                                                   |
| `ALIAS`       | Returns the pay request of the address in `redirect`; no money passes through the instance         |
| `CUSTOM_NWC`  | Mints the invoice on the `RemoteWallet` bound to the address, if it is `ACTIVE`; otherwise 404     |
| `PROXY_ALIAS` | Receives on the operator's proxy wallet, keeps a fee, then forwards to `redirect` after settlement |

The `CUSTOM_NWC` 404 has one exception: with `lncurl_enabled` and one of
`lncurl_auto_create` / `lncurl_auto_recreate` on, the callback mints a
courtesy wallet for an address that has none, and replaces a `DEAD` LNCurl
wallet when `lncurl_auto_recreate` is on (`lncurlHealTarget()`, see
[Courtesy wallets](#courtesy-wallets)). An address its holder disabled
(`IDLE`) is left alone, with one exception: when a courtesy wallet dies, the
primary address it served is unlinked to `IDLE`
(`clearPrimaryWalletLinkToWallet()`, `lib/wallet/primary-wallet.ts`). With
`lncurl_auto_recreate` on and no other active wallet on the account, that
address is given a new courtesy wallet, by the callback or the next time the
member opens the app (`reviveDeadCourtesyWallet()`, called from the callback
and from `GET /api/users/me`).

`GET /api/lud16/[username]/verify/[paymentHash]` is the LUD-21 verifier.
`PROXY_ALIAS` is described in `docs/services/LUD16-PROXY.md`. Owner-configured
forwarding from a wallet to other addresses is a separate feature:
`docs/services/REMOTE-WALLET-FORWARDING.md`.

Zaps (NIP-57) are advertised only when the listener is enabled and the
instance receipt signer can be decrypted, because the instance must see the
payment settle before it publishes the receipt (`getZapReceiptCapability()`
in `lib/nostr/zap-receipts.ts`).

## Cards

BoltCards are NTAG424 chips. `lib/ntag424.ts` verifies a tap; `Ntag424` holds
the five AES keys and the tap counter, `Card` holds the owner and the wallet
binding.

- **Tap**: `GET /api/cards/[id]/scan` decrypts and verifies the tap and
  returns an LNURL-withdraw request (LUD-03), plus a LUD-19 `payLink` when the
  card can be topped up. `GET /api/cards/[id]/scan/cb` verifies again, claims
  a `CardPaymentAttempt` for that counter (`lib/card-payments/attempts.ts`)
  and pays the presented invoice through the wallet driver
  (`scan/cb/actions/pay.ts`).
- **Keys**: read endpoints never return keys. Three calls do: card creation
  (`POST /api/cards` answers with the new card's k0 to k4), and
  `GET /api/cards/[id]/write` and `GET /api/cards/[id]/wipe`, against a
  single-use token from `POST /api/cards/[id]/write-token`
  (`lib/card-write-token.ts`); `wipe` also accepts a `cards:write` credential.
  `write` and `wipe` unpair the card.
- **Activation**: `CardActivationToken` rows back the activation QR an end
  user scans to pair a card with their account
  (`app/api/activation-tokens/**`, `lib/card-activation.ts`).

The companion Android apps `card-installer` and `card-manager` use these
endpoints with a device token.

## Withdraw links

A withdraw link is a single-use LUD-03 voucher paid from a wallet its creator
owns. Reference: `docs/services/WITHDRAW-LINKS.md`.

Every claim path (landing page, Lightning address, own wallet, LNURL
callback) goes through `claimWithdrawLink()` in
`lib/withdraw-links/claim.ts`. The gate is one conditional update:

- A row moves from `ACTIVE` to `PENDING` only if it is still `ACTIVE`, not
  revoked and not expired. The update reports one changed row to exactly one
  caller; every other caller gets `ALREADY_CLAIMED`.
- The winner records its invoice's payment hash in `WithdrawLinkAttempt` in
  the same transaction, so an invoice tried once is never paid again.
- After the pay call, only a verified preimage moves the row to `PAID`, and
  only a pre-flight rejection or a lookup that proves failure releases it to
  `ACTIVE`. A timeout leaves it `PENDING` until
  `lib/withdraw-links/reconcile.ts` learns the outcome from the wallet.

`EXPIRED` is not stored; it is an `ACTIVE` row past `expiresAt`.

## NWC listener

Reference and operations: `docs/services/NWC-LISTENER.md`. The contract both
sides import is `packages/shared/src/listener.ts`.

The listener (`apps/listener/src/`):

- holds one `@getalby/sdk` NWC client per `ACTIVE` wallet of type `NWC`
  (`nwc/pool.ts`), sharing relay sockets across clients
  (`nwc/shared-relays.ts`);
- learns about wallet changes from Postgres `LISTEN` on the
  `remote_wallet_changed` channel, fed by a trigger on `"RemoteWallet"`
  (`db.ts`, migration `20260703120000_add_remote_wallet_change_notify`), with
  a full reconcile every 5 minutes as a safety net;
- never interprets a payment. It forwards notifications; `apps/web` decides
  what they mean.

### Listener to web

Each NIP-47 notification becomes an HMAC-signed `POST /api/webhooks/nwc`
(`webhook.ts`). The signature is HMAC-SHA256 over `<timestamp>.<body>`, and
web rejects a timestamp more than 5 minutes off. Payload types are
`payment_received`, `payment_sent`, `listener_error` and `wallet_dead`.
Deliveries are deduplicated by a derived key and retried, with no attempt
cap, until web accepts them or the event is pruned: events older than
`EVENT_RETENTION_DAYS` (30 by default) are deleted whatever their delivery
status (`pruneEvents()` in `store.ts`). After downtime the listener replays
what it missed (`nwc/catchup.ts`).

The listener also drives web's background work, signed the same way:

| Endpoint                                   | Default interval                     | Runs                                                                                                             |
| ------------------------------------------ | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| `POST /api/internal/lud16-proxy/reconcile` | 10 minutes, and at startup           | Proxy and wallet forwarding reconcilers, zap receipts, notification deliveries, swaps, invoice expiry, retention |
| `POST /api/internal/zaps/settle`           | 20 seconds, backing off to 5 minutes | Settlement polling for open zap invoices                                                                         |
| `POST /api/internal/swaps/reconcile`       | 1 minute, backing off to 5 minutes   | Status of cash-out swaps in flight                                                                               |

These routes answer 404 when no listener is configured
(`readAuthenticatedListenerBody()`, `lib/proxy/internal-auth.ts`). Their work
runs in `after()`, so the response does not wait for it. On a long-running
server the swap check also runs from an in-process timer
(`lib/integrations/swap-cron.ts`). That is the only timer `instrumentation.ts`
starts: without a listener, the other jobs in the table do not run on a
schedule.

### Web to listener

Web calls the listener with a bearer secret: `POST /v1/nwc/payments` and
`GET /v1/nwc/payments/:requestId` for idempotent payments, `POST /nwc/request`
for other NWC calls, `GET /status` for the dashboard
(`apps/listener/src/http/server.ts`). `GET /health` and `GET /ready` need no
secret.

The pairing (URL, secret, on/off) is resolved by `getListenerConfig()`
(`lib/listener-config.ts`): Settings values win over the `LISTENER_URL` and
`LISTENER_AUTH_SECRET` environment variables. One exception:
`LISTENER_REQUEST_AUTH_SECRET`, when set, signs web-to-listener requests even
if a secret is stored in Settings.

## MCP server and OAuth

Reference: `docs/MCP.md`. The MCP server runs inside `apps/web`.

- **Endpoints**: `POST /api/mcp` (authenticated) and `POST /api/mcp/public`
  (anonymous, public read-only tools). Stateless JSON-RPC, no stream, no
  session (`lib/mcp/protocol.ts`).
- **Caller**: `lib/mcp/caller.ts` accepts an OAuth access token issued by this
  instance or a session JWT. Device tokens are refused. A session JWT gets the
  `read` and `write` scopes and can never spend.
- **Tools**: generated from the OpenAPI document (`lib/mcp/catalog.ts`).
  `lib/mcp/policy.ts` classifies every operation as read, write or excluded;
  a test fails on an unclassified one. A tool call runs the real route handler
  in process (`lib/mcp/dispatch.ts`, using the generated
  `lib/mcp/route-manifest.ts`), so validation, roles and rate limits are those
  of the REST API. Results pass through `lib/mcp/redact.ts`.
- **Spending**: the only path that pays is `wallet_pay_invoice` in
  `lib/mcp/wallet-tools.ts`. It needs the `spend` scope and is bounded by the
  grant's rolling 24-hour limit, recorded in `McpPayment`.

The instance is its own OAuth 2.1 authorization server (`lib/oauth/`,
`app/api/oauth/**`, discovery under `app/.well-known/oauth-*`): PKCE,
dynamic client registration, opaque tokens stored as hashes (`OAuthGrant`),
access tokens valid 24 hours, refresh tokens 30 days and rotated on use
(`lib/oauth/constants.ts`). Tokens are bound to the instance's MCP URL.

## Plugins

Reference: `docs/PLUGINS.md`. A plugin is a directory under
`apps/web/plugins/` plus one registration line.

- `plugins/_runtime/`: registry, loader, hooks and record storage.
- `plugins/index.ts` registers server manifests, `plugins/client.ts` client
  manifests. One plugin ships: `badges`.
- A server manifest can serve routes under `/api/plugins/<id>/...` (through
  the catch-all `app/api/plugins/[plugin]/[...path]/route.ts`) and subscribe
  to hooks. Two hooks exist: `invoice:paid` and `plugin:toggled`
  (`_runtime/types.ts`). Dispatch is fire-and-forget.
- A client manifest adds sidebar items and a page under `/admin/plugins/<id>`.
- State is stored in `PluginRecord`. Enabled state is a `Settings` row.

## Real-time updates

The dashboard and the wallet refresh through Server-Sent Events. An event
carries no data beyond its type (except `activity:new`, which carries the new
log row): it tells the client to refetch.

- **Server**: `lib/events/event-bus.ts` keeps the connected clients in a `Map`
  and writes each event to the streams whose permissions allow it
  (`EVENT_PERMISSION_MAP`). Events with a `userId` reach only that account's
  clients and admins. Event names are in `lib/events/event-types.ts`. Route
  handlers and reconcilers call `eventBus.emit()` after a write.
- **Endpoint**: `GET /api/events?token=…` (`app/api/events/route.ts`). The
  token is a session JWT, or a NIP-98 event for cross-origin clients. The
  stream sends a heartbeat every 30 seconds and closes itself after 290
  seconds with a `recycle` event.
- **Client**: `SSEProvider` (`lib/client/hooks/use-sse.ts`) owns one
  `EventSource` and keeps a version counter per event type. `useApi()`
  (`lib/client/hooks/use-api.ts`) maps its path to an event type and refetches
  when that counter changes.

### The event bus is in-process

`eventBus` is an object in the memory of one server process. Nothing
replicates it: there is no Redis, no Postgres `NOTIFY`, no broker behind it.
An event reaches only the clients whose stream is held by the process that
emitted it.

On a single long-running process (Docker, Umbrel, Start9) that is every
client. On a host that runs several instances, such as Vercel, it is not: an
event emitted in one instance never reaches a client connected to another.
This is the normal case there for anything triggered from outside the
browser's own request: a listener webhook (`app/api/webhooks/nwc`), a
reconcile tick under `/api/internal/*`, or another user's request are each
handled by whichever instance receives them.

Also, the bus is stored on `globalThis` only when `NODE_ENV` is not
`production`; in production it is a module-level singleton.

### What the client does without the event

`useApi()` has no polling fallback. A consumer whose event was missed keeps
showing its last data until one of these happens (all in
`lib/client/hooks/use-api.ts` and `use-sse.ts`):

- **The component mounts again** (navigation). Cached data is shown at once
  and refetched in the background unless it is less than 5 seconds old.
- **The same tab mutates**: `useMutation(invalidates)` and
  `invalidateApiPath()` force a refetch of the matching paths. This does not
  depend on SSE, so a user always sees the result of their own action.
- **The tab becomes visible again.** The stream is closed while the tab is
  hidden. On return it reconnects and bumps every counter, so every mounted
  `useApi()` consumer with a mapped event type refetches.
- **The stream drops and reconnects.** After an error the client retries with
  exponential backoff (1 second doubling to a 30-second cap, with ±50%
  jitter) and bumps every counter once reconnected.
- **The browser fires `online`.**
- **The caller invokes `refetch()`.**

The planned `recycle` every 290 seconds reconnects immediately and does
**not** refetch, so it does not repair a missed event.

A few screens poll on their own and are unaffected: the listener dashboard
(6 seconds, `app/admin/listener/page.tsx`), the swap tracker while a swap is
pending (`components/admin/swaps/swap-tracker.tsx`), poll results
(`app/admin/tools/polls/[id]/page.tsx`), and Connection Map wallet balances
(15 seconds, `useLiveRemoteWalletBalance`). The wallet PWA reads balance and
transactions straight from the user's NWC wallet, with NIP-47 notifications
and a 30-second poll (`lib/client/use-nwc-balance.ts`), not through SSE.

In practice: on a multi-instance deployment, server-side changes can appear
late on an open screen, until the user navigates, switches tabs or acts.
Nothing is lost; the REST API is always the source of truth.

## API description and drift checks

- `packages/openapi` builds the OpenAPI 3.1 document from the Zod schemas in
  `packages/shared`. `apps/web` serves it at `GET /api/openapi.json` and
  renders it at `/api-docs`.
- `pnpm docs:check` (`scripts/docs-sync.mjs`) fails when a route has no
  OpenAPI operation and is not in `scripts/docs-sync.allowlist.json`, when
  `packages/openapi/openapi.snapshot.json` or `lib/mcp/route-manifest.ts` is
  stale, or when an MDX page is missing from its section's `meta.json`.
  `pnpm docs:sync` rewrites the snapshot and the manifest.

## Deployment

| Target         | What runs                                                       | Defined in                                       |
| -------------- | --------------------------------------------------------------- | ------------------------------------------------ |
| Docker Compose | Postgres, web (port 2288), optional listener (port 4100)        | `docker-compose.yml`, `docker-compose.hub.yml`   |
| Vercel         | web only, region `iad1`; migrations run in the production build | `apps/web/vercel.json`                           |
| Netlify        | web only                                                        | `netlify.toml`                                   |
| Fly.io         | listener                                                        | `apps/listener/fly.toml`                         |
| `install.sh`   | Docker or native install driven by `apps/cli`                   | `install.sh`, `apps/cli/src/commands/install.js` |

On serverless hosts the listener has to run elsewhere and share
`NWC_VAULT_SECRET` and the database with web. Operator guides:
`apps/docs/content/docs/deploy/`.

## Related documents

| Topic                              | Document                                    |
| ---------------------------------- | ------------------------------------------- |
| Listener contract and operations   | `docs/services/NWC-LISTENER.md`             |
| Address proxy (`PROXY_ALIAS`)      | `docs/services/LUD16-PROXY.md`              |
| Wallet receive forwarding          | `docs/services/REMOTE-WALLET-FORWARDING.md` |
| Withdraw links                     | `docs/services/WITHDRAW-LINKS.md`           |
| Vouchers                           | `docs/services/VOUCHERS.md`                 |
| Third-party integrations and swaps | `docs/integrations/THIRD-PARTY.md`          |
| MCP server and OAuth               | `docs/MCP.md`                               |
| Plugins                            | `docs/PLUGINS.md`                           |
| Tests                              | `docs/TESTING.md`, `docs/TESTING-E2E.md`    |
| Debugging                          | `docs/DEBUGGING.md`                         |
| Releases and images                | `docs/RELEASING.md`, `docs/DOCKER.md`       |
