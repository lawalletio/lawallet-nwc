'use client'

import { useCallback, useEffect, useState } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import { AutoHeight } from '@/components/ui/auto-height'
import { useAuth } from '@/components/admin/auth-context'
import { AUTH_BACKDROP } from '@/components/wallet/onboarding/auth-screen'
import { ApiClientError } from '@/lib/client/api-client'
import { cn } from '@/lib/utils'
import type { WithdrawLinkPublicDto } from '@/lib/withdraw-links/status'
import { ClaimHero } from './claim-hero'
import { ClaimMethods, type ClaimStatus } from './claim-methods'
import {
  ClaimConfetti,
  ClaimPending,
  ClaimSuccess,
  ClaimTerminal
} from './claim-result'

type Load =
  | { state: 'loading' }
  | { state: 'notFound' }
  | { state: 'failed' }
  | {
      state: 'ready'
      link: WithdrawLinkPublicDto
      /** Server clock − client clock, so the countdown ignores a skewed phone clock. */
      offset: number
      /** When this state was asked for, on the client clock. */
      askedAt: number
    }

const POLL_MS = 3000

function useNow(): number | null {
  const [now, setNow] = useState<number | null>(null)
  useEffect(() => {
    const tick = () => setNow(Date.now())
    tick()
    const id = setInterval(tick, 1000)
    return () => clearInterval(id)
  }, [])
  return now
}

/**
 * The public claim page. Its view follows the link's server status; the only
 * local states are "we are submitting" (inside ClaimMethods) and "the claim
 * made here was accepted" (the celebration). Opening it never claims anything.
 */
export function ClaimLanding({ token }: { token: string }) {
  const { apiClient } = useAuth()
  const [load, setLoad] = useState<Load>({ state: 'loading' })
  // The claim made here that the server accepted. Only one into the visitor's
  // own wallet earns the wallet CTA.
  const [accepted, setAccepted] = useState<'own' | 'outside' | null>(null)
  // We saw the link become PAID, though maybe by somebody else's claim.
  const [sawPaid, setSawPaid] = useState(false)
  // A claim made here has no answer yet.
  const [sending, setSending] = useState(false)
  const now = useNow()

  const refresh = useCallback(async () => {
    const askedAt = Date.now()
    try {
      const link = await apiClient.get<WithdrawLinkPublicDto>(
        `/api/withdraw-links/claim/${token}`
      )
      const next: Load = {
        state: 'ready',
        link,
        offset: Date.parse(link.serverNow) - Date.now(),
        askedAt
      }
      // Asked before what is shown now: it would undo a newer answer.
      setLoad(prev =>
        prev.state === 'ready' && askedAt < prev.askedAt ? prev : next
      )
    } catch (err) {
      if (err instanceof ApiClientError && err.status === 404) {
        setLoad({ state: 'notFound' })
      } else {
        // A failed poll keeps the last good view; only a first load fails.
        setLoad(prev => (prev.state === 'ready' ? prev : { state: 'failed' }))
      }
    }
  }, [apiClient, token])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const link = load.state === 'ready' ? load.link : null
  const serverNow =
    load.state === 'ready' && now !== null ? now + load.offset : null
  const remainingMs =
    link && serverNow !== null ? Date.parse(link.expiresAt) - serverNow : null
  const serverStatus = link?.status ?? null
  const status =
    serverStatus === 'ACTIVE' && remainingMs !== null && remainingMs <= 0
      ? 'EXPIRED'
      : serverStatus

  // Watching ACTIVE too: a claim from an external wallet lands here. By the
  // server's word, not the countdown's: a claim may have made it in time.
  useEffect(() => {
    if (serverStatus !== 'ACTIVE' && serverStatus !== 'PENDING') return
    const id = setInterval(() => {
      if (!document.hidden) void refresh()
    }, POLL_MS)
    return () => clearInterval(id)
  }, [serverStatus, refresh])

  const [prevStatus, setPrevStatus] = useState(serverStatus)
  if (serverStatus !== prevStatus) {
    setPrevStatus(serverStatus)
    if (
      serverStatus === 'PAID' &&
      (prevStatus === 'ACTIVE' || prevStatus === 'PENDING')
    ) {
      setSawPaid(true)
    }
    // Back to ACTIVE: the wallet refused the accepted claim, nothing was sent.
    if (serverStatus === 'ACTIVE') setAccepted(null)
  }

  const onClaimed = (next: ClaimStatus, ownWallet: boolean) => {
    setAccepted(ownWallet ? 'own' : 'outside')
    setLoad(prev =>
      prev.state === 'ready'
        ? {
            ...prev,
            link: { ...prev.link, status: next },
            askedAt: Date.now()
          }
        : prev
    )
  }

  const view =
    load.state !== 'ready'
      ? load.state
      : status === 'PAID' && accepted
        ? 'paid'
        : sending && (status === 'PAID' || status === 'EXPIRED')
          ? // It may be the claim made here: wait for its answer.
            'PENDING'
          : status === 'PAID'
            ? 'claimed'
            : (status as 'ACTIVE' | 'PENDING' | 'EXPIRED' | 'REVOKED')

  return (
    // The activation page's frame: full-bleed Night under the community's
    // tone as light (painted once on a fixed layer, so this host paints no
    // background of its own), and a phone-width column.
    <main
      className={cn(
        AUTH_BACKDROP,
        'flex min-h-dvh flex-col items-center justify-center px-5 pb-[max(2.5rem,env(safe-area-inset-bottom))] pt-[max(2.5rem,env(safe-area-inset-top))]'
      )}
    >
      {view === 'paid' && <ClaimConfetti />}

      <div className="w-full max-w-md">
        <AutoHeight>
          {/* Keyed by view, so each state makes its own entrance. */}
          <div key={view} className="flex flex-col">
            {view === 'loading' && <HeroSkeleton />}
            {view === 'notFound' && <ClaimTerminal kind="notFound" />}
            {view === 'failed' && (
              <ClaimTerminal kind="failed" onRetry={() => void refresh()} />
            )}
            {link && view === 'paid' && (
              <ClaimSuccess
                amountSats={link.amountSats}
                showWallet={accepted === 'own'}
              />
            )}
            {link && view === 'claimed' && (
              <ClaimTerminal kind={sawPaid ? 'justClaimed' : 'claimed'} />
            )}
            {link && view === 'EXPIRED' && <ClaimTerminal kind="expired" />}
            {link && view === 'REVOKED' && <ClaimTerminal kind="revoked" />}
            {link && (view === 'ACTIVE' || view === 'PENDING') && (
              // Two beats: the hero, then what to do with it.
              <div className="stagger-rise flex flex-col gap-10">
                <ClaimHero
                  amountSats={link.amountSats}
                  description={link.description}
                  remainingMs={view === 'ACTIVE' ? remainingMs : null}
                  dimmed={view === 'PENDING'}
                />
                {view === 'ACTIVE' ? (
                  <ClaimMethods
                    token={token}
                    amountSats={link.amountSats}
                    lnurl={link.lnurl}
                    activeAt={load.state === 'ready' ? load.askedAt : 0}
                    onSending={setSending}
                    onClaimed={onClaimed}
                    onStale={() => void refresh()}
                  />
                ) : (
                  <ClaimPending />
                )}
              </div>
            )}
          </div>
        </AutoHeight>
      </div>
    </main>
  )
}

/** The hero and the methods' shapes, so content lands where the shimmer was. */
function HeroSkeleton() {
  return (
    <div className="animate-fade flex flex-col items-center" aria-busy>
      <Skeleton className="h-3 w-44 rounded-pill" />
      <Skeleton className="mt-5 h-16 w-40 rounded-2xl" />
      <Skeleton className="mt-4 h-3.5 w-28 rounded-pill" />
      <Skeleton className="mt-10 h-11 w-full rounded-xl" />
      <Skeleton className="mt-5 h-44 w-full rounded-3xl" />
    </div>
  )
}
