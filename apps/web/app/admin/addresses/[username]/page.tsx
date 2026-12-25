'use client'

import React, { useEffect, useRef, useState, use } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import Link from 'next/link'
import {
  AlertTriangle,
  Ban,
  Bitcoin,
  CheckCircle2,
  CircleDashed,
  CircleDollarSign,
  ExternalLink,
  Forward,
  Hourglass,
  Plus,
  Receipt,
  SearchX,
  Settings2,
  Sparkles,
  Trash2,
  Wallet,
  XCircle,
  Zap
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { toast } from 'sonner'
import { AdminTopbar } from '@/components/admin/admin-topbar'
import { LightningAddressHero } from '@/components/admin/lightning-address-hero'
import { LightningAddressInput } from '@/components/wallet/shared/lightning-address-input'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button, buttonVariants } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Spinner } from '@/components/ui/spinner'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog'
import { Progress } from '@/components/ui/progress'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger
} from '@/components/ui/collapsible'
import { WalletBalanceInline } from '@/components/wallet/wallet-balance-inline'
import { ProxyPendingBalanceCard } from '@/components/wallet/proxy-pending-balance-card'
import { AddressInvoicesCard } from '@/components/wallet/address-invoices-card'
import { AddressReceiveProtocols } from '@/components/wallet/address-receive-protocols'
import { Bip353ValueCard } from '@/components/wallet/bip353-value-card'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { ProxyForwardingActivity } from '@/components/wallet/proxy-forwarding-activity'
import { CreateRemoteWalletDialog } from '@/components/admin/create-remote-wallet-dialog'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { invalidateApiPath } from '@/lib/client/hooks/use-api'
import {
  useMyAddress,
  useAddressMutations,
  type AliasProbeCheckKey,
  type AliasProbeCheckResult,
  type AliasProbeResponse,
  type LightningAddressMode,
  type WalletRemoteWalletSummary
} from '@/lib/client/hooks/use-wallet-addresses'
import { isLightningAddress } from '@/lib/ln-address'
import { isNotFound } from '@/lib/client/api-client'
import { truncateNpub } from '@/lib/client/format'
import { cn } from '@/lib/utils'
import { trackEvent } from '@/lib/analytics/gtag'
import { AnalyticsEvent } from '@/lib/analytics/events'

/** Ties the header's Save button to the form inside the collapsible. */
const MODE_FORM_ID = 'address-mode-form'

const MODE_DESCRIPTIONS: Record<
  LightningAddressMode,
  { label: string; help: string; icon: LucideIcon }
> = {
  IDLE: {
    label: 'Idle',
    help: 'Address is disabled and rejects payments.',
    icon: Ban
  },
  ALIAS: {
    label: 'Alias',
    help: 'Forward incoming payments to another Lightning address.',
    icon: Forward
  },
  PROXY_ALIAS: {
    label: 'Deferred proxy',
    help: 'Receive first, then forward minus the configured service fee.',
    icon: Hourglass
  },
  CUSTOM_NWC: {
    label: 'Custom wallet',
    help: 'Receive via a specific wallet.',
    icon: Wallet
  }
}

type AddressTab = 'setup' | 'invoices' | 'danger'
const ADDRESS_TABS: AddressTab[] = ['setup', 'invoices', 'danger']

// The Tabs primitive already is the kit's underlined list; only sizing here.
const TAB_TRIGGER_CLASS = 'px-4 [&_svg]:size-4'
const TAB_CONTENT_CLASS = 'mt-0 flex flex-col gap-8'

/** A titled group inside the Setup tab: label column + its controls. */
function SetupSection({
  icon: Icon,
  title,
  description,
  badge,
  children
}: {
  icon: LucideIcon
  title: string
  description: string
  badge?: string
  children: React.ReactNode
}) {
  return (
    <section className="grid gap-4 border-t pt-8 lw-hairline first:border-t-0 first:pt-0 lg:grid-cols-[minmax(0,16rem)_minmax(0,1fr)] lg:gap-10">
      <header className="flex gap-3 lg:flex-col">
        <span className="flex size-[38px] shrink-0 items-center justify-center rounded-full bg-white/8 text-foreground">
          <Icon className="size-[18px]" aria-hidden />
        </span>
        <div className="flex flex-col gap-1.5">
          <h2 className="flex flex-wrap items-center gap-2 text-base font-semibold leading-tight tracking-tight">
            {title}
            {badge && <span className="lw-label text-[11px]">{badge}</span>}
          </h2>
          <p className="text-[13px] leading-relaxed text-muted-foreground">
            {description}
          </p>
        </div>
      </header>
      <div className="flex min-w-0 flex-col gap-4">{children}</div>
    </section>
  )
}

const CONNECT_NEW_WALLET_VALUE = '__connect_new_wallet__'

type AliasProbePhase = 'idle' | 'checking' | 'blocked' | 'warnings' | 'saving'
type AliasProbeUiStatus = 'pending' | 'valid' | 'invalid'
type AliasProbeUiCheck = AliasProbeCheckResult & {
  status: AliasProbeUiStatus
}

const ALIAS_PROBE_CHECKS: Array<{
  key: AliasProbeCheckKey
  label: string
  description: string
}> = [
  {
    key: 'lud16',
    label: 'LUD-16',
    description: 'Resolves the Lightning Address payRequest metadata.'
  },
  {
    key: 'lud21',
    label: 'LUD-21',
    description: 'Confirms the callback exposes a verify URL.'
  },
  {
    key: 'nip57',
    label: 'NIP-57',
    description: 'Checks whether zap metadata is advertised.'
  },
  {
    key: 'lud12',
    label: 'LUD-12',
    description: 'Checks whether payer comments are accepted.'
  }
]

function createPendingAliasProbeChecks(): Record<
  AliasProbeCheckKey,
  AliasProbeUiCheck
> {
  return {
    lud16: {
      ok: false,
      status: 'pending',
      message: 'Resolving payRequest metadata…'
    },
    lud21: {
      ok: false,
      status: 'pending',
      message: 'Requesting a probe invoice…'
    },
    nip57: {
      ok: false,
      status: 'pending',
      message: 'Reading zap capability metadata…'
    },
    lud12: {
      ok: false,
      status: 'pending',
      message: 'Reading the comment allowance…'
    }
  }
}

function createFailedAliasProbeChecks(
  message: string
): Record<AliasProbeCheckKey, AliasProbeUiCheck> {
  return {
    lud16: { ok: false, status: 'invalid', message },
    lud21: {
      ok: false,
      status: 'invalid',
      message: 'Not checked because the probe failed.'
    },
    nip57: {
      ok: false,
      status: 'invalid',
      message: 'Not checked because the probe failed.'
    },
    lud12: {
      ok: false,
      status: 'invalid',
      message: 'Not checked because the probe failed.'
    }
  }
}

function mapAliasProbeChecks(
  result: AliasProbeResponse
): Record<AliasProbeCheckKey, AliasProbeUiCheck> {
  return {
    lud16: {
      ...result.checks.lud16,
      status: result.checks.lud16.ok ? 'valid' : 'invalid'
    },
    lud21: {
      ...result.checks.lud21,
      status: result.checks.lud21.ok ? 'valid' : 'invalid'
    },
    nip57: {
      ...result.checks.nip57,
      status: result.checks.nip57.ok ? 'valid' : 'invalid'
    },
    lud12: {
      ...result.checks.lud12,
      status: result.checks.lud12.ok ? 'valid' : 'invalid'
    }
  }
}

function AliasProbeStatusIcon({ status }: { status: AliasProbeUiStatus }) {
  // Pending is a still mark: the dialog's one spinner sits in its status line.
  if (status === 'pending') {
    return <CircleDashed className="size-4 text-subtle" aria-hidden />
  }
  if (status === 'valid') {
    return <CheckCircle2 className="size-4 text-success" aria-hidden />
  }
  return <XCircle className="size-4 text-danger" aria-hidden />
}

function aliasProbeProgressValue(status: AliasProbeUiStatus): number {
  return status === 'pending' ? 42 : 100
}

interface PageProps {
  params: Promise<{ username: string }>
}

/**
 * /admin/addresses/[username] — edit a single owned lightning address.
 *
 * Lives under /admin so the chrome (sidebar + admin topbar) is consistent
 * with the listing page. The data is still per-user via /api/wallet/addresses.
 */
export default function AdminAddressEditPage({ params }: PageProps) {
  const router = useRouter()
  const searchParams = useSearchParams()
  const { username } = use(params)
  const { data: settings } = useSettings()
  const { data, loading, error, refetch } = useMyAddress(username)
  const {
    updateAddress,
    updating,
    deleteAddress,
    deleting,
    probeAliasAddress,
    setSilentPayment,
    savingSilentPayment,
    setBolt12Offer,
    savingBolt12Offer,
    setUsdtPolygon,
    savingUsdtPolygon
  } = useAddressMutations()
  const redirectInputRef = useRef<HTMLInputElement>(null)
  const appliedConfigureRef = useRef<string | null>(null)
  const pendingRedirectFocusRef = useRef(false)
  const pendingWalletFocusRef = useRef(false)

  const [mode, setMode] = useState<LightningAddressMode>('IDLE')
  const [redirect, setRedirect] = useState('')
  const [remoteWalletId, setRemoteWalletId] = useState<string>('')
  // Combined busy flag held across the full save flow: mutation + refetch.
  // `updating` alone drops to false as soon as the PUT resolves, but the
  // form's `isDirty` hasn't re-synced until refetch finishes — that gap
  // made the Save button flicker enabled for one frame. Everything on the
  // page disables on this flag (Cancel, Add connection, Save, mode picker)
  // so the user can't double-submit or mutate the form mid-flight.
  const [saving, setSaving] = useState(false)
  // Mode section starts collapsed and shows just a summary of the current
  // mode — balance and transactions are the primary content on this page.
  // Successful save collapses it again so the user returns to a glanceable
  // summary without an extra click.
  const [modeOpen, setModeOpen] = useState(false)
  // Active tab mirrors `?tab=` so a reload or shared link lands on it.
  const tabParam = searchParams.get('tab') as AddressTab | null
  const [tab, setTab] = useState<AddressTab>(
    tabParam && ADDRESS_TABS.includes(tabParam) ? tabParam : 'setup'
  )
  function changeTab(next: AddressTab) {
    setTab(next)
    const params = new URLSearchParams(searchParams.toString())
    if (next === 'setup') params.delete('tab')
    else params.set('tab', next)
    const qs = params.toString()
    router.replace(qs ? `?${qs}` : window.location.pathname, {
      scroll: false
    })
  }
  // Delete confirmation dialog — irreversible, so it's gated behind a prompt.
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [createWalletOpen, setCreateWalletOpen] = useState(false)
  const [aliasProbeOpen, setAliasProbeOpen] = useState(false)
  const [aliasProbePhase, setAliasProbePhase] =
    useState<AliasProbePhase>('idle')
  const [aliasProbeAddress, setAliasProbeAddress] = useState('')
  const [aliasProbeResult, setAliasProbeResult] =
    useState<AliasProbeResponse | null>(null)
  const [aliasProbeChecks, setAliasProbeChecks] = useState<
    Record<AliasProbeCheckKey, AliasProbeUiCheck>
  >(() => createPendingAliasProbeChecks())

  // The form follows what is stored, and starts over only when one of its own
  // three values changes there. Every refetch brings a new `data`, and saving
  // anything else on this page moves `updatedAt`: neither may drop an edit.
  const storedMode = data?.address.mode
  const storedRedirect = data?.address.redirect ?? ''
  const storedWalletId = data?.address.remoteWalletId ?? ''
  useEffect(() => {
    if (!storedMode) return
    setMode(storedMode)
    setRedirect(storedRedirect)
    setRemoteWalletId(storedWalletId)
  }, [username, storedMode, storedRedirect, storedWalletId])

  useEffect(() => {
    if (!data) return

    const configure = searchParams.get('configure')
    const modeIntent = searchParams.get('mode')
    const focusIntent = searchParams.get('focus')
    const intent =
      configure === 'redirect' ||
      modeIntent === 'alias' ||
      focusIntent === 'redirect'
        ? 'redirect'
        : configure === 'wallet' ||
            modeIntent === 'wallet' ||
            modeIntent === 'custom_nwc' ||
            modeIntent === 'custom-wallet' ||
            focusIntent === 'wallet'
          ? 'wallet'
          : null
    if (!intent) return

    const applyKey = `${username}:${intent}:${searchParams.toString()}`
    if (appliedConfigureRef.current === applyKey) return
    appliedConfigureRef.current = applyKey

    setModeOpen(true)
    setTab('setup')

    window.setTimeout(() => {
      document
        .getElementById('address-mode-settings')
        ?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    }, 0)

    if (intent === 'redirect') {
      setMode('ALIAS')
      setRemoteWalletId('')
      pendingRedirectFocusRef.current = true
      return
    }

    const preferredWallet =
      data.wallets.find(w => w.isDefault && w.status !== 'DISABLED') ??
      data.wallets.find(w => w.status !== 'DISABLED') ??
      null

    setMode('CUSTOM_NWC')
    setRedirect('')
    setRemoteWalletId(preferredWallet?.id ?? '')
    pendingWalletFocusRef.current = focusIntent === 'wallet'
  }, [data, searchParams, username])

  useEffect(() => {
    if (
      (mode !== 'ALIAS' && mode !== 'PROXY_ALIAS') ||
      !modeOpen ||
      !pendingRedirectFocusRef.current
    ) {
      return
    }

    pendingRedirectFocusRef.current = false
    const frame = window.requestAnimationFrame(() => {
      redirectInputRef.current?.focus()
      redirectInputRef.current?.select()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [mode, modeOpen])

  useEffect(() => {
    if (mode !== 'CUSTOM_NWC' || !modeOpen || !pendingWalletFocusRef.current) {
      return
    }

    pendingWalletFocusRef.current = false
    const frame = window.requestAnimationFrame(() => {
      document.getElementById('remote-wallet')?.focus()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [mode, modeOpen])

  const domain = settings?.domain || 'your-domain'
  const fullAddress = `${username}@${domain}`
  const isRedirectMode = mode === 'ALIAS' || mode === 'PROXY_ALIAS'
  const aliasInvalid =
    isRedirectMode && redirect.length > 0 && !isLightningAddress(redirect)
  const aliasMissing = isRedirectMode && redirect.length === 0
  const customMissing = mode === 'CUSTOM_NWC' && !remoteWalletId

  // Dirty check: compare the current form state to the last-saved baseline.
  // `redirect` and `remoteWalletId` are normalised to empty string on load
  // (see the hydration effect above), and the server returns them as `null`
  // when unset, so both sides collapse "empty" to the same sentinel here.
  // Without this the Save button was always enabled as long as inputs were
  // valid, even when the user hadn't touched anything.
  const baseline = data?.address
  const isDirty =
    !!baseline &&
    (mode !== baseline.mode ||
      (redirect ?? '') !== (baseline.redirect ?? '') ||
      (remoteWalletId ?? '') !== (baseline.remoteWalletId ?? ''))

  const saveDisabled =
    saving ||
    updating ||
    !isDirty ||
    aliasInvalid ||
    aliasMissing ||
    customMissing

  const aliasProbeHasOptionalWarnings =
    aliasProbeResult?.canSave === true &&
    (!aliasProbeResult.checks.lud21.ok || !aliasProbeResult.checks.nip57.ok)

  async function persistCurrentAddress() {
    const saved = {
      mode,
      redirect: isRedirectMode ? redirect.trim().toLowerCase() : null,
      remoteWalletId: mode === 'CUSTOM_NWC' ? remoteWalletId : null
    }
    await updateAddress(username, saved)
    // What was sent is not always what was typed, and may equal what was stored.
    setRedirect(saved.redirect ?? '')
    setRemoteWalletId(saved.remoteWalletId ?? '')
    // Wait for the refetch to land too — this is what prevents the
    // Save button from briefly un-disabling between "mutation done"
    // and "form reset to clean".
    await refetch()
    trackEvent(AnalyticsEvent.ADDRESS_MODE_CHANGED, { mode })
    setModeOpen(false)
    toast.success('Saved')
  }

  async function saveDirectly() {
    setSaving(true)
    try {
      await persistCurrentAddress()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save')
    } finally {
      setSaving(false)
    }
  }

  async function handleWalletCreated(wallet: { id: string }) {
    await refetch()
    setMode('CUSTOM_NWC')
    setRemoteWalletId(wallet.id)
    setModeOpen(true)
    window.requestAnimationFrame(() => {
      document.getElementById('remote-wallet')?.focus()
    })
  }

  function handleWalletSelect(value: string) {
    if (value === CONNECT_NEW_WALLET_VALUE) {
      setCreateWalletOpen(true)
      return
    }
    setRemoteWalletId(value)
  }

  async function saveAfterAliasProbeWarnings() {
    if (!aliasProbeResult?.canSave) return

    setSaving(true)
    setAliasProbePhase('saving')
    try {
      await persistCurrentAddress()
      setAliasProbeOpen(false)
      setAliasProbePhase('idle')
    } catch (err) {
      setAliasProbePhase('warnings')
      toast.error(err instanceof Error ? err.message : 'Failed to save')
    } finally {
      setSaving(false)
    }
  }

  async function runAliasProbeThenSave() {
    const address = redirect.trim().toLowerCase()

    setSaving(true)
    setAliasProbeAddress(address)
    setAliasProbeResult(null)
    setAliasProbeChecks(createPendingAliasProbeChecks())
    setAliasProbePhase('checking')
    setAliasProbeOpen(true)

    try {
      const result = await probeAliasAddress(address)
      setAliasProbeResult(result)
      setAliasProbeChecks(mapAliasProbeChecks(result))

      if (!result.canSave) {
        setAliasProbePhase('blocked')
        toast.error('Alias target failed LUD-16 validation')
        return
      }

      if (!result.checks.lud21.ok || !result.checks.nip57.ok) {
        setAliasProbePhase('warnings')
        return
      }

      setAliasProbePhase('saving')
      try {
        await persistCurrentAddress()
        setAliasProbeOpen(false)
        setAliasProbePhase('idle')
      } catch (err) {
        setAliasProbePhase('warnings')
        toast.error(err instanceof Error ? err.message : 'Failed to save')
      }
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Alias validation failed'
      setAliasProbeChecks(createFailedAliasProbeChecks(message))
      setAliasProbePhase('blocked')
      toast.error(message)
    } finally {
      setSaving(false)
    }
  }

  async function handleSave() {
    if (saveDisabled) return
    if (mode === 'ALIAS') {
      await runAliasProbeThenSave()
      return
    }
    await saveDirectly()
  }

  function handleModeSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void handleSave()
  }

  /**
   * Revert the form to the loaded baseline and collapse, so re-opening shows
   * a clean form instead of stale uncommitted edits.
   */
  function cancelModeEdit() {
    if (!data) return
    setMode(data.address.mode)
    setRedirect(data.address.redirect ?? '')
    setRemoteWalletId(data.address.remoteWalletId ?? '')
    setModeOpen(false)
  }

  async function handleDelete() {
    try {
      await deleteAddress(username)
      trackEvent(AnalyticsEvent.ADDRESS_DELETED)
      // Drop the cached lists so /admin/addresses mounts on fresh data instead
      // of painting the just-deleted address for a frame. The owner list and
      // the global admin list both surface this address.
      invalidateApiPath('/api/wallet/addresses')
      invalidateApiPath('/api/lightning-addresses')
      invalidateApiPath('/api/lightning-addresses/counts')
      toast.success('Address deleted')
      router.push('/admin/addresses')
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Failed to delete address'
      )
    }
  }

  return (
    <div className="flex flex-col">
      <AdminTopbar
        title="Lightning address"
        type="subpage"
        onBack={() => router.push('/admin/addresses')}
      />

      {loading ? (
        <div className="flex items-center justify-center py-24">
          <Spinner size={24} />
        </div>
      ) : !data ? (
        // Distinguish a genuine 404 from a server/transport error. A DB or
        // upstream failure (e.g. an unapplied migration) used to surface here
        // as "Address not found", which hid the real cause — so only call it
        // "not found" on an actual 404; everything else offers a retry.
        (() => {
          const missing = !error || isNotFound(error)
          return (
            <div className="flex flex-col items-center gap-4 px-4 py-16 text-center">
              <span className="flex size-12 items-center justify-center rounded-full bg-white/8 text-muted-foreground">
                {missing ? (
                  <SearchX className="size-5" aria-hidden />
                ) : (
                  <AlertTriangle className="size-5" aria-hidden />
                )}
              </span>
              <p className="text-sm text-muted-foreground">
                {missing
                  ? 'Address not found.'
                  : 'Couldn’t load this address. Please try again.'}
              </p>
              <Button
                variant="secondary"
                onClick={() =>
                  missing ? router.push('/admin/addresses') : refetch()
                }
              >
                {missing ? 'Back to addresses' : 'Retry'}
              </Button>
            </div>
          )
        })()
      ) : (
        (() => {
          // `effectiveConnectionString` is resolved server-side by
          // `resolvePaymentRoute`, so it already handles the full fallback
          // chain (CUSTOM_NWC link → legacy `User.nwc` for un-migrated
          // accounts) without duplicating the logic here. Null for IDLE / ALIAS / PROXY_ALIAS / unconfigured — the widgets
          // below render an empty state in those cases.
          const persistedMode = data.address.mode
          // `isOwner` is only `false` when an admin is viewing someone else's
          // address (older responses omit the field → treat as owned). In that
          // mode the page is read-only and the wallet secret is withheld.
          const isOwner = data.isOwner !== false
          const boundWallet =
            data.wallets.find(w => w.id === data.address.remoteWalletId) ?? null
          const modeOptions = (
            Object.keys(MODE_DESCRIPTIONS) as LightningAddressMode[]
          ).filter(
            option => data.deferredProxyEnabled || option !== 'PROXY_ALIAS'
          )

          return (
            <div className="animate-fade space-y-6 px-4 pb-8 pt-2 sm:px-6">
              {/* Centered address hero — the address now leads the page content
              (mirroring the /admin dashboard's centered display) instead of
              sitting in the navbar. */}
              {/* The hero's breathing room comes from the page padding above
              and the protocol strip's `mt-2!` below — keep them equal. */}
              <div className="flex flex-col items-center gap-2 text-center">
                <LightningAddressHero address={fullAddress} label="" />
                {!isOwner && (
                  <p className="max-w-md text-sm text-muted-foreground">
                    Viewing another user&rsquo;s address (read-only). Owner{' '}
                    {data.ownerPubkey ? (
                      <Link
                        href={`/admin/users/${encodeURIComponent(data.ownerPubkey)}`}
                        className="rounded-md font-mono text-foreground underline-offset-4 transition-colors hover:text-tone-light hover:underline"
                        title={`View ${truncateNpub(data.ownerPubkey)} user profile`}
                        aria-label={`View user profile for ${truncateNpub(data.ownerPubkey)}`}
                      >
                        {truncateNpub(data.ownerPubkey)}
                      </Link>
                    ) : (
                      <span className="font-mono text-foreground">unknown</span>
                    )}
                    .
                  </p>
                )}
              </div>

              <AddressReceiveProtocols
                protocols={data.protocols?.protocols ?? {}}
                source={data.protocols?.source ?? 'unavailable'}
                reason={data.protocols?.reason ?? null}
                provider={data.protocols?.provider ?? null}
                bip353={
                  data.address.silentPaymentAddress || data.address.bolt12Offer
                    ? `₿${username}@${domain}`
                    : null
                }
                bolt12={!!data.address.bolt12Offer}
              />

              <Tabs
                value={isOwner ? tab : 'setup'}
                onValueChange={value => changeTab(value as AddressTab)}
                className="flex flex-col gap-6"
              >
                <TabsList
                  aria-label="Address sections"
                  className="w-full justify-start overflow-x-auto"
                >
                  <TabsTrigger value="setup" className={TAB_TRIGGER_CLASS}>
                    <Settings2 aria-hidden />
                    Setup
                  </TabsTrigger>
                  {isOwner && (
                    <TabsTrigger
                      value="invoices"
                      aria-label="Recent invoices"
                      className={TAB_TRIGGER_CLASS}
                    >
                      <Receipt aria-hidden />
                      <span className="hidden sm:inline">Recent invoices</span>
                      <span className="sm:hidden">Invoices</span>
                    </TabsTrigger>
                  )}
                  {isOwner && (
                    <TabsTrigger
                      value="danger"
                      className={cn(
                        TAB_TRIGGER_CLASS,
                        'data-[state=active]:text-danger data-[state=active]:after:bg-danger'
                      )}
                    >
                      <AlertTriangle aria-hidden />
                      Danger
                    </TabsTrigger>
                  )}
                </TabsList>

                {/* ── Setup ─────────────────────────────────────────────── */}
                <TabsContent value="setup" className={TAB_CONTENT_CLASS}>
                  <SetupSection
                    icon={Zap}
                    title="Wallet"
                    description={`Where Lightning payments sent to ${fullAddress} end up.`}
                  >
                    {/* Owner sees the editable configuration; an admin viewing
                    someone else's address gets a read-only summary. */}
                    {!isOwner ? (
                      <div className="lw-card rounded-2xl">
                        <div className="flex flex-col gap-1.5 px-5 py-4">
                          <span className="lw-label">Mode</span>
                          <span className="text-base font-semibold leading-tight">
                            {MODE_DESCRIPTIONS[persistedMode].label}
                          </span>
                          <span className="text-[13px] text-muted-foreground">
                            {MODE_DESCRIPTIONS[persistedMode].help}
                          </span>
                        </div>
                        <div className="border-t px-5 py-4 text-sm lw-hairline">
                          {persistedMode === 'ALIAS' ||
                          persistedMode === 'PROXY_ALIAS' ? (
                            <div className="flex items-center gap-2 text-muted-foreground">
                              <Forward
                                className="size-4 shrink-0"
                                aria-hidden
                              />
                              <span className="break-all font-mono text-foreground">
                                {data.address.redirect ?? '—'}
                              </span>
                            </div>
                          ) : persistedMode === 'CUSTOM_NWC' ? (
                            <div className="flex items-center gap-2">
                              <Wallet
                                className="size-4 shrink-0 text-muted-foreground"
                                aria-hidden
                              />
                              <span className="text-foreground">
                                {boundWallet
                                  ? boundWallet.name
                                  : 'No wallet linked'}
                              </span>
                              <WalletBalanceInline
                                connectionString={
                                  data.effectiveConnectionString
                                }
                              />
                            </div>
                          ) : (
                            <span className="text-muted-foreground">
                              Address is disabled and rejects payments.
                            </span>
                          )}
                        </div>
                      </div>
                    ) : (
                      <Collapsible
                        open={modeOpen}
                        onOpenChange={setModeOpen}
                        className="lw-card overflow-hidden rounded-2xl"
                        id="address-mode-settings"
                      >
                        <div className="flex flex-wrap items-center gap-3 px-4 py-4 sm:px-5">
                          {/* The mode at a glance: its own icon, its name, and
                          where the money actually goes. `key` replays the fade
                          when the mode changes, so a save reads as a change. */}
                          <div
                            key={data.address.mode}
                            className="flex min-w-0 flex-1 basis-full animate-field-in items-center gap-3 sm:basis-0"
                          >
                            <span
                              className={cn(
                                'flex size-11 shrink-0 items-center justify-center rounded-full',
                                data.address.mode === 'IDLE'
                                  ? 'bg-white/8 text-muted-foreground'
                                  : 'bg-primary/16 text-tone-light'
                              )}
                            >
                              {React.createElement(
                                MODE_DESCRIPTIONS[data.address.mode].icon,
                                { className: 'size-5', 'aria-hidden': true }
                              )}
                            </span>
                            <div className="flex min-w-0 flex-col gap-0.5">
                              <span className="truncate text-base font-semibold leading-tight">
                                {MODE_DESCRIPTIONS[data.address.mode].label}
                              </span>
                              {(data.address.mode === 'ALIAS' ||
                                data.address.mode === 'PROXY_ALIAS') &&
                                data.address.redirect && (
                                  <span className="truncate font-mono text-[13px] text-muted-foreground">
                                    → {data.address.redirect}
                                  </span>
                                )}
                              {data.address.mode === 'CUSTOM_NWC' &&
                                boundWallet && (
                                  <span className="flex items-center gap-1.5 truncate text-[13px] text-muted-foreground">
                                    {boundWallet.name}
                                    <WalletBalanceInline
                                      connectionString={
                                        data.effectiveConnectionString
                                      }
                                      className="before:mr-1 before:content-['·']"
                                    />
                                  </span>
                                )}
                            </div>
                          </div>

                          {data.address.mode === 'CUSTOM_NWC' &&
                            boundWallet && (
                              <Button
                                asChild
                                variant="outline"
                                size="sm"
                                className="shrink-0"
                              >
                                <Link
                                  href={`/admin/remote-wallets/${boundWallet.id}`}
                                  aria-label={`View remote wallet ${boundWallet.name}`}
                                >
                                  <Wallet className="size-3.5" aria-hidden />
                                  <span>View wallet</span>
                                  <ExternalLink
                                    className="size-3.5"
                                    aria-hidden
                                  />
                                </Link>
                              </Button>
                            )}

                          {modeOpen ? (
                            // Open: the form's actions live up here, next to the
                            // mode they change, so they stay in view no matter
                            // how long the expanded form gets. `form=` lets Save
                            // submit it from outside the <form> element.
                            <div className="flex shrink-0 items-center gap-2">
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                disabled={saving}
                                onClick={cancelModeEdit}
                              >
                                Cancel
                              </Button>
                              <Button
                                type="submit"
                                form={MODE_FORM_ID}
                                size="sm"
                                disabled={saveDisabled}
                              >
                                {saving && (
                                  <Spinner size={16} data-icon="inline-start" />
                                )}
                                Save
                              </Button>
                            </div>
                          ) : (
                            <CollapsibleTrigger asChild>
                              <Button
                                variant="secondary"
                                size="sm"
                                className="shrink-0"
                              >
                                Switch
                              </Button>
                            </CollapsibleTrigger>
                          )}
                        </div>
                        <CollapsibleContent className="overflow-hidden border-t lw-hairline data-[state=closed]:animate-collapsible-up data-[state=open]:animate-collapsible-down">
                          <form
                            id={MODE_FORM_ID}
                            onSubmit={handleModeSubmit}
                            className="flex flex-col gap-5 p-4 sm:p-5"
                          >
                            <RadioGroup
                              value={mode}
                              onValueChange={value =>
                                setMode(value as LightningAddressMode)
                              }
                              disabled={saving}
                              className="grid gap-2 sm:grid-cols-2"
                            >
                              {modeOptions.map(option => {
                                const isActive = mode === option
                                return (
                                  <Label
                                    key={option}
                                    htmlFor={`mode-${option}`}
                                    className={cn(
                                      'flex min-h-14 cursor-pointer items-start gap-3 rounded-xl p-3.5 transition-colors',
                                      isActive
                                        ? 'lw-tint'
                                        : 'bg-white/5 inset-ring inset-ring-border hover:bg-white/8'
                                    )}
                                  >
                                    <RadioGroupItem
                                      id={`mode-${option}`}
                                      value={option}
                                      className="mt-0.5"
                                    />
                                    <div className="flex flex-col gap-1">
                                      <span className="flex items-center gap-1.5 text-[15px] font-semibold leading-tight text-foreground">
                                        {React.createElement(
                                          MODE_DESCRIPTIONS[option].icon,
                                          {
                                            className: cn(
                                              'size-4',
                                              isActive
                                                ? 'text-tone-light'
                                                : 'text-muted-foreground'
                                            ),
                                            'aria-hidden': true
                                          }
                                        )}
                                        {MODE_DESCRIPTIONS[option].label}
                                      </span>
                                      <span className="text-[13px] font-normal leading-snug text-muted-foreground">
                                        {MODE_DESCRIPTIONS[option].help}
                                      </span>
                                    </div>
                                  </Label>
                                )
                              })}
                            </RadioGroup>

                            {/* `key={mode}` remounts on every switch, so the
                            fade replays instead of only firing the first time a
                            block appears. */}
                            {(mode === 'ALIAS' || mode === 'PROXY_ALIAS') && (
                              <div
                                key={mode}
                                className="animate-field-in space-y-2"
                              >
                                <Label htmlFor="redirect">Redirect to</Label>
                                <LightningAddressInput
                                  inputRef={redirectInputRef}
                                  id="redirect"
                                  placeholder="someone@example.com"
                                  value={redirect}
                                  disabled={saving}
                                  invalid={aliasInvalid}
                                  onChange={setRedirect}
                                />
                                {aliasInvalid && (
                                  <p className="flex items-center gap-1.5 text-[13px] text-danger">
                                    <AlertTriangle
                                      className="size-3.5 shrink-0"
                                      aria-hidden
                                    />
                                    Enter a valid Lightning address.
                                  </p>
                                )}
                                {mode === 'PROXY_ALIAS' && (
                                  <p className="text-[13px] leading-relaxed text-muted-foreground">
                                    LaWallet receives the payer invoice first,
                                    then requests and pays the destination
                                    invoice in the background. This requires the
                                    operator proxy service to be enabled.
                                  </p>
                                )}
                              </div>
                            )}

                            {mode === 'CUSTOM_NWC' && (
                              <div
                                key={mode}
                                className="animate-field-in space-y-4"
                              >
                                {data.wallets.length > 0 ? (
                                  <div className="space-y-2">
                                    <Label htmlFor="remote-wallet">
                                      Use wallet
                                    </Label>
                                    {data.address.isPrimary && (
                                      <p className="text-[13px] text-muted-foreground">
                                        The selected wallet becomes the account
                                        primary wallet.
                                      </p>
                                    )}
                                    <Select
                                      value={remoteWalletId}
                                      onValueChange={handleWalletSelect}
                                      disabled={saving}
                                    >
                                      <SelectTrigger id="remote-wallet">
                                        <SelectValue placeholder="Pick a wallet" />
                                      </SelectTrigger>
                                      <SelectContent>
                                        <SelectItem
                                          value={CONNECT_NEW_WALLET_VALUE}
                                        >
                                          <span className="flex items-center gap-2">
                                            <Plus className="size-3.5 text-muted-foreground" />
                                            <span>Connect new wallet</span>
                                          </span>
                                        </SelectItem>
                                        <SelectSeparator />
                                        {data.wallets.map(
                                          (w: WalletRemoteWalletSummary) => (
                                            <SelectItem
                                              key={w.id}
                                              value={w.id}
                                              disabled={w.status === 'DISABLED'}
                                            >
                                              {w.name}
                                              {w.isDefault && ' (primary)'}
                                              {w.status === 'DISABLED' &&
                                                ' — disabled'}
                                            </SelectItem>
                                          )
                                        )}
                                      </SelectContent>
                                    </Select>
                                    {customMissing && (
                                      <p className="flex items-center gap-1.5 text-[13px] text-danger">
                                        <AlertTriangle
                                          className="size-3.5 shrink-0"
                                          aria-hidden
                                        />
                                        Pick a wallet to continue.
                                      </p>
                                    )}
                                  </div>
                                ) : (
                                  // No wallets yet — wallets are created on the
                                  // Remote Wallets page, so point the user there.
                                  <p className="text-[13px] text-muted-foreground">
                                    You don&apos;t have any wallets yet.{' '}
                                    <Link
                                      href="/admin/remote-wallets"
                                      className="rounded-md text-tone-light underline-offset-4 hover:underline"
                                    >
                                      Add one on the Remote wallets page
                                    </Link>{' '}
                                    first.
                                  </p>
                                )}
                              </div>
                            )}
                          </form>
                        </CollapsibleContent>
                      </Collapsible>
                    )}

                    {/* The proxy's pending balance is a queue, not a wallet
                    total, so it sits right under the mode that creates it. */}
                    {isOwner && persistedMode === 'PROXY_ALIAS' && (
                      <ProxyPendingBalanceCard
                        username={username}
                        configuredDestination={data.address.redirect}
                      />
                    )}
                  </SetupSection>

                  <SetupSection
                    icon={Bitcoin}
                    title="On-chain silent payment"
                    badge="BIP-353"
                    description="Publish a reusable on-chain address that wallets resolve from your human-readable name."
                  >
                    <Bip353ValueCard
                      key={data.address.silentPaymentAddress ?? ''}
                      id="sp"
                      username={username}
                      domain={domain}
                      current={data.address.silentPaymentAddress ?? null}
                      enabled={data.silentPaymentsEnabled === true}
                      isOwner={isOwner}
                      intro="Receive on-chain with a reusable silent payment address. Wallets that support BIP-353 can pay"
                      inputLabel="Silent payment address"
                      placeholder="sp1q…"
                      unavailable="Not available on this instance — the operator hasn't turned on silent payments for BIP-353 yet."
                      saving={savingSilentPayment}
                      onSave={next => setSilentPayment(username, next)}
                      savedMessage="Silent payment address published"
                      removedMessage="Silent payment removed"
                    />
                  </SetupSection>

                  <SetupSection
                    icon={CircleDollarSign}
                    title="USDT on Polygon"
                    badge="UMA"
                    description="Receive USDT on this Lightning address. Wallets that settle on-chain (Tether Wallet, LaWallet) pay your Polygon address instead of a Lightning invoice."
                  >
                    <Bip353ValueCard
                      key={data.address.usdtPolygonAddress ?? ''}
                      id="usdt-polygon"
                      username={username}
                      domain={domain}
                      handle={fullAddress}
                      current={data.address.usdtPolygonAddress ?? null}
                      enabled
                      isOwner={isOwner}
                      intro="Paste a Polygon address you control. USDT wallets can then pay"
                      inputLabel="Polygon address"
                      placeholder="0x…"
                      unavailable=""
                      saving={savingUsdtPolygon}
                      onSave={next => setUsdtPolygon(username, next)}
                      savedMessage="USDT address saved"
                      removedMessage="USDT address removed"
                    />
                  </SetupSection>

                  <SetupSection
                    icon={Sparkles}
                    title="BOLT12 offer"
                    badge="BIP-353"
                    description="A static, reusable Lightning offer from your own node — payers fetch invoices over Lightning, with no web server in between."
                  >
                    <Bip353ValueCard
                      key={data.address.bolt12Offer ?? ''}
                      id="bolt12"
                      username={username}
                      domain={domain}
                      current={data.address.bolt12Offer ?? null}
                      enabled={data.bolt12OffersEnabled === true}
                      isOwner={isOwner}
                      intro="Paste an offer from a BOLT12 wallet or node (Phoenix, Core Lightning, LDK…). Wallets that support BIP-353 can then pay"
                      inputLabel="BOLT12 offer"
                      placeholder="lno1…"
                      unavailable="Not available on this instance — the operator hasn't turned on BOLT12 offers for BIP-353 yet."
                      saving={savingBolt12Offer}
                      onSave={next => setBolt12Offer(username, next)}
                      savedMessage="BOLT12 offer published"
                      removedMessage="BOLT12 offer removed"
                    />
                  </SetupSection>
                </TabsContent>

                {/* ── Recent invoices ──────────────────────────────────── */}
                {isOwner && (
                  <TabsContent value="invoices" className={TAB_CONTENT_CLASS}>
                    <AddressInvoicesCard username={username} />
                    {persistedMode === 'PROXY_ALIAS' && (
                      <ProxyForwardingActivity username={username} />
                    )}
                  </TabsContent>
                )}

                {/* ── Danger ───────────────────────────────────────────── */}
                {isOwner && (
                  <TabsContent value="danger" className={TAB_CONTENT_CLASS}>
                    <div className="lw-tint lw-tint-danger overflow-hidden rounded-3xl">
                      <div className="flex flex-col gap-5 p-5 sm:flex-row sm:items-center sm:justify-between sm:p-7">
                        <div className="flex gap-4">
                          <span className="flex size-11 shrink-0 items-center justify-center rounded-full bg-danger/14 text-danger">
                            <Trash2 className="size-5" aria-hidden />
                          </span>
                          <div className="flex flex-col gap-1.5">
                            <span className="lw-label text-danger">
                              Danger zone
                            </span>
                            <h3 className="text-base font-semibold leading-tight tracking-tight">
                              Delete this address
                            </h3>
                            <p className="max-w-prose text-[13px] leading-relaxed text-muted-foreground">
                              Permanently removes{' '}
                              <span className="font-mono text-foreground">
                                {fullAddress}
                              </span>
                              . Payments sent to it will fail, and anyone can
                              claim the name afterwards. This cannot be undone.
                            </p>
                          </div>
                        </div>
                        <Button
                          variant="destructive"
                          disabled={deleting}
                          onClick={() => setDeleteOpen(true)}
                          className="shrink-0 self-start sm:self-center"
                        >
                          <Trash2 aria-hidden />
                          Delete address
                        </Button>
                      </div>
                    </div>

                    <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
                      <AlertDialogContent>
                        <AlertDialogHeader>
                          <AlertDialogTitle>
                            Delete {fullAddress}?
                          </AlertDialogTitle>
                          <AlertDialogDescription>
                            This action cannot be undone. The address will be
                            permanently removed and can no longer receive
                            payments.
                          </AlertDialogDescription>
                        </AlertDialogHeader>
                        <AlertDialogFooter>
                          <AlertDialogCancel disabled={deleting}>
                            Cancel
                          </AlertDialogCancel>
                          <AlertDialogAction
                            disabled={deleting}
                            onClick={event => {
                              // Keep the dialog mounted through the async delete so its
                              // disabled/spinner state is visible; close + navigate run
                              // inside handleDelete once the request resolves.
                              event.preventDefault()
                              handleDelete()
                            }}
                            className={buttonVariants({
                              variant: 'destructive'
                            })}
                          >
                            {deleting && <Spinner size={16} />}
                            Delete
                          </AlertDialogAction>
                        </AlertDialogFooter>
                      </AlertDialogContent>
                    </AlertDialog>
                  </TabsContent>
                )}
              </Tabs>
            </div>
          )
        })()
      )}

      <CreateRemoteWalletDialog
        open={createWalletOpen}
        onOpenChange={setCreateWalletOpen}
        onCreated={handleWalletCreated}
        showTrigger={false}
      />

      <Dialog
        open={aliasProbeOpen}
        onOpenChange={open => {
          if (aliasProbePhase === 'checking' || aliasProbePhase === 'saving') {
            return
          }
          setAliasProbeOpen(open)
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Validate alias address</DialogTitle>
            <DialogDescription>
              Checking {aliasProbeAddress || 'the alias target'} before saving
              the redirect.
            </DialogDescription>
          </DialogHeader>

          <div className="lw-inset flex flex-col rounded-2xl px-4">
            {ALIAS_PROBE_CHECKS.map(checkMeta => {
              const check = aliasProbeChecks[checkMeta.key]
              return (
                <div
                  key={checkMeta.key}
                  className="border-b py-3.5 lw-hairline last:border-b-0"
                >
                  <div className="flex items-start gap-3">
                    <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center">
                      <AliasProbeStatusIcon status={check.status} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-3">
                        <p className="font-mono text-sm font-medium">
                          {checkMeta.label}
                        </p>
                        <span
                          className={cn(
                            'text-xs font-semibold text-muted-foreground',
                            check.status === 'valid' && 'text-success',
                            check.status === 'invalid' && 'text-danger'
                          )}
                        >
                          {check.status === 'pending'
                            ? 'Checking'
                            : check.status === 'valid'
                              ? 'Passed'
                              : 'Unsupported'}
                        </span>
                      </div>
                      <p className="mt-1 text-[13px] leading-snug text-muted-foreground">
                        {check.message || checkMeta.description}
                      </p>
                      <Progress
                        value={aliasProbeProgressValue(check.status)}
                        aria-label={`${checkMeta.label} validation progress`}
                        className={cn(
                          'mt-3 h-1 bg-white/8',
                          check.status === 'valid' && '[&>div]:bg-success',
                          check.status === 'invalid' && '[&>div]:bg-danger'
                        )}
                      />
                    </div>
                  </div>
                </div>
              )
            })}
          </div>

          {aliasProbePhase === 'checking' && (
            <div className="flex items-center gap-3 rounded-xl bg-white/5 px-4 py-3 text-sm text-muted-foreground">
              <Spinner size={16} aria-hidden />
              Checking the alias target…
            </div>
          )}

          {aliasProbePhase === 'blocked' && (
            <Alert variant="destructive">
              <XCircle className="size-4" aria-hidden />
              <AlertDescription>
                LUD-16 did not pass, so this alias cannot be saved.
              </AlertDescription>
            </Alert>
          )}

          {aliasProbePhase === 'warnings' && (
            <Alert variant="warning" role="status">
              <AlertTriangle className="size-4" aria-hidden />
              <AlertDescription>
                {aliasProbeHasOptionalWarnings
                  ? 'LUD-16 passed. The optional capability warnings above will not block forwarding.'
                  : 'Validation passed, but the save did not complete. You can try again.'}
              </AlertDescription>
            </Alert>
          )}

          {aliasProbePhase === 'saving' && (
            <div className="flex items-center gap-3 rounded-xl bg-white/5 px-4 py-3 text-sm text-muted-foreground">
              <Spinner size={16} aria-hidden />
              Saving alias redirect…
            </div>
          )}

          <DialogFooter className="gap-2 sm:gap-0">
            {aliasProbePhase === 'blocked' && (
              <Button
                type="button"
                variant="secondary"
                onClick={() => setAliasProbeOpen(false)}
              >
                Close
              </Button>
            )}
            {aliasProbePhase === 'warnings' && (
              <>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={saving}
                  onClick={() => setAliasProbeOpen(false)}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  disabled={saving}
                  onClick={saveAfterAliasProbeWarnings}
                >
                  {saving && <Spinner size={16} data-icon="inline-start" />}
                  Save alias
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
