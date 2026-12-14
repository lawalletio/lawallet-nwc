import { NextResponse } from 'next/server'
import { resolveApiUrl } from '@/lib/public-url'
import { validateParams } from '@/lib/validation/middleware'
import { idParam } from '@/lib/validation/schemas'
import { loadOwnedLink, toDetailDto } from '@/lib/withdraw-links/manage'
import { requireAccountId } from '@/lib/withdraw-links/owner'
import { reconcileWithdrawLink } from '@/lib/withdraw-links/reconcile'
import { withErrorHandling } from '@/types/server/error-handler'

export const dynamic = 'force-dynamic'

/** `GET /api/withdraw-links/{id}` — one of the caller's links, with its share URLs. */
export const GET = withErrorHandling(
  async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
    const userId = await requireAccountId(request)
    const { id } = validateParams(await params, idParam)
    const link = await reconcileWithdrawLink(await loadOwnedLink(id, userId))
    return NextResponse.json(toDetailDto(link, await resolveApiUrl(request)))
  }
)
