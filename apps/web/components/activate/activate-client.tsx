'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import {
  AlertCircle,
  CheckCircle2,
  CircleAlert,
  Clock,
  LifeBuoy,
  ShieldX,
  Zap
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { useAuth } from '@/components/admin/auth-context'
import { CARD_BOX, Card3D } from '@/components/activate/card-3d'
import { InlineAuth } from '@/components/activate/inline-auth'
import { ActivationSuccess } from '@/components/activate/activation-success'
import {
  RecoverMergeDialog,
  type RecoverySide
} from '@/components/activate/recover-merge-dialog'
import {
  RecoveredDialog,
  type RecoveredAccount
} from '@/components/activate/recovered-dialog'
import { rememberGrantedActivationBonus } from '@/lib/client/activation-bonus-notice'
import {
  clearPendingActivation,
  rememberPendingActivation
} from '@/lib/client/pending-activation'
import { ApiClientError } from '@/lib/client/api-client'
import { invalidateApiPath } from '@/lib/client/hooks/use-api'
import { useT } from '@/lib/client/i18n'
import { cn } from '@/lib/utils'

/** `ConflictError.details.reason` from the claim when a merge needs consent. */
const RECOVERY_MERGE_REQUIRED = 'RECOVERY_MERGE_REQUIRED'

/** Wallet reads a recovery changes wholesale — refetch them on the way in. */
const RECOVERY_INVALIDATES = [
  '/api/users/me',
  '/api/wallet/addresses',
  '/api/wallet/cards',
  '/api/remote-wallets'
]

interface RecoveryCheck {
  sameAccount: boolean
  mergeRequired: boolean
  existing: RecoverySide
  incoming: RecoverySide
}

interface ActivationPreview {
  tokenId: string
  qrKind: 'ONE_TIME' | 'FOREVER'
  /** RECOVER: a card-manager recovery QR that moves the card's whole account. */
  purpose?: 'ACTIVATE' | 'RECOVER'
  status: 'PENDING' | 'CLAIMED' | 'REVOKED' | 'EXPIRED'
  card: {
    id: string
    title?: string
    kind: string
    design: { id: string; imageUrl: string; description: string }
  }
}

type ClaimState = 'idle' | 'claiming' | 'success' | 'error'

export function ActivateClient({ tokenId }: { tokenId: string }) {
  const router = useRouter()
  const { status, apiClient } = useAuth()
  const t = useT().activate

  const [preview, setPreview] = useState<ActivationPreview | null>(null)
  const [previewError, setPreviewError] = useState<
    'invalidLink' | 'loadFailed' | null
  >(null)

  const [claimState, setClaimState] = useState<ClaimState>('idle')
  const [claimError, setClaimError] = useState<string | null>(null)
  const [claimedCard, setClaimedCard] = useState<
    ActivationPreview['card'] | null
  >(null)
  const [autoActivate, setAutoActivate] = useState(false)
  const [nextPath, setNextPath] = useState('/wallet')
  const [claimAddress, setClaimAddress] = useState(false)
  const [bonusSats, setBonusSats] = useState<number | null>(null)
  const [mergeCheck, setMergeCheck] = useState<RecoveryCheck | null>(null)
  const [recovery, setRecovery] = useState<RecoveredAccount | null>(null)
  const isRecover = preview?.purpose === 'RECOVER'

  // Public preview — no auth required. Surfaces claimed/expired via `status`.
  const loadPreview = useCallback(async () => {
    setPreviewError(null)
    try {
      const res = await fetch(`/api/activation-tokens/${tokenId}`)
      if (!res.ok) {
        setPreviewError(res.status === 404 ? 'invalidLink' : 'loadFailed')
        return
      }
      setPreview(await res.json())
    } catch {
      setPreviewError('loadFailed')
    }
  }, [tokenId])

  useEffect(() => {
    loadPreview()
  }, [loadPreview])

  const claim = useCallback(async () => {
    setClaimState('claiming')
    setClaimError(null)
    try {
      const res = (await apiClient.post(
        `/api/activation-tokens/${tokenId}/claim`,
        {
          remoteWalletId: null
        }
      )) as {
        card?: ActivationPreview['card']
        needsLightningAddress?: boolean
        bonuses?: {
          freeLightningAddress?: boolean
          sats?: { granted?: boolean; amountSats?: number }
        }
      }
      clearPendingActivation()
      setClaimedCard(res?.card ?? null)
      setBonusSats(rememberGrantedActivationBonus(res?.bonuses))
      if (res?.needsLightningAddress) {
        const bonus = res.bonuses?.freeLightningAddress ? '&bonus=1' : ''
        setNextPath(`/wallet/claim-username?from=activate${bonus}`)
        setClaimAddress(true)
      } else {
        setNextPath('/wallet')
        setClaimAddress(false)
      }
      setClaimState('success')
    } catch (err) {
      setClaimError(err instanceof Error ? err.message : null)
      setClaimState('error')
    }
  }, [apiClient, tokenId])

  // RECOVER: pre-flight first so an account that already has data is asked
  // before anything merges; the card's own owner just lands in the wallet.
  const recover = useCallback(
    async (confirmMerge = false) => {
      setClaimState('claiming')
      setClaimError(null)
      try {
        if (!confirmMerge) {
          const check = await apiClient.get<RecoveryCheck>(
            `/api/activation-tokens/${tokenId}/recovery-check`
          )
          if (check.mergeRequired) {
            setMergeCheck(check)
            setClaimState('idle')
            return
          }
        }
        const res = (await apiClient.post(
          `/api/activation-tokens/${tokenId}/claim`,
          { remoteWalletId: null, confirmMerge }
        )) as {
          outcome?: 'recovered' | 'same-account'
          recovery?: RecoveredAccount
          needsLightningAddress?: boolean
        }
        clearPendingActivation()
        for (const path of RECOVERY_INVALIDATES) invalidateApiPath(path)
        if (res.outcome === 'same-account' || !res.recovery) {
          router.replace('/wallet')
          return
        }
        setMergeCheck(null)
        setRecovery(res.recovery)
        setClaimAddress(!!res.needsLightningAddress)
        setNextPath(
          res.needsLightningAddress
            ? '/wallet/claim-username?from=activate'
            : '/wallet'
        )
        setClaimState('success')
      } catch (err) {
        // A merge became necessary between the pre-flight and the claim.
        if (
          err instanceof ApiClientError &&
          (err.details as { reason?: string } | undefined)?.reason ===
            RECOVERY_MERGE_REQUIRED
        ) {
          const check = await apiClient
            .get<RecoveryCheck>(
              `/api/activation-tokens/${tokenId}/recovery-check`
            )
            .catch(() => null)
          if (check) {
            setMergeCheck(check)
            setClaimState('idle')
            return
          }
        }
        setClaimError(err instanceof Error ? err.message : null)
        setClaimState('error')
      }
    },
    [apiClient, tokenId, router]
  )

  const phase = useMemo(() => {
    if (previewError) return 'error' as const
    if (!preview) return 'loading' as const
    if (preview.status !== 'PENDING') return 'unavailable' as const
    if (preview.qrKind !== 'ONE_TIME') return 'unsupported' as const
    return 'ready' as const
  }, [preview, previewError])

  // Remember a claimable card so leaving to log in / sign up comes back here;
  // forget it once it can no longer be claimed.
  useEffect(() => {
    if (phase === 'ready' && claimState !== 'success') {
      rememberPendingActivation(tokenId)
    } else if (phase === 'unavailable' || phase === 'unsupported') {
      clearPendingActivation()
    }
  }, [phase, claimState, tokenId])

  // After an inline login completes, auto-fire the claim so the user flows
  // straight from "register" into the activation animation.
  useEffect(() => {
    if (
      autoActivate &&
      status === 'authenticated' &&
      phase === 'ready' &&
      claimState === 'idle'
    ) {
      setAutoActivate(false)
      if (isRecover) void recover()
      else claim()
    }
  }, [autoActivate, status, phase, claimState, claim, recover, isRecover])

  const design = (claimedCard ?? preview?.card)?.design
  const title = (claimedCard ?? preview?.card)?.title
  const copy = isRecover
    ? {
        eyebrow: t.recover.eyebrow,
        action: t.recover.action,
        working: t.recover.recovering
      }
    : { eyebrow: t.eyebrow, action: t.activate, working: t.activating }

  return (
    <Shell>
      {phase === 'loading' && <LoadingView />}
      {phase === 'error' && (
        <StatusView
          icon={<AlertCircle className="size-7 text-danger" />}
          heading={t.error.title}
          body={previewError ? t.error[previewError] : ''}
          action={
            <Button variant="secondary" onClick={loadPreview}>
              {t.error.tryAgain}
            </Button>
          }
        />
      )}
      {phase === 'unavailable' && preview && (
        <UnavailableView
          status={preview.status}
          onWallet={() => router.push('/wallet')}
        />
      )}
      {phase === 'unsupported' && (
        <StatusView
          icon={<ShieldX className="size-7 text-muted-foreground" />}
          heading={t.unsupported.title}
          body={t.unsupported.body}
        />
      )}

      {phase === 'ready' &&
        (claimState === 'success' && recovery ? (
          <div className="flex flex-1 items-center justify-center">
            {/* Still: a loop under the dialog's blurred scrim would repaint
                the blur on every frame. */}
            <Card3D imageUrl={design?.imageUrl} title={title} float={false} />
            <RecoveredDialog
              open
              recovery={recovery}
              claimAddress={claimAddress}
              onContinue={() => router.replace(nextPath)}
            />
          </div>
        ) : claimState === 'success' ? (
          <ActivationSuccess
            imageUrl={design?.imageUrl}
            title={title}
            nextPath={nextPath}
            claimAddress={claimAddress}
            bonusSats={bonusSats}
          />
        ) : (
          <div className="group flex flex-1 flex-col">
            {/* The hero: the one centred block. The card's name is the
                eyebrow, the task is the headline. */}
            <header className="pt-[max(2.5rem,env(safe-area-inset-top))] text-center">
              {title && (
                <p className="lw-label lw-label-slashes animate-rise">
                  {title}
                </p>
              )}
              <h1 className="lw-headline animate-rise mt-3 text-balance [animation-delay:80ms]">
                {copy.eyebrow}
              </h1>
            </header>

            {/* Card centered in the space above the fixed action bar. When
                the bar grows into the new-key form the card steps back and
                up (transform only), so the form never sits on the artwork. */}
            <div className="flex flex-1 items-center justify-center pb-56 pt-8 transition-transform duration-300 ease-out group-has-data-[mode=create]:-translate-y-28 group-has-data-[mode=create]:scale-75">
              {/* Still while the merge dialog's blurred scrim covers it. */}
              <Card3D
                imageUrl={design?.imageUrl}
                title={title}
                float={!mergeCheck}
              />
            </div>

            {/* Action bar pinned to the bottom of the screen — centered to the
                wallet column, safe-area aware, and capped so a tall connect
                form scrolls inside it on small screens. The page's light
                fades to Night behind it, so the controls sit on the canvas. */}
            <div className="fixed inset-x-0 bottom-0 z-30">
              {/* A short fade, then solid Night: whatever the bar's height,
                  its content always sits on the canvas. */}
              <div
                aria-hidden
                className="pointer-events-none absolute inset-x-0 top-0 h-12 bg-linear-to-t from-background to-transparent"
              />
              <div
                aria-hidden
                className="pointer-events-none absolute inset-x-0 bottom-0 top-12 bg-background"
              />
              <div
                className="animate-rise relative mx-auto max-h-[85dvh] w-full max-w-md overflow-y-auto px-5 pt-12 [animation-delay:160ms]"
                style={{
                  paddingBottom: 'calc(1.25rem + env(safe-area-inset-bottom))'
                }}
              >
                {claimState === 'claiming' ? (
                  <div
                    role="status"
                    className="flex h-14 items-center justify-center gap-3 text-base font-medium text-muted-foreground"
                  >
                    <Spinner size={24} className="text-tone-light" />
                    {copy.working}
                  </div>
                ) : status === 'loading' ? (
                  <div className="flex h-14 items-center justify-center text-tone-light">
                    <Spinner size={24} />
                  </div>
                ) : status === 'authenticated' ? (
                  <div className="space-y-4">
                    <Button
                      size="lg"
                      className="w-full"
                      onClick={() => (isRecover ? void recover() : claim())}
                    >
                      {isRecover ? <LifeBuoy /> : <Zap />}
                      {copy.action}
                    </Button>
                    {claimState === 'error' && (
                      <ClaimError
                        message={claimError}
                        fallback={isRecover ? t.recover.failed : t.failed}
                        onWallet={() => router.push('/wallet')}
                      />
                    )}
                  </div>
                ) : (
                  <InlineAuth
                    intent={isRecover ? 'recover' : 'activate'}
                    onAuthStart={() => setAutoActivate(true)}
                  />
                )}
              </div>
            </div>
            {mergeCheck && (
              <RecoverMergeDialog
                open
                existing={mergeCheck.existing}
                incoming={mergeCheck.incoming}
                onConfirm={() => {
                  setMergeCheck(null)
                  void recover(true)
                }}
                onCancel={() => setMergeCheck(null)}
              />
            )}
          </div>
        ))}
    </Shell>
  )
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    // Full-bleed Night under the community's tone as light (`lw-backdrop`,
    // sized to the phone-width column like the rest of the wallet). The light
    // is painted once on a fixed layer: nothing here animates behind the card.
    <div className="lw-backdrop flex min-h-dvh flex-col [--lw-backdrop-w:min(100vw,28rem)] sm:[--lw-tone-pool-x:calc(50%+14rem)]">
      <div className="mx-auto flex w-full max-w-md flex-1 flex-col px-5">
        {children}
      </div>
    </div>
  )
}

function LoadingView() {
  return (
    <div className="flex flex-1 flex-col items-center justify-center">
      {/* The card's own box, so the artwork lands where the placeholder
          was. The explicit radius replaces the Skeleton's own. */}
      <Skeleton className={cn(CARD_BOX, 'rounded-[5%/7.93%] -rotate-3')} />
    </div>
  )
}

function StatusView({
  icon,
  heading,
  body,
  action
}: {
  icon: React.ReactNode
  heading: string
  body: string
  action?: React.ReactNode
}) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center pb-10 text-center">
      <div className="animate-pop grid size-16 place-items-center rounded-full bg-white/8 inset-ring inset-ring-white/12">
        {icon}
      </div>
      <h1 className="animate-rise mt-6 text-balance text-[28px] font-extrabold leading-[1.1] tracking-tight text-foreground [animation-delay:80ms]">
        {heading}
      </h1>
      <p className="animate-rise mt-3 max-w-xs text-pretty text-base text-muted-foreground [animation-delay:160ms]">
        {body}
      </p>
      {action && (
        <div className="animate-rise pt-8 [animation-delay:240ms]">
          {action}
        </div>
      )}
    </div>
  )
}

function UnavailableView({
  status,
  onWallet
}: {
  status: ActivationPreview['status']
  onWallet: () => void
}) {
  const t = useT().activate
  const map = {
    CLAIMED: {
      icon: <CheckCircle2 className="size-7 text-tone-light" />,
      heading: t.claimed.title,
      body: t.claimed.body
    },
    EXPIRED: {
      icon: <Clock className="size-7 text-warning" />,
      heading: t.expired.title,
      body: t.expired.body
    },
    REVOKED: {
      icon: <ShieldX className="size-7 text-danger" />,
      heading: t.revoked.title,
      body: t.revoked.body
    },
    PENDING: { icon: null, heading: '', body: '' }
  }[status]

  return (
    <StatusView
      icon={map.icon}
      heading={map.heading}
      body={map.body}
      action={
        status === 'CLAIMED' ? (
          <Button size="lg" onClick={onWallet}>
            {t.openWallet}
          </Button>
        ) : undefined
      }
    />
  )
}

function ClaimError({
  message,
  fallback,
  onWallet
}: {
  message: string | null
  /** Shown when the rejection carried no message. */
  fallback: string
  onWallet: () => void
}) {
  const t = useT().activate
  const alreadyClaimed = !!message && /claim/i.test(message)
  return (
    <div className="space-y-3">
      <p className="animate-field-in flex items-start justify-center gap-1.5 text-sm leading-snug text-danger">
        <CircleAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
        <span>{message ?? fallback}</span>
      </p>
      {alreadyClaimed && (
        <Button variant="secondary" className="w-full" onClick={onWallet}>
          {t.openWallet}
        </Button>
      )}
    </div>
  )
}
