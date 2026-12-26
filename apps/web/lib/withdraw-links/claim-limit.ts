import {
  getClientIp,
  rateLimit,
  RateLimitPresets
} from '@/lib/middleware/rate-limit'
import { hashToken } from './token'

/**
 * The budget of a claim attempt, from the page or a wallet: a wide one per
 * address, then a narrow one per address and link. Behind a proxy that hides
 * the client address (Umbrel's gateway) everyone shares one address, and with
 * the narrow budget alone on it ten strangers' claims would lock out the rest.
 *
 * The address budget comes first and counts every attempt: `token` is whatever
 * the caller sent, so on its own a budget keyed on it could be reset at will.
 * The key holds the token's hash, because it may be stored in Redis.
 *
 * @throws {TooManyRequestsError} When either budget is used up.
 */
export async function limitClaimAttempts(
  request: Request,
  token: string
): Promise<void> {
  await rateLimit(request, RateLimitPresets.withdrawLinkClaim)
  await rateLimit(request, {
    ...RateLimitPresets.withdrawLinkClaimPerLink,
    identifier: `${getClientIp(request)}:${hashToken(token)}`
  })
}
