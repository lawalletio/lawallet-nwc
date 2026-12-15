'use client'

import React, { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import {
  ChevronRight,
  ExternalLink,
  Eye,
  EyeOff,
  PlugZap,
  WandSparkles
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { useAuth } from '@/components/admin/auth-context'
import { useSettings } from '@/lib/client/hooks/use-settings'
import {
  SaveStatusIcon,
  SettingTextInput,
  useDebouncedCallback,
  useSaveStatus,
  useSettingSaver
} from '@/components/admin/settings/auto-save-controls'
import {
  Field,
  FieldMessage,
  Notice,
  SettingRow,
  SettingsPage,
  SettingsSection
} from '@/components/admin/settings/settings-layout'
import type { ListenerProbeResponse } from '@lawallet-nwc/shared'
import { ProxyServiceSection } from './proxy-service-section'

/**
 * Setup guide on the documentation site (apps/docs) — same host convention as
 * the wallet Help Center link. Deep technical reference stays in the repo:
 * docs/services/NWC-LISTENER.md.
 */
const LISTENER_DOCS_URL = 'https://docs.lawallet.io/docs/deploy/listener-setup'

const SECRET_MIN_LENGTH = 32

type ProbeState =
  | { status: 'idle' }
  | { status: 'testing' }
  | { status: 'ok'; uptimeSeconds: number; connections: number; relays: number }
  | { status: 'error'; error: string }

function isValidListenerUrl(value: string): boolean {
  try {
    const parsed = new URL(value.trim())
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`
  if (seconds < 86400)
    return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`
  return `${Math.floor(seconds / 86400)}d ${Math.floor((seconds % 86400) / 3600)}h`
}

function generateSecretValue(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
}

export function NwcServicesTab() {
  const { data: settings, loading: settingsLoading } = useSettings()
  const saveSetting = useSettingSaver()
  const { apiClient } = useAuth()

  const [listenerEnabled, setListenerEnabled] = useState(false)
  const [listenerUrl, setListenerUrl] = useState('')
  const [listenerSecret, setListenerSecret] = useState('')
  const [secretConfigured, setSecretConfigured] = useState(false)
  const [secretVisible, setSecretVisible] = useState(false)
  const [enabledSaving, setEnabledSaving] = useState(false)
  const [probe, setProbe] = useState<ProbeState>({ status: 'idle' })
  const [deployGuideOpen, setDeployGuideOpen] = useState(false)

  // The API never returns the stored secret — only a presence flag. This ref
  // tracks whether the field holds a user-entered value; saves omit the key
  // entirely when untouched so the stored secret is preserved.
  const secretDirtyRef = useRef(false)

  // Hydrate exactly once — re-running on refetches would clobber live edits.
  const hydratedRef = useRef(false)
  useEffect(() => {
    if (hydratedRef.current || !settings) return
    hydratedRef.current = true
    setListenerEnabled(settings.listener_enabled === 'true')
    setListenerUrl(settings.listener_url ?? '')
    setSecretConfigured(settings.listener_secret_configured === 'true')
  }, [settings])

  const urlFromEnv = settings?.listener_url_source === 'env'
  const secretFromEnv = settings?.listener_secret_source === 'env'
  const envProvisioned = urlFromEnv && secretFromEnv
  const urlInvalid =
    listenerUrl.trim() !== '' && !isValidListenerUrl(listenerUrl)
  const secretInvalid =
    listenerSecret !== '' && listenerSecret.length < SECRET_MIN_LENGTH
  const isConfigured =
    (listenerUrl.trim() !== '' || urlFromEnv) &&
    (listenerSecret !== '' || secretConfigured || secretFromEnv)
  const needsConfig = listenerEnabled && !isConfigured
  const probeUrl = listenerUrl.trim() || settings?.listener_url_effective || ''

  // The three keys are interdependent (the API rejects enabling without a
  // resolvable url+secret), so they always persist together as one unit —
  // mirrors the paid-registration pattern in wallet-tab.tsx.
  const persistListener = useCallback(
    async (patch: { enabled?: boolean; url?: string; secret?: string }) => {
      const enabled = patch.enabled ?? listenerEnabled
      const url = (patch.url ?? listenerUrl).trim()
      const secret =
        patch.secret ?? (secretDirtyRef.current ? listenerSecret : undefined)
      const hasSecret =
        (secret ?? '') !== '' || secretConfigured || secretFromEnv
      const configured = (url !== '' || urlFromEnv) && hasSecret
      await saveSetting({
        // Keep the DB consistent (disabled) until a full config exists —
        // the amber hint below the toggle explains it.
        listener_enabled: enabled && configured ? 'true' : 'false',
        listener_url: url,
        ...(secret !== undefined ? { listener_auth_secret: secret } : {})
      })
      if (patch.secret !== undefined) {
        setSecretConfigured(patch.secret !== '')
        secretDirtyRef.current = false
      }
    },
    [
      saveSetting,
      listenerEnabled,
      listenerUrl,
      listenerSecret,
      secretConfigured,
      urlFromEnv,
      secretFromEnv
    ]
  )

  async function handleEnabledToggle(next: boolean) {
    const prev = listenerEnabled
    setListenerEnabled(next)
    // Turning on while unconfigured just reveals the hint — persistence
    // happens once the connection details exist.
    if (next && !isConfigured) return
    setEnabledSaving(true)
    try {
      await persistListener({ enabled: next })
    } catch (err) {
      setListenerEnabled(prev)
      toast.error(
        err instanceof Error ? err.message : 'Failed to update setting'
      )
    } finally {
      setEnabledSaving(false)
    }
  }

  const secretStatus = useSaveStatus()
  const debouncedSecretSave = useDebouncedCallback((value: string) => {
    if (value !== '' && value.length < SECRET_MIN_LENGTH) return
    void secretStatus.run(() => persistListener({ secret: value }))
  })

  function handleGenerateSecret() {
    const secret = generateSecretValue()
    setListenerSecret(secret)
    secretDirtyRef.current = true
    setSecretVisible(true)
    void secretStatus.run(() => persistListener({ secret }))
  }

  async function handleTestConnection() {
    setProbe({ status: 'testing' })
    try {
      const result = await apiClient.post<ListenerProbeResponse>(
        '/api/settings/listener-probe',
        {
          url: probeUrl,
          ...(listenerSecret ? { secret: listenerSecret } : {})
        }
      )
      if (result.ok) {
        setProbe({
          status: 'ok',
          uptimeSeconds: result.uptimeSeconds,
          connections: result.connections,
          relays: result.relays
        })
      } else {
        setProbe({ status: 'error', error: result.error })
      }
    } catch (err) {
      setProbe({
        status: 'error',
        error: err instanceof Error ? err.message : 'Connection test failed'
      })
    }
  }

  if (settingsLoading && !settings) {
    return (
      <div className="flex items-center justify-center py-24">
        <Spinner size={24} />
      </div>
    )
  }

  return (
    <SettingsPage>
      {/* ── NWC Listener ─────────────────────────────────────────────── */}
      <SettingsSection
        title="NWC listener"
        description="Keeps persistent Nostr relay connections open so incoming payments arrive as webhooks and card withdraws respond faster. Optional: without it, NWC calls fall back to per-request relay connections."
      >
        <SettingRow
          title="Enable listener integration"
          description={
            <>
              <p>
                Route NWC traffic through the listener service and accept its
                payment webhooks.
              </p>
              {needsConfig && (
                <FieldMessage variant="warning" className="mt-1.5">
                  Add a listener URL and shared secret below (or set
                  LISTENER_URL / LISTENER_AUTH_SECRET on this host) to activate
                  the integration.
                </FieldMessage>
              )}
            </>
          }
        >
          <span className="inline-flex items-center gap-2">
            {enabledSaving && (
              <Spinner size={16} className="text-muted-foreground" />
            )}
            <Switch
              checked={listenerEnabled}
              disabled={enabledSaving}
              onCheckedChange={handleEnabledToggle}
            />
          </span>
        </SettingRow>

        {envProvisioned ? (
          <Notice variant="success" title="Provisioned via environment.">
            LISTENER_URL and LISTENER_AUTH_SECRET are set on this host.
            docker-compose, Umbrel and Start9 bundles do this automatically, so
            there is nothing to configure. The fields below override the
            environment if you ever need to point elsewhere.
          </Notice>
        ) : (
          <Notice variant="tone" title="Running on Vercel or Netlify?">
            Serverless hosts can&apos;t run the listener in-process. Deploy{' '}
            <code className={CODE}>apps/listener</code> separately on Railway,
            Render, Fly.io or any server with Docker, then paste its URL and
            shared secret here.{' '}
            <a
              href={LISTENER_DOCS_URL}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 font-medium text-tone-light underline-offset-4 hover:underline"
            >
              Setup guide
              <ExternalLink className="size-3" />
            </a>
          </Notice>
        )}
      </SettingsSection>

      {/* ── Connection ───────────────────────────────────────────────── */}
      <SettingsSection
        title="Connection"
        description="Where the listener runs and the secret both services share."
      >
        <Field
          label={
            <>
              Listener URL
              {urlFromEnv && !listenerUrl && (
                <Badge variant="outline">from environment</Badge>
              )}
            </>
          }
          htmlFor="listener-url"
          error={
            urlInvalid &&
            'Enter a full http(s) URL, e.g. https://listener.example.com'
          }
          hint="Base URL this instance uses to reach the listener service."
        >
          <SettingTextInput
            id="listener-url"
            value={listenerUrl}
            onValueChange={setListenerUrl}
            save={value => persistListener({ url: value })}
            invalid={urlInvalid}
            isInvalidValue={value =>
              value.trim() !== '' && !isValidListenerUrl(value)
            }
            placeholder={
              settings?.listener_url_effective || 'http://listener:4100'
            }
          />
        </Field>

        <Field
          label={
            <>
              Shared secret
              {secretFromEnv && !listenerSecret && (
                <Badge variant="outline">from environment</Badge>
              )}
            </>
          }
          htmlFor="listener-secret"
          error={
            secretInvalid && `Must be at least ${SECRET_MIN_LENGTH} characters.`
          }
          hint="Set the same value as LISTENER_AUTH_SECRET on the listener host. It signs webhooks and guards the listener API."
        >
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-48 flex-1">
              <Input
                id="listener-secret"
                type={secretVisible ? 'text' : 'password'}
                value={listenerSecret}
                placeholder={
                  secretFromEnv
                    ? '(set via environment)'
                    : secretConfigured
                      ? '(stored — enter a new value to rotate)'
                      : 'Min 32 characters'
                }
                aria-invalid={secretInvalid || undefined}
                className="pr-12"
                onChange={e => {
                  setListenerSecret(e.target.value)
                  secretDirtyRef.current = true
                  debouncedSecretSave(e.target.value)
                }}
              />
              <button
                type="button"
                onClick={() => setSecretVisible(v => !v)}
                className="absolute right-[3px] top-1/2 grid size-11 -translate-y-1/2 place-items-center rounded-full text-subtle transition-colors hover:text-foreground"
                aria-label={secretVisible ? 'Hide secret' : 'Show secret'}
              >
                {secretVisible ? (
                  <EyeOff className="size-4" />
                ) : (
                  <Eye className="size-4" />
                )}
              </button>
            </div>
            <Button
              type="button"
              variant="outline"
              onClick={handleGenerateSecret}
            >
              <WandSparkles />
              Generate
            </Button>
            <SaveStatusIcon status={secretStatus.status} />
          </div>
        </Field>

        <div className="flex flex-col gap-3">
          <Button
            type="button"
            variant="secondary"
            className="w-fit"
            disabled={
              !probeUrl ||
              urlInvalid ||
              secretInvalid ||
              probe.status === 'testing'
            }
            onClick={handleTestConnection}
          >
            {probe.status === 'testing' ? (
              <>
                <Spinner size={16} />
                Testing…
              </>
            ) : (
              <>
                <PlugZap />
                Test connection
              </>
            )}
          </Button>
          {probe.status === 'ok' && (
            <Notice
              variant="success"
              title="Listener reachable"
              className="animate-fade"
            >
              <p className="tabular-nums">
                Up {formatUptime(probe.uptimeSeconds)} · {probe.connections} NWC
                connection{probe.connections === 1 ? '' : 's'} · {probe.relays}{' '}
                relay{probe.relays === 1 ? '' : 's'} ·{' '}
                <Link
                  href="/admin/listener"
                  className="font-medium text-tone-light underline-offset-4 hover:underline"
                >
                  Open listener dashboard
                </Link>
              </p>
            </Notice>
          )}
          {probe.status === 'error' && (
            <FieldMessage variant="error">{probe.error}</FieldMessage>
          )}
        </div>
      </SettingsSection>

      <ProxyServiceSection />

      {/* ── Deploying the listener ───────────────────────────────────── */}
      <SettingsSection
        title="Deploying the listener"
        description="For hosts that can't run it alongside the web app."
      >
        <Button
          variant="outline"
          className="w-fit"
          onClick={() => setDeployGuideOpen(true)}
        >
          How to deploy the listener
          <ChevronRight />
        </Button>
      </SettingsSection>

      <DeployGuideDialog
        open={deployGuideOpen}
        onOpenChange={setDeployGuideOpen}
      />
    </SettingsPage>
  )
}

/** Inline code in running text: mono, at full white. */
const CODE = 'font-mono text-[0.92em] text-foreground'

/** One numbered step of the deploy guide. */
function GuideStep({
  number,
  title,
  children
}: {
  number: number
  title: string
  children: React.ReactNode
}) {
  return (
    <section className="flex gap-3.5">
      <span className="grid size-7 shrink-0 place-items-center rounded-full bg-primary/16 text-[13px] font-semibold tabular-nums text-tone-light">
        {number}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2 pt-0.5">
        <h4 className="text-[15px] font-semibold leading-snug">{title}</h4>
        {children}
      </div>
    </section>
  )
}

/**
 * Step-by-step deployment walkthrough for hosts that can't run the listener
 * next to the web app (Vercel/Netlify). Kept as a modal so the checklist can
 * be followed side-by-side with the Connection form behind it.
 */
function DeployGuideDialog({
  open,
  onOpenChange
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const webOrigin =
    typeof window !== 'undefined'
      ? window.location.origin
      : 'https://your-instance'
  const strong = 'font-medium text-foreground'
  const list =
    'list-disc space-y-2 pl-5 leading-relaxed text-muted-foreground marker:text-subtle'

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Deploying the NWC listener</DialogTitle>
          <DialogDescription>
            The listener keeps Nostr relay websockets open, which serverless
            hosts like Vercel and Netlify can&apos;t do, so it runs as its own
            small container next to your database. Docker Compose, Umbrel and
            Start9 deployments already include it; everyone else follows the
            three steps below.
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-6 text-sm">
          <GuideStep number={1} title="Host the container">
            <p className="leading-relaxed text-muted-foreground">
              Deploy the <code className={CODE}>apps/listener</code> service
              from the LaWallet repository (Dockerfile:{' '}
              <code className={CODE}>apps/listener/Dockerfile</code>) on any
              always-on runtime:
            </p>
            <ul className={list}>
              <li>
                <span className={strong}>Railway</span>: New Project → Deploy
                from GitHub repo → set <em>Dockerfile Path</em> to{' '}
                <code className={CODE}>apps/listener/Dockerfile</code> →
                generate a public domain.
              </li>
              <li>
                <span className={strong}>Render</span>: Web Service from the
                repo, environment <em>Docker</em>, same Dockerfile path.
              </li>
              <li>
                <span className={strong}>Fly.io</span>:{' '}
                <code className={CODE}>
                  fly launch --dockerfile apps/listener/Dockerfile
                </code>
                , expose port 4100.
              </li>
              <li>
                <span className={strong}>Any VPS with Docker</span>: build the
                image and run it behind your reverse proxy with TLS.
              </li>
            </ul>
          </GuideStep>

          <GuideStep number={2} title="Configure its environment">
            <ul className={list}>
              <li>
                <code className={CODE}>DATABASE_URL</code>: the{' '}
                <span className={strong}>same Postgres</span> this web app uses
                (hosted databases like Neon, Supabase or Railway Postgres work
                over the public internet).
              </li>
              <li>
                <code className={CODE}>LISTENER_AUTH_SECRET</code>: the shared
                secret from the Connection section (use{' '}
                <span className={strong}>Generate</span>, then copy the value
                over; both sides must match).
              </li>
              <li>
                <code className={CODE}>WEB_ORIGIN</code>: this instance&apos;s
                public URL (<code className={CODE}>{webOrigin}</code>). Payment
                webhooks are POSTed back here.
              </li>
              <li>
                <code className={CODE}>LISTENER_PORT</code>: the port the
                listener binds (default 4100).
              </li>
            </ul>
          </GuideStep>

          <GuideStep number={3} title="Connect it here">
            <p className="leading-relaxed text-muted-foreground">
              Paste the service&apos;s public URL into{' '}
              <span className={strong}>Listener URL</span>, make sure the shared
              secret matches, click{' '}
              <span className={strong}>Test connection</span> and flip{' '}
              <span className={strong}>Enable listener integration</span>. The
              NWC listener dashboard then appears in the sidebar.
            </p>
          </GuideStep>
        </div>

        <DialogFooter className="gap-2 sm:justify-between">
          <Button variant="outline" asChild>
            <a href={LISTENER_DOCS_URL} target="_blank" rel="noreferrer">
              Open the full guide
              <ExternalLink />
            </a>
          </Button>
          <Button onClick={() => onOpenChange(false)}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
