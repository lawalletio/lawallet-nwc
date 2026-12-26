'use client'

import { useEffect, useMemo, useState } from 'react'
import dynamic from 'next/dynamic'
// Scalar's stylesheet stays with the route so the cascade order is unchanged.
import '@scalar/api-reference-react/style.css'
import { Nip98Modal } from './nip98-modal'
import { ServerSelector, loadStoredServer } from './server-selector'
import { Nip07Connect, type Nip07Connection } from './nip07-connect'
import { LawalletLogo } from './lawallet-logo'
import { createAutoSignFetch } from './auto-sign-fetch'
import { badgeVariants, type BadgeProps } from '@/components/ui/badge'
import { Spinner } from '@/components/ui/spinner'
import { cn } from '@/lib/utils'

// Scalar is the bulk of this route's JavaScript and only mounts in the
// browser (its React wrapper renders an empty node and starts in an effect),
// so it is fetched after the page shell has painted.
const ApiReferenceReact = dynamic(
  () => import('@scalar/api-reference-react').then(m => m.ApiReferenceReact),
  {
    ssr: false,
    loading: () => (
      <div className="flex min-h-[60dvh] items-center justify-center">
        <Spinner />
        <span className="sr-only">Loading the API reference…</span>
      </div>
    )
  }
)

type RequiredRole = 'PUBLIC' | 'USER' | 'VIEWER' | 'OPERATOR' | 'ADMIN'

interface OpenedOperation {
  method: string
  path: string
  defaultBody?: string
}

interface OperationMeta {
  /** The Scalar DOM id for the operation panel — `api-1/tag/<tag>/<METHOD><path>`. */
  domId: string
  method: string
  path: string
  /** Operation summary — used to match Scalar's sidebar buttons (no aria-controls). */
  summary: string
  role: RequiredRole
  acceptsNip98: boolean
  defaultBody?: string
}

// Slug rule Scalar uses to build tag anchors: lowercase + spaces → hyphens.
function slugTag(tag: string): string {
  return tag.toLowerCase().replace(/\s+/g, '-')
}

// Build a sample JSON body from a JSON-Schema fragment. Pretty crude — handles
// the shapes our schemas use (object / string / number / boolean / enum, plus
// $ref dereferencing into components.schemas) which is enough to give the user
// a starting point.
function sampleFromSchema(
  schema: unknown,
  spec: Record<string, unknown>,
  seen = new Set<string>()
): unknown {
  if (!schema || typeof schema !== 'object') return undefined
  const s = schema as Record<string, unknown>

  if (typeof s.$ref === 'string') {
    // Per branch: only a schema that contains itself is cut, not one that two
    // fields share.
    if (seen.has(s.$ref)) return undefined
    const target = resolveRef(spec, s.$ref)
    return target
      ? sampleFromSchema(target, spec, new Set(seen).add(s.$ref))
      : undefined
  }

  if (Array.isArray(s.enum) && s.enum.length > 0) return s.enum[0]
  if (s.example !== undefined) return s.example
  if (s.default !== undefined) return s.default
  switch (s.type) {
    case 'string':
      return ''
    case 'number':
    case 'integer':
      return 0
    case 'boolean':
      return false
    case 'array':
      return []
    case 'object':
    default: {
      if (s.properties && typeof s.properties === 'object') {
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(
          s.properties as Record<string, unknown>
        )) {
          out[k] = sampleFromSchema(v, spec, seen)
        }
        return out
      }
      return {}
    }
  }
}

function resolveRef(spec: Record<string, unknown>, ref: string): unknown {
  if (!ref.startsWith('#/')) return undefined
  const parts = ref.slice(2).split('/')
  let cur: unknown = spec
  for (const part of parts) {
    if (cur && typeof cur === 'object') {
      // nosemgrep: prototype-pollution-loop -- read-only $ref traversal, never assigns
      cur = (cur as Record<string, unknown>)[part]
    } else {
      return undefined
    }
  }
  return cur
}

function defaultBodyFor(
  operation: Record<string, unknown>,
  spec: Record<string, unknown>
): string | undefined {
  const requestBody = operation.requestBody as
    { content?: Record<string, { schema?: unknown }> } | undefined
  const schema = requestBody?.content?.['application/json']?.schema
  if (!schema) return undefined
  const sample = sampleFromSchema(schema, spec)
  if (sample === undefined) return undefined
  try {
    return JSON.stringify(sample, null, 2)
  } catch {
    return undefined
  }
}

// A role is a state on the endpoint: its colour always comes with its name.
const ROLE_BADGE: Record<RequiredRole, BadgeProps['variant']> = {
  PUBLIC: 'success',
  USER: 'tone',
  VIEWER: 'secondary',
  OPERATOR: 'warning',
  ADMIN: 'destructive'
}

// Chips injected into Scalar's DOM (outside React), so they are built from
// class strings: the kit's badge, set in the mono label face. Their margins
// are `!important` because Scalar resets margins inside its own markup.
const CHIP_FONT = 'font-mono tracking-[0.08em]'

const ROLE_TITLES: Record<RequiredRole, string> = {
  PUBLIC: 'No authentication required',
  USER: 'Any authenticated user',
  VIEWER: 'Requires VIEWER role or higher',
  OPERATOR: 'Requires OPERATOR role or higher',
  ADMIN: 'Requires ADMIN role'
}

function sidebarKey(method: string, summary: string): string {
  return `${method.toUpperCase()} ${summary.replace(/\s+/g, ' ').trim()}`
}

function isRequiredRole(value: unknown): value is RequiredRole {
  return (
    value === 'PUBLIC' ||
    value === 'USER' ||
    value === 'VIEWER' ||
    value === 'OPERATOR' ||
    value === 'ADMIN'
  )
}

// Scalar's theme variables, pointed at the brand tokens: Night canvas, Geist
// and Geist Mono, links and accents in the light step of the page's tone,
// method chips in the state colours. It is plain CSS in the page, so the
// white-label tone and rounding flow through the same variables.
const SCALAR_THEME = `
.light-mode,
.dark-mode {
  color-scheme: dark;
  --scalar-font: var(--font-geist), ui-sans-serif, system-ui, sans-serif;
  --scalar-font-code: var(--font-geist-mono), ui-monospace, Menlo, monospace;

  --scalar-background-1: var(--lw-color-night);
  --scalar-background-2: var(--lw-color-neutral-900);
  --scalar-background-3: var(--lw-color-neutral-800);
  --scalar-background-4: var(--lw-color-neutral-700);
  --scalar-background-accent: rgb(var(--lw-tone-rgb) / 0.12);
  --scalar-color-1: var(--lw-color-text);
  --scalar-color-2: var(--lw-color-text-2);
  --scalar-color-3: var(--lw-color-text-3);
  --scalar-color-accent: var(--lw-tone-light);
  --scalar-border-color: var(--lw-color-rim);

  --scalar-link-color: var(--lw-tone-light);
  --scalar-link-color-hover: var(--lw-color-text);
  --scalar-link-color-visited: var(--lw-tone-light);
  --scalar-focus-color: var(--lw-tone-light);

  --scalar-color-blue: var(--lw-tone-light);
  --scalar-color-green: var(--lw-color-success);
  --scalar-color-yellow: var(--lw-color-warning);
  --scalar-color-orange: var(--lw-color-warning);
  --scalar-color-red: var(--lw-color-danger);
  --scalar-color-purple: var(--lw-color-text-2);
  --scalar-color-danger: var(--lw-color-danger);
  --scalar-color-alert: var(--lw-color-warning);

  --scalar-button-1: var(--lw-tone);
  --scalar-button-1-hover: color-mix(in srgb, var(--lw-tone) 88%, white);
  --scalar-button-1-color: var(--lw-on-tone);

  --scalar-radius: var(--lw-radius-small);
  --scalar-radius-md: var(--lw-radius-small);
  --scalar-radius-lg: var(--lw-radius-tile);
  --scalar-radius-xl: var(--lw-radius-control);
  --scalar-radius-2xl: var(--lw-radius-panel);
  --scalar-radius-3xl: var(--lw-radius-card);

  --scalar-shadow-1: none;
  --scalar-shadow-2: var(--lw-shadow-float);
  --scalar-scrollbar-color: rgb(255 255 255 / 0.14);
  --scalar-scrollbar-color-active: rgb(255 255 255 / 0.3);

  --scalar-sidebar-background-1: var(--lw-color-night);
  --scalar-sidebar-color-1: var(--lw-color-text);
  --scalar-sidebar-color-2: var(--lw-color-text-2);
  --scalar-sidebar-color-active: var(--lw-tone-light);
  --scalar-sidebar-border-color: var(--lw-color-rim);
  --scalar-sidebar-item-hover-background: rgb(255 255 255 / 0.08);
  --scalar-sidebar-item-hover-color: var(--lw-color-text);
  --scalar-sidebar-item-active-background: rgb(var(--lw-tone-rgb) / 0.12);
  --scalar-sidebar-search-background: var(--lw-color-glass);
  --scalar-sidebar-search-border-color: var(--lw-color-rim-strong);
  --scalar-sidebar-search-color: var(--lw-color-text-3);
}
/* Our header sticks above the reference on wide screens only (Scalar turns
   to its stacked layout at 1000px, where the header scrolls away). */
@media (min-width: 1001px) {
  :root {
    --scalar-custom-header-height: 68px;
  }
}
/* The kit's headlines: heavy and tight. */
.scalar-app h1,
.scalar-app h2 {
  font-weight: 800;
  letter-spacing: -0.03em;
}
`

export function ApiDocsClient({
  defaultServer
}: {
  /** API server used until the user picks another; this host when unset. */
  defaultServer?: string
}) {
  const [opened, setOpened] = useState<OpenedOperation | null>(null)
  const [ops, setOps] = useState<OperationMeta[]>([])
  const [localUrl, setLocalUrl] = useState<string>('')
  const [serverUrl, setServerUrl] = useState<string>('')
  const [session, setSession] = useState<Nip07Connection | null>(null)
  // A session belongs to the server that issued it. Compared on every render,
  // so an answer that arrives after a server change is never used either.
  const connection = session?.jwtServerUrl === serverUrl ? session : null

  // Initialize server URL from localStorage on mount; default to the pinned
  // server or the host this docs page is served from.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const local = defaultServer || window.location.origin
    setLocalUrl(local)
    setServerUrl(loadStoredServer() ?? local)
  }, [defaultServer])

  /** Nothing of the previous server stays: session, open request, answers. */
  function selectServer(url: string) {
    setSession(null)
    setOpened(null)
    setServerUrl(url)
  }

  // Spec URL passed to Scalar — when serverUrl differs from the default,
  // append it as a query so the route generator embeds it in the doc.
  const specUrl = useMemo(() => {
    if (!serverUrl || !localUrl) return '/api/openapi.json'
    if (serverUrl === localUrl) return '/api/openapi.json'
    return `/api/openapi.json?serverUrl=${encodeURIComponent(serverUrl)}`
  }, [serverUrl, localUrl])

  // Build a quick lookup of `${METHOD} ${path}` for every operation that
  // accepts NIP-98. The fetch interceptor uses this to decide when to swap
  // the Authorization header out for a freshly signed Nostr event.
  const nip98Routes = useMemo(() => {
    const set = new Set<string>()
    for (const op of ops) {
      if (op.acceptsNip98) set.add(`${op.method} ${op.path}`)
    }
    return set
  }, [ops])

  // Install a global fetch interceptor while connected. Any request whose
  // URL matches a NIP-98-capable operation gets its Authorization header
  // replaced with a fresh signed Nostr event. Bearer-JWT routes are left
  // untouched since Scalar already attaches the JWT we set as a preset.
  useEffect(() => {
    if (!connection || nip98Routes.size === 0) return
    const originalFetch = window.fetch.bind(window)
    window.fetch = createAutoSignFetch(
      originalFetch,
      nip98Routes,
      connection.signer,
      connection.jwtServerUrl
    )
    return () => {
      window.fetch = originalFetch
    }
  }, [connection, nip98Routes])

  // Step 1: load the spec, extract role + nip98 metadata for every operation,
  // and remember the Scalar DOM id we'll later inject badges into.
  useEffect(() => {
    if (!specUrl) return
    let cancelled = false
    fetch(specUrl)
      .then(r => r.json())
      .then((spec: Record<string, unknown>) => {
        if (cancelled) return
        const out: OperationMeta[] = []
        const paths = (spec.paths ?? {}) as Record<
          string,
          Record<string, unknown>
        >
        for (const [path, methods] of Object.entries(paths)) {
          for (const [method, opUnknown] of Object.entries(methods)) {
            if (
              !['get', 'post', 'put', 'delete', 'patch', 'options'].includes(
                method
              )
            )
              continue
            const op = opUnknown as Record<string, unknown>
            const role = op['x-required-role']
            if (!isRequiredRole(role)) continue
            const security = op.security as
              Array<Record<string, unknown>> | undefined
            const acceptsNip98 = !!security?.some(entry => 'NIP98' in entry)
            const tag = (op.tags as string[] | undefined)?.[0] ?? 'default'
            const domId = `api-1/tag/${slugTag(tag)}/${method.toUpperCase()}${path}`
            out.push({
              domId,
              method: method.toUpperCase(),
              path,
              summary: typeof op.summary === 'string' ? op.summary : '',
              role,
              acceptsNip98,
              defaultBody: defaultBodyFor(op, spec)
            })
          }
        }
        setOps(out)
      })
      .catch(() => {
        // If the spec can't be loaded, the badges/modal are unavailable —
        // Scalar itself still works.
      })
    return () => {
      cancelled = true
    }
  }, [specUrl])

  // Step 2: watch the DOM for Scalar mounting operation panels (it lazy-renders
  // on scroll), then inject:
  //   - a colored role badge next to the operation title
  //   - a "Sign with NIP-07" trigger next to the Auth Required badge (only for
  //     operations that actually accept NIP-98)
  useEffect(() => {
    if (ops.length === 0) return

    const ROLE_MARKER = 'data-role-badge'
    const SIDEBAR_MARKER = 'data-role-badge-sidebar'
    const TRIGGER_MARKER = 'data-nip98-trigger'
    const isConnected = !!connection

    // Sidebar buttons don't carry an op id we can target, so build a lookup
    // by `${METHOD} ${summary}` — collisions are unlikely since each op has
    // a unique summary within its method.
    const opBySidebarKey = new Map<string, OperationMeta>()
    for (const op of ops) {
      if (!op.summary) continue
      opBySidebarKey.set(sidebarKey(op.method, op.summary), op)
    }

    function inject() {
      for (const op of ops) {
        const panel = document.getElementById(op.domId)
        if (!panel) continue
        injectRoleBadge(panel, op)
        if (op.acceptsNip98) injectNip98Trigger(panel, op)
      }
      injectSidebarBadges(opBySidebarKey)
    }

    function injectRoleBadge(panel: HTMLElement, op: OperationMeta) {
      if (panel.querySelector(`[${ROLE_MARKER}]`)) return
      const heading = panel.querySelector('h3, h2')
      if (!heading) return

      const badge = document.createElement('span')
      badge.setAttribute(ROLE_MARKER, '')
      badge.title = ROLE_TITLES[op.role]
      badge.className = cn(
        badgeVariants({ variant: ROLE_BADGE[op.role] }),
        CHIP_FONT,
        'ml-3! align-middle text-[11px]'
      )
      badge.textContent = op.role
      heading.appendChild(badge)
    }

    function injectSidebarBadges(lookup: Map<string, OperationMeta>) {
      // Each Scalar sidebar operation entry is a link (a `<button>` in older
      // versions) whose label text is the operation summary, with an
      // HTTP-method chip styled via the `sidebar-heading-type--<method>` class.
      // We use both signals to find the matching op, then append a small
      // colored monogram next to the method chip.
      const entries = document.querySelectorAll<HTMLElement>(
        `aside :is(a, button):not([${SIDEBAR_MARKER}-applied])`
      )
      for (const btn of entries) {
        const methodSpan = btn.querySelector<HTMLSpanElement>(
          'span[class*="sidebar-heading-type--"]'
        )
        if (!methodSpan) continue
        const methodMatch = methodSpan.className.match(
          /sidebar-heading-type--(\w+)/
        )
        if (!methodMatch) continue
        const method = methodMatch[1].toUpperCase()
        const labelEl = btn.querySelector<HTMLDivElement>(
          '.group\\/button-label'
        )
        const summary = (labelEl?.textContent || '').trim()
        if (!summary) continue

        const op = lookup.get(sidebarKey(method, summary))
        if (!op) continue

        // Mark so we don't re-process even if we don't find a match later.
        btn.setAttribute(SIDEBAR_MARKER + '-applied', '')

        const chip = document.createElement('span')
        chip.setAttribute(SIDEBAR_MARKER, '')
        chip.title = ROLE_TITLES[op.role]
        // The same badge, smaller and quieter for the sidebar's density.
        chip.className = cn(
          badgeVariants({ variant: ROLE_BADGE[op.role] }),
          CHIP_FONT,
          'ml-2! mt-0.5! h-4 shrink-0 self-start px-1.5 text-[9px] leading-none'
        )
        chip.textContent = op.role
        // Sit between the label and the method chip — visually "right of the
        // endpoint title", with the method chip pushed to the row's far edge.
        methodSpan.insertAdjacentElement('beforebegin', chip)
      }
    }

    function injectNip98Trigger(panel: HTMLElement, op: OperationMeta) {
      const authBadge = panel.querySelector('button.security-requirement-badge')
      if (!authBadge || !authBadge.parentElement) return

      let trigger = panel.querySelector<HTMLButtonElement>(
        `[${TRIGGER_MARKER}]`
      )
      const created = !trigger
      if (!trigger) {
        trigger = document.createElement('button')
        trigger.setAttribute(TRIGGER_MARKER, '')
        trigger.type = 'button'
        // Scalar's class keeps it in the badge row; the look is set per state.
        trigger.addEventListener('click', e => {
          e.preventDefault()
          e.stopPropagation()
          if (trigger!.dataset.state === 'connected') return
          setOpened({
            method: op.method,
            path: op.path,
            defaultBody: op.defaultBody
          })
        })
      }

      const nextState = isConnected ? 'connected' : 'disconnected'
      if (trigger.dataset.state !== nextState) {
        trigger.dataset.state = nextState
        trigger.className = cn(
          'security-requirement-badge',
          badgeVariants({ variant: isConnected ? 'success' : 'tone' }),
          // `!`: Scalar's badge class sets its own colours.
          isConnected
            ? 'cursor-default bg-success/14! text-success!'
            : 'cursor-pointer bg-primary/16! text-tone-light! transition-colors hover:bg-primary/24!'
        )
        if (isConnected) {
          trigger.title =
            'NIP-07 extension already connected — requests are auto-signed'
          trigger.textContent = 'Already connected'
        } else {
          trigger.title = 'Sign this request with a NIP-07 browser extension'
          trigger.textContent = 'Sign with NIP-07'
        }
      }

      if (created) {
        authBadge.parentElement.insertBefore(trigger, authBadge.nextSibling)
      }
    }

    // Debounce the injector with a microtask-level timer: each badge insert
    // triggers the observer, so without throttling we'd run inject N times
    // per Scalar render. setTimeout fires reliably in backgrounded tabs and
    // headless previews where rAF can stall.
    let timerId: ReturnType<typeof setTimeout> | null = null
    function schedule() {
      if (timerId !== null) return
      timerId = setTimeout(() => {
        timerId = null
        inject()
      }, 16)
    }

    inject()
    const observer = new MutationObserver(schedule)
    observer.observe(document.body, { childList: true, subtree: true })
    window.addEventListener('hashchange', schedule)
    return () => {
      observer.disconnect()
      window.removeEventListener('hashchange', schedule)
      if (timerId !== null) clearTimeout(timerId)
    }
  }, [ops, connection])

  return (
    // `shrink-0`: <body> is a fixed-height flex column that scrolls, so a
    // shrinkable wrapper would stay one viewport tall and the sticky header
    // would scroll away with it.
    <div className="min-h-dvh shrink-0 bg-background">
      {localUrl && (
        <header className="relative z-50 flex animate-fade flex-col items-start gap-3 border-b bg-background px-4 py-3 lw-hairline min-[1001px]:sticky min-[1001px]:top-0 min-[1001px]:h-[68px] min-[1001px]:flex-row min-[1001px]:items-center min-[1001px]:justify-between min-[1001px]:gap-6 min-[1001px]:px-5 min-[1001px]:py-0">
          <div className="flex w-full min-w-0 flex-col items-start gap-3 min-[1001px]:w-auto min-[1001px]:flex-row min-[1001px]:items-center min-[1001px]:gap-6">
            <LawalletLogo height={24} />
            <ServerSelector
              localUrl={localUrl}
              value={serverUrl}
              onChange={selectServer}
            />
          </div>
          <Nip07Connect
            key={serverUrl}
            serverUrl={serverUrl}
            connection={connection}
            onChange={setSession}
          />
        </header>
      )}
      {/* `key` forces Scalar to re-mount when the spec URL OR the connected
          JWT changes — the component caches its config internally and won't
          re-fetch otherwise. */}
      {serverUrl && (
        <ApiReferenceReact
          key={`${specUrl}|${connection?.jwt ? 'auth' : 'noauth'}`}
          configuration={{
            url: specUrl,
            // Requests go straight to the server shown above, whatever the
            // document lists, and never through Scalar's proxy.
            servers: [{ url: serverUrl }],
            proxyUrl: '',
            // The kit is dark only and brings its own type: no Scalar preset,
            // no light mode, no fonts from Scalar's CDN.
            theme: 'none',
            forceDarkModeState: 'dark',
            hideDarkModeToggle: true,
            withDefaultFonts: false,
            customCss: SCALAR_THEME,
            metaData: { title: 'LaWallet NWC API Reference' },
            authentication: connection?.jwt
              ? {
                  preferredSecurityScheme: 'BearerJWT',
                  securitySchemes: {
                    BearerJWT: { token: connection.jwt }
                  }
                }
              : undefined
          }}
        />
      )}
      {opened && (
        <Nip98Modal
          serverUrl={serverUrl}
          method={opened.method}
          path={opened.path}
          defaultBody={opened.defaultBody}
          onClose={() => setOpened(null)}
        />
      )}
    </div>
  )
}
