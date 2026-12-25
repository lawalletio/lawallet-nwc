'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import dynamic from 'next/dynamic'
import { useRouter } from 'next/navigation'
import { ArrowDownToLine, CircleAlert, CircleHelp, Wallet } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { useWalletNwcOptional } from '@/components/wallet/nwc-provider'
import { unlockClaimSound } from '@/lib/client/claim-sound'
import { preloadTreasureChest } from '@/lib/client/treasure-chest-cache'
import {
  AmountKeypad,
  parseKeypadValue
} from '@/components/wallet/shared/amount-keypad'
import { AmountDisplay } from '@/components/wallet/shared/amount-display'
import { invalidateApiPath, useApi } from '@/lib/client/hooks/use-api'
import { resolveFreshUserNwc, resolveUserNwc } from '@/lib/client/wallet-nwc'
import { useAuth } from '@/components/admin/auth-context'
import { makeInvoice, lookupInvoice } from '@/lib/client/nwc'
import {
  isWithdrawAnswerLost,
  submitLnurlWithdraw,
  LnurlError
} from '@/lib/client/lnurl-scan'
import {
  useWithdrawFlow,
  withdrawActions
} from '@/lib/client/wallet-flow-store'
import { trackEvent } from '@/lib/analytics/gtag'
import { AnalyticsEvent } from '@/lib/analytics/events'
import { useT } from '@/lib/client/i18n'
import { errorText, nwcErrorText } from '@/lib/client/i18n/errors'
import { ScreenHeader } from '@/components/wallet/shared/screen-header'

interface UserMeResponse {
  effectiveNwcString: string | null
  nwcString: string
}

// How long to watch the minted invoice for the incoming withdraw before we
// stop blocking and tell the user it's on the way (LNURL-withdraw settles
// asynchronously — the service pays our invoice out-of-band).
// The celebration (and its animation code) only plays after a claim; the
// screen warms this same import on mount so it is ready by then.
const loadClaimCelebration = () =>
  import('@/components/wallet/withdraw/claim-celebration').then(
    m => m.ClaimCelebration
  )
const ClaimCelebration = dynamic(loadClaimCelebration, { ssr: false })

const SETTLE_TIMEOUT_MS = 45_000
const SETTLE_POLL_MS = 3_000

type Phase = 'confirm' | 'claiming' | 'unknown' | 'success'

/** What the voucher service was given, while its outcome is not known. */
interface HandedIn {
  nwc: string
  bolt11: string
  paymentHash: string
  amountSats: number
}

// Deferred so React Strict Mode's sync unmount/remount in development does
// not wipe a freshly scanned voucher before the confirm screen can read it.
let pendingWithdrawReset: ReturnType<typeof setTimeout> | null = null

/** Translated header for the server-rendered withdraw page. */
export function WithdrawHeader() {
  const t = useT()
  return <ScreenHeader title={t.withdraw.title} closeStyle />
}

export function WithdrawScreen() {
  const router = useRouter()
  const t = useT()
  const flow = useWithdrawFlow()
  const { apiClient } = useAuth()
  const { data: me } = useApi<UserMeResponse>('/api/users/me')
  const wallet = useWalletNwcOptional()
  const nwc = resolveUserNwc(me)

  const params = flow.params
  const fixed =
    !!params && params.minWithdrawableSats === params.maxWithdrawableSats

  const [phase, setPhase] = useState<Phase>(() =>
    flow.result ? 'success' : 'confirm'
  )
  const [value, setValue] = useState<string>(() =>
    params ? String(params.maxWithdrawableSats) : '0'
  )
  const [error, setError] = useState<string | null>(null)
  const [balanceSnapshot, setBalanceSnapshot] = useState<number | null>(null)
  const [balanceCaptured, setBalanceCaptured] = useState(false)
  const [isPreview, setIsPreview] = useState(false)
  const cancelledRef = useRef(false)
  const claimingRef = useRef(false)
  // Set once the service's answer is lost. From then on only this invoice is
  // handed in: it can be paid once, a second one could be paid as well.
  const handedInRef = useRef<HandedIn | null>(null)

  // Warm the 220KB claim chest while the user reviews the voucher, so the
  // celebration plays the moment the claim lands.
  useEffect(() => {
    void preloadTreasureChest().catch(() => {
      // TreasureChest retries the same loader when it mounts.
    })
    void loadClaimCelebration().catch(() => {
      // next/dynamic retries the import when the celebration mounts.
    })
  }, [])

  useEffect(() => {
    cancelledRef.current = false
    if (pendingWithdrawReset) {
      clearTimeout(pendingWithdrawReset)
      pendingWithdrawReset = null
    }
    return () => {
      cancelledRef.current = true
      pendingWithdrawReset = setTimeout(() => {
        withdrawActions.reset()
        pendingWithdrawReset = null
      }, 0)
    }
  }, [])

  // No voucher in the store (deep link / refresh) — nothing to claim.
  // `?previewClaim=<sats>` is a development-only way to watch the strike.
  useEffect(() => {
    if (params) return
    const preview = readPreviewClaim()
    if (preview == null) {
      router.replace('/wallet')
      return
    }
    setIsPreview(true)
    setBalanceSnapshot(wallet?.sats ?? preview * 4)
    setBalanceCaptured(true)
    withdrawActions.setParams({
      callback: 'https://preview.local/lnurl-withdraw',
      k1: 'preview',
      defaultDescription: 'Preview claim',
      minWithdrawableSats: preview,
      maxWithdrawableSats: preview,
      host: 'preview'
    })
    withdrawActions.setResult({ amountSats: preview, settled: true })
    setPhase('success')
  }, [params, router, wallet?.sats])

  useEffect(() => {
    trackEvent(AnalyticsEvent.WALLET_RECEIVE_STARTED)
  }, [])

  const amountSats = useMemo(() => {
    if (!params) return null
    if (fixed) return params.maxWithdrawableSats
    return parseKeypadValue(value)
  }, [params, fixed, value])

  const amountValid =
    !!params &&
    amountSats !== null &&
    amountSats >= params.minWithdrawableSats &&
    amountSats <= params.maxWithdrawableSats

  if (!params) return null

  async function mintInvoice(sats: number): Promise<HandedIn> {
    const liveNwc = await resolveFreshUserNwc(
      () => apiClient.get<UserMeResponse>('/api/users/me'),
      nwc
    )
    invalidateApiPath('/api/users/me')
    if (!liveNwc) {
      throw new Error(t.withdraw.noWallet)
    }
    const { bolt11, paymentHash } = await makeInvoice(
      liveNwc,
      sats,
      params?.defaultDescription || 'LNURL withdraw'
    )
    return { nwc: liveNwc, bolt11, paymentHash, amountSats: sats }
  }

  async function claim() {
    if (!params || amountSats === null || !amountValid) return
    if (flow.result || claimingRef.current) return

    claimingRef.current = true
    setError(null)
    setBalanceSnapshot(wallet?.sats ?? null)
    setBalanceCaptured(true)
    unlockClaimSound()
    setPhase('claiming')
    withdrawActions.setAmount(amountSats)

    try {
      const retry = handedInRef.current
      const handedIn = retry ?? (await mintInvoice(amountSats))
      let lost = false
      try {
        await submitLnurlWithdraw(params.callback, params.k1, handedIn.bolt11)
      } catch (err) {
        // On a retry even a refusal ("already used") proves nothing: the first
        // try may be what used it.
        if (!retry && !isWithdrawAnswerLost(err)) throw err
        lost = true
        handedInRef.current = handedIn
      }

      const settled = await waitForSettlement(
        handedIn.nwc,
        handedIn.paymentHash
      )
      if (cancelledRef.current) return
      if (lost && !settled) {
        claimingRef.current = false
        setPhase('unknown')
        return
      }

      withdrawActions.setResult({ amountSats: handedIn.amountSats, settled })
      setPhase('success')
      trackEvent(AnalyticsEvent.WALLET_RECEIVE_COMPLETED)
    } catch (err) {
      claimingRef.current = false
      if (cancelledRef.current) return
      // LNURL-service reasons must not be read as NWC relay errors.
      const message =
        err instanceof LnurlError
          ? errorText(t, err, err.message)
          : nwcErrorText(t, err)
      setError(message)
      toast.error(message)
      setPhase('confirm')
    }
  }

  if (phase === 'claiming' || phase === 'success' || flow.result) {
    return (
      <ClaimCelebration
        phase={phase === 'claiming' && !flow.result ? 'charging' : 'celebrate'}
        amountSats={flow.result?.amountSats ?? amountSats ?? 0}
        settled={flow.result?.settled ?? false}
        snapshot={balanceSnapshot}
        captured={balanceCaptured}
        liveBalance={wallet?.sats ?? null}
        canReplay={isPreview}
        onDone={() => {
          withdrawActions.reset()
          router.replace('/wallet')
        }}
        onDismiss={() => router.back()}
      />
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 px-4">
      <VoucherPreview
        host={params.host}
        description={params.defaultDescription}
      />

      {phase === 'unknown' ? (
        <UnknownOutcome onRetry={() => void claim()} />
      ) : !nwc ? (
        <NoWalletNotice />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col justify-between gap-5">
          <div className="flex flex-col items-center gap-2">
            {fixed ? (
              <AmountDisplay
                value={String(params.maxWithdrawableSats)}
                unit="sats"
                className="py-6"
                subline={t.withdraw.fixedAmount}
              />
            ) : (
              <>
                <AmountDisplay value={value} unit="sats" className="py-2" />
                <p className="text-[13px] tabular-nums text-muted-foreground">
                  {t.withdraw.range(
                    params.minWithdrawableSats.toLocaleString(),
                    params.maxWithdrawableSats.toLocaleString()
                  )}
                </p>
              </>
            )}
          </div>

          {!fixed && (
            <AmountKeypad
              value={value}
              onChange={next => {
                setValue(next)
                setError(null)
              }}
              integerOnly
              className="min-h-0 flex-1 grid-rows-4 gap-2"
              buttonClassName="h-full min-h-[52px]"
            />
          )}

          <div className="shrink-0 space-y-3 pb-[calc(1rem+env(safe-area-inset-bottom))] pt-1">
            {error && (
              <p
                role="alert"
                className="flex animate-fade items-start justify-center gap-1.5 text-center text-[13px] text-danger"
              >
                <CircleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                <span>{error}</span>
              </p>
            )}
            <Button
              type="button"
              onPointerDown={() => unlockClaimSound()}
              onClick={claim}
              disabled={!amountValid}
              size="lg"
              className="w-full"
            >
              <ArrowDownToLine />
              {amountSats
                ? t.withdraw.ctaAmount(amountSats.toLocaleString())
                : t.withdraw.cta}
            </Button>
          </div>
        </div>
      )}
    </div>
  )
}

/**
 * Polls the minted invoice for the incoming withdraw. Resolves `true` once the
 * wallet reports it settled, or `false` after {@link SETTLE_TIMEOUT_MS} — the
 * request was accepted, the payment just hasn't landed yet.
 */
async function waitForSettlement(
  nwc: string,
  paymentHash: string
): Promise<boolean> {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS
  while (Date.now() < deadline) {
    try {
      const status = await lookupInvoice(nwc, paymentHash)
      if (status.settled) return true
    } catch {
      // Transient relay/transport error — keep polling until the deadline.
    }
    await delay(SETTLE_POLL_MS)
  }
  return false
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/** Dev-only strike preview: `/wallet/withdraw?previewClaim=2100`. */
function readPreviewClaim(): number | null {
  if (process.env.NODE_ENV !== 'development') return null
  if (typeof window === 'undefined') return null
  const raw = new URLSearchParams(window.location.search).get('previewClaim')
  const amount = Number(raw)
  if (!Number.isFinite(amount) || amount <= 0) return null
  return Math.min(100_000_000, Math.floor(amount))
}

function VoucherPreview({
  host,
  description
}: {
  host: string
  description: string
}) {
  const t = useT()
  return (
    <section className="lw-card animate-fade rounded-2xl p-3">
      <div className="flex items-center gap-3">
        <span className="lw-tint flex size-12 shrink-0 items-center justify-center rounded-full text-tone-light">
          <ArrowDownToLine className="size-5" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <p className="lw-label">{t.withdraw.from}</p>
          <p className="mt-1.5 truncate text-base font-semibold leading-tight text-foreground">
            {host || t.withdraw.voucher}
          </p>
          {description && (
            <p className="truncate text-[13px] text-subtle">{description}</p>
          )}
        </div>
      </div>
    </section>
  )
}

/** The service never answered: neither a win nor a refusal. */
function UnknownOutcome({ onRetry }: { onRetry: () => void }) {
  const t = useT()
  return (
    <div className="flex flex-1 animate-fade flex-col items-center justify-center gap-4 pb-[calc(1rem+env(safe-area-inset-bottom))] text-center">
      <span className="flex size-14 items-center justify-center rounded-full bg-white/8 text-warning">
        <CircleHelp className="size-6" aria-hidden />
      </span>
      <div role="alert" className="flex flex-col items-center gap-4">
        <h2 className="text-xl font-bold tracking-tight text-foreground">
          {t.withdraw.unknown.title}
        </h2>
        <p className="max-w-xs text-[15px] leading-relaxed text-muted-foreground">
          {t.withdraw.unknown.body}
        </p>
      </div>
      <Button className="mt-1" onClick={onRetry}>
        {t.withdraw.unknown.retry}
      </Button>
      <Button asChild variant="ghost">
        <Link href="/wallet">{t.withdraw.unknown.leave}</Link>
      </Button>
    </div>
  )
}

function NoWalletNotice() {
  const t = useT()
  return (
    <div className="flex flex-1 animate-fade flex-col items-center justify-center gap-4 pb-[calc(1rem+env(safe-area-inset-bottom))] text-center">
      <span className="flex size-14 items-center justify-center rounded-full bg-white/8 text-muted-foreground">
        <Wallet className="size-6" aria-hidden />
      </span>
      <h2 className="text-xl font-bold tracking-tight text-foreground">
        {t.withdraw.noWallet}
      </h2>
      <p className="max-w-xs text-[15px] leading-relaxed text-muted-foreground">
        {t.withdraw.noWalletBody}
      </p>
      <Button asChild className="mt-1">
        <Link href="/wallet/settings/remote-wallets">
          {t.withdraw.manageWallets}
        </Link>
      </Button>
    </div>
  )
}
