'use client'

import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type RefObject
} from 'react'
import { createPortal } from 'react-dom'
import { RotateCcw, Volume2, VolumeX, X } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { TreasureChest } from '@/components/wallet/withdraw/treasure-chest'
import { cn } from '@/lib/utils'
import {
  claimCountEase,
  claimCountWindow,
  claimSoundMuted,
  playClaimCelebration,
  setClaimSoundMuted,
  stopClaimSound,
  unlockClaimSound
} from '@/lib/client/claim-sound'
import { useT } from '@/lib/client/i18n'

export interface ClaimBalanceInput {
  /** Balance captured when the user tapped Withdraw. Null if it was unknown. */
  snapshot: number | null
  /** True once the claim click has stored a snapshot (including an unknown one). */
  captured: boolean
  /** Latest wallet balance. May already include the deposit. */
  live: number | null
  amount: number
  settled: boolean
}

/**
 * Picks the balance the animation counts from and to.
 * A number captured at the click is the pre-claim balance. Without one,
 * a settled live balance that can cover the claim is treated as already
 * including it, so the count still climbs by exactly the new sats.
 */
export function resolveClaimBalances({
  snapshot,
  captured,
  live,
  amount,
  settled
}: ClaimBalanceInput): { before: number | null; after: number | null } {
  let before: number | null = null
  if (captured && snapshot != null) {
    before = Math.max(0, snapshot)
  } else if (live != null && settled && live >= amount) {
    before = live - amount
  } else if (live != null) {
    before = Math.max(0, live)
  }
  if (before == null) return { before: null, after: null }
  return { before, after: settled ? before + amount : before }
}

/** How much of the gauge the new sats occupy. Small claims stay visible. */
export function claimPourShare(before: number, added: number): number {
  if (added <= 0) return 0
  if (before <= 0) return 1
  const raw = added / (before + added)
  return Math.min(0.78, Math.max(raw, 0.26))
}

interface ClaimCelebrationProps {
  phase: 'charging' | 'celebrate'
  amountSats: number
  settled: boolean
  snapshot: number | null
  captured: boolean
  liveBalance: number | null
  /** Dev preview only: real claims play once. */
  canReplay?: boolean
  onDone: () => void
  onDismiss: () => void
}

/** Used when the chest never reports a start (Lottie failed to load). */
const FALLBACK_TIMING = { visualSec: 3.9, soundSec: 4.1 }
const FALLBACK_AFTER_MS = 1500

type Stage = 'idle' | 'open' | 'landed'

const fmt = (n: number) => Math.max(0, Math.round(n)).toLocaleString()

/** Writes into the text node React owns, so later renders stay in sync. */
function setText(el: HTMLElement | null, text: string) {
  const node = el?.firstChild
  if (node && node.nodeValue !== text) node.nodeValue = text
}

export function ClaimCelebration({
  phase,
  amountSats,
  settled,
  snapshot,
  captured,
  liveBalance,
  canReplay = false,
  onDone,
  onDismiss
}: ClaimCelebrationProps) {
  const t = useT()
  const c = t.withdraw.celebration
  const reduced = usePrefersReducedMotion()
  const mounted = useSyncExternalStore(
    () => () => {},
    () => true,
    () => false
  )
  const [runId, setRunId] = useState(0)
  const [muted, setMuted] = useState(claimSoundMuted)
  const [locked, setLocked] = useState<{
    before: number | null
    after: number | null
  } | null>(null)

  if (phase === 'celebrate' && locked === null) {
    setLocked(
      resolveClaimBalances({
        snapshot,
        captured,
        live: liveBalance,
        amount: amountSats,
        settled
      })
    )
  }

  const before = locked?.before ?? null
  const after = locked?.after ?? null
  const celebrate = phase === 'celebrate'
  const animate = celebrate && !reduced

  // Sound length of the current run, set when the chest starts playing.
  // Reset during render on replay, before the new clip starts.
  const [soundSec, setSoundSec] = useState(0)
  const [stage, setStage] = useState<Stage>('idle')
  const [stageFor, setStageFor] = useState(runId)
  if (stageFor !== runId) {
    setStageFor(runId)
    setSoundSec(0)
    setStage('idle')
  }
  const startedRun = useRef(-1)

  const amountRef = useRef<HTMLSpanElement>(null)
  const balanceRef = useRef<HTMLSpanElement>(null)
  const barRef = useRef<HTMLDivElement>(null)

  function start(timing: { soundSec: number }) {
    if (startedRun.current === runId) return
    startedRun.current = runId
    setSoundSec(timing.soundSec)
    playClaimCelebration(false, timing.soundSec)
  }

  // The chest drives the clock; if it never loads, run without it.
  useEffect(() => {
    if (!animate || soundSec > 0) return
    const id = setTimeout(() => start(FALLBACK_TIMING), FALLBACK_AFTER_MS)
    return () => clearTimeout(id)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [animate, soundSec, runId])

  // One rAF loop writes the count, the balance and the bar straight to the
  // DOM, so the numbers move every frame without re-rendering React.
  useEffect(() => {
    if (!animate || soundSec <= 0) return
    const { start: s, end: e } = claimCountWindow(soundSec)
    const startMs = s * 1000
    const spanMs = (e - s) * 1000
    const base = before ?? 0
    const t0 = performance.now()
    let opened = false
    let frame = 0
    const tick = (now: number) => {
      const elapsed = now - t0
      if (!opened && elapsed >= startMs) {
        opened = true
        setStage('open')
      }
      const p = Math.min(1, Math.max(0, (elapsed - startMs) / spanMs))
      const v = claimCountEase(p)
      const gained = amountSats * v
      setText(amountRef.current, fmt(gained))
      if (settled) setText(balanceRef.current, fmt(base + gained))
      if (barRef.current)
        barRef.current.style.transform = `translateX(${(v - 1) * 100}%)`
      if (p < 1) {
        frame = requestAnimationFrame(tick)
      } else {
        setStage('landed')
        navigator.vibrate?.([18, 40, 70])
      }
    }
    frame = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(frame)
  }, [animate, soundSec, runId, amountSats, settled, before])

  useEffect(() => {
    return () => stopClaimSound()
  }, [runId, celebrate])

  useEffect(() => {
    if (!celebrate || !reduced) return
    playClaimCelebration(true)
  }, [celebrate, reduced, runId])

  const final = !animate || stage === 'landed'
  const amountText = final ? fmt(amountSats) : '0'
  const balanceShown = !celebrate
    ? liveBalance
    : before == null
      ? null
      : final
        ? after
        : before
  const pour = before == null ? 1 : claimPourShare(before, amountSats)
  const opened = !animate || stage !== 'idle'
  const landed = celebrate && final

  function replay() {
    unlockClaimSound()
    setRunId(id => id + 1)
  }

  function toggleMute() {
    const next = !muted
    setMuted(next)
    setClaimSoundMuted(next)
    if (!next && celebrate) replay()
  }

  if (!mounted) return null

  return createPortal(
    <div className="fixed inset-0 z-80 flex justify-center bg-background text-foreground">
      <div className="relative flex h-full w-full max-w-md flex-col overflow-hidden">
        <VaultAtmosphere glow={celebrate && opened} />
        <div className="pointer-events-none absolute inset-0 z-0 flex -translate-y-24 items-center justify-center">
          <div className={cn(!celebrate && !reduced && 'claim-wobble')}>
            <TreasureChest
              play={animate}
              reduced={reduced}
              runId={runId}
              onStart={animate ? start : undefined}
            />
          </div>
          {animate && stage === 'open' && <SparkBurst key={runId} />}
        </div>
        <header className="relative z-10 flex items-center justify-between px-3 pt-3">
          <button
            type="button"
            onClick={celebrate ? onDone : onDismiss}
            aria-label={celebrate ? t.common.close : t.common.back}
            className="flex size-11 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-white/8 hover:text-foreground"
          >
            <X className="size-5" />
          </button>
          <button
            type="button"
            onClick={toggleMute}
            aria-pressed={muted || claimSoundMuted()}
            aria-label={muted ? c.unmute : c.mute}
            className="flex size-11 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-white/8 hover:text-foreground"
          >
            {muted ? (
              <VolumeX className="size-5" />
            ) : (
              <Volume2 className="size-5" />
            )}
          </button>
        </header>

        <div className="relative z-10 flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-4 pb-[calc(1rem+env(safe-area-inset-bottom))] text-center">
          <div
            key={`${phase}-${runId}`}
            className={cn(
              'flex flex-col items-center pt-2',
              animate && !opened && 'opacity-0',
              animate && opened && 'claim-rise'
            )}
          >
            <p className="lw-label lw-label-slashes">
              {celebrate ? c.eyebrowClaimed : c.eyebrowClaiming}
            </p>
            <h1 className="lw-headline mt-3 text-foreground">
              {celebrate ? (settled ? c.won : c.onItsWay) : c.opening}
            </h1>
            {!(celebrate && settled) && (
              <p className="mt-2 max-w-xs text-[15px] text-muted-foreground">
                {celebrate
                  ? c.pendingBody
                  : c.calling(amountSats.toLocaleString())}
              </p>
            )}
          </div>

          <div
            key={`amount-${runId}`}
            className={cn(
              'flex flex-1 items-end justify-center pb-2',
              !celebrate || (animate && !opened)
                ? 'invisible'
                : animate && 'claim-rise'
            )}
          >
            <div
              key={landed ? `pop-${runId}` : 'count'}
              className={cn(
                'flex items-baseline justify-center gap-2',
                landed && animate && 'claim-pop'
              )}
            >
              <span
                aria-hidden
                className="lw-balance text-[clamp(2.8rem,13vw,4.6rem)] text-success"
              >
                +<span ref={amountRef}>{amountText}</span>
              </span>
              <span className="text-lg font-medium text-muted-foreground">
                sats
              </span>
            </div>
          </div>
          <p className="sr-only">
            {settled
              ? c.srLanded(amountSats.toLocaleString())
              : c.srOnTheWay(amountSats.toLocaleString())}
          </p>

          <BalanceCard
            balance={balanceShown}
            balanceRef={balanceRef}
            barRef={barRef}
            before={celebrate ? before : null}
            hasBase={celebrate ? before != null : liveBalance != null}
            pour={pour}
            filled={celebrate && final}
            settled={settled && celebrate}
            pending={!celebrate}
            landed={landed}
            amountSats={amountSats}
          />

          <div className="mt-4 flex w-full flex-col gap-2">
            {celebrate ? (
              <>
                <Button
                  type="button"
                  size="lg"
                  onClick={onDone}
                  className="w-full"
                >
                  {c.collect}
                </Button>
                {canReplay && (
                  <Button type="button" variant="ghost" onClick={replay}>
                    <RotateCcw />
                    {c.replay}
                  </Button>
                )}
              </>
            ) : (
              <p className="lw-label py-6">{c.listening}</p>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body
  )
}

// The page's tone as light: a dome behind the chest that brightens as it opens.
function VaultAtmosphere({ glow }: { glow: boolean }) {
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0">
      <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_50%_38%,rgb(var(--lw-tone-rgb)/0.16),transparent_46%)]" />
      <div
        className={cn(
          'absolute inset-0 bg-[radial-gradient(circle_at_50%_34%,rgb(var(--lw-tone-rgb)/0.3),transparent_46%)] transition-opacity duration-600 ease-out',
          glow ? 'opacity-100' : 'opacity-0'
        )}
      />
    </div>
  )
}

// Fixed spray so every replay looks the same and render stays pure.
const SPARKS = Array.from({ length: 22 }, (_, i) => {
  const jitter = Math.sin(i * 12.9898) * 0.5 + 0.5
  const angle = ((-90 + (jitter - 0.5) * 150) * Math.PI) / 180
  const dist = 150 + ((i * 37) % 120)
  return {
    dx: Math.round(Math.cos(angle) * dist),
    dy: Math.round(Math.sin(angle) * dist),
    fall: 360 + ((i * 53) % 140),
    rot: (i % 2 ? 1 : -1) * (240 + ((i * 71) % 300)),
    size: 4 + ((i * 7) % 6),
    // Two waves, all spent within the ~2.5s count so none is cut on landing.
    delay: (i % 11) * 0.06 + Math.floor(i / 11) * 0.35,
    dur: 1.1 + ((i * 13) % 40) / 100
  }
})

/**
 * Light thrown out of the chest as the lid opens. Mounted only while the
 * count runs, so nothing keeps animating once the sats have landed.
 */
function SparkBurst() {
  return (
    <div aria-hidden className="absolute left-1/2 top-1/2 size-0 translate-y-4">
      {SPARKS.map((spark, i) => (
        <span
          key={i}
          className="claim-coin"
          style={
            {
              '--dx': `${spark.dx}px`,
              '--dy': `${spark.dy}px`,
              '--fall': `${spark.fall}px`,
              '--r': `${spark.rot}deg`,
              '--size': `${spark.size}px`,
              animationDelay: `${spark.delay}s`,
              animationDuration: `${spark.dur}s`
            } as CSSProperties
          }
        >
          <span className="block size-(--size) rounded-full bg-white/80" />
        </span>
      ))}
    </div>
  )
}

function BalanceCard({
  balance,
  balanceRef,
  barRef,
  before,
  hasBase,
  pour,
  filled,
  settled,
  pending,
  landed,
  amountSats
}: {
  balance: number | null
  balanceRef: RefObject<HTMLSpanElement | null>
  barRef: RefObject<HTMLDivElement | null>
  before: number | null
  hasBase: boolean
  pour: number
  filled: boolean
  settled: boolean
  pending: boolean
  landed: boolean
  amountSats: number
}) {
  const c = useT().withdraw.celebration
  const share = hasBase ? pour : 1
  const base = hasBase ? (1 - share) * 100 : 0
  return (
    <section className="lw-card mt-4 w-full rounded-3xl p-4 text-left">
      <div className="flex h-6 items-center justify-between gap-3">
        <p className="lw-label">{c.balance}</p>
        {pending ? (
          <Badge variant="secondary">{c.holding}</Badge>
        ) : !settled ? (
          <Badge variant="secondary">{c.pending}</Badge>
        ) : landed ? (
          <Badge variant="success" className="animate-pop tabular-nums">
            +{amountSats.toLocaleString()} sats
          </Badge>
        ) : null}
      </div>
      <div className="mt-3 flex items-baseline gap-2">
        {balance == null ? (
          <span className="text-2xl font-semibold text-muted-foreground">
            {c.syncing}
          </span>
        ) : (
          <span
            ref={balanceRef}
            className="lw-balance text-3xl text-foreground"
          >
            {balance.toLocaleString()}
          </span>
        )}
        <span className="text-sm text-muted-foreground">sats</span>
      </div>
      <div
        className="mt-4 flex h-2 gap-[3px]"
        role="meter"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(base + (filled ? share * 100 : 0))}
        aria-label={c.meter}
      >
        {base > 0 && (
          <div
            className="h-full rounded-pill bg-white/25"
            style={{ flex: base }}
          />
        )}
        <div
          className="relative h-full overflow-hidden rounded-pill bg-white/8"
          style={{ flex: share * 100 }}
        >
          <div
            ref={barRef}
            className={cn(
              'absolute inset-0 rounded-pill bg-success',
              !settled && 'opacity-55'
            )}
            style={{ transform: `translateX(${filled ? 0 : -100}%)` }}
          />
        </div>
      </div>
      {before != null && (
        <div className="mt-3 flex items-center justify-between text-xs tabular-nums text-subtle">
          <span className="flex items-center gap-1.5">
            <span className="size-1.5 rounded-full bg-white/25" />
            {c.before(before.toLocaleString())}
          </span>
          <span className="flex items-center gap-1.5 text-muted-foreground">
            <span className="size-1.5 rounded-full bg-success" />
            {c.claimed(amountSats.toLocaleString())}
          </span>
        </div>
      )}
    </section>
  )
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => {
    if (typeof window.matchMedia !== 'function') return false
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  })
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const onChange = () => setReduced(query.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  return reduced
}
