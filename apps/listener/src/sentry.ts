// Optional, DSN-gated Sentry reporting: errors, pino logs, sampled traces.
// With no SENTRY_DSN set every export is a no-op. No PII.
import * as Sentry from '@sentry/node'
import type { ListenerEnv } from './env'
import { createLogThrottle } from './process-errors'

let initialized = false

// ponytail: small duplicate of the web app's scrub list — packages/shared is
// schemas-only, share it there if a third copy ever appears.
const PII_PATTERNS: RegExp[] = [
  /nostr\+walletconnect:\/\/[^\s"']+/gi,
  /nsec1[a-z0-9]+/gi,
  /npub1[a-z0-9]+/gi,
  /lnbc[a-z0-9]+/gi,
  /lnurl[a-z0-9]+/gi,
  /\b[0-9a-f]{64}\b/gi
]

// A run of address characters, with its domain when it is an address. Matching
// plain runs too makes the search resume after them: one that only matched
// addresses would retry from every character of a long run.
export const EMAIL_OR_RUN = /[\w.+-]+(@[\w-]+\.[\w.-]+)?/g

function scrub(text: string): string {
  return PII_PATTERNS.reduce(
    (acc, pattern) => acc.replace(pattern, '[redacted]'),
    text
  ).replace(EMAIL_OR_RUN, (run, domain?: string) =>
    domain ? '[redacted]' : run
  )
}

function scrubEvent(event: Sentry.ErrorEvent): Sentry.ErrorEvent {
  if (event.message) event.message = scrub(event.message)
  for (const exception of event.exception?.values ?? []) {
    if (exception.value) exception.value = scrub(exception.value)
  }
  for (const breadcrumb of event.breadcrumbs ?? []) {
    if (breadcrumb.message) breadcrumb.message = scrub(breadcrumb.message)
  }
  return event
}

function scrubLog(log: Sentry.Log): Sentry.Log {
  if (typeof log.message === 'string') log.message = scrub(log.message)
  const attributes = log.attributes ?? {}
  for (const [key, value] of Object.entries(attributes)) {
    if (typeof value === 'string') attributes[key] = scrub(value)
    // Nested objects (a serialized `err`) go out as scrubbed JSON.
    else if (value && typeof value === 'object')
      attributes[key] = scrub(JSON.stringify(value))
  }
  return log
}

// Health probes are hit every few seconds, and the payment-status poll is a
// tight loop; neither is worth a trace on its own.
const UNTRACED = /^GET \/(health|ready|status|v1\/nwc\/payments\/)/

/**
 * Inbound requests from web carry its sampling decision, so a payment trace
 * links web → listener. Everything else is sampled at a low base rate.
 */
export function sampleTrace({
  name,
  inheritOrSampleWith
}: {
  name: string
  inheritOrSampleWith: (fallbackSampleRate: number) => number
}): number {
  if (UNTRACED.test(name)) return 0
  return inheritOrSampleWith(0.05)
}

export function initSentry(env: ListenerEnv): void {
  if (!env.SENTRY_DSN) return
  Sentry.init({
    dsn: env.SENTRY_DSN,
    environment: env.SENTRY_ENVIRONMENT ?? process.env.NODE_ENV ?? 'production',
    release: env.SENTRY_RELEASE,
    tracesSampler: sampleTrace,
    // Every call this daemon makes to web starts from a timer or a relay event,
    // never inside a request worth linking — and outside a span the SDK
    // propagates the ONE trace id created at boot. That stitched every tick,
    // webhook and sweep since the last restart into a single trace (31k+ spans).
    // Inbound web → listener linking is unaffected (that's continuation, not
    // propagation).
    tracePropagationTargets: [],
    // pino → Sentry Logs (v11 has no `enableLogs` gate; the integration is the
    // switch). Logs only: warn/error are NOT turned into error events — the
    // pool logs every retry at warn and reports to Sentry itself, throttled.
    integrations: [
      Sentry.pinoIntegration({
        log: { levels: ['info', 'warn', 'error', 'fatal'] }
      })
    ],
    beforeSendLog: scrubLog,
    // Sentry v11 removed `sendDefaultPii`; an unset `dataCollection` now
    // collects everything. Turn every category off.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpBodies: [],
      httpHeaders: false,
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false
    },
    beforeSend: scrubEvent
  })
  initialized = true

  // Release health: the SDK's default processSession integration already
  // opened a session for this process run, but it only transmits one that
  // ended badly. Send the healthy one now so the run lands in the denominator
  // of the crash-free rate — without it Sentry sees crashes and no baseline.
  // (Health needs `release` above; sessions alone are not enough.)
  Sentry.captureSession()
}

/**
 * Close the current process run as a clean exit.
 *
 * The integration's own hook runs on `beforeExit`, which a graceful shutdown
 * never reaches — it calls process.exit() directly.
 */
export function endSentrySession(): void {
  if (!initialized) return
  try {
    Sentry.endSession()
  } catch {
    // best-effort on shutdown
  }
}

// Expected transport failures from @getalby/sdk: a relay that is down, a wallet
// that never published its info event or never answers, a publish every relay
// refused. Not bugs in our code, and already logged + retried with backoff by
// the pool, so each kind lands as ONE warning-level issue (per relay for
// connect failures) instead of an error flood (LAWALLET-LISTENER-1/2/4/5).
const TRANSPORT_FAILURES: [kind: string, pattern: RegExp][] = [
  ['relay_connect', /^Failed to connect to (\S+)/],
  ['no_info_event', /no info event \(kind 13194\)/],
  ['reply_timeout', /^reply timeout:/],
  ['publish_failed', /^failed to publish:/],
  // @getalby/sdk 9: a relay that never acks within 5s.
  ['publish_timeout', /^publish timeout:/],
  // Our own check (private-relay.ts): nothing was dialled.
  [
    'relay_refused',
    /^NWC (?:relay \S+ (?:is on a private network|does not resolve)|relay lookup is busy|connection string names more than)/
  ]
]

/** Sentry fingerprint for a known transport failure, or null for anything else. */
export function transportFailureFingerprint(err: unknown): string[] | null {
  const message =
    err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  for (const [kind, pattern] of TRANSPORT_FAILURES) {
    const match = pattern.exec(message)
    if (match) return ['nwc-transport', kind, ...match.slice(1)]
  }
  return null
}

export function captureException(
  err: unknown,
  ctx?: { tags?: Record<string, string> }
): void {
  if (!initialized) return
  try {
    const fingerprint = transportFailureFingerprint(err)
    Sentry.captureException(
      err,
      fingerprint ? { ...ctx, level: 'warning', fingerprint } : ctx
    )
  } catch {
    // reporting must never take the daemon down
  }
}

const admit = createLogThrottle()

/**
 * Captures a failure that is logged and survived (decrypt, reconcile, webhook
 * dispatch). At most once per `site` per minute, so a DB outage hitting a
 * periodic job doesn't flood Sentry.
 */
export function reportError(err: unknown, site: string): void {
  if (!initialized || admit(site) === null) return
  captureException(err, { tags: { site } })
}

export async function flushSentry(timeoutMs: number): Promise<void> {
  if (!initialized) return
  try {
    await Sentry.flush(timeoutMs)
  } catch {
    // best-effort on shutdown
  }
}
