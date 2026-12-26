import { z } from 'zod'
import { Prisma } from '@/lib/generated/prisma'
import {
  type BackupTableName,
  storedImageUrlSchema
} from '@/lib/validation/schemas'
import { TABLE_DESCRIPTORS } from '@/lib/backup/tables'
import { MAX_PROXY_FEE_BPS } from '@/lib/proxy/constants'
import { normalizeNostrPrivateKey, receiptPubkey } from '@/lib/proxy/nostr'
import { driverForWallet } from '@/lib/wallet/drivers'

/**
 * Per-table Zod schemas that validate a decoded NDJSON row before it can be
 * imported. Hand-derived from the Prisma models (Prisma emits no Zod), so
 * import stays strict and independent of the live DB. Date columns use
 * `z.coerce.date()` so ISO strings deserialize to `Date` ready for Prisma;
 * nullable date/`json` columns keep `null` via `.nullable()`.
 *
 * Every stored column of a backed-up model has a key here: a key that is not
 * listed is stripped, and the restore then silently resets that column
 * (`tests/unit/backup/round-trip.test.ts` compares the keys with the Prisma
 * models). A column added after archives already exist is plain `.optional()`:
 * an older archive then leaves it out, so an insert takes the database default
 * and an overwrite keeps the live value.
 */

// Enums mirror prisma/schema.prisma exactly.
const userRole = z.enum(['ADMIN', 'OPERATOR', 'VIEWER', 'USER'])
const lightningAddressMode = z.enum([
  'IDLE',
  'ALIAS',
  'PROXY_ALIAS',
  'CUSTOM_NWC'
])
const remoteWalletType = z.enum(['NWC', 'LND', 'CLN', 'BTCPAY'])
const remoteWalletStatus = z.enum(['ACTIVE', 'DISABLED', 'REVOKED', 'DEAD'])
const remoteWalletCustody = z.enum(['BOTH', 'BACKEND', 'LOCAL'])
const cardKind = z.enum(['SIMPLE', 'MASTER'])
const activationQrKind = z.enum(['ONE_TIME', 'FOREVER'])
const activationTokenStatus = z.enum([
  'PENDING',
  'CLAIMED',
  'REVOKED',
  'EXPIRED'
])
const invoicePurpose = z.enum([
  'REGISTRATION',
  'WALLET_ADDRESS',
  'LUD16_PAYMENT',
  'CARD_TOPUP'
])
const invoiceStatus = z.enum(['PENDING', 'PAID', 'EXPIRED'])
const activityCategory = z.enum([
  'USER',
  'ADDRESS',
  'NWC',
  'INVOICE',
  'CARD',
  'SERVER'
])
const activityLevel = z.enum(['INFO', 'WARN', 'ERROR'])
const nostrProfileImageKind = z.enum(['AVATAR', 'COVER'])
const voucherDepositPolicy = z.enum(['ANYONE', 'ALLOWLIST'])
const cardActivationPurpose = z.enum(['ACTIVATE', 'RECOVER'])

const date = z.coerce.date()
const nullableDate = z.coerce.date().nullable()
// Opaque Json columns — passed through untouched.
const json = z.unknown()

const userRow = z.object({
  id: z.string().min(1),
  pubkey: z.string().min(1),
  createdAt: date,
  role: userRole,
  relays: z.string().nullable(),
  relaysUpdatedAt: nullableDate,
  // Optional: keeps archives from before this column was added importable.
  lastRelayFetchAttemptAt: nullableDate.optional().default(null),
  pollsDismissedAt: nullableDate.optional(),
  voucherDepositPolicy: voucherDepositPolicy.optional(),
  allowVouchers: z.boolean().optional(),
  voucherSenderAllowlist: z.array(z.string()).optional(),
  currencyPrefs: json.nullable().optional(),
  cardRecoveryEnabled: z.boolean().optional(),
  cardBalanceShared: z.boolean().optional()
})

const cardDesignRow = z.object({
  id: z.string().min(1),
  // Deliberately the *stored* variant, not the API-input one: seeded rows use
  // root-relative paths. See storedImageUrlSchema for why.
  imageUrl: storedImageUrlSchema,
  description: z.string(),
  createdAt: date,
  archivedAt: nullableDate,
  userId: z.string().nullable()
})

const ntag424Row = z.object({
  cid: z.string().min(1),
  k0: z.string(),
  k1: z.string(),
  k2: z.string(),
  k3: z.string(),
  k4: z.string(),
  ctr: z.number().int(),
  createdAt: date,
  userId: z.string().nullable()
})

const nwcConfig = z.object({ connectionString: z.string().min(1) })

const remoteWalletRow = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  name: z.string(),
  type: remoteWalletType,
  config: json,
  status: remoteWalletStatus,
  isDefault: z.boolean(),
  createdAt: date,
  updatedAt: date,
  // Optional keeps archives from before the vault migration importable.
  nwcConfigEncryptedAt: nullableDate.optional().default(null),
  // Must survive a restore: dropping it would fall back to the column default
  // (BOTH) and let a BACKEND wallet's connection string be revealed. Archives
  // from before custody existed hold only BOTH wallets.
  custody: remoteWalletCustody.optional().default('BOTH'),
  diedAt: nullableDate,
  diedReason: z.string().nullable().optional(),
  lastBalanceSats: z.number().int().nullable().optional(),
  lastBalanceAt: nullableDate.optional()
})

const lightningAddressRow = z.object({
  username: z.string().min(1),
  userId: z.string().min(1),
  mode: lightningAddressMode,
  redirect: z.string().nullable(),
  remoteWalletId: z.string().nullable(),
  isPrimary: z.boolean(),
  // Optional keeps archives from before BIP-353 support importable.
  silentPaymentAddress: z.string().nullable().optional().default(null),
  bolt12Offer: z.string().nullable().optional().default(null),
  usdtPolygonAddress: z.string().nullable().optional().default(null),
  aliasProtocols: json.nullable().optional(),
  createdAt: date,
  updatedAt: date
})

const cardRow = z.object({
  id: z.string().min(1),
  designId: z.string().min(1),
  ntag424Cid: z.string().nullable(),
  createdAt: date,
  title: z.string().nullable(),
  lastUsedAt: nullableDate,
  userId: z.string().nullable(),
  username: z.string().nullable(),
  otc: z.string().nullable(),
  remoteWalletId: z.string().nullable(),
  kind: cardKind,
  writeToken: z.string().nullable(),
  writeTokenExpiresAt: nullableDate,
  blockedAt: nullableDate,
  disabledAt: nullableDate
})

const cardActivationTokenRow = z.object({
  id: z.string().min(1),
  cardId: z.string().min(1),
  qrKind: activationQrKind,
  status: activationTokenStatus,
  qrPayload: z.string(),
  issuedByUserId: z.string().nullable(),
  expiresAt: nullableDate,
  claimedAt: nullableDate,
  claimedByUserId: z.string().nullable(),
  createdAt: date,
  purpose: cardActivationPurpose.optional(),
  recoverFromUserId: z.string().nullable().optional()
})

const settingsRow = z.object({
  name: z.string().min(1),
  value: z.string(),
  createdAt: date,
  updatedAt: date
})

const invoiceRow = z.object({
  id: z.string().min(1),
  bolt11: z.string(),
  paymentHash: z.string().min(1),
  amountSats: z.number().int(),
  // BigInt column, exported as a decimal string. Optional for older archives.
  amountMsats: z.coerce.bigint().nullable().optional().default(null),
  description: z.string(),
  purpose: invoicePurpose,
  metadata: json.nullable(),
  status: invoiceStatus,
  preimage: z.string().nullable(),
  userId: z.string().nullable(),
  remoteWalletId: z.string().nullable().optional(),
  zapRequest: json.nullable().optional(),
  zapRequestJson: z.string().nullable().optional(),
  zapReceipt: json.nullable().optional(),
  zapReceiptJson: z.string().nullable().optional(),
  zapReceiptEventId: z.string().nullable().optional(),
  zapReceiptPublishedAt: nullableDate.optional(),
  zapReceiptError: z.string().nullable().optional(),
  zapReceiptLeaseOwner: z.string().nullable().optional(),
  zapReceiptLeaseExpiresAt: nullableDate.optional(),
  zapReceiptNextRetryAt: nullableDate.optional(),
  settlementNextPollAt: nullableDate.optional(),
  settlementPollAttempts: z.number().int().optional(),
  expiresAt: date,
  paidAt: nullableDate,
  createdAt: date
})

const activityLogRow = z.object({
  id: z.string().min(1),
  createdAt: date,
  category: activityCategory,
  level: activityLevel,
  event: z.string(),
  message: z.string(),
  reqId: z.string().nullable(),
  userId: z.string().nullable(),
  metadata: json.nullable()
})

/**
 * The checks the settings route makes before it stores the same values, except
 * for the wallet's relays: those are checked every time the wallet is used.
 */
const proxyServiceConfigRow = z
  .object({
    id: z.string().min(1),
    enabled: z.boolean(),
    feeBps: z.number().int().min(0).max(MAX_PROXY_FEE_BPS),
    walletId: z.string().min(1),
    // Both secrets travel as plaintext under their column name, like
    // `RemoteWallet.config`: export opens them, import seals them again under
    // the destination's vault key (see export.ts / import.ts).
    nwcCiphertext: z.string().refine(isProxyNwcUri).nullable(),
    receiptNsecCiphertext: z.string().min(1).nullable(),
    receiptPubkey: z.string().nullable(),
    capabilities: json.nullable(),
    balanceMsats: z.coerce.bigint().nullable(),
    lastProbeAt: nullableDate,
    lastProbeError: z.string().nullable(),
    lastListenerSeenAt: nullableDate,
    lastCronAt: nullableDate,
    archivedAt: nullableDate,
    archivedReason: z.string().nullable(),
    createdAt: date,
    updatedAt: date
  })
  .refine(row => {
    if (!row.receiptNsecCiphertext) return true
    try {
      const pubkey = receiptPubkey(
        normalizeNostrPrivateKey(row.receiptNsecCiphertext)
      )
      // Boot fills in a missing pubkey.
      return !row.receiptPubkey || row.receiptPubkey === pubkey
    } catch {
      return false
    }
  }, 'The zap receipt signing key is not valid or does not match its pubkey')

function isProxyNwcUri(connectionString: string): boolean {
  try {
    driverForWallet({
      userId: null,
      type: 'NWC',
      config: { connectionString, mode: 'SEND_RECEIVE' }
    })
    return true
  } catch {
    return false
  }
}

const nostrProfileCacheRow = z.object({
  npub: z.string().min(1),
  pubkey: z.string().min(1),
  name: z.string().nullable(),
  displayName: z.string().nullable(),
  about: z.string().nullable(),
  nip05: z.string().nullable(),
  lud16: z.string().nullable(),
  website: z.string().nullable(),
  pictureUrl: z.string().nullable(),
  bannerUrl: z.string().nullable(),
  kind0CreatedAt: nullableDate,
  rawMetadata: json.nullable(),
  fetchedAt: nullableDate,
  lastFetchAttemptAt: nullableDate,
  lastFetchError: z.string().nullable(),
  createdAt: date,
  updatedAt: date
})

const nostrProfileImageCacheRow = z.object({
  npub: z.string().min(1),
  kind: nostrProfileImageKind,
  remoteUrl: z.string(),
  cachePath: z.string().nullable(),
  contentType: z.string().nullable(),
  byteSize: z.number().int().nullable(),
  sha256: z.string().nullable(),
  cachedAt: nullableDate,
  failedAt: nullableDate,
  lastError: z.string().nullable(),
  createdAt: date,
  updatedAt: date
})

const pluginRecordRow = z.object({
  id: z.string().min(1),
  pluginId: z.string(),
  kind: z.string(),
  key: z.string(),
  data: json,
  createdAt: date,
  updatedAt: date
})

export const ROW_SCHEMAS: Record<
  BackupTableName,
  z.ZodType<Record<string, unknown>>
> = {
  users: userRow,
  cardDesigns: cardDesignRow,
  ntag424s: ntag424Row,
  // Restore seals the connection string; without one there is nothing to seal.
  remoteWallets: remoteWalletRow.refine(
    row => row.type !== 'NWC' || nwcConfig.safeParse(row.config).success,
    { path: ['config'], message: 'NWC wallet without a connection string' }
  ),
  lightningAddresses: lightningAddressRow,
  cards: cardRow,
  cardActivationTokens: cardActivationTokenRow,
  invoices: invoiceRow,
  activityLogs: activityLogRow,
  settings: settingsRow,
  proxyServiceConfig: proxyServiceConfigRow,
  nostrProfileCache: nostrProfileCacheRow,
  nostrProfileImageCache: nostrProfileImageCacheRow,
  pluginRecords: pluginRecordRow
}

/**
 * Prepares a validated row for a Prisma `create`/`update`: a nullable Json
 * column carrying `null` must be written as `Prisma.DbNull`, not plain `null`.
 * Returns a fresh object (never mutates the input).
 */
export function toPrismaData(
  table: BackupTableName,
  row: Record<string, unknown>
): Record<string, unknown> {
  const desc = TABLE_DESCRIPTORS[table]
  if (desc.jsonNullableFields.length === 0) return { ...row }
  const out: Record<string, unknown> = { ...row }
  for (const field of desc.jsonNullableFields) {
    if (out[field] === null) out[field] = Prisma.DbNull
  }
  return out
}
