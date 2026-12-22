import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { getSettings } from '@/lib/settings'
import { withErrorHandling } from '@/types/server/error-handler'
import { ServiceUnavailableError, ValidationError } from '@/types/server/errors'
import { authenticate } from '@/lib/auth/unified-auth'
import { resolveAccountByPubkey } from '@/lib/auth/account'
import { requireUserAddressRegistration } from '@/lib/auth/paid-registration-guard'
import { validateBody } from '@/lib/validation/middleware'
import { checkRequestLimits } from '@/lib/middleware/request-limits'
import { createInvoiceSchema } from '@/lib/validation/schemas'
import { eventBus } from '@/lib/events/event-bus'
import {
  ActivityEvent,
  invoiceLogMetadata,
  logActivity
} from '@/lib/activity-log'
import { logger } from '@/lib/logger'
import { extractPaymentHash } from '@/lib/invoice-utils'
import { resolveInvoice } from '@/lib/lnurl-probe'
import { rateLimit, RateLimitPresets } from '@/lib/middleware/rate-limit'

export const dynamic = 'force-dynamic'
// Minting goes out to a third-party Lightning Address provider twice (metadata
// + callback), each leg retried once. Give the handler room for that worst case
// rather than letting the platform's default cut a slow provider off mid-mint.
export const maxDuration = 60

export const POST = withErrorHandling(async (request: NextRequest) => {
  await checkRequestLimits(request, 'json')
  const { pubkey, role } = await authenticate(request)
  // Each call mints an invoice on the operator's address.
  await rateLimit(request, {
    ...RateLimitPresets.lnurlProbe,
    identifier: `invoice-mint:${pubkey}`
  })
  const body = await validateBody(request, createInvoiceSchema)

  // Resolve the user (any linked pubkey maps to the owning account)
  const user = await resolveAccountByPubkey(pubkey)
  if (!user) {
    throw new ValidationError('User not found')
  }

  // Purpose-specific validation. Both registration (primary claim) and
  // wallet-address (secondary claim) mint a bolt11 for a requested username
  // and must fail fast if self-service registration is disabled or the
  // username is already taken.
  const mintsAddress =
    body.purpose === 'registration' || body.purpose === 'wallet-address'
  if (mintsAddress) {
    await requireUserAddressRegistration(role)

    const username = body.metadata?.username
    if (!username) {
      throw new ValidationError('Username is required')
    }

    // Check username availability
    const existing = await prisma.lightningAddress.findUnique({
      where: { username }
    })
    if (existing) {
      throw new ValidationError('Username is already taken')
    }
  }

  // Load registration settings
  const settings = await getSettings([
    'registration_ln_address',
    'registration_price',
    'registration_ln_enabled'
  ])

  const lnAddress = settings.registration_ln_address
  const price = parseInt(settings.registration_price || '21', 10)
  const enabled = settings.registration_ln_enabled === 'true'

  // If no LN address configured or not enabled, registration is free
  if (!lnAddress || !enabled) {
    return NextResponse.json({ free: true })
  }

  // Generate invoice from the platform's lightning address
  const description = mintsAddress
    ? `LaWallet ${body.purpose === 'registration' ? 'registration' : 'address'}: ${body.metadata?.username}`
    : `LaWallet invoice`

  // Anything that goes wrong from here is the *instance's* payment provider
  // failing, not a bad request from the caller: the client asked for an invoice
  // correctly and there is nothing it can fix. Surfacing it as 503 lets the UI
  // say "try again" honestly, and keeps a provider outage out of the 4xx bucket
  // operators watch for client bugs.
  let bolt11: string
  let verify: string | undefined
  try {
    ;({ bolt11, verify } = await resolveInvoice(lnAddress, price, description))
  } catch (err) {
    logger.warn(
      {
        lnAddress,
        price,
        error: err instanceof Error ? err.message : String(err)
      },
      'Registration invoice mint failed'
    )
    throw new ServiceUnavailableError(
      err instanceof Error
        ? err.message
        : 'Could not reach the payment provider'
    )
  }

  // Defense in depth: the save-time probe asserted LUD-21 support, but an
  // upstream provider can regress. Fail closed here instead of letting the
  // client advance to a payment screen that can't detect settlement.
  if (!verify) {
    throw new ServiceUnavailableError(
      'Payment provider no longer supports LUD-21 verify; registration temporarily unavailable — contact the operator.'
    )
  }

  const paymentHash = extractPaymentHash(bolt11)
  if (!paymentHash) {
    throw new ServiceUnavailableError(
      'Could not extract payment hash from invoice'
    )
  }

  // Default expiry: 10 minutes
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000)

  // Store in database. The Prisma enum uses SCREAMING_SNAKE_CASE
  // (`REGISTRATION`, `WALLET_ADDRESS`); map the client's kebab-case
  // string once here rather than scattering the conversion around.
  const purposeToEnum = {
    registration: 'REGISTRATION',
    'wallet-address': 'WALLET_ADDRESS'
  } as const
  const invoice = await prisma.invoice.create({
    data: {
      bolt11,
      paymentHash,
      amountSats: price,
      description,
      purpose: purposeToEnum[body.purpose],
      metadata: body.metadata ?? undefined,
      status: 'PENDING',
      userId: user.id,
      expiresAt
    }
  })

  eventBus.emit({
    type: 'invoices:updated',
    timestamp: Date.now(),
    userId: user.id
  })

  logActivity.fireAndForget({
    category: 'INVOICE',
    event: ActivityEvent.INVOICE_GENERATED,
    message: `Invoice generated (${invoice.amountSats} sats, ${invoice.purpose})`,
    userId: user.id,
    metadata: invoiceLogMetadata(invoice)
  })

  return NextResponse.json({
    id: invoice.id,
    bolt11: invoice.bolt11,
    paymentHash: invoice.paymentHash,
    amountSats: invoice.amountSats,
    verify,
    expiresAt: invoice.expiresAt.toISOString()
  })
})
