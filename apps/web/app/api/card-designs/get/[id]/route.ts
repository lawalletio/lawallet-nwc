import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import type { CardDesign } from '@/types/card-design'
import { validateRoleAuth } from '@/lib/admin-auth'
import { Role } from '@/lib/auth/permissions'
import { withErrorHandling } from '@/types/server/error-handler'
import { NotFoundError } from '@/types/server/errors'
import { idParam } from '@/lib/validation/schemas'
import { validateParams } from '@/lib/validation/middleware'

export const GET = withErrorHandling(
  async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
    await validateRoleAuth(request, Role.ADMIN)
    const { id } = validateParams(await params, idParam)
    const design = await prisma.cardDesign.findUnique({
      where: { id },
      select: {
        id: true,
        imageUrl: true,
        description: true,
        createdAt: true
      }
    })

    if (!design) {
      throw new NotFoundError('Design not found')
    }

    return NextResponse.json(design as CardDesign)
  }
)
