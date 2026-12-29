import { CURRENCY_CODES } from './currencies'
import { z } from './zod'

export { CURRENCY_CODES }

// ── Common ──────────────────────────────────────────────────────────────────

export const idParam = z.object({
  id: z.string().min(1, 'ID is required')
})

export const userIdParam = z.object({
  userId: z.string().min(1, 'User ID is required')
})

/** A Nostr public key in the canonical wire format (lowercase hex, no npub). */
export const hexPubkeySchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'Must be a 64-char lowercase hex pubkey')

/**
 * Upper bound for any stored media URL. Blossom URLs are ~100 chars; 2 KB
 * leaves generous room while keeping a single row from being used as blob
 * storage.
 */
export const MEDIA_URL_MAX_LENGTH = 2048

/**
 * Media URL accepted from API input (card design create/update).
 *
 * Zod's `.url()` is a bare `new URL()` constructor check, so on its own it
 * happily accepts `javascript:`, `data:`, `file:` and every other scheme. It
 * is kept in the chain because it is what makes the generated OpenAPI emit
 * `format: uri`; the `.refine()` below is what actually constrains the
 * scheme. Same idiom as `relayUrl` further down this file.
 *
 * `data:` URIs are deliberately rejected: every image in the product is
 * uploaded to Blossom and referenced by its `https:` URL (see
 * `components/admin/upload-design-dialog.tsx`), so inline art has no
 * producer, and allowing it would turn a 2 KB text column into an
 * unbounded-ish image store. If inline art is ever wanted, add `data:` here
 * with an explicit, much smaller byte budget rather than reusing
 * `MEDIA_URL_MAX_LENGTH`.
 */
/**
 * The scheme guard behind {@link imageUrlSchema} and {@link externalUrlSchema}.
 *
 * Extracted so the two cannot drift: this is a security control, and a second
 * copy of it is a second thing to forget when the rule changes. `javascript:`
 * is the case that matters — inert in an `<img src>`, but it *executes* from
 * an `<a href>` on click.
 */
export function isHttpUrl(value: string): boolean {
  try {
    const { protocol, hostname } = new URL(value)
    return (
      (protocol === 'https:' || protocol === 'http:') && hostname.length > 0
    )
  } catch {
    return false
  }
}

export const imageUrlSchema = z
  .string()
  .trim()
  .url('Image URL must be a valid URL')
  .max(MEDIA_URL_MAX_LENGTH, 'Image URL too long')
  .refine(isHttpUrl, {
    message: 'Image URL must be an http:// or https:// URL'
  })

/**
 * A URL accepted from API input and later rendered as a clickable link.
 *
 * Same scheme guard as {@link imageUrlSchema}, stricter consequence: an
 * `<a href>` runs `javascript:` on click, so this is the difference between a
 * broken image and stored XSS. Every consumer must still render it with
 * `rel="noopener noreferrer"`.
 */
export const externalUrlSchema = z
  .string()
  .trim()
  .url('Must be a valid URL')
  .max(MEDIA_URL_MAX_LENGTH, 'URL too long')
  .refine(isHttpUrl, {
    message: 'URL must be an http:// or https:// URL'
  })

/**
 * Media URL accepted when restoring rows that are already in a database
 * (backup import) rather than arriving from a client.
 *
 * Looser than {@link imageUrlSchema} on purpose: `prisma/seed.ts` writes
 * root-relative paths (`/card-primal.png`) straight through Prisma, so a
 * backup taken from a seeded or dev instance legitimately contains them.
 * Requiring an absolute http(s) URL here would silently drop those rows on
 * restore (`lib/backup/import.ts` counts a schema failure as `failed` and
 * skips the row). Root-relative paths are inert, so they are allowed —
 * `javascript:`, `data:`, `file:` and protocol-relative `//host` are not.
 */
export const storedImageUrlSchema = z
  .string()
  .max(MEDIA_URL_MAX_LENGTH, 'Image URL too long')
  .refine(
    value => {
      // Empty is inert and renders as "No image"; keep restores permissive.
      if (value === '') return true
      // Root-relative, but not protocol-relative (`//host` is external).
      if (value.startsWith('/')) return !value.startsWith('//')
      return imageUrlSchema.safeParse(value).success
    },
    {
      message:
        'Image URL must be an http:// or https:// URL or a root-relative path'
    }
  )

// ── Cards ───────────────────────────────────────────────────────────────────

/**
 * SIMPLE is an ordinary card; MASTER designates the holder's account-recovery
 * card. At most one MASTER per holder — enforced in the database by a partial
 * unique index and in the PATCH routes, which demote the previous master.
 */
export const cardKindSchema = z.enum(['SIMPLE', 'MASTER'])

export const createCardSchema = z.object({
  id: z.string().min(1, 'Card ID is required'),
  designId: z.string().min(1, 'Design ID is required'),
  /**
   * Card kind, declared at creation. Defaults to SIMPLE when omitted. Note that
   * MASTER does not survive pairing: cards are created unpaired, and every
   * change of holder resets `kind` to SIMPLE, so the designation has to be made
   * by the holder (or an admin) on an already-paired card.
   */
  kind: cardKindSchema.optional()
})

/**
 * Opt-in keyset paging for the list endpoints that predate it. Without `limit`
 * they answer the whole list as a bare array, as they always did; with it they
 * answer `{ items, nextCursor }`, and `cursor` is the previous page's
 * `nextCursor`: opaque, only valid with `limit` and for the list that issued
 * it. `q` is a case-insensitive literal search and works either way.
 */
export const listPageQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().min(1).max(512).optional(),
  q: z
    .string()
    .trim()
    .min(1)
    .max(200)
    // PostgreSQL text cannot hold a NUL byte: refuse it here, not as a 500.
    .refine(q => !q.includes('\0'), 'Invalid search')
    .optional()
})

/** `q` matches the card id, the owner's pubkey and their primary address. */
export const cardListQuerySchema = listPageQuerySchema.extend({
  paired: z.enum(['true', 'false']).optional(),
  used: z.enum(['true', 'false']).optional(),
  designId: z.string().min(1).max(100).optional()
})

/**
 * Partial update for a card (admin-scoped). Two independent fields:
 *   - `remoteWalletId: string` rebinds the card to that wallet (must
 *     belong to the caller, must not be REVOKED — validated in the
 *     route handler since cross-field rules don't fit Zod cleanly).
 *   - `remoteWalletId: null` unbinds the card; spending falls back to
 *     the owner's default wallet at run-time.
 *   - `kind` promotes/demotes the card as the holder's MASTER (recovery)
 *     card. Requires a paired, unblocked card; promoting demotes whichever
 *     card held the designation before.
 */
export const updateCardSchema = z
  .object({
    remoteWalletId: z.string().min(1).nullable().optional(),
    kind: cardKindSchema.optional()
  })
  .refine(v => v.remoteWalletId !== undefined || v.kind !== undefined, {
    message: 'No fields to update'
  })

/**
 * Owner-scoped card update. Exactly one action per request:
 *   - `enabled` — reversible enable/disable.
 *   - `linkDefaultWallet: true` — bind to the caller's primary wallet.
 *   - `remoteWalletId` — bind to that wallet, or `null` to unbind. The
 *     wallet must belong to the caller and must not be REVOKED or DEAD
 *     (enforced in the route; it depends on database state).
 *   - `kind` — promote/demote the caller's MASTER card.
 */
export const updateWalletCardSchema = z
  .object({
    enabled: z.boolean().optional(),
    linkDefaultWallet: z.boolean().optional(),
    remoteWalletId: z.string().min(1).nullable().optional(),
    kind: cardKindSchema.optional()
  })
  .refine(
    v =>
      (v.enabled !== undefined ? 1 : 0) +
        (v.linkDefaultWallet === true ? 1 : 0) +
        (v.remoteWalletId !== undefined ? 1 : 0) +
        (v.kind !== undefined ? 1 : 0) ===
      1,
    { message: 'Provide exactly one card update action' }
  )

export const createCardDesignSchema = z.object({
  description: z
    .string()
    .trim()
    .min(1, 'Design name is required')
    .max(120, 'Design name must be 120 characters or less'),
  imageUrl: imageUrlSchema
})

/**
 * Partial update for a card design. At least one field must be present —
 * the route handler rejects an empty payload so a no-op PATCH returns 400
 * rather than silently doing nothing.
 */
export const updateCardDesignSchema = z
  .object({
    description: z
      .string()
      .trim()
      .min(1, 'Design name is required')
      .max(120, 'Design name must be 120 characters or less')
      .optional(),
    imageUrl: imageUrlSchema.optional(),
    /**
     * Archive toggle. `true` stamps `archivedAt = now()`, `false` clears it.
     * The wire stays as a simple boolean so the client doesn't have to know
     * about the timestamp representation.
     */
    archived: z.boolean().optional()
  })
  .refine(
    v =>
      v.description !== undefined ||
      v.imageUrl !== undefined ||
      v.archived !== undefined,
    { message: 'No fields to update' }
  )

export const scanCardQuerySchema = z.object({
  p: z.string().min(1, 'Parameter p is required'),
  c: z.string().min(1, 'Parameter c is required')
})

export const cardWriteTokenQuerySchema = z.object({
  purpose: z.enum(['write', 'wipe']).default('write')
})

export const payActionQuerySchema = z.object({
  pr: z
    .string()
    .min(1, 'Missing required parameter: pr')
    .max(8192, 'Payment request is too large')
})

export const cardScanCallbackQuerySchema =
  scanCardQuerySchema.merge(payActionQuerySchema)

export const cardScanActionSchema = z.enum(['pay', 'new-otc'])
export type CardScanAction = z.infer<typeof cardScanActionSchema>

/** Smallest BoltCard spend the callback will accept, in millisatoshis. */
export const CARD_MIN_WITHDRAWABLE_MSATS = 1

/**
 * Fixed `maxWithdrawable` a spendable card advertises: 10,000,000 sats, in
 * millisatoshis. The scan does not read the wallet balance; the wallet refuses
 * what it can't pay at the callback.
 */
export const CARD_MAX_WITHDRAWABLE_MSATS = 10_000_000_000

export const otcParam = z.object({
  otc: z.string().min(1, 'OTC parameter is required')
})

// ── Card activation tokens ──────────────────────────────────────────────────

/**
 * Mint an activation QR for a card. `qrKind` defaults to ONE_TIME (the only
 * kind wired this round — the route rejects FOREVER with a clear error).
 * `expiresIn` is an optional duration string (e.g. `24h`, `7d`); when omitted
 * the token does not expire.
 */
export const createActivationTokenSchema = z.object({
  qrKind: z.enum(['ONE_TIME', 'FOREVER']).default('ONE_TIME'),
  expiresIn: z.string().min(1).optional()
})

/**
 * Claim an activation token. For ONE_TIME tokens the claimer may name which
 * Remote Wallet funds the card; omitted/null falls back to the claimer's
 * default wallet at claim time.
 */
export const claimActivationTokenSchema = z.object({
  remoteWalletId: z.string().min(1).nullish(),
  /**
   * RECOVER tokens only: the claimer already has data and agreed to merge the
   * recovered account into it. Without it such a claim is refused with 409
   * `RECOVERY_MERGE_REQUIRED` so the wallet can ask first.
   */
  confirmMerge: z.boolean().optional()
})

/**
 * Mint a RECOVER QR (card-manager). `p`/`c` are the SUN params from a fresh
 * physical tap: the server verifies and burns that tap, so the QR can only be
 * produced with the card in hand.
 */
export const createRecoveryTokenSchema = scanCardQuerySchema

/** Check a tap's SUN `p`/`c` without spending it (card-manager, before showing a card). */
export const verifyCardTapSchema = scanCardQuerySchema

/** Owner opt-out for card-based account recovery (Security screen). */
export const cardRecoverySettingSchema = z.object({
  enabled: z.boolean()
})

/** Whether a card tap reports the owner's wallet balance to the point of sale (My cards). */
export const cardBalanceSharingSettingSchema = z.object({
  enabled: z.boolean()
})

// ── Lightning Addresses ─────────────────────────────────────────────────────

export const lud16UsernameParam = z.object({
  username: z.string().min(1)
})

/**
 * Maximum comment length allowed on LUD-16 callbacks (LUD-12).
 * Kept in sync with `commentAllowed` declared on the pay request.
 */
export const LUD12_MAX_COMMENT_LENGTH = 200

export const lud16CallbackQuerySchema = z.object({
  amount: z
    .string()
    .min(1, 'Missing amount')
    .describe('Amount in millisatoshis (LUD-06): 1 sat = 1000.'),
  comment: z
    .string()
    .max(
      LUD12_MAX_COMMENT_LENGTH,
      `Comment exceeds ${LUD12_MAX_COMMENT_LENGTH} characters`
    )
    .optional(),
  /** NIP-57 kind:9734 zap request, encoded as JSON in the query string. */
  nostr: z.string().max(65_536, 'Zap request is too large').optional()
})

export const updateLightningAddressSchema = z.object({
  username: z
    .string()
    .min(1, 'Username is required')
    .max(16, 'Username must be 16 characters or less')
    .regex(
      /^[a-z0-9]+$/,
      'Username must contain only lowercase letters and numbers'
    )
})

// ── Wallet Addresses (per-user, multi-address) ──────────────────────────────

/** URL parameter `username` for /api/wallet/addresses/[username] routes. */
export const walletAddressUsernameParam = z.object({
  username: z
    .string()
    .min(1)
    .max(16)
    .regex(/^[a-z0-9]+$/, 'Invalid username')
})

export const lightningAddressModeSchema = z.enum([
  'IDLE',
  'ALIAS',
  'PROXY_ALIAS',
  'CUSTOM_NWC'
])

/** Body for POST /api/wallet/addresses (create). */
export const createWalletAddressSchema = z.object({
  username: z
    .string()
    .min(1, 'Username is required')
    .max(16, 'Username must be 16 characters or less')
    .regex(
      /^[a-z0-9]+$/,
      'Username must contain only lowercase letters and numbers'
    ),
  mode: lightningAddressModeSchema.optional()
})

/**
 * Body for POST /api/lightning-addresses — an operator provisions an address
 * for somebody else's pubkey. `mode` is deliberately absent: the operator
 * hands out a name, the routing default applies.
 */
export const provisionLightningAddressSchema = createWalletAddressSchema
  .pick({ username: true })
  .extend({ pubkey: hexPubkeySchema })

/**
 * Body for PATCH /api/wallet/addresses/[username] (update).
 *
 * Cross-field rules (validated server-side, not via refine, so the route can
 * use the existing `validateBody` middleware without bespoke shapes):
 *   - mode === 'ALIAS'      → `redirect` is required and must look like an LN
 *                             address ("user@host").
 *   - mode === 'CUSTOM_NWC' → `remoteWalletId` is required and must reference
 *                             a RemoteWallet owned by the caller.
 *   - mode === 'IDLE'       → both fields are ignored / cleared.
 */
export const updateWalletAddressSchema = z.object({
  mode: lightningAddressModeSchema,
  redirect: z
    .string()
    .max(254)
    .regex(
      /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i,
      'Must be a valid LN address'
    )
    .nullish(),
  remoteWalletId: z.string().min(1).nullish()
})

/**
 * BIP-352 silent payment address for BIP-353 publishing. Shape check only;
 * the server verifies the bech32m checksum and payload length.
 */
export const setSilentPaymentSchema = z.object({
  address: z
    .string()
    .trim()
    .max(1023)
    .regex(/^t?sp1[a-z0-9]+$/i, 'Must be a silent payment address (sp1…)')
})

/**
 * Polygon address that receives USDT paid to a lightning address. Shape
 * check only; the server verifies the EIP-55 checksum of mixed-case input.
 */
export const setUsdtPolygonSchema = z.object({
  address: z
    .string()
    .trim()
    .regex(/^0x[0-9a-fA-F]{40}$/, 'Must be a Polygon address (0x…)')
})

/**
 * BOLT12 offer for BIP-353 publishing (`lno=`). Shape check only; the server
 * normalizes `+` splits and checks the bech32 charset.
 */
export const setBolt12OfferSchema = z.object({
  address: z
    .string()
    .trim()
    .max(4000)
    .regex(/^lno1[a-z0-9+\s]+$/i, 'Must be a BOLT12 offer (lno1…)')
})

/** URL parameters for commands against one deferred proxy settlement. */
export const proxyForwardingCommandParams = walletAddressUsernameParam.extend({
  invoiceId: z.string().min(1).max(128)
})

/**
 * Manual recovery actions for a failed deferred proxy settlement.
 * Changing the destination is intentionally separate from retrying so the
 * owner can review the new route before any outgoing payment is attempted.
 */
export const proxyForwardingCommandSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('retry') }),
  z.object({
    action: z.literal('change_destination'),
    destination: z
      .string()
      .trim()
      .max(254)
      .regex(
        /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i,
        'Must be a valid LN address'
      )
      .transform(value => value.toLowerCase())
  })
])

/** Body for POST /api/wallet/addresses/alias-probe. */
export const probeAliasAddressSchema = z.object({
  address: z
    .string()
    .trim()
    .max(254)
    .regex(
      /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i,
      'Must be a valid LN address'
    )
    .transform(value => value.toLowerCase())
})

/**
 * Body for POST /api/lightning-addresses/verify-protocols.
 * Admin maintenance: re-probe one address and persist alias protocol results.
 */
export const verifyAddressProtocolsSchema = walletAddressUsernameParam

// ── Users ───────────────────────────────────────────────────────────────────

export const updateRoleSchema = z.object({
  role: z.enum(['ADMIN', 'OPERATOR', 'VIEWER', 'USER'])
})

// nosemgrep: detect-insecure-websocket -- ws:// relays are deliberately accepted (local/Umbrel relays), this only checks the scheme
/** A single Nostr relay URL: must be a `ws://` or `wss://` URL. */
const relayUrl = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine(
    value => {
      try {
        const { protocol, hostname } = new URL(value)
        return (
          (protocol === 'wss:' || protocol === 'ws:') && hostname.length > 0
        )
      } catch {
        return false
      }
    },
    // nosemgrep: detect-insecure-websocket -- ws:// relays are deliberately accepted (local/Umbrel relays), this only checks the scheme
    { message: 'Relay must be a ws:// or wss:// URL' }
  )

/**
 * Update the caller's preferred Nostr relays. Deduped case-insensitively and
 * hard-capped at 20 (the "keep it under 7" guidance is a soft UI hint, not a
 * hard limit). An empty array clears the preference.
 */
export const updateUserRelaysSchema = z.object({
  relays: z
    .array(relayUrl)
    .max(20, 'Too many relays — keep the list short (20 max)')
    .transform(list => {
      const seen = new Set<string>()
      const out: string[] = []
      for (const raw of list) {
        const url = raw.trim()
        const key = url.toLowerCase().replace(/\/+$/, '')
        if (seen.has(key)) continue
        seen.add(key)
        out.push(url)
      }
      return out
    })
})

export const currencyPrefsSchema = z
  .object({
    active: z.array(z.enum(CURRENCY_CODES)).min(1).max(CURRENCY_CODES.length),
    selected: z.enum(CURRENCY_CODES)
  })
  .refine(prefs => new Set(prefs.active).size === prefs.active.length, {
    message: 'Active currencies must be unique',
    path: ['active']
  })
  .refine(prefs => prefs.active.some(code => code === 'SAT'), {
    message: 'SAT must remain in the active list',
    path: ['active']
  })
  .refine(prefs => prefs.active.some(code => code === prefs.selected), {
    message: 'Selected currency must be in the active list',
    path: ['selected']
  })

export const updateUserCurrencyPrefsSchema = z.object({
  currencyPrefs: currencyPrefsSchema
})

// ── Settings ────────────────────────────────────────────────────────────────

export const settingsBodySchema = z.record(
  z
    .string()
    .min(1, 'Setting name cannot be empty')
    .max(32, 'Setting name cannot exceed 32 characters')
    .regex(
      /^[a-z0-9_-]+$/,
      'Setting name can only contain lowercase letters, numbers, hyphens, and underscores'
    ),
  z.string({ error: 'Value must be a string' })
)

// ── Remote Connections ──────────────────────────────────────────────────────

export const externalDeviceKeyParam = z.object({
  externalDeviceKey: z.string().min(1, 'External device key is required')
})

export const createRemoteCardSchema = z.object({
  designId: z.string().min(1, 'designId is required'),
  cardUID: z.string().min(1, 'cardUID is required')
})

// ── Invoices ───────────────────────────────────────────────────────────────

export const createInvoiceSchema = z.object({
  purpose: z.enum(['registration', 'wallet-address']),
  metadata: z
    .object({
      username: z
        .string()
        .min(1, 'Username is required')
        .max(16, 'Username must be 16 characters or less')
        .regex(
          /^[a-z0-9]+$/,
          'Username must contain only lowercase letters and numbers'
        )
        .optional()
    })
    .optional()
})

export const claimInvoiceSchema = z.object({
  preimage: z
    .string()
    .min(1, 'Preimage is required')
    .regex(/^[a-f0-9]+$/i, 'Preimage must be a hex string')
})

// ── Remote Wallets ──────────────────────────────────────────────────────────

/**
 * Wallet name shown in the UI sidebar and pickers. Constraints mirror the
 * `(userId, name)` unique index in Prisma — uniqueness is enforced by the
 * DB, length by this schema.
 */
const remoteWalletName = z
  .string()
  .trim()
  .min(1, 'Name is required')
  .max(120, 'Name must be 120 characters or less')

/** Driver discriminator. Mirrors the `RemoteWalletType` enum in Prisma. */
const remoteWalletType = z.enum(['NWC', 'LND', 'CLN', 'BTCPAY'])

/**
 * Soft-state. `REVOKED` (manual soft-delete) and `DEAD` (an auto-archived
 * disposable LNCurl wallet that ran out of sats) are both terminal — clients
 * should not flip back from them.
 */
const remoteWalletStatus = z.enum(['ACTIVE', 'DISABLED', 'REVOKED', 'DEAD'])

/**
 * Where a remote wallet's credentials (its NWC connection string) are kept.
 * Mirrors the `RemoteWalletCustody` enum in Prisma, lowercased on the wire.
 *   - `both`    — on the instance and on the client; the owner may fetch the
 *                 connection string.
 *   - `backend` — only on the instance, never revealed to any client.
 *   - `local`   — only on the client; the instance holds no copy.
 */
export const remoteWalletCustodySchema = z.enum(['both', 'backend', 'local'])

/**
 * Body for `POST /api/remote-wallets`. `config` is passed through as
 * `unknown` and validated by the driver registry's per-type schema in the
 * route handler — keeping the discriminator + driver schema together in the
 * driver module rather than duplicating it here.
 */
export const createRemoteWalletSchema = z.object({
  name: remoteWalletName,
  type: remoteWalletType,
  config: z.unknown(),
  /**
   * `backend` stores the credentials without ever handing them back out.
   * `local` is not accepted: a wallet the instance stores is never local.
   */
  custody: remoteWalletCustodySchema
    .exclude(['local'])
    .optional()
    .default('both'),
  /** Compatibility shortcut: bind the primary address to this wallet. */
  isDefault: z.boolean().optional().default(false)
})

/**
 * Body for `POST /api/remote-wallets/lncurl`. The server mints the NWC
 * connection string from the configured LNCurl provider, so the client only
 * supplies an optional display name. `isDefault=true` is the compatibility
 * shortcut for binding the caller's primary Lightning Address to the new
 * wallet when one exists.
 */
export const createLncurlWalletSchema = z.object({
  name: remoteWalletName.optional(),
  isDefault: z.boolean().optional().default(false)
})

/**
 * Partial update for `PATCH /api/remote-wallets/[id]`. At least one field
 * must be present so a no-op PATCH returns 400 — matches the convention used
 * by `updateCardDesignSchema`.
 *
 * Note: this never accepts `config`. Rotating an NWC URI happens through a
 * dedicated endpoint (future) so the secret never travels in a generic
 * update payload.
 */
export const updateRemoteWalletSchema = z
  .object({
    name: remoteWalletName.optional(),
    isDefault: z.boolean().optional(),
    status: remoteWalletStatus.optional()
  })
  .refine(
    v =>
      v.name !== undefined ||
      v.isDefault !== undefined ||
      v.status !== undefined,
    { message: 'No fields to update' }
  )

/** Query params for `GET /api/remote-wallets`. */
export const remoteWalletListQuerySchema = z.object({
  /**
   * Filter by status. Defaults to "anything not revoked" so the UI doesn't
   * show dead wallets unless asked.
   */
  status: remoteWalletStatus.optional(),
  /** Filter by driver type — useful for the "NWC only" picker for now. */
  type: remoteWalletType.optional()
})

export const remoteWalletForwardDestinationSchema = z.object({
  address: z.string().trim().min(3).max(320),
  allocationBps: z.number().int().min(1).max(10_000)
})

export const remoteWalletReceiveActionConfigSchema = z.object({
  feeBps: z.number().int().min(0).max(1_000).optional(),
  baseFeeSats: z.number().int().nonnegative().safe().optional(),
  enabled: z.boolean().optional(),
  destinations: z.array(remoteWalletForwardDestinationSchema).min(1).max(20)
})

export const remoteWalletReceiveActionToggleSchema = z.object({
  enabled: z.boolean()
})

export const remoteWalletForwardReceiptStatusSchema = z.enum([
  'RECEIVED',
  'FORWARDING',
  'PARTIAL',
  'BLOCKED',
  'COMPLETED',
  'RETAINED'
])

export const remoteWalletForwardReceiptListQuerySchema = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  status: remoteWalletForwardReceiptStatusSchema.optional()
})

export const remoteWalletForwardActivityListQuerySchema = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30)
})

export const remoteWalletForwardReceiptParamsSchema = z.object({
  id: z.string().min(1),
  receiptId: z.string().min(1)
})

export const remoteWalletForwardRetrySchema = z.object({
  legIds: z.array(z.string().min(1)).max(20).optional()
})

// ── Remote wallet notifications ────────────────────────────────────────────

export const remoteWalletNotificationActionSchema = z.enum([
  'RECEIVED',
  'FORWARDED'
])

const remoteWalletNotificationNameSchema = z.string().trim().min(1).max(80)
const remoteWalletNotificationRelaySchema = z
  .string()
  .trim()
  .max(512)
  .refine(value => {
    try {
      const url = new URL(value)
      return (
        (url.protocol === 'wss:' || url.protocol === 'ws:') &&
        url.hostname.length > 0
      )
    } catch {
      return false
    }
    // nosemgrep: detect-insecure-websocket -- ws:// relays are deliberately accepted (local/Umbrel relays), this only checks the scheme
  }, 'Relay must use ws:// or wss://')

export const createRemoteWalletNotificationSchema = z.discriminatedUnion(
  'channel',
  [
    z.object({
      name: remoteWalletNotificationNameSchema,
      channel: z.literal('WEBHOOK'),
      action: remoteWalletNotificationActionSchema,
      webhookUrl: z
        .string()
        .trim()
        .url()
        .max(2048)
        .refine(value => {
          try {
            return new URL(value).protocol === 'https:'
          } catch {
            return false
          }
        }, 'Webhook URL must use HTTPS')
    }),
    z.object({
      name: remoteWalletNotificationNameSchema,
      channel: z.literal('NOSTR'),
      action: remoteWalletNotificationActionSchema,
      kind: z.number().int().min(0).max(2_147_483_647),
      pTag: z.string().trim().min(1).max(128),
      relays: z.array(remoteWalletNotificationRelaySchema).min(1).max(12),
      content: z.string().max(16_384).default('{{payload}}'),
      nip44: z.boolean().default(false)
    })
  ]
)

export const remoteWalletNotificationToggleSchema = z.object({
  enabled: z.boolean()
})

export const remoteWalletNotificationListQuerySchema = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30)
})

export const remoteWalletNotificationParamsSchema = z.object({
  id: z.string().min(1),
  notificationId: z.string().min(1)
})

export const remoteWalletNotificationDeliveryParamsSchema = z.object({
  id: z.string().min(1),
  deliveryId: z.string().min(1)
})

// ── JWT ─────────────────────────────────────────────────────────────────────

/**
 * Session JWTs are stateless and unrevocable, so their lifetime is capped:
 * a leaked (or over-generous) token must not stay usable for weeks. Device
 * tokens have their own schema (`deviceTokenExpiresIn`) with operator-chosen
 * lifetimes.
 */
export const MAX_SESSION_JWT_SECONDS = 24 * 60 * 60 // 24h

/** Parses an `ms`-style duration (`30m`, `8h`, `1d`) or bare seconds into seconds. */
function sessionDurationToSeconds(value: string): number | null {
  // `d` is accepted even though `2d` exceeds the cap — `1d` is a legal way to
  // spell the maximum, and rejecting the unit outright makes a valid request
  // look malformed. `w` is omitted: every `w` value is over the cap.
  const match = /^(\d+)\s*(s|m|h|d)?$/i.exec(value.trim())
  if (!match) return null
  const amount = Number(match[1])
  const unit = (match[2] ?? 's').toLowerCase()
  const factor =
    unit === 'd' ? 86400 : unit === 'h' ? 3600 : unit === 'm' ? 60 : 1
  return amount * factor
}

export const jwtRequestSchema = z.object({
  expiresIn: z
    .string()
    .trim()
    .refine(value => {
      const seconds = sessionDurationToSeconds(value)
      return (
        seconds !== null && seconds >= 1 && seconds <= MAX_SESSION_JWT_SECONDS
      )
    }, 'Use a duration like 30m or 8h (1 second to 24 hours)')
    .optional()
    .default('1h')
})

// ── Device Tokens (QR-based JWT login, B.0) ──────────────────────────────────

/**
 * `expiresIn` accepts a `ms`-style duration (`30m`, `8h`, `7d`, `2w`) or a bare
 * number of seconds. The route enforces a 1-minute floor and a 30-day maximum.
 * A device token can be revoked by its `jti`, but prefer short lifetimes
 * anyway. Bounds are checked in the route, not here (this package has no
 * access to those constants).
 */
const deviceTokenExpiresIn = z
  .string()
  .trim()
  .regex(
    /^\d+\s*(s|m|h|d|w)?$/i,
    'Use a duration like 8h or 7d, or a number of seconds'
  )

/**
 * Body for `POST /api/auth/qr-jwt/generate`.
 *
 * The admin picks a target `userId`, ticks a `permissions` subset, and chooses
 * an `expiresIn`. Permission strings are validated against the real `Permission`
 * enum in the route handler (which also enforces they're a subset of the admin's
 * own RBAC) — keeping the enum's source of truth in the web app rather than
 * duplicating it into this shared package.
 */
export const qrJwtGenerateSchema = z.object({
  userId: z.string().min(1, 'User ID is required'),
  permissions: z
    .array(z.string().min(1))
    .min(1, 'Select at least one permission')
    .max(64, 'Too many permissions'),
  expiresIn: deviceTokenExpiresIn.default('8h')
})

/**
 * Body for `POST /api/auth/qr-jwt/revoke` — the `jti` the mint returned.
 * Lowercased: minted ids are lowercase and a revocation is matched as text.
 */
export const qrJwtRevokeSchema = z.object({
  jti: z.string().trim().uuid('Token id must be a UUID').toLowerCase()
})

// ── Backup & Restore ─────────────────────────────────────────────────────────
//
// Contract shared by the export/analyze/import routes and the admin wizard.
// The per-table NDJSON row schemas that validate archive contents live in the
// web app (`apps/web/lib/backup/row-schemas.ts`) since they mirror the Prisma
// model shapes — they're an engine implementation detail, not an API contract.

/**
 * Bump on a backward-incompatible change to the archive layout. Import refuses
 * an archive whose `schemaVersion` is greater than this value.
 */
export const BACKUP_SCHEMA_VERSION = 1

/** Every table that can appear in a backup archive. */
export const backupTableName = z.enum([
  'users',
  'cardDesigns',
  'ntag424s',
  'remoteWallets',
  'lightningAddresses',
  'cards',
  'cardActivationTokens',
  'invoices',
  'activityLogs',
  'settings',
  'proxyServiceConfig',
  'nostrProfileCache',
  'nostrProfileImageCache',
  'pluginRecords'
])
export type BackupTableName = z.infer<typeof backupTableName>

/**
 * User-facing categories toggled in the export wizard. Each maps to one or more
 * tables (see `apps/web/lib/backup/tables.ts`). `core` bundles the essential
 * operational state; the rest are opt-in.
 */
export const backupCategoryEnum = z.enum([
  'core', // users, cardDesigns, ntag424s, remoteWallets, lightningAddresses, cards, cardActivationTokens
  'settings', // settings, proxyServiceConfig
  'plugins',
  'activityLogs',
  'invoices',
  'nostrCache' // nostrProfileCache, nostrProfileImageCache
])
export type BackupCategory = z.infer<typeof backupCategoryEnum>

/** Bounds on how much of the large, append-only tables an export gathers. */
export const backupExportOptionsSchema = z
  .object({
    activityLogLimit: z
      .number()
      .int()
      .positive()
      .max(1_000_000)
      .default(100_000),
    activityLogSince: z.string().datetime().optional()
  })
  .default({ activityLogLimit: 100_000 })

export const backupExportRequestSchema = z.object({
  categories: z
    .array(backupCategoryEnum)
    .min(1, 'Select at least one category'),
  /** When present, the archive is wrapped in an AES-256-GCM envelope. */
  password: z.string().min(1).optional(),
  options: backupExportOptionsSchema
})
export type BackupExportRequest = z.infer<typeof backupExportRequestSchema>

/** Per-table entry in `manifest.tables`. */
export const backupTableMetaSchema = z.object({
  count: z.number().int().nonnegative(),
  sha256: z.string(),
  /** True when an export cap (e.g. `activityLogLimit`) truncated the table. */
  truncated: z.boolean().optional()
})

export const backupManifestSchema = z.object({
  schemaVersion: z.number().int().positive(),
  appVersion: z.string(),
  /** Latest applied Prisma migration id — informational, mismatch is a warning. */
  prismaMigration: z.string().nullable(),
  exportedAt: z.string(),
  encrypted: z.boolean().default(false),
  categories: z.array(backupCategoryEnum),
  // Unknown table names (e.g. the retired `albySubAccounts`) are dropped so
  // archives from earlier schema versions still restore.
  tables: z.record(z.string(), backupTableMetaSchema).transform(tables => {
    const known = new Set<string>(backupTableName.options)
    const next: Partial<
      Record<BackupTableName, z.infer<typeof backupTableMetaSchema>>
    > = {}
    for (const name in tables) {
      if (known.has(name)) {
        next[name as BackupTableName] = tables[name]
      }
    }
    return next
  })
})
export type BackupManifest = z.infer<typeof backupManifestSchema>

/**
 * How a single incoming row clashes with the live DB:
 * - `pk`                — same primary key, different field values
 * - `secondary-unique`  — a secondary UNIQUE (pubkey/username/cid/paymentHash/…) owned by a different row
 * - `partial-unique`    — both backup and DB assert a user's primary address / default wallet, on different rows
 * - `invalid-row`       — the row failed its schema and cannot be imported
 * - `fk-target-missing` — a required FK target is neither in the backup nor the DB
 */
export const backupConflictKind = z.enum([
  'pk',
  'secondary-unique',
  'partial-unique',
  'invalid-row',
  'fk-target-missing'
])
export type BackupConflictKind = z.infer<typeof backupConflictKind>

export const backupResolutionStrategy = z.enum(['skip', 'overwrite', 'rename'])
export type BackupResolutionStrategy = z.infer<typeof backupResolutionStrategy>

export const backupConflictSchema = z.object({
  /** Stable id `${table}:${rowKey}` — the key the wizard maps resolutions by. */
  id: z.string(),
  table: backupTableName,
  kind: backupConflictKind,
  /** Primary key (or composite key string) of the incoming row. */
  rowKey: z.string(),
  /** The colliding field, when applicable (e.g. `username`, `pubkey`). */
  field: z.string().optional(),
  incomingValue: z.unknown().optional(),
  existingValue: z.unknown().optional(),
  existingId: z.string().optional(),
  existingOwnerId: z.string().optional(),
  /** Plain-language summary shown in the wizard. */
  message: z.string(),
  suggestedStrategy: backupResolutionStrategy,
  allowedStrategies: z.array(backupResolutionStrategy).min(1),
  /**
   * True when a `skip`-resolved `partial-unique` conflict still inserts the
   * backup row (demoted) instead of ignoring it. Flag-based partial-uniques
   * (isPrimary / isDefault) import on skip; predicate-based ones genuinely
   * skip. Declared on the table descriptor and set only for `partial-unique`
   * conflicts, so the restore-wizard tally can mirror `runMerge`.
   */
  importsEvenOnSkip: z.boolean().optional()
})
export type BackupConflict = z.infer<typeof backupConflictSchema>

export const backupTableCountsSchema = z.object({
  total: z.number().int(),
  new: z.number().int(),
  identical: z.number().int(),
  conflicting: z.number().int(),
  invalid: z.number().int()
})

export const backupTableAnalysisSchema = z.object({
  counts: backupTableCountsSchema,
  conflicts: z.array(backupConflictSchema)
})

export const backupAnalyzeResponseSchema = z.object({
  manifest: backupManifestSchema,
  tables: z.partialRecord(backupTableName, backupTableAnalysisSchema),
  warnings: z.array(z.string()),
  analyzedAt: z.string()
})
export type BackupAnalyzeResponse = z.infer<typeof backupAnalyzeResponseSchema>

/** Restore mode chosen at the start of the restore wizard. */
export const backupImportMode = z.enum(['merge', 'replace'])
export type BackupImportMode = z.infer<typeof backupImportMode>

export const backupImportRequestSchema = z.object({
  mode: backupImportMode.default('merge'),
  /** Applied to any conflict lacking a per-conflict override (merge mode). */
  defaultStrategy: z.enum(['skip', 'overwrite']).default('skip'),
  perConflict: z
    .array(
      z.object({
        id: z.string(),
        strategy: backupResolutionStrategy
      })
    )
    .default([]),
  /** On a primary-address / default-wallet clash, whether the backup wins. */
  preferBackupPrimary: z.boolean().default(false),
  /** All-or-nothing (one transaction) vs best-effort per table. */
  atomic: z.boolean().default(true)
})
export type BackupImportRequest = z.infer<typeof backupImportRequestSchema>

export const backupImportTableResultSchema = z.object({
  imported: z.number().int(),
  skipped: z.number().int(),
  overwritten: z.number().int(),
  renamed: z.number().int(),
  deleted: z.number().int(),
  failed: z.number().int(),
  notes: z.array(z.object({ id: z.string(), reason: z.string() }))
})

export const backupImportResultSchema = z.object({
  mode: backupImportMode,
  tables: z.partialRecord(backupTableName, backupImportTableResultSchema),
  hadErrors: z.boolean(),
  errors: z.array(
    z.object({
      table: backupTableName.optional(),
      id: z.string().optional(),
      message: z.string()
    })
  ),
  importedAt: z.string()
})
export type BackupImportResult = z.infer<typeof backupImportResultSchema>

// ─────────────────────────────────────────────────────────────────────────────
// Passkeys (WebAuthn)
// ─────────────────────────────────────────────────────────────────────────────
// Structural validation only — deep cryptographic validation of the WebAuthn
// payloads belongs to @simplewebauthn/server on the route side.

// `hexPubkeySchema` is defined in the Common block at the top of this file —
// address provisioning needs it well before this section.

/** A signed Nostr event, as proof of key control (NIP-42 kind 22242). */
export const signedNostrEventSchema = z
  .object({
    id: z.string(),
    pubkey: hexPubkeySchema,
    created_at: z.number(),
    kind: z.number(),
    tags: z.array(z.array(z.string())),
    content: z.string(),
    sig: z.string()
  })
  .passthrough()

export const passkeyLabelSchema = z.string().trim().min(1).max(64)

/** Minimal structural shape of a browser RegistrationResponseJSON. */
export const webauthnRegistrationResponseSchema = z
  .object({
    id: z.string().min(1),
    rawId: z.string().min(1),
    type: z.literal('public-key'),
    response: z
      .object({
        clientDataJSON: z.string().min(1),
        attestationObject: z.string().min(1),
        transports: z.array(z.string()).optional()
      })
      .passthrough(),
    clientExtensionResults: z.record(z.string(), z.unknown()).default({}),
    authenticatorAttachment: z.string().optional()
  })
  .passthrough()

export const passkeyRegistrationOptionsRequestSchema = z.object({
  label: passkeyLabelSchema.optional()
})

export const passkeyRegistrationVerifyRequestSchema = z.object({
  challenge: z.string().min(16).max(128),
  credential: webauthnRegistrationResponseSchema,
  /** The PRF-derived Nostr pubkey this credential IS (client-derived). */
  pubkey: hexPubkeySchema,
  /**
   * NIP-42 (kind 22242) event signed by the derived key, carrying the
   * WebAuthn challenge in a `challenge` tag — proves the client actually
   * controls the pubkey it claims for this credential.
   */
  proof: signedNostrEventSchema,
  label: passkeyLabelSchema.optional()
})
export type PasskeyRegistrationVerifyRequest = z.infer<
  typeof passkeyRegistrationVerifyRequestSchema
>

export const updatePasskeyCredentialSchema = z.object({
  label: passkeyLabelSchema
})

export const passkeyCredentialSummarySchema = z.object({
  id: z.string(),
  label: z.string().nullable(),
  deviceType: z.string(),
  backedUp: z.boolean(),
  aaguid: z.string().nullable(),
  rpId: z.string(),
  /** The Nostr identity this passkey derives (PRF); null for pre-PRF rows. */
  pubkey: z.string().nullable(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable()
})
export type PasskeyCredentialSummary = z.infer<
  typeof passkeyCredentialSummarySchema
>

export const passkeyCredentialListResponseSchema = z.object({
  credentials: z.array(passkeyCredentialSummarySchema),
  /** True when the server custodies this account's Nostr key (passkey-native). */
  hasManagedKey: z.boolean(),
  /**
   * True once the custodied key has been exported at least once. Lets the
   * client permit deleting the final passkey (the server unblocks it too).
   * Always false when `hasManagedKey` is false.
   */
  managedKeyExported: z.boolean()
})
export type PasskeyCredentialListResponse = z.infer<
  typeof passkeyCredentialListResponseSchema
>

// ─────────────────────────────────────────────────────────────────────────────
// Email (providers + magic-link login)
// ─────────────────────────────────────────────────────────────────────────────

export const emailProviderTypeSchema = z.enum(['smtp', 'ses', 'resend'])
export type EmailProviderTypeValue = z.infer<typeof emailProviderTypeSchema>

/** Normalized (trimmed, lowercased) email address, RFC 5321 length cap. */
export const emailAddressSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .email()

export const emailLocaleSchema = z.enum(['en', 'es'])

export const emailTestRequestSchema = z.object({
  provider: emailProviderTypeSchema,
  to: emailAddressSchema
})
export type EmailTestRequest = z.infer<typeof emailTestRequestSchema>

export const emailTestResponseSchema = z.object({
  ok: z.boolean(),
  error: z.string().optional()
})
export type EmailTestResponse = z.infer<typeof emailTestResponseSchema>

/** Where sign-in started; the magic link lands back there. Default: admin. */
export const emailLoginContextSchema = z.enum(['admin', 'wallet'])
export type EmailLoginContext = z.infer<typeof emailLoginContextSchema>

export const emailLoginRequestSchema = z.object({
  email: emailAddressSchema,
  locale: emailLocaleSchema.optional(),
  context: emailLoginContextSchema.optional(),
  /** Lightning address username picked before signing in; the link resumes its claim. */
  claimUsername: walletAddressUsernameParam.shape.username.optional()
})
export type EmailLoginRequest = z.infer<typeof emailLoginRequestSchema>

export const emailLoginRequestResponseSchema = z.object({
  ok: z.literal(true)
})

/** Magic-link token: 32 random bytes, base64url. */
export const emailLoginTokenSchema = z.object({
  token: z
    .string()
    .min(40)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/)
})
export type EmailLoginTokenRequest = z.infer<typeof emailLoginTokenSchema>

export const emailLoginPreviewResponseSchema = z.object({
  isNew: z.boolean(),
  /** Masked address, e.g. `a•••@example.com`. */
  email: z.string(),
  pubkey: hexPubkeySchema.nullable(),
  displayName: z.string().nullable(),
  picture: z.string().nullable()
})
export type EmailLoginPreviewResponse = z.infer<
  typeof emailLoginPreviewResponseSchema
>

export const emailLoginVerifyResponseSchema = z.object({
  /** The custodied secret key, hex — returned once so the client can sign NIP-98. */
  secretHex: z.string().regex(/^[0-9a-f]{64}$/),
  pubkey: hexPubkeySchema,
  isNew: z.boolean()
})
export type EmailLoginVerifyResponse = z.infer<
  typeof emailLoginVerifyResponseSchema
>

// ─────────────────────────────────────────────────────────────────────────────
// Account (multi-pubkey identities, linking & merge)
// ─────────────────────────────────────────────────────────────────────────────

export const nostrIdentitySummarySchema = z.object({
  pubkey: hexPubkeySchema,
  isPrimary: z.boolean(),
  label: z.string().nullable(),
  createdAt: z.string(),
  /**
   * True when the server custodies this identity's secret key (a passkey-
   * native "hosted" key), so it can be exported via a passkey assertion.
   * Optional: only the account summary populates it; link/rename responses
   * omit it (the Account screen re-reads the summary after mutations).
   */
  custodied: z.boolean().optional()
})
export type NostrIdentitySummary = z.infer<typeof nostrIdentitySummarySchema>

export const accountEmailSummarySchema = z.object({
  email: z.string(),
  createdAt: z.string()
})
export type AccountEmailSummary = z.infer<typeof accountEmailSummarySchema>

export const accountSummaryResponseSchema = z.object({
  userId: z.string(),
  /** The account's public identity — mirrors the isPrimary NostrIdentity. */
  primaryPubkey: hexPubkeySchema,
  identities: z.array(nostrIdentitySummarySchema),
  credentials: z.array(passkeyCredentialSummarySchema),
  /** Verified emails that sign in to this account. */
  emails: z.array(accountEmailSummarySchema),
  hasManagedKey: z.boolean(),
  managedKeyExported: z.boolean()
})
export type AccountSummaryResponse = z.infer<
  typeof accountSummaryResponseSchema
>

/**
 * Optional body of `DELETE /api/account`. Clients may send the literal
 * `"DELETE"` as an explicit confirmation; anything else is a 400.
 */
export const accountDeleteRequestSchema = z.object({
  confirm: z.literal('DELETE').optional()
})
export type AccountDeleteRequest = z.infer<typeof accountDeleteRequestSchema>

export const accountDeleteResponseSchema = z.object({
  deleted: z.literal(true)
})
export type AccountDeleteResponse = z.infer<typeof accountDeleteResponseSchema>

export const accountLinkBeginRequestSchema = z.object({
  method: z.literal('nostr')
})
export const accountLinkBeginResponseSchema = z.object({
  /**
   * Nostr: signed challenge token whose embedded nonce the other key must
   * sign (NIP-42-style kind-22242 event with a `challenge` tag).
   * Passkey: absent — the client uses POST /api/auth/passkey/authentication/options.
   */
  challenge: z.string().optional(),
  /** The nonce to embed in the proof event (nostr method only). */
  nonce: z.string().optional(),
  expiresIn: z.number()
})
export type AccountLinkBeginResponse = z.infer<
  typeof accountLinkBeginResponseSchema
>

/**
 * Link/merge proof is Nostr-only: proving control of another account's
 * passkey happens CLIENT-SIDE (PRF → derived key → this same signed-event
 * proof), so there is no server-side passkey-assertion arm.
 */
export const accountLinkVerifyRequestSchema = z.object({
  method: z.literal('nostr'),
  challenge: z.string().min(16),
  event: signedNostrEventSchema,
  label: z.string().trim().min(1).max(64).optional()
})
export type AccountLinkVerifyRequest = z.infer<
  typeof accountLinkVerifyRequestSchema
>

export const accountMergeCollisionSchema = z.object({
  kind: z.enum([
    'managed-key-unexported',
    'managed-key-dropped',
    'managed-key-moved',
    'wallet-name-renamed',
    'primary-address-kept',
    'default-wallet-kept'
  ]),
  detail: z.string()
})

export const accountResourceSummarySchema = z.object({
  userId: z.string(),
  primaryPubkey: hexPubkeySchema,
  identities: z.array(
    z.object({
      pubkey: hexPubkeySchema,
      isPrimary: z.boolean(),
      label: z.string().nullable()
    })
  ),
  passkeys: z.number(),
  emails: z.array(z.string()),
  lightningAddresses: z.array(z.string()),
  /** Username of the primary lightning address, when one exists. */
  primaryAddress: z.string().nullable(),
  remoteWallets: z.number(),
  /** Full wallet list so the merge wizard can offer a default-wallet choice. */
  wallets: z.array(
    z.object({ id: z.string(), name: z.string(), isDefault: z.boolean() })
  ),
  cards: z.number(),
  cardDesigns: z.number(),
  invoices: z.number(),
  /** Stored NIP-65 relay list (empty = operator defaults). */
  relays: z.array(z.string()),
  /** Cached kind-0 profile of the primary pubkey, for per-field choices. */
  profile: z
    .object({
      name: z.string().optional(),
      displayName: z.string().optional(),
      picture: z.string().optional()
    })
    .nullable(),
  hasManagedKey: z.boolean(),
  managedKeyExported: z.boolean()
})

/**
 * Result of the link/verify proof. Either the pubkey was unowned and is now
 * linked, or it belongs to another account and a merge ticket is returned
 * for the preview/commit flow.
 */
export const accountLinkVerifyResponseSchema = z.object({
  linked: z.boolean(),
  identity: nostrIdentitySummarySchema.optional(),
  mergeTicket: z.string().optional(),
  otherAccount: accountResourceSummarySchema.optional()
})
export type AccountLinkVerifyResponse = z.infer<
  typeof accountLinkVerifyResponseSchema
>

/** `POST /api/account/emails`: email a confirmation link to add `email`. */
export const accountEmailLinkRequestSchema = z.object({
  email: emailAddressSchema,
  locale: emailLocaleSchema.optional()
})
export type AccountEmailLinkRequest = z.infer<
  typeof accountEmailLinkRequestSchema
>

/**
 * `POST /api/account/emails/verify` result: the email was unclaimed and is
 * now linked, or it signs in to another account and a merge ticket (bound
 * to the requesting account) is returned for the merge wizard.
 */
export const accountEmailLinkVerifyResponseSchema = z.object({
  linked: z.boolean(),
  email: z.string(),
  mergeTicket: z.string().optional()
})
export type AccountEmailLinkVerifyResponse = z.infer<
  typeof accountEmailLinkVerifyResponseSchema
>

export const accountMergePreviewRequestSchema = z.object({
  mergeTicket: z.string().min(16)
})
export const accountMergePreviewResponseSchema = z.object({
  survivor: accountResourceSummarySchema,
  absorbed: accountResourceSummarySchema,
  collisions: z.array(accountMergeCollisionSchema),
  blocked: z.boolean()
})
export type AccountMergePreviewResponse = z.infer<
  typeof accountMergePreviewResponseSchema
>

export const accountMergeRequestSchema = z.object({
  mergeTicket: z.string().min(16),
  mainPubkey: hexPubkeySchema,
  /**
   * Answers to merge conflicts from the wizard's resolve step. Omitted
   * fields fall back to survivor-wins defaults. Relay lists are always
   * unioned; profile choices are applied client-side (kind-0 publish).
   */
  resolutions: z
    .object({
      primaryAddressUsername: z.string().optional(),
      defaultWalletId: z.string().optional()
    })
    .optional(),
  /**
   * Explicit "Lose the key": merge even though the other account custodies a
   * never-exported key. That key is permanently deleted.
   */
  discardUnexportedKey: z.boolean().optional()
})
export const accountMergeResponseSchema = z.object({
  survivorId: z.string(),
  mainPubkey: hexPubkeySchema,
  movedIdentities: z.number(),
  movedPasskeys: z.number(),
  movedAddresses: z.number(),
  movedWallets: z.number(),
  /** Size of the merged (unioned) relay list on the surviving account. */
  mergedRelays: z.number()
})
export type AccountMergeResponse = z.infer<typeof accountMergeResponseSchema>

export const updateIdentityRequestSchema = z
  .object({
    isPrimary: z.literal(true).optional(),
    label: z.string().trim().min(1).max(64).nullable().optional()
  })
  .refine(d => d.isPrimary !== undefined || d.label !== undefined, {
    message: 'Provide isPrimary or label'
  })
export type UpdateIdentityRequest = z.infer<typeof updateIdentityRequestSchema>

// ── Vouchers (lacrypta/coupons protocol) ─────────────────────────────────────
//
// A voucher is a coupon minted by an external coupon-manager service (CMS) and
// deposited against a member's npub. See docs/services/VOUCHERS.md for the
// protocol mapping and the ecash migration note.

/**
 * The coupons protocol pins the coupon code to exactly 22 characters — the
 * base64url encoding of 16 random bytes — in its OpenAPI document
 * (`minLength: 22, maxLength: 22`). Rejecting anything else early keeps a
 * malformed code from reaching a third-party service as a query parameter.
 */
export const VOUCHER_NONCE_LENGTH = 22

/** Upper bound for a service endpoint URL. Same budget as a media URL. */
export const VOUCHER_URL_MAX_LENGTH = MEDIA_URL_MAX_LENGTH

export const voucherStatusSchema = z.enum([
  'MINTED',
  /** A send is in flight. Set before the request, settled by its outcome. */
  'TRANSFER_PENDING',
  /** Swapped away to somebody else. Terminal — the nonce here is dead. */
  'TRANSFERRED',
  'CLAIMED',
  'EXPIRED',
  'VOIDED'
])
export type VoucherStatus = z.infer<typeof voucherStatusSchema>

export const voucherDepositPolicySchema = z.enum(['ANYONE', 'ALLOWLIST'])
export type VoucherDepositPolicy = z.infer<typeof voucherDepositPolicySchema>

/**
 * A pubkey as a *caller* may write it: 64-char hex or `npub1…`. Normalized to
 * hex in the route via `normalizeNostrPubkey`, which is also what rejects
 * other NIP-19 types (nsec, note, nprofile). Kept loose here so the caller
 * gets "Invalid Nostr public key" rather than a regex dump.
 */
export const nostrPubkeyInputSchema = z.string().trim().min(1).max(128)

/**
 * An allowlist entry as typed by the owner: hex, `npub1…`, or a NIP-05
 * identifier (`name@domain`). Resolved to hex on save.
 */
export const voucherSenderInputSchema = z.string().trim().min(1).max(128)

/**
 * Service endpoint URL. The scheme is *not* constrained here: production
 * requires https, but the coupons spec explicitly allows localhost in dev, and
 * that's an environment-dependent rule the route enforces rather than a shape
 * rule Zod can express once for both.
 */
const voucherServiceUrlSchema = z
  .string()
  .trim()
  .url('Must be a valid URL')
  .max(VOUCHER_URL_MAX_LENGTH, 'URL too long')

/** Body of `POST /api/vouchers` — the public (NIP-98 authed) deposit. */
export const depositVoucherSchema = z.object({
  /** Recipient account, as npub or hex. */
  npub: nostrPubkeyInputSchema,
  /** The coupon code. Also present inside `voucherEvent` when one is sent. */
  nonce: z
    .string()
    .trim()
    .length(
      VOUCHER_NONCE_LENGTH,
      `Nonce must be ${VOUCHER_NONCE_LENGTH} characters`
    ),
  /** Coupon definition id on the issuing service. */
  couponId: z.string().uuid('Coupon id must be a UUID').optional(),
  /** Upstream caps the definition name at 80 characters. */
  name: z.string().trim().min(1, 'Name is required').max(80, 'Name too long'),
  /** Upstream caps the definition description at 500 characters. */
  description: z.string().trim().max(500, 'Description too long').optional(),
  image: imageUrlSchema.optional(),
  /** Where to read more — the merchant's offer or product page. */
  url: externalUrlSchema.optional(),
  merchantPubkey: nostrPubkeyInputSchema,
  /**
   * The signing CMS. Optional: when omitted, the NIP-98 signer *is* the
   * service. When a `voucherEvent` is supplied, its `pubkey` must match.
   */
  servicePubkey: nostrPubkeyInputSchema.optional(),
  claimUrl: voucherServiceUrlSchema,
  mintUrl: voucherServiceUrlSchema.optional(),
  /**
   * The service's refresh endpoint. Without it the coupon is stored fine but
   * can never be transferred — the wallet hides Send rather than offering an
   * action that would fail at the last step.
   */
  refreshUrl: voucherServiceUrlSchema.optional(),
  /**
   * The protocol `Benefit` plus any extra conditions. Deliberately opaque —
   * the benefit union grows upstream and this instance only renders it.
   */
  metadata: z.record(z.string(), z.unknown()).optional(),
  /** Expiry as unix seconds, matching the protocol's `expiration` tag. */
  expiresAt: z.number().int().positive().optional(),
  /**
   * The CMS-signed kind-20402 voucher event. Optional, but when present it is
   * verified and its values win over the plain fields above — a signature
   * beats an assertion.
   */
  voucherEvent: z.record(z.string(), z.unknown()).optional()
})
export type DepositVoucherRequest = z.infer<typeof depositVoucherSchema>

/** `listPageQuerySchema` for the lists that page but do not search. */
export const pageQuerySchema = listPageQuerySchema.omit({ q: true })

export const voucherListQuerySchema = pageQuerySchema.extend({
  status: voucherStatusSchema.optional()
})

export const voucherIdParam = z.object({
  id: z.string().min(1, 'Voucher ID is required')
})

/** Body of `PUT /api/wallet/vouchers/settings`. */
export const updateVoucherSettingsSchema = z.object({
  policy: voucherDepositPolicySchema,
  /**
   * Whether this address advertises `allowVouchers` and takes LNURL voucher
   * transfers. Separate from `policy` because it gates an *anonymous* write:
   * an LNURL transfer has no signer to match against the allowlist.
   */
  allowVouchers: z.boolean(),
  /**
   * Senders accepted while the policy is ALLOWLIST. Capped at 50 because each
   * unresolved NIP-05 entry costs one outbound request on save.
   */
  allowlist: z.array(voucherSenderInputSchema).max(50, 'Too many senders')
})
export type UpdateVoucherSettingsRequest = z.infer<
  typeof updateVoucherSettingsSchema
>

/**
 * The status vocabulary a coupon-manager service reports from
 * `GET {claimUrl}?nonce=`. Lowercase on the wire, uppercase in our enum.
 */
export const couponServiceStatusSchema = z.enum([
  'minted',
  'claimed',
  'expired',
  'voided',
  /**
   * The nonce was swapped for a replacement — the coupon moved, it was not
   * revoked. Distinct from `voided` on purpose: `voided` means the merchant
   * killed the value, `refreshed` means the value still exists in somebody
   * else's hands, and that is the only signal a stranded sender gets.
   */
  'refreshed'
])

/**
 * The subset of a service's claim-preview response we actually consume.
 *
 * `.passthrough()` because the full payload carries the benefit and merchant
 * fields too, and an upstream addition must not fail the status refresh.
 *
 * `status` is deliberately NOT the strict enum. A service is free to grow its
 * vocabulary, and a strict parse would turn every unknown value into a thrown
 * `ServiceUnavailableError` — breaking status refresh entirely against a
 * *newer* service, which is exactly the wallet that most needs to hear from
 * it. Unknown values parse to `undefined`, and the caller leaves the stored
 * status alone. Fail open on vocabulary, never on signatures.
 */
export const couponClaimPreviewSchema = z
  .object({
    status: z.preprocess(
      value =>
        couponServiceStatusSchema.safeParse(value).success ? value : undefined,
      couponServiceStatusSchema.optional()
    ),
    claimedAt: z.union([z.string(), z.number()]).nullish(),
    expiresAt: z.union([z.string(), z.number()]).nullish()
  })
  .passthrough()

// ── Voucher transfer over LUD-16 ─────────────────────────────────────────────

/**
 * Actions accepted by `POST {lud16 callback}`.
 *
 * `pay` is deliberately absent: LNURL-pay is the GET, and the method is the
 * primary discriminator. This enum is only for the POST surface.
 */
export const lud16CallbackActionSchema = z.enum(['voucher'])

/**
 * Body of a voucher transfer.
 *
 * Note what is NOT here: no `claimUrl`, no `refreshUrl`, no sender identity.
 * Service endpoints are resolved from what the receiver already stores for the
 * signing pubkey — taking a URL from an unauthenticated body would let a
 * sender point us at a service that swears their forgery is real. And LUD-16
 * carries no sender authentication, so a self-declared pubkey would be worse
 * than nothing: it reads as provenance while being trivially forged.
 */
export const voucherTransferSchema = z.object({
  action: z.literal('voucher'),
  nonce: z
    .string()
    .trim()
    .length(
      VOUCHER_NONCE_LENGTH,
      `Nonce must be ${VOUCHER_NONCE_LENGTH} characters`
    ),
  /** The CMS-signed kind-20402. Required here — an unsigned transfer is unverifiable. */
  voucher: z.record(z.string(), z.unknown()),
  comment: z.string().trim().max(LUD12_MAX_COMMENT_LENGTH).optional()
})
export type VoucherTransferRequest = z.infer<typeof voucherTransferSchema>

/** Answer to a transfer. `ERROR` mirrors the LNURL error shape. */
export const voucherTransferResponseSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ACCEPTED') }),
  z.object({ status: z.literal('ERROR'), reason: z.string() })
])

/** Body of `POST /api/wallet/vouchers/[id]/send`. */
export const sendVoucherSchema = z.object({
  /** Recipient lightning address, e.g. `alice@wallet.example`. */
  address: z.string().trim().min(3).max(320),
  comment: z.string().trim().max(LUD12_MAX_COMMENT_LENGTH).optional()
})

/**
 * The CMS refresh response we consume — mint-shaped. `.passthrough()` for the
 * same reason as the claim preview: an upstream addition must not break us.
 */
export const couponRefreshResponseSchema = z
  .object({
    nonce: z.string().trim().min(1),
    couponId: z.string().nullish(),
    expiresAt: z.union([z.string(), z.number()]).nullish(),
    voucher: z.record(z.string(), z.unknown()).optional(),
    // Mint-shaped, so the replacement describes itself. These are what the
    // recipient renders: taking them from the *sender* would let them choose
    // what the recipient sees, and taking them from some older row of the
    // same service shows the wrong coupon entirely.
    name: z.string().nullish(),
    description: z.string().nullish(),
    image: z.string().nullish(),
    coupon: z.unknown().optional()
  })
  .passthrough()

// ─────────────────────────────────────────────────────────────────────────────
// OAuth 2.1 authorization server (MCP clients)
// ─────────────────────────────────────────────────────────────────────────────
//
// Wire shapes of `/api/oauth/*`. Protocol parameters keep their RFC names
// (snake_case) because MCP clients speak standard OAuth. Rules that need the
// database — registered redirect URIs, grant state — live in
// `apps/web/lib/oauth/`.

/** Mirrors `OAUTH_SCOPES` in `apps/web/lib/oauth/constants.ts`. */
export const oauthScopeSchema = z.enum(['read', 'write', 'spend'])

/** Mirrors `MAX_SPEND_LIMIT_SATS` in `apps/web/lib/oauth/constants.ts`. */
export const OAUTH_MAX_SPEND_LIMIT_SATS = 10_000_000

export const OAUTH_REDIRECT_URI_MAX_LENGTH = 2000

// Never a redirect target, whatever the client claims to be: script and
// document schemes, local files, sockets, browser internals.
const FORBIDDEN_REDIRECT_SCHEMES = new Set([
  'javascript:',
  'data:',
  'vbscript:',
  'file:',
  'blob:',
  'about:',
  'ws:',
  'wss:',
  'ftp:',
  'chrome:',
  'view-source:',
  'intent:'
])

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/** `http:` to this device — a native app's local callback listener (RFC 8252 §7.3). */
export function isLoopbackRedirect(url: URL): boolean {
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)
}

/**
 * Redirect URIs a client may register: `https:` anywhere, `http:` only on
 * loopback, or a native app's private-use scheme (`cursor://…`, RFC 8252
 * §7.1). No fragment, no userinfo, printable ASCII only — the URL parser
 * silently drops tabs and newlines, so a looser string would not mean exactly
 * one URL.
 */
export function isAllowedOAuthRedirectUri(value: string): boolean {
  if (!/^[\x21-\x7e]+$/.test(value) || value.includes('#')) return false
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.username || url.password) return false
  if (url.protocol === 'https:') return true
  if (url.protocol === 'http:') return isLoopbackRedirect(url)
  return !FORBIDDEN_REDIRECT_SCHEMES.has(url.protocol)
}

export const oauthRedirectUriSchema = z
  .string()
  .max(OAUTH_REDIRECT_URI_MAX_LENGTH, 'Redirect URI too long')
  .refine(isAllowedOAuthRedirectUri, {
    message:
      'Redirect URI must be https://, http:// on a loopback host, or a native app scheme, without a fragment'
  })

/**
 * RFC 7591 registration request. Everything but `redirect_uris` is optional
 * and unknown metadata is dropped: every client is registered as a public
 * PKCE client whatever it asks for.
 */
export const oauthClientRegistrationSchema = z.object({
  redirect_uris: z
    .array(oauthRedirectUriSchema)
    .min(1, 'At least one redirect URI is required')
    .max(10, 'At most 10 redirect URIs')
    // Registration is anonymous: bound what one client row can store.
    .refine(uris => uris.join('').length <= 4096, {
      message: 'Redirect URIs may total at most 4096 characters'
    }),
  /** Normalized server-side: control characters stripped, cut to 100. */
  client_name: z.string().max(1000).optional()
})

export const oauthClientRegistrationResponseSchema = z.object({
  client_id: z.string(),
  client_id_issued_at: z.number().int(),
  client_name: z.string(),
  redirect_uris: z.array(z.string()),
  token_endpoint_auth_method: z.literal('none'),
  grant_types: z.array(z.enum(['authorization_code', 'refresh_token'])),
  response_types: z.array(z.literal('code'))
})

/**
 * Authorization request as the consent page receives it. `response_type` is
 * a plain string so an unknown value can be answered with
 * `unsupported_response_type` rather than a generic `invalid_request`.
 */
export const oauthAuthorizeQuerySchema = z.object({
  client_id: z.string().min(1).max(255),
  redirect_uri: z.string().min(1).max(OAUTH_REDIRECT_URI_MAX_LENGTH),
  response_type: z.string().min(1).max(100),
  /** base64url(SHA-256(code_verifier)): always 43 characters (RFC 7636). */
  code_challenge: z
    .string()
    .regex(
      /^[A-Za-z0-9_-]{43}$/,
      'code_challenge must be a base64url SHA-256 digest'
    ),
  code_challenge_method: z.literal(
    'S256',
    'code_challenge_method must be S256'
  ),
  /** Space-separated. Unknown scopes are ignored. */
  scope: z.string().max(1000).optional(),
  state: z.string().max(4096).optional(),
  /** RFC 8707 resource indicator: this instance's MCP URL. */
  resource: z.string().max(OAUTH_REDIRECT_URI_MAX_LENGTH).optional()
})
export type OAuthAuthorizeRequest = z.infer<typeof oauthAuthorizeQuerySchema>

export const oauthAuthorizeContextSchema = z.object({
  client: z.object({ id: z.string(), name: z.string() }),
  redirectUri: z.string(),
  /** Where the browser will land. Shown because the client picks its own name. */
  redirectHost: z.string(),
  /** Scopes to offer: the requested ones we know, else all of them. */
  scopes: z.array(oauthScopeSchema),
  resource: z.string(),
  defaultSpendLimitSats: z.number().int(),
  maxSpendLimitSats: z.number().int()
})
export type OAuthAuthorizeContext = z.infer<typeof oauthAuthorizeContextSchema>

/**
 * Wallets a grant may use: the ids of the caller's own wallets, or null /
 * absent for every wallet, including ones added later.
 */
export const oauthWalletIdsSchema = z
  .array(z.string().min(1).max(128))
  .min(1, 'Select at least one wallet')
  .max(100)
  .nullish()

/** The consent screen's answer: the authorization request plus the decision. */
export const oauthAuthorizeDecisionSchema = oauthAuthorizeQuerySchema.extend({
  approve: z.boolean(),
  /** Required (non-empty) when approving. */
  scopes: z.array(oauthScopeSchema).max(10).optional(),
  /** Rolling-24h budget; required when `scopes` includes `spend`. */
  spendLimitSats: z
    .number()
    .int()
    .min(1)
    .max(OAUTH_MAX_SPEND_LIMIT_SATS)
    .nullish(),
  walletIds: oauthWalletIdsSchema
})

export const oauthAuthorizeDecisionResponseSchema = z.object({
  /** The client's registered redirect URI carrying the OAuth response. */
  redirectTo: z.string()
})

/** RFC 7636 §4.1: 43–128 characters from the unreserved set. */
const pkceVerifierSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9\-._~]{43,128}$/,
    'code_verifier must be 43-128 unreserved characters'
  )

export const oauthTokenRequestSchema = z.discriminatedUnion('grant_type', [
  z.object({
    grant_type: z.literal('authorization_code'),
    code: z.string().min(1).max(512),
    redirect_uri: z.string().min(1).max(OAUTH_REDIRECT_URI_MAX_LENGTH),
    client_id: z.string().min(1).max(255),
    code_verifier: pkceVerifierSchema,
    resource: z.string().max(OAUTH_REDIRECT_URI_MAX_LENGTH).optional()
  }),
  z.object({
    grant_type: z.literal('refresh_token'),
    refresh_token: z.string().min(1).max(512),
    client_id: z.string().min(1).max(255),
    resource: z.string().max(OAUTH_REDIRECT_URI_MAX_LENGTH).optional()
  })
])
export type OAuthTokenRequest = z.infer<typeof oauthTokenRequestSchema>

export const oauthTokenResponseSchema = z.object({
  access_token: z.string(),
  token_type: z.literal('Bearer'),
  expires_in: z.number().int(),
  refresh_token: z.string(),
  /** Granted scopes, space-separated. */
  scope: z.string()
})

/** RFC 7009: an access or a refresh token; the hint is not needed. */
export const oauthRevokeRequestSchema = z.object({
  token: z.string().min(1).max(512)
})

/** RFC 6749 §5.2 error body, used by every OAuth protocol endpoint. */
export const oauthErrorResponseSchema = z.object({
  error: z.string(),
  error_description: z.string().optional()
})

export const oauthGrantSummarySchema = z.object({
  id: z.string(),
  clientName: z.string(),
  scopes: z.array(oauthScopeSchema),
  spendLimitSats: z.number().int().nullable(),
  /** Null: every wallet of the account. Otherwise the selected ones that still exist. */
  wallets: z.array(z.object({ id: z.string(), name: z.string() })).nullable(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable()
})
export type OAuthGrantSummary = z.infer<typeof oauthGrantSummarySchema>

export const oauthGrantListResponseSchema = z.object({
  grants: z.array(oauthGrantSummarySchema)
})

/**
 * `PATCH /api/oauth/grants/{id}` — changes what a connected app may do. Same
 * rules as the consent screen: `spend` needs a budget; `walletIds: null`
 * means every wallet.
 */
export const oauthGrantUpdateSchema = z.object({
  scopes: z.array(oauthScopeSchema).min(1).max(10),
  spendLimitSats: z
    .number()
    .int()
    .min(1)
    .max(OAUTH_MAX_SPEND_LIMIT_SATS)
    .nullish(),
  walletIds: oauthWalletIdsSchema
})
export type OAuthGrantUpdate = z.infer<typeof oauthGrantUpdateSchema>

// ── Integrations ────────────────────────────────────────────────────────────

export const integrationIdSchema = z.enum([
  'bullbitcoin',
  'wapu',
  'alias',
  'vercel_dns',
  'cloudflare_dns',
  'fixedfloat'
])
export type IntegrationId = z.infer<typeof integrationIdSchema>

export const integrationIdParam = z.object({ id: integrationIdSchema })

/**
 * Body of `PUT /api/integrations/[id]`. `config` keys are the integration's
 * Settings keys; a blank secret keeps the stored one.
 */
export const updateIntegrationSchema = z.object({
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.string().max(2048)).optional()
})
export type UpdateIntegrationRequest = z.infer<typeof updateIntegrationSchema>

/** Argentine bank destination: a 22-digit CBU/CVU or a 6–20 char alias. */
export const bankDestinationSchema = z
  .string()
  .trim()
  .regex(
    /^(\d{22}|[a-zA-Z0-9.-]{6,20})$/,
    'Must be a 22-digit CBU/CVU or a 6–20 character alias'
  )

export const swapProviderSchema = z.enum(['bullbitcoin', 'wapu'])
export type SwapProviderId = z.infer<typeof swapProviderSchema>

export const swapQuoteQuerySchema = z.object({
  amountArs: z.coerce.number().positive().max(100_000_000)
})

export const createSwapSchema = z.object({
  provider: swapProviderSchema,
  amountArs: z.number().positive().max(100_000_000),
  destination: bankDestinationSchema,
  holderName: z.string().trim().min(1).max(120).optional()
})
export type CreateSwapRequest = z.infer<typeof createSwapSchema>

/**
 * Body of `POST /api/wallet/swaps/onchain` — an on-chain BTC → ARS order.
 * Bull Bitcoin only (Wapu has no on-chain pay-in).
 */
export const createOnchainSwapSchema = createSwapSchema
  .omit({ provider: true })
  .extend({
    /**
     * Ask Bull Bitcoin to receive through payjoin (BIP77): the order then
     * carries a `bip21` URI with a `pj=` endpoint. Wallets without payjoin
     * support pay it as a plain transaction.
     */
    payjoin: z.boolean().default(false)
  })
export type CreateOnchainSwapRequest = z.infer<typeof createOnchainSwapSchema>

/** Networks Wapu takes a USDT deposit on for a direct ARS payout. */
export const usdtNetworkSchema = z.enum(['ethereum', 'polygon', 'arbitrum'])
export type UsdtNetwork = z.infer<typeof usdtNetworkSchema>

/**
 * Body of `POST /api/wallet/swaps/usdt` — a USDT → ARS order. Wapu only:
 * it returns a deposit address, and wires the pesos as soon as the USDT
 * lands on `network`.
 */
export const createUsdtSwapSchema = createSwapSchema
  .omit({ provider: true })
  .extend({ network: usdtNetworkSchema })
export type CreateUsdtSwapRequest = z.infer<typeof createUsdtSwapSchema>

/**
 * Query of `GET /api/wallet/swaps/usdt/quote`. Wapu prices a USDT order per
 * network (it rejects a USDT quote without one), so the quote takes it too.
 */
export const usdtSwapQuoteQuerySchema = swapQuoteQuerySchema.extend({
  network: usdtNetworkSchema.default('polygon')
})

export const swapIdParam = z.object({
  id: z.string().min(1, 'Swap ID is required')
})

export const aliasQueryParam = z.object({ query: bankDestinationSchema })

/** Body of `POST /api/wallet/swaps/[id]/paid` — proof the invoice was paid. */
export const swapPaidSchema = z.object({
  preimage: z
    .string()
    .regex(/^[0-9a-f]{64}$/i, 'Preimage must be 32 bytes of hex')
})

/**
 * Query of `GET /api/wallet/swaps/{id}/receipt`: `full` (default) includes
 * the Lightning side; `share` is a plain ARS transfer receipt to send on.
 */
export const swapReceiptQuerySchema = z.object({
  variant: z.enum(['full', 'share']).default('full')
})

/** FixedFloat's codes for the coins the wallets hold. */
const fixedFloatCurrencySchema = z.enum([
  'BTC',
  'BTCLN',
  'USDTTRC',
  'USDTMATIC',
  'TRX',
  'POL'
])

/** An address or a BOLT11: no separators, so no memo can ride along. */
const fixedFloatAddressSchema = z
  .string()
  .regex(/^[A-Za-z0-9]{1,2048}$/, 'Must be an address or an invoice')

const fixedFloatOrderKey = {
  id: z.string().regex(/^[A-Za-z0-9]{1,32}$/, 'Invalid order id'),
  token: z.string().regex(/^[!-~]{1,256}$/, 'Invalid order token')
}

/**
 * Bodies of `POST /api/wallet/convert/fixedfloat/[method]`: the fields of
 * FixedFloat's API v2 (https://ff.io/api) that the wallets use, and no other.
 */
export const fixedFloatPriceSchema = z.strictObject({
  type: z.literal('fixed'),
  fromCcy: fixedFloatCurrencySchema,
  toCcy: fixedFloatCurrencySchema,
  direction: z.enum(['from', 'to']),
  amount: z.number().positive()
})

export const fixedFloatCreateSchema = fixedFloatPriceSchema.extend({
  toAddress: fixedFloatAddressSchema
})

export const fixedFloatOrderSchema = z.strictObject(fixedFloatOrderKey)

export const fixedFloatEmergencySchema = z.discriminatedUnion('choice', [
  z.strictObject({ ...fixedFloatOrderKey, choice: z.literal('EXCHANGE') }),
  z.strictObject({
    ...fixedFloatOrderKey,
    choice: z.literal('REFUND'),
    address: fixedFloatAddressSchema
  })
])

/** Query of `GET /api/wallet/swaps`. */
export const swapListQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(10)
})

// ── Admin tools ─────────────────────────────────────────────────────────────

/** Query of `GET /api/admin/tools/invoice` — a bolt11, optionally `lightning:`-prefixed. */
export const invoiceLookupQuerySchema = z.object({
  invoice: z.string().trim().min(1, 'Invoice is required').max(8192)
})

// ── Polls ───────────────────────────────────────────────────────────────────

/**
 * RANKING: order the options. SINGLE_CHOICE: pick one (plus an optional
 * write-in when `allowCustom`). TEXT: a question answered in free text — no
 * options; the answer is a single `custom:<text>` entry.
 */
export const pollTypeSchema = z.enum(['RANKING', 'SINGLE_CHOICE', 'TEXT'])
export const pollStatusSchema = z.enum(['DRAFT', 'OPEN', 'CLOSED'])

const pollSlugSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    'Use lowercase letters, digits and dashes'
  )

export const pollOptionSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(40)
    .regex(
      /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
      'Use lowercase letters, digits and dashes'
    )
    .refine(id => id !== 'custom', '"custom" is reserved'),
  label: z.string().trim().min(1).max(80)
})
export type PollOption = z.infer<typeof pollOptionSchema>

const pollOptionsSchema = z
  .array(pollOptionSchema)
  .max(20)
  .refine(
    options => new Set(options.map(o => o.id)).size === options.length,
    'Option ids must be unique'
  )

const pollFields = {
  slug: pollSlugSchema,
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).nullable().optional(),
  type: pollTypeSchema,
  options: pollOptionsSchema,
  allowCustom: z.boolean(),
  updatable: z.boolean(),
  status: pollStatusSchema
}

/** Why a type/options pair is invalid, or null: TEXT has none, others ≥ 2. */
export function pollShapeError(
  type: z.infer<typeof pollTypeSchema>,
  options: unknown[]
): string | null {
  if (type === 'TEXT') {
    return options.length ? 'A free-text question has no options' : null
  }
  return options.length < 2 ? 'A poll needs at least 2 options' : null
}

/** Body of `POST /api/admin/polls`. */
export const createPollSchema = z
  .object({
    ...pollFields,
    options: pollOptionsSchema.default([]),
    allowCustom: pollFields.allowCustom.default(false),
    updatable: pollFields.updatable.default(true),
    status: pollFields.status.default('DRAFT')
  })
  .superRefine((poll, ctx) => {
    const message = pollShapeError(poll.type, poll.options)
    if (message) ctx.addIssue({ code: 'custom', path: ['options'], message })
  })
export type CreatePollRequest = z.infer<typeof createPollSchema>

/** Body of `PATCH /api/admin/polls/{id}` — any subset of the poll fields. */
export const updatePollSchema = z.object(pollFields).partial()
export type UpdatePollRequest = z.infer<typeof updatePollSchema>

export const pollSlugParam = z.object({ slug: z.string().min(1).max(64) })

/**
 * Body of `PUT /api/polls/{slug}/response`. Each entry is an option id or
 * `custom:<text>`; the per-poll rules (ranking subset without duplicates,
 * single pick, custom allowed) are enforced by the route against the poll itself.
 */
export const pollResponseBodySchema = z.object({
  choices: z.array(z.string().min(1).max(300)).min(1).max(21)
})
export type PollResponseBody = z.infer<typeof pollResponseBodySchema>

export const pollVoterParam = z.object({ userId: z.string().min(1) })

/** Body of `PATCH /api/admin/polls/voters/{userId}` — applies to every poll. */
export const dismissPollVoterSchema = z.object({ dismissed: z.boolean() })

/** Query of `GET /api/admin/polls/voters`. */
export const pollVotersQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(50).default(10)
})

/** Body of `PUT /api/admin/polls/{id}/custom-answers` — rename/merge. */
export const renameCustomAnswerSchema = z.object({
  from: z.string().trim().min(1).max(280),
  to: z.string().trim().min(1).max(280)
})

// ── Withdraw links (LUD-03 single-use vouchers) ─────────────────────────────

/** Bounds a link's lifetime: long enough to share, short enough to forget. */
export const WITHDRAW_LINK_MIN_LIFETIME_MS = 5 * 60_000
export const WITHDRAW_LINK_MAX_LIFETIME_MS = 365 * 24 * 60 * 60_000
export const WITHDRAW_LINK_MAX_SATS = CARD_MAX_WITHDRAWABLE_MSATS / 1000
export const WITHDRAW_LINK_DESCRIPTION_MAX = 140

/**
 * Create a link. Nothing is reserved or paid: the wallet pays only when a
 * claim wins. `expiresAt` is an ISO instant (with offset) so the browser's
 * local time can't be misread as UTC.
 */
export const createWithdrawLinkSchema = z.object({
  remoteWalletId: z.string().trim().min(1).max(128),
  amountSats: z.number().int().positive().max(WITHDRAW_LINK_MAX_SATS),
  expiresAt: z.string().datetime({ offset: true }),
  description: z
    .string()
    .trim()
    .max(WITHDRAW_LINK_DESCRIPTION_MAX)
    .optional()
    .transform(v => (v ? v : undefined))
})
export type CreateWithdrawLinkRequest = z.infer<typeof createWithdrawLinkSchema>

export const withdrawLinkTokenParam = z.object({
  token: z.string().min(1).max(64)
})

/**
 * Claim a link from its landing. `wallet` pays into one of the signed-in
 * caller's own wallets (`walletId` omitted = their primary, auto-created when
 * they have none).
 */
export const claimWithdrawLinkSchema = z.discriminatedUnion('method', [
  z.object({
    method: z.literal('invoice'),
    invoice: z.string().trim().min(1).max(2048)
  }),
  z.object({
    method: z.literal('address'),
    address: z.string().trim().min(3).max(320)
  }),
  z.object({
    method: z.literal('wallet'),
    walletId: z.string().trim().min(1).max(128).optional()
  })
])
export type ClaimWithdrawLinkRequest = z.infer<typeof claimWithdrawLinkSchema>

/** LUD-03 callback query: `k1` is the link token, `pr` the invoice to pay. */
export const withdrawLinkCallbackQuerySchema = z.object({
  k1: z.string().min(1).max(64),
  pr: z.string().trim().min(1).max(2048)
})

export const withdrawLinkStatusSchema = z.enum([
  'ACTIVE',
  'EXPIRED',
  'PENDING',
  'PAID',
  'REVOKED'
])
export type WithdrawLinkEffectiveStatus = z.infer<
  typeof withdrawLinkStatusSchema
>
