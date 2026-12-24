import { NextResponse } from 'next/server'
import { mockLightningAddressData } from '@/mocks/lightning-address'
import { validateRoleAuth } from '@/lib/admin-auth'
import { Role } from '@/lib/auth/permissions'
import { withErrorHandling } from '@/types/server/error-handler'

export const dynamic = 'force-dynamic'

export const GET = withErrorHandling(async (request: Request) => {
  await validateRoleAuth(request, Role.ADMIN)
  const relays = new Set<string>()

  mockLightningAddressData.forEach(addr => {
    if (addr.nwc) {
      try {
        const url = new URL(addr.nwc)
        const relayParam = url.searchParams.get('relay')
        if (relayParam) {
          relays.add(decodeURIComponent(relayParam))
        }
      } catch (error) {
        // Skip invalid URLs
      }
    }
  })

  return NextResponse.json(Array.from(relays))
})
