/**
 * Shared PII patterns for Nostr/Lightning secrets. Dependency-free and
 * isomorphic (client + server). Two shapes on purpose:
 *
 * - `PII_PATTERNS` — whole-value tests ("does this param LOOK like PII?"),
 *   used by the analytics filter in `lib/analytics/gtag.ts`.
 * - `scrubPii` / `scrubEvent` — substring redaction for free text going to
 *   Sentry, where secrets are embedded inside messages and URLs.
 */

export const PII_PATTERNS: RegExp[] = [
  /^npub1[ac-hj-np-z02-9]+$/i,
  /^nsec1[ac-hj-np-z02-9]+$/i,
  /^nostr\+walletconnect:\/\//i,
  /^nostr:/i,
  /^lnbc[0-9]/i,
  /^lnurl[0-9a-z]+$/i,
  /^[0-9a-f]{64}$/i, // bare 64-hex (Nostr pubkey / event id)
  /@[a-z0-9.-]+\.[a-z]{2,}$/i // anything that looks like an email / ln address
]

// Substring patterns for scrubbing free text. The NWC pattern consumes the
// ENTIRE URI including the query string (relay + secret), not just the
// scheme. Bech32 patterns require a long tail so literal words like
// "lnurlp" in route paths survive.
const SCRUB_PATTERNS: RegExp[] = [
  /nostr\+walletconnect:\/\/[^\s"']+/gi,
  /nostr:[^\s"']+/gi,
  /nsec1[ac-hj-np-z02-9]+/gi,
  /npub1[ac-hj-np-z02-9]+/gi,
  /\blnbc[0-9a-z]{20,}/gi,
  /\blnurl1[ac-hj-np-z02-9]+/gi,
  /\b[0-9a-f]{64}\b/gi,
  // Card reset tokens (lib/card-write-token): the `_` defeats the `\b` above.
  /\bwipe_[0-9a-f]{64}\b/gi,
  // OAuth authorization codes, access and refresh tokens (lib/oauth).
  /\blw(?:ac|at|rt)_[\w-]{20,}/g
]

/**
 * A run of address characters, with the domain captured when the run is an
 * address (email, LUD-16). Matching plain runs too makes the search resume after
 * them: one that only matched addresses would retry from every character of a
 * long run, which is quadratic.
 */
export const EMAIL_OR_RUN = /[a-z0-9._%+-]+(@[a-z0-9.-]+\.[a-z]{2,})?/gi

/** Redacts every secret embedded in free text, link tokens included. */
export function scrubPii(text: string): string {
  let out = redactBearerText(text)
  for (const pattern of SCRUB_PATTERNS) {
    out = out.replace(pattern, '[redacted]')
  }
  return out.replace(EMAIL_OR_RUN, (run, domain?: string) =>
    domain ? '[redacted]' : run
  )
}

/**
 * Bearer-token routes whose dynamic URL segment alone grants access — no
 * `Authorization` header required. Segments on these routes must not be
 * persisted to Sentry `tags.path`, `request.url`, or the ActivityLog.
 * Replace them with the same `[param]` placeholder Next.js uses so the
 * operator can still group by route without leaking the credential.
 *
 * Why a list and not a generic regex: card `id`s (also 32-hex, same shape
 * as an OTC) are NOT bearer tokens — `/api/cards/[id]` requires auth and
 * surfacing them in Sentry is desirable for debugging. The route prefix is
 * the only discriminator. Add new bearer-token routes HERE.
 */
export const BEARER_TOKEN_PATH_PATTERNS: {
  match: RegExp
  replace: RegExp
  placeholder: string
}[] = [
  // /api/cards/otc/<OTC>  and  /api/cards/otc/<OTC>/activate
  {
    match: /^\/api\/cards\/otc\/[^/]+(\/|$)/,
    replace: /^(\/api\/cards\/otc)\/[^/]+/,
    placeholder: '[otc]'
  },
  // /api/remote-connections/<EDK>  and sub-routes (e.g. /cards)
  {
    match: /^\/api\/remote-connections\/[^/]+(\/|$)/,
    replace: /^(\/api\/remote-connections)\/[^/]+/,
    placeholder: '[externalDeviceKey]'
  },
  // /api/activation-tokens/<id>  and  /api/activation-tokens/<id>/claim
  // The id is randomBytes(16).toString('hex') — a scan-time capability:
  // possession + authentication transfers the card.
  {
    match: /^\/api\/activation-tokens\/[^/]+(\/|$)/,
    replace: /^(\/api\/activation-tokens)\/[^/]+/,
    placeholder: '[id]'
  },
  // /wallet/activate/<id> — the browser page for the same activation token.
  {
    match: /^\/wallet\/activate\/[^/]+(\/|$)/,
    replace: /^(\/wallet\/activate)\/[^/]+/,
    placeholder: '[id]'
  },
  // Withdraw links: the token IS the money. Landing page, its API, and the
  // LUD-03 endpoint (the callback carries it as `k1`, see BEARER_QUERY_PARAMS).
  {
    match: /^\/w\/[^/]+(\/|$)/,
    replace: /^(\/w)\/[^/]+/,
    placeholder: '[token]'
  },
  {
    match: /^\/api\/withdraw-links\/claim\/[^/]+(\/|$)/,
    replace: /^(\/api\/withdraw-links\/claim)\/[^/]+/,
    placeholder: '[token]'
  },
  {
    match: /^\/api\/withdraw-links\/lnurl\/(?!cb(?:\/|$))[^/]+(\/|$)/,
    replace: /^(\/api\/withdraw-links\/lnurl)\/[^/]+/,
    placeholder: '[token]'
  }
]

/** Query parameters that carry a bearer secret (the LUD-03 callback `k1`). */
export const BEARER_QUERY_PARAMS = ['k1']

/**
 * Returns a copy of `pathname` with bearer-token dynamic segments replaced
 * by their `[param]` placeholder. Non-matching paths come back unchanged.
 * `undefined` stays `undefined`.
 */
export function redactPathBearerTokens(pathname: string): string
export function redactPathBearerTokens(
  pathname: string | undefined
): string | undefined
export function redactPathBearerTokens(
  pathname: string | undefined
): string | undefined {
  if (!pathname) return pathname
  for (const { match, replace, placeholder } of BEARER_TOKEN_PATH_PATTERNS) {
    if (match.test(pathname)) {
      return pathname.replace(replace, `$1/${placeholder}`)
    }
  }
  return pathname
}

// A path inside free text, after its `//host` when it belongs to a full URL.
const EMBEDDED_PATH = /(\/\/[^\s/?#"'`<>(),\\]+)?(\/[^\s?#"'`<>(),\\]*)/g
const EMBEDDED_BEARER_QUERY = new RegExp(
  `\\b(${BEARER_QUERY_PARAMS.join('|')})=[^\\s&#"'\`<>(),\\\\]+`,
  'g'
)

/**
 * `redactPathBearerTokens` and `BEARER_QUERY_PARAMS` applied to every path and
 * query embedded in free text (`GET https://host/w/<token>`): span
 * descriptions, messages and exception values carry them in that shape.
 */
function redactBearerText(text: string): string {
  return text
    .replace(
      EMBEDDED_PATH,
      (_, host: string | undefined, path: string) =>
        `${host ?? ''}${redactPathBearerTokens(path)}`
    )
    .replace(EMBEDDED_BEARER_QUERY, '$1=[redacted]')
}

/**
 * `scrubPii` plus bearer-path redaction for a value that may be a full URL or
 * a bare path (`url.full`, `http.target`, breadcrumb `to`, …). Parsing it also
 * catches a percent-encoded parameter name. Free text that merely contains a
 * path (e.g. `GET /api/...`) is left to `scrubPii`.
 */
function scrubUrl(value: string): string {
  try {
    // Bare paths (`http.target`, breadcrumb `to`) parse against a dummy base
    // so their query string is scrubbed too.
    // Anything with a space is text: parsing it would rewrite the rest of it.
    const absolute = /^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(value)
    if (!absolute && !/^\/\S*$/.test(value)) {
      return scrubPii(redactPathBearerTokens(value))
    }
    const parsed = new URL(value, 'http://relative.invalid')
    parsed.pathname = redactPathBearerTokens(parsed.pathname)
    redactBearerQuery(parsed.searchParams)
    return scrubPii(
      absolute
        ? parsed.toString()
        : `${parsed.pathname}${parsed.search}${parsed.hash}`
    )
  } catch {
    return scrubPii(redactPathBearerTokens(value))
  }
}

function redactBearerQuery(params: URLSearchParams): void {
  for (const name of BEARER_QUERY_PARAMS) {
    if (params.has(name)) params.set(name, '[redacted]')
  }
}

/**
 * Scrubs every string in a record, nested objects and arrays included. Sentry
 * normalizes these records before its hooks run, so they are copies without
 * cycles.
 */
function scrubRecord(record: object | undefined): void {
  for (const [key, value] of Object.entries(record ?? {})) {
    if (typeof value === 'string') Reflect.set(record!, key, scrubUrl(value))
    else if (value && typeof value === 'object') scrubRecord(value)
  }
}

/**
 * The browser names the frame of an inline script after the page URL. Script
 * paths stay as they are: source maps are looked up by them.
 */
function scrubFramePath(path: string): string {
  return /^(https?|app):\/\/[^/]*\/(?!_next\/)/.test(path)
    ? scrubUrl(path)
    : path
}

/** Structural subset of a Sentry event — keeps this module Sentry-free. */
type SentryEventLike = {
  message?: string
  transaction?: string
  exception?: {
    values?: {
      value?: string
      stacktrace?: { frames?: { filename?: string; abs_path?: string }[] }
    }[]
  }
  breadcrumbs?: { message?: string; data?: Record<string, unknown> }[]
  request?: { url?: string; query_string?: unknown }
  spans?: { description?: string; data?: Record<string, unknown> }[]
  // `tags` is a standard CaptureContext/Scope container the app populates via
  // `captureException(..., { tags })` and `setTag(...)`; left un-iterated it
  // would let any caller-side secret reach Sentry unredacted. `Record<string,
  // unknown>` because Sentry primitives include numbers/booleans/null, but
  // only string values are subject to substring scrubbing — same shape as
  // `breadcrumbs.data` above.
  tags?: Record<string, unknown>
  extra?: Record<string, unknown>
  // Transaction events (`event.type === 'transaction'`) copy OpenTelemetry
  // span attributes into `contexts.trace.data`. Next.js writes `req.url`
  // (raw path + query) as `http.target` on the root request span — that
  // channel is what `beforeSendTransaction` must scrub, because `beforeSend`
  // never runs for transactions. Other contexts carry raw paths too
  // (`captureRequestError` adds `contexts.nextjs.request_path`), so every
  // context is scrubbed as well.
  contexts?: Record<string, Record<string, unknown> | undefined> & {
    trace?: { data?: Record<string, unknown> }
  }
}

/** Sentry `beforeSend` / `beforeSendTransaction`-compatible scrubber. Mutates and returns the event. */
export function scrubEvent<T extends SentryEventLike>(event: T): T {
  if (event.message) event.message = scrubPii(event.message)
  // Browser pageload/navigation transactions can be named by raw URL path.
  if (event.transaction) event.transaction = scrubUrl(event.transaction)
  for (const ex of event.exception?.values ?? []) {
    if (ex.value) ex.value = scrubPii(ex.value)
    for (const frame of ex.stacktrace?.frames ?? []) {
      if (frame.filename) frame.filename = scrubFramePath(frame.filename)
      if (frame.abs_path) frame.abs_path = scrubFramePath(frame.abs_path)
    }
  }
  for (const crumb of event.breadcrumbs ?? []) {
    if (crumb.message) crumb.message = scrubPii(crumb.message)
    scrubRecord(crumb.data)
  }
  if (event.request?.url) event.request.url = scrubUrl(event.request.url)
  if (typeof event.request?.query_string === 'string') {
    const query = new URLSearchParams(event.request.query_string)
    redactBearerQuery(query)
    event.request.query_string = scrubPii(query.toString())
  }
  for (const span of event.spans ?? []) {
    if (span.description) span.description = scrubPii(span.description)
    scrubRecord(span.data)
  }
  scrubRecord(event.tags)
  scrubRecord(event.extra)
  scrubRecord(event.contexts)
  return event
}

/** Structural subset of a Sentry log — keeps this module Sentry-free. */
type SentryLogLike = {
  message: unknown
  attributes?: Record<string, unknown>
}

/** Sentry `beforeSendLog` scrubber. Mutates and returns the log. */
export function scrubLog<T extends SentryLogLike>(log: T): T {
  if (typeof log.message === 'string') log.message = scrubPii(log.message)
  for (const [key, value] of Object.entries(log.attributes ?? {})) {
    if (typeof value === 'string') log.attributes![key] = scrubUrl(value)
    else if (value && typeof value === 'object') {
      log.attributes![key] = scrubPii(JSON.stringify(value))
    }
  }
  return log
}
