import type {
  ActivityCategory,
  ActivityLevel,
  ActivityLog
} from '@/lib/generated/prisma'
import { after } from 'next/server'
import { prisma } from '@/lib/prisma'
import { getCurrentReqId, logger } from '@/lib/logger'
import { eventBus } from '@/lib/events/event-bus'

export type { ActivityCategory, ActivityLevel, ActivityLog }

/**
 * Stable string codes for every event the app records. Stored verbatim in
 * `ActivityLog.event` and used as filter keys in the admin UI — renaming a
 * value silently breaks historical queries, so prefer adding new codes over
 * renaming existing ones.
 */
export const ActivityEvent = {
  // USER
  USER_JWT_ISSUED: 'user.jwt_issued',
  USER_DEVICE_TOKEN_ISSUED: 'user.device_token_issued',
  USER_DEVICE_TOKEN_REVOKED: 'user.device_token_revoked',
  USER_SIGNUP: 'user.signup',
  USER_EMAIL_LOGIN: 'user.email_login',
  USER_AUTH_FAILED: 'user.auth_failed',
  USER_ROLE_CHANGED: 'user.role_changed',
  USER_RELAYS_UPDATED: 'user.relays_updated',
  USER_ERROR: 'user.error',
  // Passkey (WebAuthn) lifecycle
  PASSKEY_REGISTERED: 'user.passkey_registered',
  PASSKEY_LINKED: 'user.passkey_linked',
  PASSKEY_RENAMED: 'user.passkey_renamed',
  PASSKEY_DELETED: 'user.passkey_deleted',
  // A previously nonzero signature counter failed to increase — possible
  // cloned authenticator. Logged at WARN; operators should investigate.
  PASSKEY_COUNTER_REGRESSION: 'user.passkey_counter_regression',
  PASSKEY_SESSION_REFRESHED: 'user.passkey_session_refreshed',
  // Custodied-key release events. NSEC_EXPORTED is the most sensitive event
  // in the system and always logs at WARN; SIGNER_KEY_FETCHED fires on every
  // session restore and stays at INFO.
  NSEC_EXPORTED: 'user.nsec_exported',
  SIGNER_KEY_FETCHED: 'user.signer_key_fetched',
  // Multi-pubkey account events. ACCOUNT_MERGED is destructive (the absorbed
  // User row is deleted) and always logs at WARN.
  ACCOUNT_PUBKEY_LINKED: 'user.account_pubkey_linked',
  ACCOUNT_PUBKEY_UNLINKED: 'user.account_pubkey_unlinked',
  ACCOUNT_PRIMARY_CHANGED: 'user.account_primary_changed',
  ACCOUNT_MERGED: 'user.account_merged',
  // Self-service permanent deletion (DELETE /api/account). Always WARN.
  ACCOUNT_DELETED: 'user.account_deleted',
  // Card-based account recovery: every resource of the card holder's account
  // moved onto the claimer. RECOVERED is logged on the claimer, TRANSFERRED_OUT
  // on the old account; both always WARN.
  ACCOUNT_RECOVERED: 'user.account_recovered',
  ACCOUNT_TRANSFERRED_OUT: 'user.account_transferred_out',
  CARD_RECOVERY_SETTING_CHANGED: 'user.card_recovery_setting_changed',
  // OAuth grants handed to MCP clients (Claude, ChatGPT, …). A grant carrying
  // the `spend` scope logs at WARN.
  OAUTH_GRANT_CREATED: 'user.oauth_grant_created',
  OAUTH_GRANT_UPDATED: 'user.oauth_grant_updated',
  OAUTH_GRANT_REVOKED: 'user.oauth_grant_revoked',
  // Lightning → ARS cash-out through a swap integration.
  USER_SWAP_CREATED: 'user.swap_created',
  // A cash-out someone has to look at: it has a payment but its provider
  // failed, closed or cannot confirm it, or it was closed without being able to
  // ask the provider. Logged at WARN.
  USER_SWAP_NEEDS_REVIEW: 'user.swap_needs_review',
  // ADDRESS
  ADDRESS_CREATED: 'address.created',
  ADDRESS_UPDATED: 'address.updated',
  ADDRESS_DELETED: 'address.deleted',
  ADDRESS_ERROR: 'address.error',
  // NWC
  NWC_CONNECTION_CREATED: 'nwc.connection_created',
  NWC_DEFAULT_CHANGED: 'nwc.default_changed',
  NWC_ASSIGNED_TO_ADDRESS: 'nwc.assigned_to_address',
  NWC_ASSIGNED_TO_CARD: 'nwc.assigned_to_card',
  NWC_RELAY_TIMEOUT: 'nwc.relay_timeout',
  NWC_CONNECTION_ERROR: 'nwc.connection_error',
  // Forwarded by the NWC listener service via POST /api/webhooks/nwc
  NWC_PAYMENT_RECEIVED: 'nwc.payment_received',
  NWC_PAYMENT_SENT: 'nwc.payment_sent',
  NWC_LISTENER_ERROR: 'nwc.listener_error',
  NWC_WALLET_DEAD: 'nwc.wallet_dead',
  // Removed by its owner. The metadata names the cards and addresses it served
  // and the wallet that serves them now.
  NWC_WALLET_REMOVED: 'nwc.wallet_removed',
  // Payments sent by an MCP client through `wallet_pay_invoice`.
  MCP_PAYMENT_SENT: 'nwc.mcp_payment_sent',
  MCP_PAYMENT_FAILED: 'nwc.mcp_payment_failed',
  // Single-use withdraw links (LUD-03 vouchers) funded by a RemoteWallet.
  WITHDRAW_LINK_CREATED: 'nwc.withdraw_link_created',
  WITHDRAW_LINK_RECLAIMED: 'nwc.withdraw_link_reclaimed',
  WITHDRAW_LINK_PAID: 'nwc.withdraw_link_paid',
  WITHDRAW_LINK_PAYMENT_FAILED: 'nwc.withdraw_link_payment_failed',
  PROXY_DESTINATION_CHANGED: 'proxy.destination_changed',
  PROXY_FORWARD_RETRY_REQUESTED: 'proxy.forward_retry_requested',
  // INVOICE
  INVOICE_GENERATED: 'invoice.generated',
  INVOICE_PAID: 'invoice.paid',
  INVOICE_EXPIRED: 'invoice.expired',
  INVOICE_GENERATION_FAILED: 'invoice.generation_failed',
  // CARD
  CARD_DESIGN_CREATED: 'card.design_created',
  CARD_DESIGN_UPDATED: 'card.design_updated',
  CARD_CREATED: 'card.created',
  CARD_PAIRED: 'card.paired',
  CARD_STATUS_UPDATED: 'card.status_updated',
  // The holder's account-recovery card designation moved to / off this card.
  // `previousMasterCardId` in the metadata names the card it displaced.
  CARD_MASTER_SET: 'card.master_set',
  CARD_MASTER_CLEARED: 'card.master_cleared',
  CARD_WALLET_BOUND: 'card.wallet_bound',
  CARD_WALLET_UNBOUND: 'card.wallet_unbound',
  CARD_DELETED: 'card.deleted',
  CARD_ACTIVATION_TOKEN_ISSUED: 'card.activation_token_issued',
  CARD_RECOVERY_TOKEN_ISSUED: 'card.recovery_token_issued',
  CARD_CLAIMED: 'card.claimed',
  CARD_RESCUED: 'card.rescued',
  CARD_KEYS_EXPORTED: 'card.keys_exported',
  // A spend (LNURL-withdraw) made by tapping the card. Recorded per tap with
  // `{ cardId, amountSats, status }` metadata so the card-detail Transactions
  // tab can list them.
  CARD_PAYMENT: 'card.payment',
  CARD_ERROR: 'card.error',
  // SERVER
  SERVER_UNHANDLED_ERROR: 'server.unhandled_error',
  SERVER_DATABASE_ERROR: 'server.database_error',
  SERVER_MAINTENANCE_TOGGLED: 'server.maintenance_toggled',
  SERVER_SETTINGS_UPDATED: 'server.settings_updated',
  SERVER_BACKUP_EXPORTED: 'server.backup_exported',
  SERVER_BACKUP_IMPORTED: 'server.backup_imported'
} as const

export type ActivityEventCode =
  (typeof ActivityEvent)[keyof typeof ActivityEvent]

/**
 * Snapshot of an Invoice row suitable for attaching to an INVOICE activity log
 * entry. Captures the full business record so the admin can audit exactly what
 * was generated / paid / expired without cross-referencing another table.
 * Dates are serialized to ISO strings so the JSON metadata column round-trips
 * cleanly.
 */
export function invoiceLogMetadata(invoice: {
  id: string
  bolt11: string
  paymentHash: string
  amountSats: number
  description: string
  purpose: string
  status: string
  preimage: string | null
  metadata: unknown
  userId: string | null
  expiresAt: Date | string | null | undefined
  paidAt: Date | string | null | undefined
  createdAt: Date | string | null | undefined
}) {
  return {
    invoiceId: invoice.id,
    bolt11: invoice.bolt11,
    paymentHash: invoice.paymentHash,
    amountSats: invoice.amountSats,
    description: invoice.description,
    purpose: invoice.purpose,
    status: invoice.status,
    preimage: invoice.preimage,
    invoiceMetadata: invoice.metadata ?? null,
    userId: invoice.userId,
    expiresAt: toIso(invoice.expiresAt),
    paidAt: toIso(invoice.paidAt),
    createdAt: toIso(invoice.createdAt)
  }
}

// Accept Date, string, or null/undefined so the helper is robust to test
// mocks that don't round-trip timestamps as Date objects. Returns null for
// missing values so the log row remains inspectable even with partial data.
function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  if (value instanceof Date) return value.toISOString()
  return String(value)
}

/** Input shape for {@link logActivity} — `level` defaults to `'INFO'`. */
export interface LogActivityInput {
  category: ActivityCategory
  event: ActivityEventCode | string
  message: string
  level?: ActivityLevel
  userId?: string | null
  metadata?: Record<string, unknown> | null
}

function levelToPinoMethod(level: ActivityLevel): 'info' | 'warn' | 'error' {
  switch (level) {
    case 'ERROR':
      return 'error'
    case 'WARN':
      return 'warn'
    default:
      return 'info'
  }
}

async function logActivityImpl(input: LogActivityInput): Promise<ActivityLog> {
  const level: ActivityLevel = input.level ?? 'INFO'
  const reqId = getCurrentReqId() ?? null

  const row = await prisma.activityLog.create({
    data: {
      category: input.category,
      level,
      event: input.event,
      message: input.message,
      reqId,
      userId: input.userId ?? null,
      metadata: (input.metadata ?? undefined) as never
    }
  })

  // Mirror into Pino so log aggregators see the same event line, tagged so
  // ops dashboards can filter activity vs. pure debug traffic.
  const pino = logger.child({
    activity: true,
    category: input.category,
    event: input.event,
    level,
    userId: input.userId ?? undefined
  })
  const method = levelToPinoMethod(level)
  pino[method]({ metadata: input.metadata ?? undefined }, input.message)

  // Push to SSE subscribers so the admin UI updates live.
  try {
    eventBus.emit({
      type: 'activity:new',
      timestamp: row.createdAt.getTime(),
      log: row
    })
  } catch {
    // Best-effort; a broken SSE client must not fail the write.
  }

  return row
}

/**
 * Persists an `ActivityLog` row, mirrors the line into Pino, and broadcasts an
 * `activity:new` SSE event. Awaitable when the caller needs the row id.
 */
export async function logActivity(
  input: LogActivityInput
): Promise<ActivityLog> {
  return logActivityImpl(input)
}

/**
 * Fire-and-forget variant. Use from hot paths where logging must never throw
 * or block — a broken DB connection for the `ActivityLog` table should not
 * kill the user-facing request. Errors are caught and logged via Pino.
 *
 * The write starts immediately; inside a request it is also handed to Next's
 * `after()` so serverless platforms (Vercel `waitUntil`) keep the function
 * alive until it lands instead of freezing it mid-INSERT once the response
 * is sent. Outside a request scope (scripts, tests, instrumentation) `after`
 * throws and the write simply runs untracked, as before.
 */
logActivity.fireAndForget = (input: LogActivityInput): void => {
  // `logActivityImpl` is async, so every failure arrives as this rejection.
  const write = logActivityImpl(input).catch(err => {
    logger.error({ err, activity_input: input }, 'activity_log.write_failed')
  })
  try {
    after(write)
  } catch {
    // Not in a request scope (or no waitUntil) — the write is already running.
  }
}
