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
  AtSign,
  ChevronRight,
  CircleAlert,
  Eye,
  EyeOff,
  Gift,
  Landmark,
  LayoutDashboard,
  LogOut,
  QrCode,
  Settings,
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
  useSelectedCurrencyCode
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
import { CurrencyToggle } from '@/components/wallet/shared/currency-toggle'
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

  // A Nostr picture can 404 or be blocked; fall back to the community mark
  // instead of a broken-image icon.
  const [badPicture, setBadPicture] = useState<string>()
  const picture =
    profile?.picture && profile.picture !== badPicture
      ? profile.picture
      : undefined
  const avatarSrc = picture || isotypo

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

  // The line under the balance: the same amount in the next active currency.
  const secondaryCode =
    activeCurrencies.find(c => c.code !== activeCode)?.code ?? null
  const secondaryAmount =
    sats !== null && secondaryCode
      ? formatAmount(sats, secondaryCode, rates)
      : null
  const balanceUnavailable = sats === null && Boolean(error)

  return (
    <main className="flex flex-1 flex-col">
      <header className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 px-4 pt-3">
        <div className="relative size-11 shrink-0 justify-self-start">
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
                className="relative flex size-11 shrink-0 items-center justify-center overflow-hidden rounded-full bg-white/8 inset-ring inset-ring-white/14 transition-transform active:scale-[0.96] active:duration-80"
              >
                <Image
                  src={avatarSrc}
                  alt=""
                  fill
                  sizes="44px"
                  className={cn(
                    picture ? 'object-cover' : 'object-contain p-2'
                  )}
                  onError={() => picture && setBadPicture(picture)}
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

        <Image
          src={logotype}
          alt={t.home.communityLogoAlt}
          width={110}
          height={24}
          className="h-6 w-auto max-w-36 object-contain"
          unoptimized
        />

        <div className="flex items-center justify-self-end">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={() => setBalanceHidden(v => !v)}
            aria-label={balanceHidden ? t.home.showBalance : t.home.hideBalance}
            aria-pressed={balanceHidden}
            className="text-lg"
          >
            {balanceHidden ? <EyeOff /> : <Eye />}
          </Button>
          <Button asChild variant="ghost" size="icon" className="text-lg">
            <Link href="/wallet/settings" aria-label={t.shared.nav.settings}>
              <Settings />
            </Link>
          </Button>
        </div>
      </header>

      {hasAddress && me?.lightningAddress ? (
        <Link
          href="/wallet/receive"
          className="lw-tint mx-auto mt-5 flex min-h-[52px] max-w-[calc(100%-2rem)] animate-fade-in flex-col items-center justify-center gap-1.5 rounded-pill px-6 py-2 transition-[transform,translate,scale,rotate,background-color] hover:bg-primary/20 active:scale-[0.96] active:duration-80"
        >
          <span className="lw-label">{t.home.address}</span>
          <span className="flex max-w-full items-center gap-2 text-base font-semibold leading-tight">
            <span className="truncate">{me.lightningAddress}</span>
            <QrCode
              className="size-3.5 shrink-0 text-muted-foreground"
              aria-hidden
            />
          </span>
        </Link>
      ) : meLoading ? (
        // Holds the pill's place so the balance doesn't jump when it lands.
        <div
          aria-hidden
          className="mx-auto mt-5 h-[52px] w-56 rounded-pill bg-white/6"
        />
      ) : null}

      <section className="flex animate-fade-in flex-col items-center px-4 pt-10 [animation-delay:70ms]">
        <h1 className="sr-only">{t.home.yourBalance}</h1>

        <div className="flex min-h-[72px] max-w-full items-baseline justify-center gap-2">
          {showSpinner ? (
            <Skeleton className="h-14 w-52 self-center rounded-2xl" />
          ) : balanceUnavailable ? (
            <span
              aria-hidden
              className="self-center text-[56px] font-light leading-none text-subtle"
            >
              —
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
              <span className="text-lg font-medium text-muted-foreground">
                {activeCode === 'SAT' ? 'sats' : activeCode}
              </span>
            </>
          )}
        </div>

        <div className="mt-2 flex min-h-7 items-center justify-center gap-2 text-base text-muted-foreground">
          {balanceUnavailable ? (
            <span>{t.shared.balance.unavailable}</span>
          ) : balanceHidden ? (
            secondaryCode && <span>•••</span>
          ) : (
            secondaryAmount &&
            secondaryAmount !== '—' && (
              <span className="tabular-nums">
                ≈ {secondaryAmount}{' '}
                {secondaryCode === 'SAT' ? 'sats' : secondaryCode}
              </span>
            )
          )}
          <RelayErrorBadge
            status={status}
            error={error}
            hasCachedValue={sats !== null}
            onRetry={refetch}
          />
        </div>

        <CurrencyToggle
          currencies={activeCurrencies}
          value={activeCode}
          onChange={currenciesActions.select}
          className="mt-5"
        />

        {bonusSats != null && (
          <p className="mt-5 flex max-w-xs items-center gap-2.5 lw-inset rounded-xl py-1 pl-3.5 pr-1 text-xs text-muted-foreground">
            <Gift className="size-4 shrink-0 text-tone-light" aria-hidden />
            <span className="flex-1">
              {t.home.bonusNote(bonusSats.toLocaleString('en-US'))}
            </span>
            <button
              type="button"
              onClick={dismissActivationBonus}
              aria-label={t.home.dismissBonus}
              className="flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:text-foreground"
            >
              <X className="size-4" />
            </button>
          </p>
        )}
      </section>

      <div className="flex animate-fade-in flex-col gap-3 px-4 pt-8 [animation-delay:140ms] empty:hidden">
        {hasNwc && canCashOut && (
          <Link href="/wallet/cash-out" className={cn(HOME_ROW, 'lw-card')}>
            <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-white/8">
              <Landmark className="size-5" aria-hidden />
            </span>
            <span className="flex-1">{t.cashOut.homeCta}</span>
            <ChevronRight className="size-5 text-subtle" aria-hidden />
          </Link>
        )}

        {!hasAddress && !meLoading && (
          <Link
            href="/wallet/claim-username"
            className={cn(HOME_ROW, 'lw-tint hover:bg-primary/20')}
          >
            <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-primary/16 text-tone-light">
              <AtSign className="size-5" aria-hidden />
            </span>
            <span className="flex-1">{t.home.claimAddress}</span>
            <ChevronRight className="size-5 text-tone-light" aria-hidden />
          </Link>
        )}

        {!hasNwc &&
          !meLoading &&
          (autoCreate ? (
            // Auto-create on: receiving mints a wallet on demand, so this is an
            // invitation, not a dead end.
            <div className="lw-tint rounded-2xl p-4">
              <p className="text-[15px] font-semibold text-foreground">
                {t.home.autoCreateTitle}
              </p>
              <p className="mt-1 text-sm text-muted-foreground">
                {t.home.autoCreateBody}
              </p>
            </div>
          ) : (
            <div className="lw-card rounded-2xl p-4">
              <p className="text-[15px] font-semibold text-foreground">
                {t.home.noWalletTitle}
              </p>
              <p className="mt-1 text-sm text-muted-foreground">
                {t.home.noWalletBody}
              </p>
              <Button asChild variant="secondary" size="sm" className="mt-4">
                <Link href="/wallet/settings/remote-wallets">
                  {t.home.connectWallet}
                </Link>
              </Button>
            </div>
          ))}
      </div>

      <ActivityPreview
        nwcString={effectiveNwc}
        refreshKey={txTick}
        liveTx={liveTx && nwcKey && liveTx.nwcKey === nwcKey ? liveTx.tx : null}
        quietLoading={showSpinner}
      />

      {/* Home swaps the bar's tabs for the two money actions. */}
      <NavTabbar
        homeActions={{
          receive: {
            href: '/wallet/receive',
            label: t.home.receive,
            disabled: !canReceive,
            loading: pendingAction === 'receive',
            onClick: event => handleActionClick('receive', event)
          },
          send: {
            href: '/wallet/send',
            label: t.home.send,
            disabled: !hasNwc,
            loading: pendingAction === 'send',
            onClick: event => handleActionClick('send', event)
          }
        }}
      />
      <Nip05ClaimDialog />
    </main>
  )
}

// A tappable row on home: a 40px disc, a label, a chevron.
const HOME_ROW =
  'flex min-h-14 items-center gap-3 rounded-2xl p-2 pr-3 text-[15px] font-medium text-foreground transition-[transform,translate,scale,rotate,background-color] active:scale-[0.98] active:duration-80'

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
   * Dim the digits so a cached value visibly indicates "refreshing" without
   * dropping the number out for a spinner. Set by the parent when
   * `loading && fromCache && sats !== null`.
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
  // Sized from the settled value, not the rolling one, so the digits don't
  // change size mid-roll. Long amounts (BTC, large fiat) step down to fit.
  const length =
    hidden || sats === null ? 5 : formatAmount(sats, code, rates).length
  // The dim lives on the outer wrapper so it covers the gray prefix + white
  // tail in the BTC case: a cached number waits at 60% until the live one
  // lands. A payment tints the digits while they roll (received = success;
  // the notice pill carries the sign).
  const wrapClass = cn(
    'lw-balance transition-[color,opacity] duration-300',
    length <= 7
      ? 'text-[68px]'
      : length <= 9
        ? 'text-[56px]'
        : length <= 12
          ? 'text-[44px]'
          : 'text-4xl',
    pulse && 'opacity-60',
    rolling === 'incoming' ? 'text-success' : 'text-foreground'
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
  liveTx,
  quietLoading = false
}: {
  nwcString: string | null
  refreshKey: number
  liveTx: NwcTransaction | null
  /** The balance skeleton is already looping: load without a second spinner. */
  quietLoading?: boolean
}) {
  const t = useT()
  const [transactions, setTransactions] = useState<NwcTransaction[] | null>(
    null
  )
  const [loadingTx, setLoadingTx] = useState(false)
  const [txError, setTxError] = useState<Error | null>(null)

  // Another wallet starts from nothing. Not a `key`: that would replay the
  // section's fade when the profile lands.
  const [shownNwc, setShownNwc] = useState(nwcString)
  if (nwcString !== shownNwc) {
    setShownNwc(nwcString)
    setTransactions(null)
    setTxError(null)
  }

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
    <section className="flex animate-fade-in flex-col gap-2 px-4 pb-[calc(8.5rem+env(safe-area-inset-bottom))] pt-8 [animation-delay:210ms]">
      <div className="flex min-h-11 items-center justify-between pl-2">
        <h2 className="lw-label">{t.home.activityTitle}</h2>

        <Link
          href={
            previewTxs.length > 0
              ? '/wallet/activity?preview=1'
              : '/wallet/activity'
          }
          className="-mr-1 flex min-h-11 items-center gap-0.5 rounded-pill pl-3 pr-1 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          {t.home.viewAll}
          <ChevronRight className="size-4" aria-hidden />
        </Link>
      </div>

      <ActivityList
        nwcString={nwcString}
        loading={loadingTx}
        error={txError}
        transactions={rows}
        copy={t.home.list.activity}
        quietLoading={quietLoading}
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

// Empty, loading and error states share one quiet panel.
const ACTIVITY_NOTE =
  'lw-card flex min-h-24 items-center justify-center gap-2 rounded-2xl px-4 py-6 text-center text-sm text-muted-foreground'

function ActivityList({
  nwcString,
  loading,
  error,
  transactions,
  copy,
  quietLoading
}: {
  nwcString: string | null
  loading: boolean
  error: Error | null
  transactions: NwcTransaction[]
  copy: Dict['home']['list']['activity']
  quietLoading: boolean
}) {
  if (!nwcString && transactions.length === 0) {
    return <div className={ACTIVITY_NOTE}>{copy.connect}</div>
  }
  if (loading && transactions.length === 0) {
    return (
      <div className={ACTIVITY_NOTE}>
        {!quietLoading && <Spinner size={16} />}
        {copy.loading}
      </div>
    )
  }
  if (error && transactions.length === 0) {
    return (
      <div className={ACTIVITY_NOTE}>
        <CircleAlert className="size-4 shrink-0 text-danger" aria-hidden />
        {copy.error}
      </div>
    )
  }
  if (transactions.length === 0) {
    return <div className={ACTIVITY_NOTE}>{copy.empty}</div>
  }

  return (
    <div className="stagger-in -mx-1 flex flex-col">
      {transactions.map((tx, i) => (
        <TransactionRow
          key={tx.paymentHash || i}
          tx={tx}
          href={
            tx.paymentHash
              ? activityDetailHref(tx.paymentHash, 'home')
              : undefined
          }
        />
      ))}
    </div>
  )
}
