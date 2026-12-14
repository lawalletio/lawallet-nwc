import { resolveAccountId } from '@/lib/auth/account'
import { authenticate } from '@/lib/auth/unified-auth'
import { NotFoundError } from '@/types/server/errors'

/** The signed-in caller's account id (any role: links are per-user). */
export async function requireAccountId(request: Request): Promise<string> {
  const auth = await authenticate(request)
  const userId = await resolveAccountId(auth.pubkey)
  if (!userId) throw new NotFoundError('User not found')
  return userId
}
