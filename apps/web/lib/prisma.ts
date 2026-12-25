import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from './generated/prisma'
import { getConfig } from './config'
import { getEnv } from './config/env'
import { createLogger } from './logger'

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined
}

const log = createLogger({ module: 'prisma' })

/**
 * Serverless instances each hold their own pool, so a small `max` keeps a
 * burst of cold starts from exhausting Postgres connections; long-lived
 * servers can afford more. A stuck connect fails fast instead of hanging.
 *
 * Idle connections live 60s: at 10s the 15s balance poll and the listener's
 * 20s tick reconnected almost every time (~22ms `pg.connect`, on 54–85% of
 * LUD-21 verify / zap-settle / LUD-16 requests per Sentry traces). On Vercel
 * `DATABASE_URL` is Neon's `-pooler` host, so a frozen instance pinning ≤3
 * client sockets for a minute costs PgBouncer nothing.
 *
 * `query_timeout` is client-side (pg rejects the call; it does not cancel the
 * statement), so it also works through PgBouncer, where a `statement_timeout`
 * startup parameter does not. Without it one hung statement holds a third of
 * the Vercel pool until the function is recycled. It is per statement, not per
 * transaction: the slowest legitimate ones (a whole-table backup read, a
 * 500-row retention batch) finish well inside it.
 */
export function poolConfig(env = getEnv(false)) {
  return {
    connectionString: env.DATABASE_URL,
    max: env.DATABASE_POOL_MAX ?? (process.env.VERCEL ? 3 : 10),
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 60_000,
    keepAlive: true,
    query_timeout: 10_000
  }
}

/** What this module reads of pg's pool and of the clients it hands back. */
interface Pool {
  waitingCount: number
  on(
    event: 'release',
    listener: (
      err: unknown,
      client: {
        getTransactionStatus(): string | null
        end(): Promise<void>
      }
    ) => void
  ): unknown
}

export function createClient(config = poolConfig()) {
  const env = getEnv(false)
  const adapter = new PrismaPg(config)

  // The adapter builds the pg pool itself and only hands it out on connect;
  // keep a reference so a slow query can say whether callers were queueing
  // for a connection (pool exhausted) or the statement itself was slow.
  let pool: Pool | undefined
  const connect = adapter.connect.bind(adapter)
  adapter.connect = async () => {
    const connected = await connect()
    pool = connected.underlyingDriver() as Pool
    // A statement that times out inside a transaction is still running on the
    // server, so the ROLLBACK queued behind it times out too and is never
    // sent, and the adapter then hands the connection back as if it were
    // clean. Its next user would write inside that abandoned transaction:
    // lost when the connection closes, or committed along with the abandoned
    // statements by the next COMMIT. A connection that comes back anywhere
    // but idle ('I') is closed instead; the server rolls it back.
    pool.on('release', (_err, client) => {
      if (client.getTransactionStatus() !== 'I') client.end().catch(() => {})
    })
    return connected
  }

  // Queries log at debug (invisible at the default info level); anything
  // slower than SLOW_QUERY_THRESHOLD_MS escalates to warn so slow queries
  // surface in production logs without enabling debug noise. 0 disables.
  // With neither on, Prisma isn't asked to emit query events at all.
  const slowMs = env.SLOW_QUERY_THRESHOLD_MS
  // Optional call: several test suites stub the logger without it.
  const debug = log.isLevelEnabled?.('debug') ?? false
  if (!debug && slowMs <= 0) return new PrismaClient({ adapter })

  const client = new PrismaClient({
    adapter,
    log: [{ emit: 'event', level: 'query' }]
  })

  client.$on('query', event => {
    const slow = slowMs > 0 && event.duration >= slowMs
    if (!slow && !debug) return

    const entry = {
      query: event.query,
      durationMs: event.duration,
      target: event.target
    }
    if (slow)
      log.warn(
        { ...entry, poolWaiting: pool?.waitingCount },
        'prisma.slow_query'
      )
    else log.debug(entry, 'prisma.query')
  })

  return client
}

/**
 * Singleton Prisma client. In dev/test we cache it on `globalThis` so Next.js
 * hot reload doesn't open a new connection per module reload; production
 * doesn't re-export so each instance gets its own client.
 */
export const prisma = globalForPrisma.prisma ?? createClient()

const config = getConfig(false) // Use non-strict mode to avoid build-time errors
if (!config.isProduction) globalForPrisma.prisma = prisma
