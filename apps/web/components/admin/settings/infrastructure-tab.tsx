'use client'

import React, { useState, useEffect, useCallback, useRef } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import {
  CheckCircle2,
  Plus,
  Minus,
  Trash2,
  WandSparkles,
  Route
} from 'lucide-react'
import { toast } from 'sonner'
import { Input } from '@/components/ui/input'
import { Button, buttonVariants } from '@/components/ui/button'
import { InputGroup, InputGroupText } from '@/components/ui/input-group'
import { Spinner } from '@/components/ui/spinner'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger
} from '@/components/ui/alert-dialog'
import { useSettings } from '@/lib/client/hooks/use-settings'
import {
  useSettingSaver,
  useSaveStatus,
  useDebouncedCallback,
  SettingTextInput,
  SaveStatusIcon,
  SETTING_DEBOUNCE_MS,
  type SaveStatus
} from '@/components/admin/settings/auto-save-controls'
import {
  DataTile,
  Field,
  FieldMessage,
  Notice,
  SettingRow,
  SettingsPage,
  SettingsSection
} from '@/components/admin/settings/settings-layout'
import { useAuth } from '@/components/admin/auth-context'
import { invalidateApiPath } from '@/lib/client/hooks/use-api'
import { DEFAULT_BLOSSOM_SERVERS } from '@/lib/client/blossom-defaults'
import { buildPublicUrl } from '@/lib/public-url-utils'
import { DomainOnboardingWizard } from '@/components/admin/settings/domain-onboarding-wizard'
import { EmailSettingsSection } from '@/components/admin/settings/email-settings-section'
import { SilentPaymentsSection } from '@/components/admin/settings/silent-payments-section'
import type { DomainProbeResult } from '@/lib/domain-onboarding'

const IS_DEV = process.env.NODE_ENV !== 'production'

// Settings values are stored as strings. Array-typed settings (relays, blossom_servers)
// are JSON-stringified. When the setting was never saved (raw === undefined) and a
// non-empty `defaults` list is provided, surface those defaults so the user sees a
// sensible starting point. An explicit `"[]"` is preserved as a single empty input —
// that's the opt-out signal.
function parseStringArray(
  raw: string | undefined,
  defaults: string[] = ['']
): string[] {
  if (raw === undefined) return defaults.length > 0 ? defaults : ['']
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed) && parsed.every(v => typeof v === 'string')) {
      return parsed.length > 0 ? parsed : ['']
    }
  } catch {
    // fall through to default
  }
  return ['']
}

// ── Validators ──────────────────────────────────────────────────────────────
// Hostname only — no protocol, no path. Must include at least one dot and a
// 2+ character TLD. Labels are 1–63 chars, letters/digits/hyphens, no leading
// or trailing hyphen.
const DOMAIN_PATTERN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i

function isValidDomain(value: string): boolean {
  return DOMAIN_PATTERN.test(value.trim())
}

function isValidUrlWithProtocol(
  value: string,
  allowed: readonly string[]
): boolean {
  try {
    const url = new URL(value.trim())
    return allowed.includes(url.protocol) && url.hostname.length > 0
  } catch {
    return false
  }
}

// Endpoint accepts a full URL (https://... or http://...) or a bare host —
// missing protocol falls back to https on the server. Reject only inputs
// that don't parse as either form.
function isValidEndpoint(value: string): boolean {
  const trimmed = value.trim()
  if (!trimmed) return true
  if (/^https?:\/\//i.test(trimmed)) {
    return isValidUrlWithProtocol(trimmed, HTTP_PROTOCOLS)
  }
  // Bare host: validate by attaching https:// and parsing.
  return isValidUrlWithProtocol(`https://${trimmed}`, HTTP_PROTOCOLS)
}

function cleanHost(value?: string): string {
  return (
    value
      ?.trim()
      .replace(/^https?:\/\//i, '')
      .replace(/\/.*$/, '')
      .toLowerCase() ?? ''
  )
}

const HTTP_PROTOCOLS = ['http:', 'https:'] as const
const WS_PROTOCOLS = ['ws:', 'wss:'] as const

// Accept Google Tag IDs across the GA / GTM / Ads / Campaign Manager families.
// Empty string is also valid — that's the disable signal.
const GTAG_ID_PATTERN =
  /^(G-[A-Z0-9]{6,}|GT-[A-Z0-9]{6,}|AW-\d+|DC-\d+|UA-\d+-\d+)$/

function isValidGtagId(value: string): boolean {
  const trimmed = value.trim()
  if (trimmed === '') return true
  return GTAG_ID_PATTERN.test(trimmed)
}

const DOMAIN_AUTO_PROBE_TIMEOUT_MS = 15_000

type DomainProbeState =
  | { status: 'idle' }
  | { status: 'missing' }
  | { status: 'verified' }
  | { status: 'ready'; result: DomainProbeResult }
  | { status: 'problem'; result?: DomainProbeResult; error?: string }

/**
 * What an unset endpoint would be saved as: the configured domain — the same
 * default `POST /api/settings` persists — and, before a domain exists, the
 * origin this page is served from, which is by definition where the instance
 * is reachable. It is the field's placeholder and the setup wizard's starting
 * value, never the field's value: an empty setting has to look empty, because
 * sign-in only falls back to this address outside production. Reads `window`
 * directly so hydration never races the mount effect that captures the origin.
 */
export function resolveEndpointValue(
  endpoint?: string,
  domain?: string
): string {
  if (endpoint?.trim()) return endpoint
  return (
    buildPublicUrl(domain) ||
    (typeof window === 'undefined' ? '' : window.location.origin)
  )
}

export function InfrastructureTab() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const { data: settings, loading: settingsLoading } = useSettings()
  const saveSetting = useSettingSaver()
  const { logout, apiClient } = useAuth()
  const { status: relaysStatus, run: runRelaysSave } = useSaveStatus()
  const { status: blossomStatus, run: runBlossomSave } = useSaveStatus()
  const [wiping, setWiping] = useState(false)
  const [domainWizardOpen, setDomainWizardOpen] = useState(false)
  const [domainConnectionEditorOpen, setDomainConnectionEditorOpen] =
    useState(false)
  const [domainProbe, setDomainProbe] = useState<DomainProbeState>({
    status: 'idle'
  })
  const lastAutoProbeKey = useRef<string | null>(null)

  async function handleWipe() {
    setWiping(true)
    try {
      const res = await fetch('/api/dev/reset', { method: 'POST' })
      // This block renders on NODE_ENV alone, but the route additionally
      // requires the ENABLE_DEV_ROUTES opt-in and 404s without it. The flag is
      // server-only, so name it in the error rather than gate the button on a
      // value the client bundle can't read.
      if (res.status === 404) {
        throw new Error(
          'Reset unavailable — set ENABLE_DEV_ROUTES=true to enable /api/dev/* routes'
        )
      }
      if (!res.ok) throw new Error(`Reset failed (HTTP ${res.status})`)
      // Clear the in-memory + localStorage auth state, then hard-reload
      // to /admin so the cleared schema re-runs the setup wizard.
      logout()
      window.location.href = '/admin'
    } catch (err) {
      setWiping(false)
      toast.error(err instanceof Error ? err.message : 'Reset failed')
    }
  }

  const [domain, setDomain] = useState('')
  const [endpoint, setEndpoint] = useState('')
  const [currentOrigin, setCurrentOrigin] = useState('')

  const [relays, setRelays] = useState<string[]>([''])
  const [blossomServers, setBlossomServers] = useState<string[]>([''])
  const [gtagId, setGtagId] = useState('')

  // Capture the current browser origin once on mount for the endpoint placeholder
  useEffect(() => {
    if (typeof window !== 'undefined') {
      setCurrentOrigin(window.location.origin)
    }
  }, [])

  useEffect(() => {
    if (searchParams.get('domainSetup') !== 'open') return
    setDomainWizardOpen(true)

    const nextParams = new URLSearchParams(searchParams.toString())
    nextParams.delete('domainSetup')
    const nextQuery = nextParams.toString()
    router.replace(`/admin/settings${nextQuery ? `?${nextQuery}` : ''}`, {
      scroll: false
    })
  }, [router, searchParams])

  // Restore all local form state from the currently stored settings. Called on
  // initial load and whenever the page-level Cancel button is clicked.
  const loadFromSettings = useCallback(() => {
    if (!settings) return
    setDomain(settings.domain ?? '')
    setEndpoint(settings.endpoint?.trim() ? settings.endpoint : '')
    setRelays(parseStringArray(settings.relays))
    setBlossomServers(
      parseStringArray(settings.blossom_servers, DEFAULT_BLOSSOM_SERVERS)
    )
    setGtagId(settings.gtag_id ?? '')
  }, [settings])

  // With per-field auto-save there's no Cancel/reset path, so we hydrate exactly
  // once — re-running on every settings refetch would clobber a field the user
  // is actively editing.
  const hydratedRef = useRef(false)
  useEffect(() => {
    if (hydratedRef.current || !settings) return
    hydratedRef.current = true
    loadFromSettings()
  }, [settings, loadFromSettings])

  // Relays and blossom servers map to a single JSON-stringified list each, so
  // they persist at the section level: debounced while typing in a row,
  // immediately on add/remove. Malformed entries block the save (the invalid
  // row shows a red border) until corrected.
  const persistRelays = useCallback(
    (next: string[]) => {
      if (
        next.some(
          r => r.trim() !== '' && !isValidUrlWithProtocol(r, WS_PROTOCOLS)
        )
      )
        return
      void runRelaysSave(() =>
        saveSetting({
          relays: JSON.stringify(next.map(r => r.trim()).filter(Boolean))
        })
      )
    },
    [runRelaysSave, saveSetting]
  )
  const queueRelaysSave = useDebouncedCallback(
    persistRelays,
    SETTING_DEBOUNCE_MS
  )

  const persistBlossom = useCallback(
    (next: string[]) => {
      if (
        next.some(
          s => s.trim() !== '' && !isValidUrlWithProtocol(s, HTTP_PROTOCOLS)
        )
      )
        return
      void runBlossomSave(() =>
        saveSetting({
          blossom_servers: JSON.stringify(
            next.map(s => s.trim()).filter(Boolean)
          )
        })
      )
    },
    [runBlossomSave, saveSetting]
  )
  const queueBlossomSave = useDebouncedCallback(
    persistBlossom,
    SETTING_DEBOUNCE_MS
  )

  // Per-field validity — empty inputs are treated as valid (they're simply
  // not included in the save payload). Only non-empty, malformed values flag.
  const domainInvalid = domain.trim() !== '' && !isValidDomain(domain)
  const endpointInvalid = !isValidEndpoint(endpoint)
  const relayInvalid = relays.map(
    r => r.trim() !== '' && !isValidUrlWithProtocol(r, WS_PROTOCOLS)
  )
  const blossomInvalid = blossomServers.map(
    s => s.trim() !== '' && !isValidUrlWithProtocol(s, HTTP_PROTOCOLS)
  )
  const gtagIdInvalid = !isValidGtagId(gtagId)
  const savedDomain = settings?.domain?.trim().toLowerCase() ?? ''
  const savedEndpoint = (settings?.endpoint ?? '')
    .trim()
    .replace(/\/+$/, '')
    .toLowerCase()
  const hasConfiguredDomain = Boolean(savedDomain)
  const domainVerified = settings?.domain_verified === 'true'
  const instanceHostedOnDomain =
    hasConfiguredDomain &&
    (cleanHost(currentOrigin) === savedDomain ||
      cleanHost(savedEndpoint) === savedDomain)
  const initialSettingsLoading = settingsLoading && !settings
  const settingsReady = Boolean(settings)

  useEffect(() => {
    if (!settingsReady) {
      setDomainProbe({ status: 'idle' })
      return
    }

    if (
      hasConfiguredDomain &&
      domainVerified &&
      domainProbe.status !== 'ready' &&
      domainProbe.status !== 'verified'
    ) {
      setDomainProbe({ status: 'verified' })
    }

    if (domainWizardOpen) {
      return
    }

    if (!savedDomain) {
      lastAutoProbeKey.current = null
      setDomainProbe({ status: 'missing' })
      return
    }

    if (!isValidDomain(savedDomain)) {
      lastAutoProbeKey.current = null
      setDomainProbe({
        status: 'problem',
        error: 'Saved domain is malformed.'
      })
      return
    }

    if (!currentOrigin) {
      setDomainProbe({ status: 'idle' })
      return
    }

    const probeKey = `${savedDomain}|${savedEndpoint}|${currentOrigin}`
    if (lastAutoProbeKey.current === probeKey) {
      return
    }
    lastAutoProbeKey.current = probeKey

    let cancelled = false
    let settled = false
    let timedOut = false
    const timeoutId = window.setTimeout(() => {
      if (cancelled || settled) return
      timedOut = true
      setDomainProbe({
        status: 'problem',
        error:
          'Domain check is taking longer than expected. Open setup to check again.'
      })
    }, DOMAIN_AUTO_PROBE_TIMEOUT_MS)

    apiClient
      .post<DomainProbeResult>('/api/settings/domain-probe', {
        domain: savedDomain,
        endpoint: savedEndpoint,
        apiGatewayEndpoint: currentOrigin
      })
      .then(result => {
        settled = true
        window.clearTimeout(timeoutId)
        if (cancelled) return
        setDomainProbe(
          result.status === 'ready'
            ? { status: 'ready', result }
            : { status: 'problem', result }
        )
        invalidateApiPath('/api/settings')
      })
      .catch(error => {
        settled = true
        window.clearTimeout(timeoutId)
        if (cancelled) return
        setDomainProbe({
          status: 'problem',
          error: error instanceof Error ? error.message : 'Domain check failed.'
        })
      })

    return () => {
      cancelled = true
      window.clearTimeout(timeoutId)
      if (!settled && !timedOut && lastAutoProbeKey.current === probeKey) {
        lastAutoProbeKey.current = null
      }
    }
  }, [
    apiClient,
    currentOrigin,
    domainProbe.status,
    domainVerified,
    domainWizardOpen,
    hasConfiguredDomain,
    savedDomain,
    savedEndpoint,
    settingsReady
  ])

  // Adding an empty row doesn't change the persisted set (empties are filtered
  // out), so it doesn't trigger a save. Editing and removing rows do.
  function addRelay() {
    setRelays(prev => [...prev, ''])
  }

  function removeRelay(index: number) {
    const next = relays.filter((_, i) => i !== index)
    setRelays(next)
    persistRelays(next)
  }

  function updateRelay(index: number, value: string) {
    const next = relays.map((r, i) => (i === index ? value : r))
    setRelays(next)
    queueRelaysSave(next)
  }

  function addBlossom() {
    setBlossomServers(prev => [...prev, ''])
  }

  function removeBlossom(index: number) {
    const next = blossomServers.filter((_, i) => i !== index)
    setBlossomServers(next)
    persistBlossom(next)
  }

  function updateBlossom(index: number, value: string) {
    const next = blossomServers.map((b, i) => (i === index ? value : b))
    setBlossomServers(next)
    queueBlossomSave(next)
  }

  if (initialSettingsLoading) {
    return (
      <div className="flex items-center justify-center py-24">
        <Spinner size={24} />
      </div>
    )
  }

  // Lightning addresses resolve as `username@<domain>` — the preview shows
  // the raw domain only (no protocol, no endpoint path).
  const previewDomain = domain.trim().toLowerCase() || 'your-domain.com'
  const visibleDomainMatchesSaved = domain.trim().toLowerCase() === savedDomain
  const visibleEndpointMatchesSaved =
    endpoint.trim().replace(/\/+$/, '').toLowerCase() === savedEndpoint
  const domainRoutingEdited =
    hasConfiguredDomain &&
    (!visibleDomainMatchesSaved || !visibleEndpointMatchesSaved)
  const showDomainSuccess =
    hasConfiguredDomain &&
    !domainConnectionEditorOpen &&
    visibleDomainMatchesSaved &&
    visibleEndpointMatchesSaved &&
    (domainVerified || domainProbe.status === 'ready' || instanceHostedOnDomain)
  const showDomainConnectionFields =
    !showDomainSuccess || domainConnectionEditorOpen
  const showFullWidthDomainSummary = showDomainSuccess
  const showDomainAction =
    (domainConnectionEditorOpen || !showDomainSuccess) &&
    (domainConnectionEditorOpen ||
      domainRoutingEdited ||
      domainProbe.status !== 'ready') &&
    (domainConnectionEditorOpen ||
      !(
        domainProbe.status === 'verified' &&
        domainVerified &&
        !domainRoutingEdited
      ))
  const domainActionTitle =
    domainConnectionEditorOpen || domainRoutingEdited
      ? 'Domain needs verification'
      : domainProbe.status === 'missing'
        ? 'Domain is not configured'
        : 'Domain routing needs attention'
  const domainActionDescription =
    domainConnectionEditorOpen || domainRoutingEdited
      ? 'Save and check this domain before marking discovery as ready.'
      : domainProbe.status === 'missing'
        ? 'Start a guided check for LNURL and NIP-05 routing.'
        : 'Fix LNURL and NIP-05 discovery for this domain.'
  const latestDomainProbeResult =
    domainProbe.status === 'ready' || domainProbe.status === 'problem'
      ? (domainProbe.result ?? null)
      : null
  const latestDomainProbeError =
    domainProbe.status === 'problem' ? (domainProbe.error ?? null) : null

  return (
    <SettingsPage>
      <DomainOnboardingWizard
        open={domainWizardOpen}
        onOpenChange={setDomainWizardOpen}
        initialDomain={domain}
        initialEndpoint={resolveEndpointValue(endpoint, domain)}
        currentOrigin={currentOrigin}
        latestProbeResult={latestDomainProbeResult}
        latestProbeError={latestDomainProbeError}
        latestProbeChecking={false}
        updateSettings={saveSetting}
        onConfigured={({ domain: nextDomain, endpoint: nextEndpoint }) => {
          setDomain(nextDomain)
          setEndpoint(nextEndpoint)
          setDomainConnectionEditorOpen(false)
          lastAutoProbeKey.current = null
        }}
      />

      <SettingsSection
        title="Domain"
        description="The domain your members' Lightning addresses live on, and where this instance answers for it."
        stacked={showFullWidthDomainSummary}
      >
        {showDomainSuccess && (
          <div className="lw-tint lw-tint-success flex min-w-0 animate-fade flex-col gap-4 rounded-2xl p-4 sm:p-5">
            <div className="flex min-w-0 flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              <div className="flex min-w-0 items-center gap-3.5">
                <span className="grid size-12 shrink-0 place-items-center rounded-full bg-success/14 text-success">
                  <CheckCircle2 className="size-6" strokeWidth={2.25} />
                </span>
                <div className="min-w-0">
                  <p className="text-lg font-semibold leading-snug tracking-tight">
                    Domain connected
                  </p>
                  <p className="mt-0.5 text-sm leading-relaxed text-muted-foreground">
                    {domainVerified || domainProbe.status === 'ready'
                      ? 'LNURL and NIP-05 discovery are verified for this domain.'
                      : 'This instance is currently hosted on the configured domain.'}
                  </p>
                </div>
              </div>
              {!domainConnectionEditorOpen && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="shrink-0 self-start sm:self-center"
                  onClick={() => setDomainConnectionEditorOpen(true)}
                >
                  <Route />
                  Change domain connection
                </Button>
              )}
            </div>
            <DataTile label="Domain" value={savedDomain} />
          </div>
        )}

        {showDomainAction && (
          <Notice
            variant={hasConfiguredDomain ? 'warning' : 'tone'}
            icon={hasConfiguredDomain ? undefined : WandSparkles}
            title={domainActionTitle}
            className="animate-fade"
          >
            <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
              <p>{domainActionDescription}</p>
              <Button
                type="button"
                size="sm"
                variant={hasConfiguredDomain ? 'outline' : 'default'}
                className="shrink-0 self-start"
                onClick={() => setDomainWizardOpen(true)}
              >
                {hasConfiguredDomain ? <Route /> : <WandSparkles />}
                {domainConnectionEditorOpen || domainRoutingEdited
                  ? 'Verify domain'
                  : hasConfiguredDomain
                    ? 'Fix domain'
                    : 'Configure domain'}
              </Button>
            </div>
          </Notice>
        )}

        {!showDomainSuccess && showDomainConnectionFields && (
          <>
            <Field
              label="Domain"
              htmlFor="infra-domain"
              error={
                domainInvalid &&
                'Enter a valid domain (e.g. example.com), without the protocol.'
              }
              hint="The official domain for your users."
            >
              <InputGroup>
                <InputGroupText>https://</InputGroupText>
                <Input
                  id="infra-domain"
                  placeholder="example.com"
                  value={domain}
                  onChange={e => setDomain(e.target.value)}
                  aria-invalid={domainInvalid || undefined}
                />
              </InputGroup>
            </Field>

            <Field
              label="This instance endpoint"
              htmlFor="infra-endpoint"
              error={
                endpointInvalid &&
                'Enter a full URL or hostname (e.g. app.example.com).'
              }
              hint={
                (savedEndpoint ? '' : 'Not set. ') +
                'Public URL where this instance is running. Defaults to https:// if no protocol is provided.'
              }
            >
              <Input
                id="infra-endpoint"
                placeholder={
                  resolveEndpointValue('', domain) || 'https://app.domain.com'
                }
                value={endpoint}
                onChange={e => setEndpoint(e.target.value)}
                aria-invalid={endpointInvalid || undefined}
              />
            </Field>

            <div className="lw-tint flex flex-wrap items-baseline gap-x-2 gap-y-1 rounded-xl px-4 py-3 text-[13px] text-muted-foreground">
              Lightning addresses will resolve as
              <span className="break-all font-mono text-sm text-foreground">
                username@{previewDomain}
              </span>
            </div>
          </>
        )}
      </SettingsSection>

      <SettingsSection
        title="Nostr relays"
        description="The relays this instance publishes to and reads from."
      >
        <UrlList
          values={relays}
          invalid={relayInvalid}
          placeholder="wss://relay.example.com"
          itemLabel="relay"
          addLabel="Add relay"
          invalidMessage="Enter a WebSocket relay URL, like wss://relay.example.com."
          status={relaysStatus}
          onChange={updateRelay}
          onRemove={removeRelay}
          onAdd={addRelay}
        />
      </SettingsSection>

      <SettingsSection
        title="Blossom media servers"
        description="Where uploaded images are stored: logos, avatars and card designs."
      >
        <UrlList
          values={blossomServers}
          invalid={blossomInvalid}
          placeholder="https://blossom.example.com"
          itemLabel="server"
          addLabel="Add server"
          invalidMessage="Enter a server URL that starts with https:// or http://."
          status={blossomStatus}
          onChange={updateBlossom}
          onRemove={removeBlossom}
          onAdd={addBlossom}
        />
      </SettingsSection>

      <EmailSettingsSection settings={settings} saveSetting={saveSetting} />

      <SilentPaymentsSection
        key={`${settings?.silent_payments_enabled}:${settings?.bolt12_offers_enabled}:${settings?.silent_payments_dns_provider}`}
        settings={settings}
        saveSetting={saveSetting}
      />

      <SettingsSection
        title="Analytics"
        description="Optional Google Analytics integration. Leave empty to disable."
      >
        <Field
          label="Google Tag ID"
          htmlFor="infra-gtag"
          error={
            gtagIdInvalid &&
            'Enter a valid Google Tag ID (e.g. G-XXXXXXXXXX, GT-XXXXXXX, AW-XXXXXXXX).'
          }
          hint="Loads gtag.js across the site, dashboard, and wallet. Nothing identifies a user: no Nostr keys, lightning addresses, or amounts are sent."
        >
          <SettingTextInput
            id="infra-gtag"
            placeholder="G-XXXXXXXXXX"
            value={gtagId}
            onValueChange={setGtagId}
            save={v => saveSetting({ gtag_id: v.trim() })}
            invalid={gtagIdInvalid}
            isInvalidValue={v => !isValidGtagId(v)}
          />
        </Field>
      </SettingsSection>

      {IS_DEV && (
        <SettingsSection
          danger
          title="Danger zone"
          description="Development only. These actions are destructive and cannot be undone."
        >
          <SettingRow
            title="Wipe and restart"
            description="Deletes all users, settings, cards, addresses, and activity logs, then signs you out so you can re-run the onboarding wizard from a clean state."
            className="flex-col sm:flex-row"
          >
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  variant="destructive"
                  size="sm"
                  className="shrink-0"
                  disabled={wiping}
                >
                  {wiping ? (
                    <>
                      <Spinner size={16} />
                      Wiping…
                    </>
                  ) : (
                    <>
                      <Trash2 />
                      Wipe & restart
                    </>
                  )}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Wipe entire database?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This permanently deletes all users, settings, cards,
                    addresses, and activity logs, then signs you out and reloads
                    to the setup wizard. Available in development only.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel disabled={wiping}>
                    Cancel
                  </AlertDialogCancel>
                  <AlertDialogAction
                    onClick={e => {
                      e.preventDefault()
                      handleWipe()
                    }}
                    disabled={wiping}
                    className={buttonVariants({ variant: 'destructive' })}
                  >
                    {wiping ? 'Wiping…' : 'Yes, wipe everything'}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </SettingRow>
        </SettingsSection>
      )}
    </SettingsPage>
  )
}

/**
 * An editable list of URLs (relays, media servers). Rows persist through the
 * parent's section-level save; a malformed row blocks it and says why.
 */
function UrlList({
  values,
  invalid,
  placeholder,
  itemLabel,
  addLabel,
  invalidMessage,
  status,
  onChange,
  onRemove,
  onAdd
}: {
  values: string[]
  invalid: boolean[]
  placeholder: string
  /** Names a row for assistive tech: "relay", "server". */
  itemLabel: string
  addLabel: string
  invalidMessage: string
  status: SaveStatus
  onChange: (index: number, value: string) => void
  onRemove: (index: number) => void
  onAdd: () => void
}) {
  return (
    <div className="flex flex-col gap-3">
      {values.map((value, index) => (
        <div key={index} className="flex items-center gap-2">
          <Input
            className="flex-1 font-mono text-sm"
            placeholder={placeholder}
            aria-label={`${itemLabel} ${index + 1}`}
            value={value}
            onChange={e => onChange(index, e.target.value)}
            aria-invalid={invalid[index] || undefined}
          />
          {values.length > 1 && (
            <Button
              variant="outline"
              size="icon"
              aria-label={`Remove ${itemLabel} ${index + 1}`}
              onClick={() => onRemove(index)}
            >
              <Minus />
            </Button>
          )}
        </div>
      ))}
      {invalid.some(Boolean) && (
        <FieldMessage variant="error">{invalidMessage}</FieldMessage>
      )}
      <div className="flex items-center gap-3">
        <Button variant="outline" size="sm" className="w-fit" onClick={onAdd}>
          <Plus />
          {addLabel}
        </Button>
        <SaveStatusIcon status={status} />
      </div>
    </div>
  )
}
