import { after, NextRequest, NextResponse } from 'next/server'
import type {
  CardPaymentAttempt,
  CardPaymentTransport,
  LightningAddressMode,
  RemoteWalletType
} from '@/lib/generated/prisma'
import { prisma } from '@/lib/prisma'
import type { LUD03CallbackError, LUD03CallbackSuccess } from '@/types/lnurl'
import { logger } from '@/lib/logger'
import { reportError } from '@/lib/observability/report'
import { payActionQuerySchema } from '@/lib/validation/schemas'
import { validateQuery } from '@/lib/validation/middleware'
import {
  ExpiredCardPaymentInvoiceError,
  parseCardPaymentInvoice
} from '@/lib/invoice-utils'
import {
  claimCardPaymentAttempt,
  type ClaimCardPaymentAttemptResult
} from '@/lib/card-payments/attempts'
import {
  markCardPaymentUnknown,
  NOT_STARTED,
  preimageMatchesPaymentHash,
  rejectCardPaymentAttempt,
  succeedCardPaymentAttempt,
  switchCardPaymentAttemptToDirect,
  WALLET_ERROR_UNPROVEN
} from '@/lib/card-payments/lifecycle'
import { reportSettledAfterRejection } from '@/lib/card-payments/late-proof'
import {
  resolveCardWallet,
  type RemoteWalletRef
} from '@/lib/wallet/resolve-payment-route'
import {
  driverForWallet,
  getInFlightDirectPayment,
  lookupDirectNwcPayment,
  PaymentOutcomeUnknownError,
  PaymentRejectedError,
  type PayInvoiceResult
} from '@/lib/wallet/drivers'
import {
  listenerNwcPayment,
  prepareListenerPaymentFastPath,
  readListenerJournal,
  resolveListenerBridge
} from '@/lib/wallet/drivers/listener-transport'
import { nwcWalletCanSend } from '@/lib/wallet/nwc-send-capability'
import {
  isPreFlightCode,
  preFlightRejectionCode,
  TIMED_OUT,
  waitAtMost
} from '@/lib/wallet/payment-outcome'
import { probeCardBalanceMsats } from '@/lib/card-payments/balance-probe'
import { derivePrimaryWallet } from '@/lib/wallet/primary-wallet'
import { ActivityEvent, logActivity } from '@/lib/activity-log'
import { eventBus } from '@/lib/events/event-bus'

type StoredWallet = Required<Pick<RemoteWalletRef, 'id'>> & RemoteWalletRef

export interface CardPaymentActionCard {
  id: string
  userId: string | null
  ntag424Cid: string | null
  remoteWallet: StoredWallet | null
  user: {
    cardBalanceShared: boolean
    lightningAddresses: Array<{
      mode: LightningAddressMode
      remoteWalletId: string | null
      remoteWallet: StoredWallet | null
    }>
  } | null
}

const LISTENER_WAIT_MS = 8000
// How long a tap waits for the wallet's lookup, which the SDK allows a minute.
const LOOKUP_WAIT_MS = 4000
// How long after the invoice ran out no submit of it can still be on its way.
const LATE_SUBMIT_MS = 5 * 60_000
// 29 days: a day less than the listener keeps finished journal rows, for clocks
// that disagree. Source: NWC_REQUEST_RETENTION_DAYS in apps/listener/src/store.ts.
const JOURNAL_COMPLETE_MS = 29 * 24 * 60 * 60_000
const backgroundReconciliations = new Map<string, Promise<void>>()

/**
 * Irrevocable BoltCard spend path. The database attempt is the source of
 * truth: only a newly-created row may publish, while retries can only join or
 * reconcile that same operation.
 */
export default async function pay(
  req: NextRequest,
  card: CardPaymentActionCard,
  counter: number
): Promise<NextResponse> {
  const { pr } = validateQuery(req.url, payActionQuerySchema)
  let invoice: ReturnType<typeof parseCardPaymentInvoice>
  try {
    invoice = parseCardPaymentInvoice(pr)
  } catch (error) {
    if (error instanceof ExpiredCardPaymentInvoiceError) {
      const existing = await findExactAttempt(card.id, counter, error.invoice)
      if (existing) return resumeAttempt(existing)
    }
    return ludError(
      error instanceof Error ? error.message : 'Invalid Lightning invoice'
    )
  }

  if (!card.ntag424Cid) return ludError('Card is not paired')

  // Same owner fallback the scan advertised: only a CUSTOM_NWC primary address
  // routes to its wallet, so a range-ignoring client can't spend from a wallet
  // the scan reported as unconfigured.
  const route = resolveCardWallet({
    remoteWallet: card.remoteWallet,
    defaultRemoteWallet: derivePrimaryWallet(card.user?.lightningAddresses[0])
  })

  // An exact retry must remain recoverable even if the operator changed or
  // disabled the wallet after the original dispatch.
  if (route.kind !== 'wallet' || !route.walletId) {
    const existing = await findExactAttempt(card.id, counter, invoice)
    return existing
      ? resumeAttempt(existing)
      : ludError('Card is not configured for payments')
  }

  let resolved: ReturnType<typeof driverForWallet>
  try {
    resolved = driverForWallet({
      id: route.walletId ?? undefined,
      userId: card.userId,
      type: route.type,
      config: route.config
    })
  } catch (error) {
    logger.error(
      { err: error, cardId: card.id },
      'Card wallet configuration is invalid'
    )
    const existing = await findExactAttempt(card.id, counter, invoice)
    return existing
      ? resumeAttempt(existing)
      : ludError('Card wallet configuration is invalid')
  }
  // A stored `RECEIVE` mode is re-verified against the wallet here rather than
  // taken as final — see nwc-send-capability. Without this a wallet whose
  // pairing-time probe timed out stays unspendable forever, with no way for the
  // holder to fix it.
  if (
    route.type === 'NWC' &&
    !(await nwcWalletCanSend({
      walletId: route.walletId,
      userId: card.userId,
      config: resolved.config
    }))
  ) {
    logger.warn(
      { cardId: card.id, walletId: route.walletId },
      'Card payment refused: wallet does not grant pay_invoice'
    )
    const existing = await findExactAttempt(card.id, counter, invoice)
    return existing
      ? resumeAttempt(existing)
      : ludError('Card wallet is not enabled for outgoing payments')
  }

  const listener = await resolveListenerBridge()
  const listenerReady =
    route.type === 'NWC' && listener.enabled
      ? await prepareListenerPaymentFastPath(listener, route.walletId)
      : false
  const selectedTransport: CardPaymentTransport = listenerReady
    ? 'LISTENER'
    : 'DIRECT'

  // The one-time listener capability probe can consume part of a very short
  // invoice's remaining life. Recheck the already-decoded timestamp before
  // atomically consuming the tap.
  if (invoice.expiresAt <= Date.now()) {
    const existing = await findExactAttempt(card.id, counter, invoice)
    return existing
      ? resumeAttempt(existing)
      : ludError('Lightning invoice has expired')
  }

  const claim = await claimCardPaymentAttempt({
    cardId: card.id,
    ntag424Cid: card.ntag424Cid,
    counter,
    walletId: route.walletId,
    paymentHash: invoice.paymentHash,
    bolt11: invoice.bolt11,
    amountMsats: invoice.amountMsats,
    transport: selectedTransport
  })

  if (claim.outcome === 'EXISTING') return resumeAttempt(claim.attempt)
  if (claim.outcome !== 'CREATED') return claimError(claim, card.id)

  logger.info(
    {
      cardId: card.id,
      walletId: route.walletId,
      requestId: claim.attempt.requestId,
      transport: selectedTransport
    },
    'Card payment claimed'
  )

  // Publish first, then read the balance alongside. LUD-03 lets the service
  // answer OK and pay asynchronously, and the point of sale confirms on its
  // own invoice, so once the wallet shows more than the invoice the tap is
  // answered without waiting for the Lightning payment to settle.
  const payment = resolved.driver
    .payInvoice(
      resolved.config,
      { bolt11: invoice.bolt11 },
      {
        walletId: route.walletId,
        requestId: claim.attempt.requestId,
        paymentHash: invoice.paymentHash,
        deadlineMs: LISTENER_WAIT_MS,
        transport: selectedTransport,
        listenerBridge: listener,
        beforeDirectFallback: () =>
          switchCardPaymentAttemptToDirect(claim.attempt.id)
      }
    )
    .then(
      result => handleSuccess(claim.attempt, result, route.type),
      error => handleDispatchError(claim.attempt, error, route.type)
    )
  const balance = probeCardBalanceMsats({ ...route, userId: card.userId })
  const shared = card.user?.cardBalanceShared ?? false

  const first = await Promise.race([
    payment.then(response => ({ response })),
    balance.then(balanceMsats => ({ balanceMsats }))
  ])
  if (
    'balanceMsats' in first &&
    first.balanceMsats !== null &&
    first.balanceMsats > invoice.amountMsats
  ) {
    after(
      payment.catch(error => {
        logger.error(
          { err: error, requestId: claim.attempt.requestId },
          'Background card payment failed'
        )
        reportError(error, 'card-pay')
      })
    )
    logger.info(
      { cardId: card.id, requestId: claim.attempt.requestId },
      'Card payment acknowledged before settlement'
    )
    return withBalance(ludSuccess(), shared ? first.balanceMsats : null)
  }
  const response = await payment
  return withBalance(response, shared ? await balance : null)
}

/** Adds the owner-shared wallet balance (msats) to a LUD-03 callback body. */
async function withBalance(
  response: NextResponse,
  balanceMsats: number | null
): Promise<NextResponse> {
  if (balanceMsats === null) return response
  const body = await response.json()
  return NextResponse.json(
    { ...body, balance: balanceMsats },
    { status: response.status, headers: response.headers }
  )
}

async function claimError(
  claim: Exclude<
    ClaimCardPaymentAttemptResult,
    { outcome: 'CREATED' | 'EXISTING' }
  >,
  cardId: string
): Promise<NextResponse> {
  switch (claim.outcome) {
    case 'BUSY':
      reconcileInBackground(claim.attempt)
      return ludError('A previous card payment is still being resolved', true)
    case 'REPLAY':
      return ludError('Card tap was already used for a different payment')
    case 'CONFLICT':
      // A new tap for the invoice this card is already paying.
      if (
        claim.attempt.cardId === cardId &&
        (claim.attempt.status === 'PENDING' ||
          claim.attempt.status === 'UNKNOWN')
      ) {
        reconcileInBackground(claim.attempt)
      }
      return ludError('Payment was already claimed by another card tap')
    case 'STALE_COUNTER':
      return ludError('Card tap counter is stale')
    case 'CARD_NOT_FOUND':
      return ludError('Card is not paired')
    case 'NOT_CLAIMED':
      return ludError('The payment could not start. Tap the card again')
  }
}

function reconcileInBackground(attempt: CardPaymentAttempt): void {
  if (backgroundReconciliations.has(attempt.requestId)) return
  const reconciliation = resumeAttempt(attempt)
    .then(() => undefined)
    .catch(error => {
      logger.warn(
        { err: error, requestId: attempt.requestId },
        'Background card payment reconciliation failed'
      )
    })
    .finally(() => {
      if (backgroundReconciliations.get(attempt.requestId) === reconciliation) {
        backgroundReconciliations.delete(attempt.requestId)
      }
    })
  backgroundReconciliations.set(attempt.requestId, reconciliation)
  // The tap is answered right away: keep a serverless function alive until
  // the reconciliation lands instead of freezing it mid-lookup.
  after(reconciliation)
}

/**
 * Asks once more what became of an attempt nobody is waiting on. Only once its
 * invoice has expired: from then on `resumeAttempt` never submits it again.
 * Returns whether it asked.
 */
export async function reviewExpiredAttempt(
  attempt: CardPaymentAttempt
): Promise<boolean> {
  if (!invoiceHasExpired(attempt.bolt11)) return false
  await resumeAttempt(attempt)
  return true
}

async function resumeAttempt(
  attempt: CardPaymentAttempt
): Promise<NextResponse> {
  if (attempt.status === 'SUCCEEDED') return ludSuccess()
  if (attempt.status === 'REJECTED') return ludError('Payment was rejected')

  if (
    attempt.transport === 'LISTENER' &&
    attempt.errorCode !== WALLET_ERROR_UNPROVEN
  ) {
    const bridge = await resolveListenerBridge()
    const journal = await readListenerJournal(bridge, attempt.requestId)
    let result = journal === 'no_record' ? null : journal

    // `not_started` in the journal is final: listener never dispatches this
    // request id again, so close the attempt and free the card. Only for this
    // read; an answer to the submit below may be built without any contact with
    // listener. The transport filter leaves an attempt that is DIRECT alone.
    if (result && !result.ok && result.status === 'not_started') {
      return closeNotStarted(attempt)
    }

    // The process can stop after the web attempt is committed but before its
    // first listener POST. GET then has no journal row to return. Re-submit
    // the identical operation so listener can either create it or join its
    // durable requestId single-flight; this must never switch to DIRECT.
    if (
      !result ||
      (!result.ok &&
        (result.status === 'pending' || result.status === 'unknown'))
    ) {
      // An expired invoice is never submitted again: there is nothing left to
      // pay, and the listener may have pruned what it knew about it.
      if (invoiceHasExpired(attempt.bolt11)) {
        // The listener may still be waiting for the wallet's reply, and until
        // then a lookup can report a failure that is not final.
        if (result?.status === 'pending') {
          return ludError('Payment outcome is still being resolved', true)
        }
        return askWallet(
          attempt,
          journal === 'no_record' && emptyJournalIsProof(attempt)
        )
      }
      // Pin the attempt to LISTENER before submitting: the switch to DIRECT
      // needs a PENDING row, so an attempt keeps one transport.
      const pinned = await markCardPaymentUnknown(
        attempt.id,
        'LISTENER_PAYMENT_PENDING',
        'LISTENER'
      )
      if (!pinned) return responseFromCurrentAttempt(attempt.id)
      try {
        result = await listenerNwcPayment(bridge, {
          requestId: attempt.requestId,
          walletId: attempt.walletId,
          invoice: attempt.bolt11,
          paymentHash: attempt.paymentHash,
          waitMs: LISTENER_WAIT_MS
        })
      } catch (error) {
        logger.warn(
          { err: error, requestId: attempt.requestId },
          'Listener card payment retry remains unresolved'
        )
        const transitioned = await markCardPaymentUnknown(
          attempt.id,
          'LISTENER_PAYMENT_PENDING',
          'LISTENER'
        )
        return transitioned
          ? ludError('Payment outcome is still being resolved', true)
          : responseFromCurrentAttempt(attempt.id)
      }
    }

    if (result.ok) {
      return handleSuccess(
        attempt,
        {
          preimage: result.preimage,
          feesPaidSats: Math.floor(result.feesPaidMsats / 1000),
          feesPaidMsats: result.feesPaidMsats,
          transport: 'LISTENER'
        },
        'NWC'
      )
    }
    if (
      result.status === 'rejected' &&
      isPreFlightCode(result.error?.walletErrorCode)
    ) {
      const transitioned = await rejectCardPaymentAttempt(
        attempt.id,
        stableErrorCode(result.error?.walletErrorCode),
        'LISTENER'
      )
      if (transitioned) recordFailure(attempt, 'NWC', result.error?.message)
      return transitioned
        ? ludError('Payment was rejected')
        : responseFromCurrentAttempt(attempt.id)
    }
    // Any other wallet error proves nothing, and the listener has no more to
    // add: only the wallet can say what happened.
    const walletAnswered = result.status === 'rejected'
    const transitioned = await markCardPaymentUnknown(
      attempt.id,
      walletAnswered
        ? WALLET_ERROR_UNPROVEN
        : stableErrorCode(result.error?.code ?? 'LISTENER_PAYMENT_PENDING'),
      'LISTENER'
    )
    if (!transitioned) return responseFromCurrentAttempt(attempt.id)
    if (walletAnswered) return askWallet(attempt)
    // `not_started` is only safe for the first foreground POST. Once an
    // attempt has been pinned to LISTENER, a missing journal can never cause a
    // second transport to publish the invoice.
    return ludError('Payment outcome is still being resolved', true)
  }

  // A finished payment stays joinable for minutes. Once it ended in a wallet
  // error, joining it only repeats that error, and the wallet is never asked.
  const inFlight =
    attempt.errorCode !== WALLET_ERROR_UNPROVEN &&
    getInFlightDirectPayment(attempt.requestId)
  if (inFlight) {
    try {
      return handleSuccess(attempt, await inFlight, 'NWC')
    } catch (error) {
      return handleDispatchError(attempt, error, 'NWC')
    }
  }

  return askWallet(attempt)
}

/** Closes an attempt that never reached the wallet, and frees the card. */
async function closeNotStarted(
  attempt: CardPaymentAttempt
): Promise<NextResponse> {
  const closed = await rejectCardPaymentAttempt(
    attempt.id,
    NOT_STARTED,
    'LISTENER'
  )
  if (!closed) return responseFromCurrentAttempt(attempt.id)
  recordFailure(attempt, 'NWC', 'Payment was not sent to the wallet')
  return ludError('Payment was not sent')
}

/**
 * Whether a listener without a journal row proves that it never sent this
 * payment. It writes the row before it sends, so that holds once no submit can
 * still be on its way and as long as the row cannot have been pruned.
 */
function emptyJournalIsProof(attempt: CardPaymentAttempt): boolean {
  return (
    invoiceHasExpired(attempt.bolt11, LATE_SUBMIT_MS) &&
    Date.now() - attempt.createdAt.getTime() < JOURNAL_COMPLETE_MS
  )
}

function invoiceHasExpired(bolt11: string, forAtLeastMs = 0): boolean {
  try {
    parseCardPaymentInvoice(bolt11, Date.now() - forAtLeastMs)
    return false
  } catch (error) {
    return error instanceof ExpiredCardPaymentInvoiceError
  }
}

/** The wallet's word on an attempt. A slow answer still settles the row. */
async function askWallet(
  attempt: CardPaymentAttempt,
  neverSent = false
): Promise<NextResponse> {
  const lookup = settleFromLookup(attempt, neverSent)
  const response = await waitAtMost(lookup, LOOKUP_WAIT_MS)
  if (response !== TIMED_OUT) return response
  after(lookup)
  return ludError('Payment outcome is still being resolved', true)
}

/**
 * Resolves an attempt from `lookup_invoice`. Publishes no payment.
 *
 * @param neverSent the listener's journal says nothing was sent. That closes the
 *   attempt, unless the wallet has a record of the payment.
 */
async function settleFromLookup(
  attempt: CardPaymentAttempt,
  neverSent = false
): Promise<NextResponse> {
  const wallet = await prisma.remoteWallet.findUnique({
    where: { id: attempt.walletId },
    select: { id: true, userId: true, type: true, config: true }
  })
  if (!wallet || wallet.type !== 'NWC') {
    return neverSent
      ? closeNotStarted(attempt)
      : ludError('Payment outcome is still being resolved', true)
  }

  let result: Awaited<ReturnType<typeof lookupDirectNwcPayment>> = null
  try {
    const { config } = driverForWallet(wallet)
    result = await lookupDirectNwcPayment(
      (config as { connectionString: string }).connectionString,
      attempt.paymentHash
    )
    if (result === 'rejected') {
      const transitioned = await rejectCardPaymentAttempt(
        attempt.id,
        'LOOKUP_REJECTED',
        attempt.transport
      )
      if (transitioned)
        recordFailure(attempt, wallet.type, 'Wallet lookup rejected payment')
      return transitioned
        ? ludError('Payment was rejected')
        : responseFromCurrentAttempt(attempt.id)
    }
    if (result && result !== 'recorded') {
      return handleSuccess(
        attempt,
        // The transport that paid, not the one this lookup went through.
        { ...result, transport: attempt.transport },
        wallet.type
      )
    }
  } catch (error) {
    logger.warn(
      { err: error, requestId: attempt.requestId },
      'Card payment lookup failed'
    )
  }
  if (neverSent && !result) return closeNotStarted(attempt)
  return ludError('Payment outcome is still being resolved', true)
}

async function handleSuccess(
  attempt: CardPaymentAttempt,
  result: PayInvoiceResult,
  walletType: RemoteWalletType
): Promise<NextResponse> {
  if (!preimageMatchesPaymentHash(result.preimage, attempt.paymentHash)) {
    logger.error(
      { requestId: attempt.requestId },
      'Card payment returned an invalid preimage'
    )
    await markCardPaymentUnknown(
      attempt.id,
      'PREIMAGE_HASH_MISMATCH',
      result.transport ?? attempt.transport
    )
    return ludError('Payment outcome is still being resolved', true)
  }

  try {
    const transitioned = await succeedCardPaymentAttempt(
      attempt,
      result,
      attempt.transport
    )
    if (transitioned === 'after_rejection') {
      await reportSettledAfterRejection(attempt, 'card_tap')
    }
    if (transitioned) {
      recordSuccess(attempt, walletType, result.transport ?? attempt.transport)
    }
    return transitioned ? ludSuccess() : responseFromCurrentAttempt(attempt.id)
  } catch (error) {
    logger.error(
      { err: error, requestId: attempt.requestId },
      'Card payment result could not be persisted'
    )
    reportError(error, 'card-pay')
    await markCardPaymentUnknown(
      attempt.id,
      'PAYMENT_PERSISTENCE_ERROR',
      result.transport ?? attempt.transport
    ).catch(err => {
      reportError(err, 'card-pay')
      return false
    })
    return ludError('Payment outcome is still being resolved', true)
  }
}

async function handleDispatchError(
  attempt: CardPaymentAttempt,
  error: unknown,
  walletType: RemoteWalletType
): Promise<NextResponse> {
  // A wallet's own error reply proves nothing was sent only for the pre-flight
  // codes. Any other is not proof of failure, so the attempt stays open until a
  // lookup or a `payment_sent` event settles it.
  const ambiguous =
    error instanceof PaymentRejectedError &&
    preFlightRejectionCode(error) === null
  if (error instanceof PaymentRejectedError && !ambiguous) {
    const transitioned = await rejectCardPaymentAttempt(
      attempt.id,
      stableErrorCode(error.code ?? 'WALLET_REJECTED'),
      error.transport ?? attempt.transport
    )
    if (transitioned) {
      recordFailure(
        attempt,
        walletType,
        error.message,
        error.transport ?? attempt.transport
      )
    }
    return transitioned
      ? ludError('Payment was rejected')
      : responseFromCurrentAttempt(attempt.id)
  }

  const outcomeUnknown =
    ambiguous || error instanceof PaymentOutcomeUnknownError
  const transport =
    ambiguous || error instanceof PaymentOutcomeUnknownError
      ? (error.transport ?? attempt.transport)
      : attempt.transport
  const transitioned = await markCardPaymentUnknown(
    attempt.id,
    ambiguous
      ? WALLET_ERROR_UNPROVEN
      : outcomeUnknown
        ? 'PAYMENT_OUTCOME_UNKNOWN'
        : 'PAYMENT_DISPATCH_ERROR',
    transport
  )
  // Most of these are ordinary failures. Asking the wallet now, behind the
  // answer, settles them as soon as the wallet says "failed".
  if (ambiguous && transitioned) {
    after(settleFromLookup({ ...attempt, transport }))
  }
  if (outcomeUnknown) {
    // A slow wallet, resolved later by lookup: expected, so a warn log (Sentry
    // Logs) rather than an issue (LAWALLET-WEB-11).
    logger.warn(
      { err: error, requestId: attempt.requestId, transport },
      'Card payment outcome is unknown'
    )
  } else {
    logger.error(
      { err: error, requestId: attempt.requestId, transport },
      'Card payment dispatch failed'
    )
    reportError(error, 'card-pay', 'warning')
  }
  return transitioned
    ? ludError('Payment outcome is still being resolved', true)
    : responseFromCurrentAttempt(attempt.id)
}

async function responseFromCurrentAttempt(
  attemptId: string
): Promise<NextResponse> {
  const current = await prisma.cardPaymentAttempt.findUnique({
    where: { id: attemptId },
    select: { status: true }
  })
  if (current?.status === 'SUCCEEDED') return ludSuccess()
  if (current?.status === 'REJECTED') {
    return ludError('Payment was rejected')
  }
  return ludError('Payment outcome is still being resolved', true)
}

async function findExactAttempt(
  cardId: string,
  counter: number,
  invoice: ReturnType<typeof parseCardPaymentInvoice>
): Promise<CardPaymentAttempt | null> {
  const attempt = await prisma.cardPaymentAttempt.findUnique({
    where: { cardId_counter: { cardId, counter } }
  })
  return attempt &&
    attempt.paymentHash.toLowerCase() === invoice.paymentHash &&
    attempt.bolt11 === invoice.bolt11 &&
    sameAmountMsats(attempt.amountMsats, invoice.amountMsats)
    ? attempt
    : null
}

function sameAmountMsats(stored: bigint | number, expected: number): boolean {
  return BigInt(stored) === BigInt(expected)
}

function amountSats(amountMsats: bigint | number): number {
  return Number(amountMsats) / 1000
}

function recordSuccess(
  attempt: CardPaymentAttempt,
  walletType: RemoteWalletType,
  transport: CardPaymentTransport = attempt.transport
): void {
  logActivity.fireAndForget({
    category: 'CARD',
    event: ActivityEvent.CARD_PAYMENT,
    message: `Card payment of ${amountSats(attempt.amountMsats)} sats`,
    metadata: activityMetadata(attempt, walletType, 'success', transport)
  })
  eventBus.emit({ type: 'cards:updated', timestamp: Date.now() })
}

function recordFailure(
  attempt: CardPaymentAttempt,
  walletType: RemoteWalletType,
  error?: string,
  transport: CardPaymentTransport = attempt.transport
): void {
  logActivity.fireAndForget({
    category: 'CARD',
    event: ActivityEvent.CARD_PAYMENT,
    level: 'ERROR',
    message: `Card payment failed (${amountSats(attempt.amountMsats)} sats)`,
    metadata: {
      ...activityMetadata(attempt, walletType, 'failed', transport),
      error: error ?? 'Wallet rejected payment'
    }
  })
  eventBus.emit({ type: 'cards:updated', timestamp: Date.now() })
}

function activityMetadata(
  attempt: CardPaymentAttempt,
  walletType: RemoteWalletType,
  status: 'success' | 'failed',
  transport: CardPaymentTransport
): Record<string, unknown> {
  return {
    cardId: attempt.cardId,
    requestId: attempt.requestId,
    amountSats: amountSats(attempt.amountMsats),
    amountMsats: Number(attempt.amountMsats),
    status,
    walletType,
    walletId: attempt.walletId,
    transport,
    bolt11: attempt.bolt11,
    paymentHash: attempt.paymentHash
  }
}

function stableErrorCode(value: string | undefined): string {
  const normalized = (value ?? 'WALLET_REJECTED')
    .toUpperCase()
    .replace(/[^A-Z0-9_:-]/g, '_')
  return normalized.slice(0, 120) || 'WALLET_REJECTED'
}

function ludSuccess(): NextResponse {
  return NextResponse.json({ status: 'OK' } satisfies LUD03CallbackSuccess, {
    headers: { 'Access-Control-Allow-Origin': '*' }
  })
}

function ludError(reason: string, retry = false): NextResponse {
  return NextResponse.json(
    { status: 'ERROR', reason } satisfies LUD03CallbackError,
    {
      headers: {
        'Access-Control-Allow-Origin': '*',
        ...(retry ? { 'Retry-After': '1' } : {})
      }
    }
  )
}
