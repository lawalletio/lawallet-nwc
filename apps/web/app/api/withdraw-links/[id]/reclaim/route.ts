import { NextResponse } from 'next/server'
import { validateParams } from '@/lib/validation/middleware'
import { idParam } from '@/lib/validation/schemas'
import { reclaimWithdrawLink } from '@/lib/withdraw-links/manage'
import { requireAccountId } from '@/lib/withdraw-links/owner'
import { toOwnerDto } from '@/lib/withdraw-links/status'
import { withErrorHandling } from '@/types/server/error-handler'

export const dynamic = 'force-dynamic'

/**
 * `POST /api/withdraw-links/{id}/reclaim` — void an unclaimed link. 409 while
 * a claim is in progress (its payment may already be on the way) or once paid.
 */
export const POST = withErrorHandling(
  async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
    const userId = await requireAccountId(request)
    const { id } = validateParams(await params, idParam)
    return NextResponse.json(toOwnerDto(await reclaimWithdrawLink(id, userId)))
  }
)
