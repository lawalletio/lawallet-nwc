import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { logger } from '@/lib/logger'
import { buildErrorResponse } from '@/types/server/api-response'
import { withErrorHandling } from '@/types/server/error-handler'
import {
  ApiError,
  ConflictError,
  NotFoundError,
  ServiceUnavailableError,
  ValidationError
} from '@/types/server/errors'
import { authenticate } from '@/lib/auth/unified-auth'
import { resolveAccountByPubkey } from '@/lib/auth/account'
import { validateBody, validateParams } from '@/lib/validation/middleware'
import { sendVoucherSchema, voucherIdParam } from '@/lib/validation/schemas'
import { checkRequestLimits } from '@/lib/middleware/request-limits'
import { rateLimit, RateLimitPresets } from '@/lib/middleware/rate-limit'
import { eventBus } from '@/lib/events/event-bus'
import { toVoucherDto, voucherSelect } from '@/lib/vouchers/dto'
import { fetchVoucherStatus } from '@/lib/vouchers/status'
import { deliverVoucher } from '@/lib/vouchers/deliver'
import {
  nextVoucherStatus,
  TRANSFER_SETTLE_MS
} from '@/lib/vouchers/transition'
import type { VoucherStatus } from '@/lib/validation/schemas'

export const dynamic = 'force-dynamic'
export const revalidate = 0

/**
 * POST /api/wallet/vouchers/[id]/send
 *
 * Hand a coupon to a lightning address. The recipient's wallet swaps the nonce
 * at the coupon service to take it; we only learn the outcome.
 *
 * Irreversible by construction, and the ordering reflects that:
 *
 * - `MINTED -> TRANSFER_PENDING` is a **conditional** update, so an honest
 *   double-send cannot start two deliveries of one nonce.
 * - On an explicit refusal we re-read the *service*, not the answer. A
 *   recipient can swap the nonce and then reply `ERROR`, and no ordering fixes
 *   that — the service is the only authority on who holds the coupon now.
 * - Once the voucher was posted, `minted` does not make it sendable again right
 *   away: the recipient's swap may still be on its way. The status refresh does
 *   it, after `TRANSFER_SETTLE_MS`.
 * - The row is never deleted. It is the only record of where the coupon went.
 */
export const POST = withErrorHandling(
  async (request: Request, ctx: { params: Promise<{ id: string }> }) => {
    await checkRequestLimits(request, 'json')
    const { pubkey } = await authenticate(request)
    const { id } = validateParams(await ctx.params, voucherIdParam)
    await rateLimit(request, {
      ...RateLimitPresets.sensitive,
      bucket: 'voucher-send',
      identifier: pubkey
    })

    const body = await validateBody(request, sendVoucherSchema)
    const account = await resolveAccountByPubkey(pubkey)
    if (!account) throw new NotFoundError('Voucher not found')

    const voucher = await prisma.voucher.findFirst({
      where: { id, userId: account.id },
      select: { ...voucherSelect, userId: true }
    })
    if (!voucher) throw new NotFoundError('Voucher not found')
    if (!voucher.refreshUrl) {
      throw new ValidationError(
        'This coupon service does not support transfers'
      )
    }

    // Claim the send. Zero rows means somebody already started one, or the
    // coupon is no longer live — either way this request must not proceed.
    // The stamp dates this attempt: see TRANSFER_SETTLE_MS.
    const sentAt = new Date()
    const claimed = await prisma.voucher.updateMany({
      where: { id: voucher.id, status: 'MINTED' },
      data: { status: 'TRANSFER_PENDING', statusCheckedAt: sentAt }
    })
    if (claimed.count === 0) {
      throw new ConflictError('This voucher is not available to send')
    }
    eventBus.emit({ type: 'vouchers:updated', timestamp: Date.now() })

    let outcome
    try {
      outcome = await deliverVoucher({
        address: body.address,
        nonce: voucher.nonce,
        voucherEvent: voucher.voucherEvent,
        comment: body.comment
      })
    } catch (err) {
      // The voucher was never posted, so nobody can be swapping it: this send
      // just ends, whether or not the coupon service answers.
      await prisma.voucher.updateMany({
        where: {
          id: voucher.id,
          status: 'TRANSFER_PENDING',
          statusCheckedAt: sentAt
        },
        data: { status: 'MINTED', statusCheckedAt: voucher.statusCheckedAt }
      })
      eventBus.emit({ type: 'vouchers:updated', timestamp: Date.now() })
      logger.warn(
        { voucherId: voucher.id, err: String(err) },
        'Voucher delivery failed'
      )
      // An ApiError carries our own words, such as "does not accept vouchers".
      throw err instanceof ApiError
        ? err
        : new ServiceUnavailableError('Could not reach the recipient')
    }

    if (outcome.status !== 'ACCEPTED') {
      // Neither a refusal nor silence proves we still hold it. Ask the service.
      const settled = await settleFromService({ ...voucher, sentAt })
      eventBus.emit({ type: 'vouchers:updated', timestamp: Date.now() })
      logger.warn(
        {
          voucherId: voucher.id,
          outcome: outcome.status,
          settled,
          // Our own words only: a refusal carries the recipient's text.
          err: outcome.status === 'UNKNOWN' ? outcome.reason : undefined
        },
        'Voucher delivery was not accepted'
      )
      const next =
        settled === 'TRANSFERRED'
          ? '. The coupon has already moved'
          : settled === 'TRANSFER_PENDING'
            ? `. It may still arrive: refresh its status in ${TRANSFER_SETTLE_MS / 1000} seconds before sending it again`
            : ''
      if (outcome.status === 'ERROR') {
        // Answered, not thrown: a thrown error is written to the log and the
        // activity log, and the recipient wrote this text knowing the code.
        return NextResponse.json(
          buildErrorResponse(
            `Recipient refused the voucher: ${outcome.reason}${next}`,
            'SERVICE_UNAVAILABLE'
          ),
          { status: 503 }
        )
      }
      throw new ServiceUnavailableError(
        `The recipient did not confirm the voucher${next}`
      )
    }

    const updated = await prisma.voucher.update({
      where: { id: voucher.id },
      data: {
        status: 'TRANSFERRED',
        transferredTo: body.address,
        statusCheckedAt: new Date()
      },
      select: voucherSelect
    })
    eventBus.emit({ type: 'vouchers:updated', timestamp: Date.now() })

    return NextResponse.json({ voucher: toVoucherDto(updated) })
  }
)

/**
 * Ask the coupon service what happened to a posted voucher and write that down.
 *
 * Used whenever the recipient did not accept, because that is not evidence: only the service knows whether the nonce is still live. Without a final answer
 * the row stays TRANSFER_PENDING, and a later refresh settles it.
 *
 * The write is conditioned on this send's own stamp, so it can only settle the
 * attempt it asked about.
 */
async function settleFromService(send: {
  id: string
  claimUrl: string
  nonce: string
  sentAt: Date
}): Promise<VoucherStatus> {
  // Stay pending unless the service says otherwise. Defaulting to MINTED on an
  // ambiguous answer would re-open a nonce that may already have been burned
  // and let it be sent twice; a pending row is recoverable by the next status
  // refresh, a double-send is not.
  let status: VoucherStatus = 'TRANSFER_PENDING'
  try {
    const report = await fetchVoucherStatus(send)
    // `minted` right after posting it only means "not swapped yet".
    if (report.status && report.status !== 'MINTED') {
      status = nextVoucherStatus('TRANSFER_PENDING', report.status)
    }
  } catch {
    // Unreachable. We do not know whether the nonce is still ours.
  }

  await prisma.voucher.updateMany({
    where: {
      id: send.id,
      status: 'TRANSFER_PENDING',
      statusCheckedAt: send.sentAt
    },
    data: { status, statusCheckedAt: new Date() }
  })
  return status
}
