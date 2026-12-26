import { NextResponse } from 'next/server'
import type { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { withErrorHandling } from '@/types/server/error-handler'
import { AuthenticationError, NotFoundError } from '@/types/server/errors'
import { authenticate } from '@/lib/auth/unified-auth'
import { resolveAccountByPubkey } from '@/lib/auth/account'
import { validateBody, validateParams } from '@/lib/validation/middleware'
import { checkRequestLimits } from '@/lib/middleware/request-limits'
import { rateLimit, RateLimitPresets } from '@/lib/middleware/rate-limit'
import { walletAddressUsernameParam } from '@/lib/validation/schemas'
import { eventBus } from '@/lib/events/event-bus'
import { ActivityEvent, logActivity } from '@/lib/activity-log'
import { writeBip353Record, type Bip353Feature } from '@/lib/silent-payments'
import { logger } from '@/lib/logger'

type Ctx = { params: Promise<{ username: string }> }

/** One BIP-353 instruction stored on the address and published in DNS. */
interface Bip353Field {
  /** LightningAddress column, also the response key. */
  column: 'silentPaymentAddress' | 'bolt12Offer'
  feature: Bip353Feature
  bodySchema: z.ZodType<{ address: string }>
  /** Server-side check; returns the normalized value. */
  parse: (input: string) => string
  /** Human label for the activity log. */
  label: string
}

/** Owner-only: same 404 for "missing" and "not yours". */
export async function ownedAddress(request: Request, ctx: Ctx) {
  await rateLimit(request, RateLimitPresets.sensitive)
  const { pubkey } = await authenticate(request)
  const { username } = validateParams(
    await ctx.params,
    walletAddressUsernameParam
  )
  const user = await resolveAccountByPubkey(pubkey)
  if (!user) throw new AuthenticationError('User not found')
  const address = await prisma.lightningAddress.findUnique({
    where: { username },
    select: {
      username: true,
      userId: true,
      silentPaymentAddress: true,
      bolt12Offer: true
    }
  })
  if (!address || address.userId !== user.id) {
    throw new NotFoundError('Address not found')
  }
  return address
}

/**
 * The username changed hands after our DNS write: put the record back to what
 * the current row (if any) publishes.
 * ponytail: compensation, not a lock; two racing writers can still interleave.
 * Hold a row lock across the DNS call if this ever matters in practice.
 */
async function restoreBip353Record(username: string) {
  const current = await prisma.lightningAddress.findUnique({
    where: { username },
    select: { silentPaymentAddress: true, bolt12Offer: true }
  })
  try {
    await writeBip353Record(username, {
      sp: current?.silentPaymentAddress,
      lno: current?.bolt12Offer
    })
  } catch (err) {
    logger.error({ err, username }, 'BIP-353 record restore failed')
  }
}

/**
 * PUT sets/replaces the value, DELETE clears it. The record is rewritten
 * from every stored instruction, so changing one never drops the other.
 * DNS is written first: if the provider fails, the stored value is left
 * unchanged.
 */
export function bip353Handlers(field: Bip353Field) {
  const { column } = field

  async function apply(
    address: Awaited<ReturnType<typeof ownedAddress>>,
    value: string | null,
    feature?: Bip353Feature
  ) {
    const next = { ...address, [column]: value }
    await writeBip353Record(
      address.username,
      { sp: next.silentPaymentAddress, lno: next.bolt12Offer },
      feature
    )
    // Scoped to the owner checked in `ownedAddress`: if the username was
    // deleted and re-registered meanwhile, this write must not repoint the
    // new owner's payments.
    const { count } = await prisma.lightningAddress.updateMany({
      where: { username: address.username, userId: address.userId },
      data: { [column]: value }
    })
    if (count === 0) {
      await restoreBip353Record(address.username)
      throw new NotFoundError('Address not found')
    }
    eventBus.emit({ type: 'addresses:updated', timestamp: Date.now() })
    logActivity.fireAndForget({
      category: 'ADDRESS',
      event: ActivityEvent.ADDRESS_UPDATED,
      message: value
        ? `${field.label} published for ${address.username}`
        : `${field.label} removed from ${address.username}`,
      userId: address.userId,
      metadata: { username: address.username, [column]: value }
    })
  }

  const PUT = withErrorHandling(async (request: Request, ctx: Ctx) => {
    await checkRequestLimits(request, 'json')
    const address = await ownedAddress(request, ctx)
    const body = await validateBody(request, field.bodySchema)
    const value = field.parse(body.address)
    await apply(address, value, field.feature)
    return NextResponse.json({ username: address.username, [column]: value })
  })

  const DELETE = withErrorHandling(async (request: Request, ctx: Ctx) => {
    const address = await ownedAddress(request, ctx)
    if (address[column]) await apply(address, null)
    return NextResponse.json({ username: address.username, [column]: null })
  })

  return { PUT, DELETE }
}
