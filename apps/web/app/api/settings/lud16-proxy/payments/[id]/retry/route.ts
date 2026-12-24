import { after, NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { authenticateWithPermission } from '@/lib/auth/unified-auth'
import { Permission } from '@/lib/auth/permissions'
import { withErrorHandling } from '@/types/server/error-handler'
import { NotFoundError, ValidationError } from '@/types/server/errors'
import { reconcileProxyPayments } from '@/lib/proxy/reconcile'

export const POST = withErrorHandling(
  async (
    request: NextRequest,
    { params }: { params: Promise<{ id: string }> }
  ) => {
    await authenticateWithPermission(request, Permission.SETTINGS_WRITE)
    const { id } = await params
    if (!id) throw new ValidationError('Payment id is required')
    const unleased = {
      OR: [{ leaseExpiresAt: null }, { leaseExpiresAt: { lt: new Date() } }]
    }
    const data = {
      nextRetryAt: new Date(),
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: null
    }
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
      // An expired payment goes back to the first stage, where the wallet is
      // asked again whether the payer paid. Unpaid, it expires again.
      updated = await prisma.proxyPayment.updateMany({
        where: { id, status: 'EXPIRED', ...unleased },
        data: { ...data, status: 'PENDING_INBOUND' }
      })
    }
    if (updated.count === 0) {
      const exists = await prisma.proxyPayment.findUnique({ where: { id } })
      if (!exists) throw new NotFoundError('Proxy payment not found')
      throw new ValidationError(
        'Payment is completed or currently being reconciled'
      )
    }
    after(async () => {
      await reconcileProxyPayments({ ids: [id] })
    })
    return NextResponse.json({ accepted: true, id })
  }
)
