import { PrismaPg } from '@prisma/adapter-pg'
import { vi } from 'vitest'
import type { PrismaClient } from '@/lib/generated/prisma'

/**
 * The app's own client and pool options on a single connection, except that it
 * stops waiting for a statement after a second.
 *
 * `bePatient` lifts that limit for the connections opened from then on. Call it
 * once the timeout under test has happened: what follows has to succeed, and a
 * slow disk can hold a COMMIT for over a second. The connection that timed out
 * must have been closed by then; if the pool kept it, it keeps its short limit.
 */
export async function createImpatientClient(
  connectionString: string
): Promise<{ db: PrismaClient; bePatient: () => void }> {
  const { createClient, poolConfig } =
    await vi.importActual<typeof import('@/lib/prisma')>('@/lib/prisma')
  const connect = vi.spyOn(PrismaPg.prototype, 'connect')
  const db = createClient({
    ...poolConfig(),
    connectionString,
    max: 1,
    query_timeout: 1_000
  })
  await db.$connect()
  const adapter = await connect.mock.results[0].value
  connect.mockRestore()
  // The pool hands these options to every connection it opens.
  const { options } = adapter.underlyingDriver()
  return { db, bePatient: () => (options.query_timeout = 0) }
}
