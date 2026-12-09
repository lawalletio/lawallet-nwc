'use client'

import { useEffect, useMemo, useState } from 'react'
import { BadgeCheck, ChevronRight } from 'lucide-react'
import { toast } from 'sonner'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle
} from '@/components/ui/dialog'
import { Spinner } from '@/components/ui/spinner'
import { useAuth } from '@/components/admin/auth-context'
import { useApi } from '@/lib/client/hooks/use-api'
import { useNostrProfile } from '@/lib/client/nostr-profile'
import {
  fetchIdentityClaims,
  publishNip05Claim
} from '@/lib/client/nostr-publish'
import { npubInitials } from '@/lib/client/format'
import { useT } from '@/lib/client/i18n'
import { hasNip05Claim, nip05ClaimTag } from '@/lib/nostr/identity-claims'
import { cn } from '@/lib/utils'

type Stage = 'idle' | 'signing' | 'publishing' | 'done'

/** Wait for the home screen to settle before asking anything. */
const OPEN_DELAY_MS = 1500

const seenKey = (pubkey: string, address: string) =>
  `lawallet-nip05-claim:${pubkey}:${address.toLowerCase()}`

function wasSeen(pubkey: string, address: string): boolean {
  try {
    return localStorage.getItem(seenKey(pubkey, address)) !== null
  } catch {
    return false
  }
}

function markSeen(pubkey: string, address: string, value: string) {
  try {
    localStorage.setItem(seenKey(pubkey, address), value)
  } catch {
    // Private mode: the prompt may come back next visit, which is harmless.
  }
}

/**
 * Offers to publish a NIP-39 `nip05` identity claim (kind 10011) for the
 * user's primary Lightning Address when their Nostr key doesn't advertise it
 * yet. Mounted in both the admin shell and wallet home. Asks once per key +
 * address; "Not now" sticks on this device.
 */
export function Nip05ClaimDialog() {
  const t = useT().home.nip05Claim
  const { status, pubkey, signer, requestSigner } = useAuth()
  // `lightningAddress` is the primary address as `username@domain`.
  const { data: me } = useApi<{
    lightningAddress: string | null
    accountTransfer?: unknown
  }>(status === 'authenticated' ? '/api/users/me' : null)
  // Held back while the account-transfer notice is up: one modal at a time.
  const address = me?.accountTransfer ? null : (me?.lightningAddress ?? null)
  const { profile } = useNostrProfile(pubkey)
  const [open, setOpen] = useState(false)
  const [stage, setStage] = useState<Stage>('idle')

  const claim = address ? nip05ClaimTag(address) : null
  const local = claim?.[2] ?? ''
  const domain = claim?.[1].slice('nip05:'.length) ?? ''

  useEffect(() => {
    if (!pubkey || !address || !nip05ClaimTag(address)) return
    if (wasSeen(pubkey, address)) return
    let cancelled = false
    const timer = setTimeout(() => {
      fetchIdentityClaims(pubkey)
        .then(event => {
          if (cancelled) return
          if (hasNip05Claim(event?.tags ?? [], address)) {
            markSeen(pubkey, address, 'claimed')
          } else {
            setOpen(true)
          }
        })
        // Relays unreachable: we can't tell, so ask another time.
        .catch(() => {})
    }, OPEN_DELAY_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [pubkey, address])

  if (!pubkey || !address || !claim) return null

  const busy = stage === 'signing' || stage === 'publishing'

  function close() {
    if (busy) return
    if (stage !== 'done') markSeen(pubkey!, address!, 'dismissed')
    setOpen(false)
  }

  async function handlePublish() {
    setStage('signing')
    try {
      const activeSigner = signer ?? (await requestSigner())
      await publishNip05Claim(activeSigner, address!, {
        onSigned: () => setStage('publishing')
      })
      markSeen(pubkey!, address!, 'claimed')
      setStage('done')
    } catch (err) {
      setStage('idle')
      toast.error(t.failed, {
        description: err instanceof Error ? err.message : undefined
      })
    }
  }

  const done = stage === 'done'

  return (
    <Dialog open={open} onOpenChange={next => !next && close()}>
      <DialogContent
        className="overflow-hidden rounded-3xl border-none p-0 sm:max-w-sm"
        onInteractOutside={e => busy && e.preventDefault()}
        onEscapeKeyDown={e => busy && e.preventDefault()}
      >
        {done && <Confetti />}

        <div className="relative flex flex-col gap-5 p-6 pt-8">
          {/* Identity card: the address as Nostr apps will show it. */}
          <div
            className="animate-claim-card-in relative overflow-hidden rounded-2xl bg-linear-to-br from-primary/25 via-card to-card p-4 ring-1 ring-primary/20"
            style={{ animationDelay: '120ms' }}
          >
            <span
              aria-hidden
              className="animate-glare pointer-events-none absolute inset-y-[-40%] left-0 w-1/3 bg-linear-to-r from-transparent via-white/25 to-transparent"
            />
            <div className="relative flex items-center gap-3">
              <div className="relative">
                <span
                  aria-hidden
                  className="animate-activate-glow absolute -inset-1.5 rounded-full bg-primary/40 blur-md"
                />
                <Avatar className="relative size-12 ring-2 ring-background">
                  {profile?.picture && <AvatarImage src={profile.picture} />}
                  <AvatarFallback>{npubInitials(pubkey)}</AvatarFallback>
                </Avatar>
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                  {t.eyebrow}
                </p>
                <p className="truncate text-base font-semibold text-foreground">
                  {local}
                  <span className="text-muted-foreground">@{domain}</span>
                </p>
              </div>
              <ClaimBadge
                done={done}
                busy={busy}
                label={done ? t.verified : t.unclaimed}
              />
            </div>
          </div>

          {done ? (
            <div
              key="done"
              className="animate-field-in space-y-1 text-center"
              aria-live="polite"
            >
              <DialogTitle className="text-xl">{t.successTitle}</DialogTitle>
              <DialogDescription>{t.successBody(address)}</DialogDescription>
            </div>
          ) : (
            <div key="ask" className="space-y-1.5 text-center">
              <DialogTitle className="text-xl">{t.title}</DialogTitle>
              <DialogDescription>{t.body(domain)}</DialogDescription>
            </div>
          )}

          {!done && (
            <details className="group rounded-2xl bg-card px-4 py-3 text-sm">
              <summary className="flex cursor-pointer list-none items-center gap-1.5 font-medium text-foreground [&::-webkit-details-marker]:hidden">
                <ChevronRight className="size-4 text-muted-foreground transition-transform duration-200 group-open:rotate-90" />
                {t.whatGetsPublished}
              </summary>
              <div className="animate-field-in mt-3 space-y-2">
                <code className="block overflow-x-auto whitespace-nowrap rounded-xl bg-background px-3 py-2 font-mono text-xs text-foreground">
                  {JSON.stringify(claim).replace(/,/g, ', ')}
                </code>
                <p className="text-xs text-muted-foreground">{t.tagHint}</p>
              </div>
            </details>
          )}

          <div className="flex flex-col gap-2">
            {done ? (
              <Button className="h-12 w-full" onClick={close}>
                {t.done}
              </Button>
            ) : (
              <>
                <Button
                  className="h-12 w-full"
                  disabled={busy}
                  onClick={() => void handlePublish()}
                >
                  {busy && <Spinner size={16} />}
                  <span key={stage} className="animate-field-in">
                    {stage === 'signing'
                      ? t.signing
                      : stage === 'publishing'
                        ? t.publishing
                        : t.publish}
                  </span>
                </Button>
                <Button
                  variant="ghost"
                  className="h-11 w-full text-muted-foreground"
                  disabled={busy}
                  onClick={close}
                >
                  {t.notNow}
                </Button>
              </>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

/** Dashed "pending" ring that turns into a popping check once published. */
function ClaimBadge({
  done,
  busy,
  label
}: {
  done: boolean
  busy: boolean
  label: string
}) {
  return (
    <div
      className="relative grid size-10 shrink-0 place-items-center"
      role="img"
      aria-label={label}
    >
      {done ? (
        <>
          <span className="animate-ring-expand absolute inset-0 rounded-full border-2 border-primary" />
          <span
            className="animate-ring-expand absolute inset-0 rounded-full border-2 border-primary"
            style={{ animationDelay: '0.5s' }}
          />
          <BadgeCheck className="animate-success-pop size-8 fill-primary text-primary-foreground" />
        </>
      ) : (
        <span
          className={cn(
            'size-8 rounded-full border-2 border-dashed border-primary/50',
            busy && 'animate-spin [animation-duration:2.5s]'
          )}
        />
      )}
    </div>
  )
}

const CONFETTI_COLORS = [
  'var(--primary)',
  '#f7931a',
  '#a855f7',
  '#22c55e',
  '#facc15'
]

function Confetti() {
  const pieces = useMemo(
    () =>
      Array.from({ length: 28 }, (_, i) => {
        const r = (n: number) => ((Math.sin(i * 9301 + n * 49297) + 1) / 2) % 1
        return {
          left: `${Math.round(r(1) * 100)}%`,
          delay: `${(r(2) * 0.6).toFixed(2)}s`,
          duration: `${(1.6 + r(3) * 1.4).toFixed(2)}s`,
          dx: `${Math.round((r(4) - 0.5) * 160)}px`,
          rot: `${Math.round(360 + r(5) * 900)}deg`,
          size: 5 + Math.round(r(6) * 6),
          color: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
          round: r(7) > 0.5
        }
      }),
    []
  )
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-0 z-10 overflow-hidden motion-reduce:hidden"
    >
      {pieces.map((c, i) => (
        <span
          key={i}
          className="absolute top-0 block"
          style={{
            left: c.left,
            width: c.size,
            height: c.size,
            background: c.color,
            borderRadius: c.round ? '9999px' : '2px',
            animation: `confetti-fall ${c.duration} linear ${c.delay} forwards`,
            ['--dx' as string]: c.dx,
            ['--rot' as string]: c.rot
          }}
        />
      ))}
    </div>
  )
}
