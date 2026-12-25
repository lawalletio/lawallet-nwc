import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { prisma } from '@/lib/prisma'
import { checkRequestLimits } from '@/lib/middleware/request-limits'
import { authenticateWithPermission } from '@/lib/auth/unified-auth'
import { Permission } from '@/lib/auth/permissions'
import {
  normalizeDomainProbeInput,
  probeDomainRouting
} from '@/lib/domain-onboarding'
import { eventBus } from '@/lib/events/event-bus'
import { withErrorHandling } from '@/types/server/error-handler'
import { ValidationError } from '@/types/server/errors'
import { invalidateHotSettingsCache } from '@/lib/settings'

const domainProbeBodySchema = z.object({
  domain: z.string().min(1),
  endpoint: z.string().optional(),
  apiGatewayEndpoint: z.string().optional()
})

export const POST = withErrorHandling(async (request: NextRequest) => {
  await checkRequestLimits(request, 'json')
  await authenticateWithPermission(request, Permission.SETTINGS_WRITE)

  const rawBody = await request.json().catch(() => null)
  const parsed = domainProbeBodySchema.safeParse(rawBody)
  if (!parsed.success) {
    throw new ValidationError(
      'Invalid domain probe request',
      parsed.error.flatten()
    )
  }

  // The probe normalizes again and throws a plain Error on a bad domain,
  // which would surface as a 500 with its message lost.
  try {
    normalizeDomainProbeInput(parsed.data)
  } catch (error) {
    throw new ValidationError((error as Error).message)
  }

  const result = await probeDomainRouting(parsed.data)

  // `domain_verified` describes the instance's own domain. Probing any other
  // one (a typo, a candidate not saved yet) must not flip it.
  const configured = await prisma.settings.findUnique({
    where: { name: 'domain' }
  })
  if (configured?.value.trim().toLowerCase() === result.domain) {
    const domainVerified = result.status === 'ready'
    await prisma.settings.upsert({
      where: { name: 'domain_verified' },
      update: { value: domainVerified ? 'true' : 'false' },
      create: {
        name: 'domain_verified',
        value: domainVerified ? 'true' : 'false'
      }
    })
    invalidateHotSettingsCache()
    eventBus.emit({ type: 'settings:updated', timestamp: Date.now() })
  }

  return NextResponse.json(result)
})
