import { after, NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateWithPermission } from '@/lib/auth/unified-auth'
import { Permission } from '@/lib/auth/permissions'
import { withErrorHandling } from '@/types/server/error-handler'
import {
  ConflictError,
  NotFoundError,
  ValidationError
} from '@/types/server/errors'
import { ActivityEvent, logActivity } from '@/lib/activity-log'
import { getProxySettlementConfig } from '@/lib/proxy/config'
import { reconcileProxyPayments } from '@/lib/proxy/reconcile'
import { ASK_WALLET_AGAIN } from '@/lib/proxy/source-settlement'

export const POST = withErrorHandling(
  async (
    request: NextRequest,
    { params }: { params: Promise<{ id: string }> }
  ) => {
    const { pubkey } = await authenticateWithPermission(
      request,
      Permission.SETTINGS_WRITE
    )
    const { id } = await params
    if (!id) throw new ValidationError('Payment id is required')
    // Without a credential the pass can only fail, and leave the payment open.
    const config = await getProxySettlementConfig().catch(() => null)
    if (!config) {
      throw new ConflictError('Set a readable proxy NWC credential first')
    }
    const unleased = {
      OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: new Date() } }]
    }
    const data = {
      nextRetryAt: new Date(),
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: null
    }
    let expired = false
    let updated = await prisma.proxyPayment.updateMany({
      where: {
        id,
        status: {
          in: [
            'PENDING_INBOUND',
            'READY_TO_FORWARD',
            'FORWARDING',
            'RECEIPT_PENDING',
            'BLOCKED'
          ]
        },
        ...unleased
      },
      data
    })
    if (updated.count === 0) {
      // The wallet is asked again whether the payer paid. If not, it expires
      // again.
      updated = await prisma.proxyPayment.updateMany({
        where: { id, status: 'EXPIRED', ...unleased },
        data: { ...data, ...ASK_WALLET_AGAIN }
      })
      expired = updated.count > 0
    }
    if (updated.count === 0) {
      const exists = await prisma.proxyPayment.findUnique({ where: { id } })
      if (!exists) throw new NotFoundError('Proxy payment not found')
      throw new ValidationError(
        'Payment is completed or currently being reconciled'
      )
    }
    logActivity.fireAndForget({
      category: 'NWC',
      event: ActivityEvent.PROXY_FORWARD_RETRY_REQUESTED,
      level: expired ? 'WARN' : 'INFO',
      message: `Administrator retried ${expired ? 'an expired' : 'a'} proxy payment`,
      metadata: { proxyPaymentId: id, expired, requestedBy: pubkey }
    })
    after(async () => {
      await reconcileProxyPayments({ ids: [id] })
    })
    return NextResponse.json({ accepted: true, id })
  }
)
