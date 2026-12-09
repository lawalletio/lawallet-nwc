'use client'

import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent
} from 'react'
import Link from 'next/link'
import Image from 'next/image'
import {
  Eye,
  EyeOff,
  Landmark,
  LayoutDashboard,
  LogOut,
  QrCode,
  Sparkles,
  X
} from 'lucide-react'
import { useApi } from '@/lib/client/hooks/use-api'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { useAnimatedNumber } from '@/lib/client/hooks/use-animated-number'
import { resolveUserNwc } from '@/lib/client/wallet-nwc'
import {
  useWalletNwc,
  useWalletNwcTransactions
} from '@/components/wallet/nwc-provider'
import { listTransactions, type NwcTransaction } from '@/lib/client/nwc'
import type { NwcTransactionEvent } from '@/lib/client/use-nwc-balance'
import { nwcCacheKey } from '@/lib/client/cache/key'
import {
  readRecent as readRecentTxs,
  upsertMany as upsertTxs
} from '@/lib/client/cache/activity-cache'
import { useAuth } from '@/components/admin/auth-context'
import { useBrandLogotypes } from '@/lib/client/hooks/use-brand'
import { useNostrProfile } from '@/lib/client/nostr-profile'
import { useFirstLoadProgress } from '@/components/pwa/first-load-progress'
import {
  convertSats,
  useYadioRates,
  type BtcRates
} from '@/lib/client/use-yadio-ticker'
import {
  currenciesActions,
  useActiveCurrencies,
  useSelectedCurrencyCode,
  type Currency as CurrencyDef
} from '@/lib/client/currencies-store'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Spinner } from '@/components/ui/spinner'
import { Skeleton } from '@/components/ui/skeleton'
import { NavTabbar } from '@/components/wallet/shared/nav-tabbar'
import { RelayErrorBadge } from '@/components/wallet/shared/relay-error-badge'
import { TransactionRow } from '@/components/wallet/shared/transaction-row'
import { Nip05ClaimDialog } from '@/components/wallet/home/nip05-claim-dialog'
import { VerifiedBadge } from '@/components/shared/verified-badge'
import { useVerifiedNip05 } from '@/lib/client/nip05-claim-status'
import {
  activityDetailHref,
  demoActivityTransactions
} from '@/lib/client/activity-detail'
import {
  dismissActivationBonus,
  readActivationBonus,
  serverActivationBonus,
  subscribeActivationBonus
} from '@/lib/client/activation-bonus-notice'
import { useT, type Dict } from '@/lib/client/i18n'
import { cn } from '@/lib/utils'

interface UserMeResponse {
  userId: string
  lightningAddress: string | null
  nwcString: string
  effectiveNwcString: string | null
  primaryAddressMode: string | null
  primaryUsername: string | null
}

export function HomeScreen() {
  const t = useT()
  const { logout, pubkey, role } = useAuth()
  const { isotypo, logotype } = useBrandLogotypes()
  const { profile } = useNostrProfile(pubkey)
  const verifiedNip05 = useVerifiedNip05()
  const { rates } = useYadioRates()
  const activeCurrencies = useActiveCurrencies()
  const { data: me, loading: meLoading } =
    useApi<UserMeResponse>('/api/users/me')
  // The wallet app is anchored to the primary RemoteWallet. The API also
  // reports the primary address's route for display/diagnostics, but
  // send/receive/balance/activity should spend from the primary wallet.
  const effectiveNwc = resolveUserNwc(me)
  // Bump on each NIP-47 notification so the recent-activity preview can
  // refetch. The layout's provider owns the relay connection, so this
  // survives navigation instead of resubscribing per screen.
  const [txTick, setTxTick] = useState(0)
  const [liveTx, setLiveTx] = useState<{
    nwcKey: string
    tx: NwcTransaction
  } | null>(null)
  const { sats, error, loading, fromCache, status, refetch, nwcString, cue } =
    useWalletNwc()
  const nwcKey = nwcString ? nwcCacheKey(nwcString) : null
  useWalletNwcTransactions(tx => {
    if (!nwcKey) return
    setTxTick(t => t + 1)
    setLiveTx({ nwcKey, tx: eventToTransaction(tx) })
  })

  const { data: settings } = useSettings()

  // Feed the first-load progress bar: profile lands when `/api/users/me`
  // resolves; balance lands as soon as we have a number (cache or live) or a
  // definitive error. Reports are idempotent no-ops after the first load.
  const { report } = useFirstLoadProgress()
  useEffect(() => {
    if (!meLoading) report('profile')
  }, [meLoading, report])
  useEffect(() => {
    if (sats !== null || fromCache || error) report('balance')
  }, [sats, fromCache, error, report])
  // When the operator auto-creates wallets, a user without one yet isn't
  // "unconnected" — receiving mints an LNCurl wallet on demand. So we surface a
  // friendly message instead of the dead-end empty state and let them receive.
  const autoCreate = settings?.lncurl_auto_create === 'true'
  const canCashOut =
    settings?.integration_bullbitcoin === 'true' ||
    settings?.integration_wapu === 'true'

  const hasAddress = Boolean(me?.lightningAddress)
  const hasNwc = Boolean(effectiveNwc)
  // Receiving works when a wallet exists OR one will be auto-created on demand.
  const canReceive = hasAddress && (hasNwc || autoCreate)
  // Only show the first-paint spinner when there's literally nothing to
  // render. With cached `sats` we want the cached number visible
  // immediately, animated via the pulse state inside `BalanceText`.
  const showSpinner =
    (loading || meLoading) && sats === null && !error && !fromCache
  const pulseBalance = loading && fromCache && sats !== null

  const currencyCode = useSelectedCurrencyCode()
  const [balanceHidden, setBalanceHidden] = useState(false)
  // Server snapshot is null so hydration matches. The client snapshot reads
  // the amount stashed when the claim route actually paid the instance bonus.
  const bonusSats = useSyncExternalStore(
    subscribeActivationBonus,
    readActivationBonus,
    serverActivationBonus
  )
  const bonusRefetched = useRef(false)
  const [pendingAction, setPendingAction] = useState<'receive' | 'send' | null>(
    null
  )

  const avatarSrc = profile?.picture || isotypo

  // Refetch once so a payment that settled during claim is not stuck at the
  // pre-credit number. No note is shown when the instance bonus is off.
  useEffect(() => {
    if (bonusSats == null || bonusRefetched.current) return
    bonusRefetched.current = true
    void refetch()
  }, [bonusSats, refetch])

  // Snap back to the first active currency if the user removes the one
  // currently displayed (otherwise we'd render `—` forever).
  const selectedCurrency =
    activeCurrencies.find(c => c.code === currencyCode) ?? activeCurrencies[0]
  const activeCode = selectedCurrency?.code ?? 'SAT'

  useEffect(() => {
    if (!pendingAction) return
    const timer = window.setTimeout(() => setPendingAction(null), 12_000)
    return () => window.clearTimeout(timer)
  }, [pendingAction])

  function handleActionClick(
    action: 'receive' | 'send',
    event: MouseEvent<HTMLAnchorElement>
  ) {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return
    }
    setPendingAction(action)
  }

  return (
    <main className="flex flex-1 flex-col">
      <header className="flex items-center justify-between gap-3 px-4 pt-4">
        <div className="relative shrink-0">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label={
                  pubkey
                    ? t.home.accountWithKey(
                        `${pubkey.slice(0, 8)}…${pubkey.slice(-4)}`
                      )
                    : t.home.account
                }
                className="relative flex size-11 shrink-0 items-center justify-center overflow-hidden rounded-full bg-card transition-colors hover:opacity-90"
              >
                <Image
                  src={avatarSrc}
                  alt=""
                  fill
                  sizes="44px"
                  className={cn(
                    profile?.picture ? 'object-cover' : 'object-contain p-1.5'
                  )}
                  unoptimized
                />
              </button>
            </DropdownMenuTrigger>
            {/* Tapping the avatar used to log the user straight out. Now it opens
              a small menu with a jump to the admin dashboard
              (all signed-in roles); logout stays available but
              is no longer a one-tap accident. */}
            <DropdownMenuContent align="start" className="w-52">
              {role && (
                <>
                  <DropdownMenuItem asChild>
                    <Link href="/admin">
                      <LayoutDashboard className="size-4" />
                      {t.home.adminDashboard}
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                </>
              )}
              <DropdownMenuItem onClick={logout}>
                <LogOut className="size-4" />
                {t.home.logOut}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          {verifiedNip05 && (
            <span className="pointer-events-none absolute -bottom-0.5 -right-0.5 grid place-items-center rounded-full bg-background p-px">
              <VerifiedBadge
                label={t.home.nip05Claim.verifiedAs(verifiedNip05)}
              />
            </span>
          )}
        </div>

        <div className="relative flex h-11 flex-1 items-center justify-center rounded-2xl bg-card px-4">
          <Image
            src={logotype}
            alt={t.home.communityLogoAlt}
            width={88}
            height={20}
            className="h-5 w-auto object-contain"
            unoptimized
          />
        </div>

        <button
          type="button"
          onClick={() => setBalanceHidden(v => !v)}
          aria-label={balanceHidden ? t.home.showBalance : t.home.hideBalance}
          aria-pressed={balanceHidden}
          className="flex size-11 shrink-0 items-center justify-center rounded-2xl bg-card text-foreground transition-colors hover:bg-accent"
        >
          {balanceHidden ? (
            <EyeOff className="size-5" />
          ) : (
            <Eye className="size-5" />
          )}
        </button>
      </header>

      <section className="relative flex flex-col items-center gap-3 px-4 pb-4 pt-8">
        <div className="flex items-center gap-2">
          <span className="text-xs uppercase tracking-wider text-muted-foreground">
            {t.home.yourBalance}
          </span>
          <RelayErrorBadge
            status={status}
            error={error}
            hasCachedValue={sats !== null}
            onRetry={refetch}
          />
        </div>

        <div className="relative flex min-h-14 w-full flex-col items-center justify-center">
          <div className="relative flex items-baseline gap-2 tabular-nums">
            {cue ? (
              <span
                aria-hidden
                className={cn(
                  'pointer-events-none absolute left-1/2 top-1/2 size-28 -translate-x-1/2 -translate-y-1/2 rounded-full blur-2xl motion-reduce:opacity-40',
                  cue.type === 'incoming'
                    ? 'bg-green-500/25'
                    : 'bg-orange-500/25'
                )}
              />
            ) : null}
            {showSpinner ? (
              <Skeleton className="h-9 w-40" />
            ) : sats === null && error ? (
              <span className="text-base text-destructive">
                {t.shared.balance.unavailable}
              </span>
            ) : (
              <>
                <BalanceText
                  key={nwcKey ?? 'idle'}
                  hidden={balanceHidden}
                  sats={sats}
                  code={activeCode}
                  rates={rates}
                  pulse={pulseBalance}
                  motion={cue?.type ?? null}
                />
                <span className="text-base font-normal text-muted-foreground">
                  {activeCode === 'SAT' ? 'sats' : activeCode}
                </span>
              </>
            )}
          </div>
        </div>

        {bonusSats != null && (
          <p className="flex max-w-xs items-start gap-2 text-center text-xs text-muted-foreground">
            <span>{t.home.bonusNote(bonusSats.toLocaleString('en-US'))}</span>
            <button
              type="button"
              onClick={dismissActivationBonus}
              aria-label={t.home.dismissBonus}
              className="mt-0.5 shrink-0 text-muted-foreground transition-colors hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          </p>
        )}

        <CurrencyChips
          currencies={activeCurrencies}
          value={activeCode}
          onChange={currenciesActions.select}
        />
      </section>

      <div className="flex gap-3 px-4">
        <Button
          asChild={canReceive}
          variant="secondary"
          className="h-12 flex-1 overflow-hidden"
          disabled={!canReceive}
        >
          {canReceive ? (
            <ActionNavLink
              href="/wallet/receive"
              label={t.home.receive}
              loading={pendingAction === 'receive'}
              onClick={event => handleActionClick('receive', event)}
            />
          ) : (
            <span>{t.home.receive}</span>
          )}
        </Button>
        <Button
          asChild={hasNwc}
          variant="theme"
          className="h-12 flex-1 overflow-hidden"
          disabled={!hasNwc}
        >
          {hasNwc ? (
            <ActionNavLink
              href="/wallet/send"
              label={t.home.send}
              loading={pendingAction === 'send'}
              onClick={event => handleActionClick('send', event)}
            />
          ) : (
            <span>{t.home.send}</span>
          )}
        </Button>
      </div>

      {hasAddress && me?.lightningAddress && (
        <Link
          href="/wallet/receive"
          className="mx-4 mt-4 flex items-center gap-3 rounded-xl border border-border bg-card px-4 py-3 text-left transition-colors hover:bg-accent/40"
        >
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="text-xs text-muted-foreground">
              {t.home.address}
            </span>
            <span className="truncate text-base font-semibold text-foreground">
              {me.lightningAddress}
            </span>
          </div>
          <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-background text-muted-foreground">
            <QrCode className="size-5" />
          </span>
        </Link>
      )}

      {hasNwc && canCashOut && (
        <Link
          href="/wallet/cash-out"
          className="mx-4 mt-4 flex items-center gap-3 rounded-xl border border-border bg-card px-4 py-3 text-sm text-foreground transition-colors hover:bg-accent/40"
        >
          <Landmark className="size-4 text-muted-foreground" />
          <span className="flex-1">{t.cashOut.homeCta}</span>
          <span className="text-xs text-muted-foreground">→</span>
        </Link>
      )}

      {!hasAddress && !meLoading && (
        <Link
          href="/wallet/claim-username"
          className="mx-4 mt-4 flex items-center gap-3 rounded-xl border border-dashed border-nwc-purple/40 bg-nwc-purple/5 px-4 py-3 text-sm text-foreground transition-colors hover:bg-nwc-purple/10"
        >
          <Sparkles className="size-4 text-nwc-purple" />
          <span className="flex-1">{t.home.claimAddress}</span>
          <span className="text-xs text-muted-foreground">→</span>
        </Link>
      )}

      {!hasNwc &&
        !meLoading &&
        (autoCreate ? (
          // Auto-create on: receiving mints a wallet on demand, so this is an
          // invitation, not a dead end.
          <div className="mx-4 mt-4 rounded-xl border border-dashed border-nwc-purple/40 bg-nwc-purple/5 p-4 text-sm text-muted-foreground">
            <p className="font-medium text-foreground">
              {t.home.autoCreateTitle}
            </p>
            <p className="mt-1 text-xs">{t.home.autoCreateBody}</p>
          </div>
        ) : (
          <div className="mx-4 mt-4 rounded-xl border border-border bg-card/60 p-4 text-sm text-muted-foreground">
            <p className="font-medium text-foreground">
              {t.home.noWalletTitle}
            </p>
            <p className="mt-1 text-xs">{t.home.noWalletBody}</p>
            <Button asChild variant="secondary" size="sm" className="mt-3">
              <Link href="/wallet/settings/remote-wallets">
                {t.home.connectWallet}
              </Link>
            </Button>
          </div>
        ))}

      <ActivityPreview
        nwcString={effectiveNwc}
        refreshKey={txTick}
        liveTx={liveTx && nwcKey && liveTx.nwcKey === nwcKey ? liveTx.tx : null}
      />

      <NavTabbar />
      <Nip05ClaimDialog />
    </main>
  )
}

function ActionNavLink({
  className,
  href,
  label,
  loading,
  onClick
}: {
  className?: string
  href: string
  label: string
  loading: boolean
  onClick: (event: MouseEvent<HTMLAnchorElement>) => void
}) {
  return (
    <Link
      href={href}
      onClick={onClick}
      aria-busy={loading}
      className={cn('relative', className)}
    >
      <span
        className={cn(
          'inline-flex transition-[opacity,transform] duration-200 ease-out',
          loading ? 'translate-y-1 opacity-0' : 'translate-y-0 opacity-100'
        )}
      >
        {label}
      </span>
      <span
        aria-hidden
        className={cn(
          'absolute inset-0 flex items-center justify-center transition-[opacity,transform] duration-200 ease-out',
          loading ? 'scale-100 opacity-100' : 'scale-90 opacity-0'
        )}
      >
        <Spinner size={16} />
      </span>
    </Link>
  )
}

/**
 * Formats a sats amount for the requested display currency. Returns `—`
 * when the fiat rate isn't available yet so the layout doesn't shift
 * between `0` and the real number on first paint.
 *
 * `code` is a 3-letter ticker from `CURRENCY_CATALOG`. The conversion is
 * delegated to `convertSats`; this function only handles formatting:
 *   - `SAT`  → integer with thousands separators
 *   - `BTC`  → 8 fractional digits
 *   - fiat   → 2 fractional digits
 */
function formatAmount(
  sats: number,
  code: string,
  rates: BtcRates | null
): string {
  const value = convertSats(sats, code, rates)
  if (value === null) return '—'
  if (code === 'SAT') return value.toLocaleString()
  if (code === 'BTC') {
    return value.toLocaleString(undefined, {
      minimumFractionDigits: 8,
      maximumFractionDigits: 8
    })
  }
  return value.toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })
}

/**
 * Renders the big balance number. For BTC we visually mute the leading-
 * zero prefix (everything up to the first non-zero fractional digit) so
 * the sats-significant tail pops — e.g. `0.00001000` shows `0.0000` in
 * muted-foreground and `1000` in foreground for a 1,000-sat balance.
 */
function BalanceText({
  hidden,
  sats,
  code,
  rates,
  pulse = false,
  motion = null
}: {
  hidden: boolean
  sats: number | null
  code: string
  rates: BtcRates | null
  /**
   * Apply a Tailwind `animate-pulse` to the digits so a cached value
   * visibly indicates "refreshing" without dropping the number out for a
   * spinner. Set by the parent when `loading && fromCache && sats !== null`.
   */
  pulse?: boolean
  /** Direction of the live payment cue, used to tint the odometer. */
  motion?: 'incoming' | 'outgoing' | null
}) {
  const animatedSats = useAnimatedNumber(sats)
  const rolling =
    sats != null && animatedSats !== sats
      ? animatedSats < sats
        ? 'incoming'
        : 'outgoing'
      : motion
  // The pulse class lives on the outer wrapper so it covers the gray
  // prefix + white tail in the BTC case. Opacity dip + animation keeps
  // the digits clearly readable while signalling staleness.
  const wrapClass = cn(
    'relative text-5xl font-semibold leading-none transition-colors duration-300',
    pulse && 'animate-pulse opacity-70',
    rolling === 'incoming' && 'text-green-500',
    rolling === 'outgoing' && 'text-orange-500',
    !rolling && 'text-foreground'
  )

  if (hidden) {
    return <span className={wrapClass}>•••••</span>
  }
  if (sats === null) {
    return <span className={wrapClass}>—</span>
  }

  const formatted = formatAmount(animatedSats, code, rates)

  if (code !== 'BTC') {
    return <span className={wrapClass}>{formatted}</span>
  }

  const { gray, white } = splitBtcForEmphasis(formatted)
  return (
    <span className={wrapClass}>
      {gray && (
        <span className={rolling ? 'opacity-70' : 'text-muted-foreground'}>
          {gray}
        </span>
      )}
      <span>{white}</span>
    </span>
  )
}

/**
 * Splits a BTC display string into its non-significant leading-zero
 * prefix and the rest. Cases:
 *   `1.23456789`  →  gray=""           white="1.23456789"
 *   `0.00001000`  →  gray="0.0000"     white="1000"
 *   `0.00000001`  →  gray="0.0000000"  white="1"
 *   `0.00000000`  →  gray="0.00000000" white=""
 */
export function splitBtcForEmphasis(formatted: string): {
  gray: string
  white: string
} {
  const dotIdx = formatted.indexOf('.')
  if (dotIdx === -1) {
    return { gray: '', white: formatted }
  }
  const intPart = formatted.slice(0, dotIdx)
  if (intPart !== '0') {
    return { gray: '', white: formatted }
  }
  const fraction = formatted.slice(dotIdx + 1)
  const leadingZeros = fraction.match(/^0*/)?.[0] ?? ''
  if (leadingZeros.length === fraction.length) {
    return { gray: formatted, white: '' }
  }
  return {
    gray: '0.' + leadingZeros,
    white: fraction.slice(leadingZeros.length)
  }
}

function CurrencyChips({
  currencies,
  value,
  onChange
}: {
  currencies: CurrencyDef[]
  value: string
  onChange: (next: string) => void
}) {
  if (currencies.length <= 1) return null
  return (
    <div className="flex items-center gap-1 rounded-full bg-card p-1">
      {currencies.map(currency => {
        const label = currency.code === 'SAT' ? 'sats' : currency.code
        return (
          <button
            key={currency.code}
            type="button"
            onClick={() => onChange(currency.code)}
            className={cn(
              'rounded-full px-3 py-1 text-xs font-medium transition-colors',
              value === currency.code
                ? 'bg-background text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            {label}
          </button>
        )
      })}
    </div>
  )
}

/**
 * Compact recent-activity preview at the bottom of the home screen.
 *
 * Pulls the most recent 5 transactions from NWC `list_transactions`,
 * rendered with the shared `TransactionRow`. The list refetches
 * when `refreshKey` bumps — the parent home screen drives that off the
 * existing NIP-47 notification subscription so we don't open a second
 * relay connection just for this widget. The full paginated feed lives
 * at `/wallet/activity` (phase 2).
 */
function ActivityPreview({
  nwcString,
  refreshKey,
  liveTx
}: {
  nwcString: string | null
  refreshKey: number
  liveTx: NwcTransaction | null
}) {
  const t = useT()
  const [transactions, setTransactions] = useState<NwcTransaction[] | null>(
    null
  )
  const [loadingTx, setLoadingTx] = useState(false)
  const [txError, setTxError] = useState<Error | null>(null)

  useEffect(() => {
    if (!nwcString) {
      setTransactions(null)
      setTxError(null)
      setLoadingTx(false)
      return
    }
    let cancelled = false
    setLoadingTx(true)
    setTxError(null)

    const cacheKey = nwcCacheKey(nwcString)

    // Hydrate from cache in parallel with the live fetch — the cached
    // five rows render before the relay round-trip resolves.
    readRecentTxs(cacheKey, 5).then(cached => {
      if (cancelled) return
      if (cached.length > 0) {
        setTransactions(prev => mergeFiveNewerFirst(prev, cached))
      }
    })

    listTransactions(nwcString, { limit: 5 })
      .then(list => {
        if (cancelled) return
        setTransactions(prev => mergeFiveNewerFirst(prev, list))
        upsertTxs(cacheKey, list)
      })
      .catch(err => {
        if (cancelled) return
        setTxError(err instanceof Error ? err : new Error('Failed to load'))
      })
      .finally(() => {
        if (cancelled) return
        setLoadingTx(false)
      })
    return () => {
      cancelled = true
    }
  }, [nwcString, refreshKey])

  const [previewTxs, setPreviewTxs] = useState<NwcTransaction[]>([])
  useEffect(() => {
    setPreviewTxs(demoActivityTransactions())
  }, [])
  const merged = mergeLivePreview(transactions, liveTx)
  const rows = previewTxs.length > 0 ? previewTxs : merged

  return (
    <section className="mx-4 mt-6 flex flex-col gap-3 pb-32">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-medium text-foreground">
          {t.home.activityTitle}
        </h2>

        <Link
          href={
            previewTxs.length > 0
              ? '/wallet/activity?preview=1'
              : '/wallet/activity'
          }
          className="text-xs font-medium text-muted-foreground hover:text-foreground"
        >
          {t.home.viewAll}
        </Link>
      </div>

      <ActivityList
        nwcString={nwcString}
        loading={loadingTx}
        error={txError}
        transactions={rows}
        copy={t.home.list.activity}
      />
    </section>
  )
}

function eventToTransaction(event: NwcTransactionEvent): NwcTransaction {
  return {
    type: event.type,
    amountSats: event.amountSats,
    feesPaidSats: event.feesPaidSats,
    description: event.description,
    paymentHash: event.paymentHash,
    preimage: null,
    settledAt: event.settledAt,
    createdAt: event.settledAt ?? Date.now()
  }
}

/**
 * Optimistic home-preview merge: a live NIP-47 row is prepended only when
 * the fetched/cached list does not already have that `paymentHash`. The
 * list always wins so a later `list_transactions` memo/preimage is not
 * clobbered by the notification stub.
 */
export function mergeLivePreview(
  current: NwcTransaction[] | null,
  live: NwcTransaction | null
): NwcTransaction[] {
  const list = current ?? []
  if (!live) return list
  if (list.some(tx => tx.paymentHash === live.paymentHash)) return list
  return mergeFiveNewerFirst(list, [live])
}

/**
 * Same shape as the activity-screen merger but caps to the home preview
 * size (5 rows) so the section never grows beyond what fits above the
 * tabbar on mobile.
 */
function mergeFiveNewerFirst(
  current: NwcTransaction[] | null,
  incoming: NwcTransaction[]
): NwcTransaction[] {
  const seen = new Map<string, NwcTransaction>()
  for (const tx of current ?? []) seen.set(tx.paymentHash, tx)
  for (const tx of incoming) seen.set(tx.paymentHash, tx)
  return Array.from(seen.values())
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 5)
}

function ActivityList({
  nwcString,
  loading,
  error,
  transactions,
  copy
}: {
  nwcString: string | null
  loading: boolean
  error: Error | null
  transactions: NwcTransaction[]
  copy: Dict['home']['list']['activity']
}) {
  if (!nwcString && transactions.length === 0) {
    return (
      <div className="rounded-xl border border-border bg-card/40 px-4 py-8 text-center text-sm text-muted-foreground">
        {copy.connect}
      </div>
    )
  }
  if (loading && transactions.length === 0) {
    return (
      <div className="flex items-center justify-center rounded-xl border border-border bg-card/40 px-4 py-8 text-sm text-muted-foreground">
        <Spinner size={16} className="mr-2" />
        {copy.loading}
      </div>
    )
  }
  if (error && transactions.length === 0) {
    return (
      <div className="rounded-xl border border-border bg-card/40 px-4 py-8 text-center text-sm text-destructive">
        {copy.error}
      </div>
    )
  }
  if (transactions.length === 0) {
    return (
      <div className="rounded-xl border border-border bg-card/40 px-4 py-8 text-center text-sm text-muted-foreground">
        {copy.empty}
      </div>
    )
  }

  return (
    <div className="flex flex-col rounded-xl bg-card/40">
      {transactions.map((tx, i) => (
        <div
          key={tx.paymentHash || i}
          className={cn('border-b border-border/40 last:border-b-0')}
        >
          <TransactionRow
            tx={tx}
            href={
              tx.paymentHash
                ? activityDetailHref(tx.paymentHash, 'home')
                : undefined
            }
          />
        </div>
      ))}
    </div>
  )
}
