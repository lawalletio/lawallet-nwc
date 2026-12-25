import { validateNip98 } from '@/lib/nip98'
import { ApiError, AuthenticationError } from '@/types/server/errors'

/**
 * Validates NIP-98 authentication only (without checking root permissions)
 * Used for endpoints that need authentication but have custom authorization logic
 * @param request - The incoming request
 * @returns Promise<string> - The authenticated pubkey if valid
 * @throws AuthenticationError
 */
export async function validateNip98Auth(request: Request): Promise<string> {
  try {
    const { pubkey } = await validateNip98(request)
    return pubkey
  } catch (error) {
    // An outage or a missing public address is not a bad credential.
    if (error instanceof ApiError && error.statusCode === 503) throw error
    throw new AuthenticationError()
  }
}
