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
import {
  readClaimStatus,
  writeClaimStatus
} from '@/lib/client/nip05-claim-status'
import { useNostrProfile } from '@/lib/client/nostr-profile'
import { fetchIdentityClaims, setNip05Claim } from '@/lib/client/nostr-publish'
import { npubInitials } from '@/lib/client/format'
import { useT } from '@/lib/client/i18n'
import { hasNip05Claim, nip05ClaimTag } from '@/lib/nostr/identity-claims'

type Stage = 'idle' | 'signing' | 'publishing' | 'done'

/** Wait for the home screen to settle before asking anything. */
const OPEN_DELAY_MS = 1500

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
    if (readClaimStatus(pubkey, address)) return
    let cancelled = false
    const timer = setTimeout(() => {
      fetchIdentityClaims(pubkey)
        .then(event => {
          if (cancelled) return
          if (hasNip05Claim(event?.tags ?? [], address)) {
            writeClaimStatus(pubkey, address, 'claimed')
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
    if (stage !== 'done') writeClaimStatus(pubkey!, address!, 'dismissed')
    setOpen(false)
  }

  async function handlePublish() {
    setStage('signing')
    try {
      const activeSigner = signer ?? (await requestSigner())
      await setNip05Claim(activeSigner, address!, true, {
        onSigned: () => setStage('publishing')
      })
      writeClaimStatus(pubkey!, address!, 'claimed')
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
        className="rounded-3xl border-none p-0 sm:max-w-sm sm:rounded-3xl"
        onInteractOutside={e => busy && e.preventDefault()}
        onEscapeKeyDown={e => busy && e.preventDefault()}
      >
        {done && <Confetti />}

        <div className="relative flex flex-col gap-5 p-6 pt-14">
          {/* Identity card: the address as Nostr apps will show it. A tinted
              panel in the tone, no glow and no loop: the only motion is the
              card settling in and, once claimed, the check landing. */}
          <div
            className="animate-claim-card-in lw-tint rounded-2xl p-4"
            style={{ animationDelay: '120ms' }}
          >
            <div className="flex items-center gap-3">
              <Avatar className="size-12 inset-ring inset-ring-white/14">
                {profile?.picture && <AvatarImage src={profile.picture} />}
                <AvatarFallback>{npubInitials(pubkey)}</AvatarFallback>
              </Avatar>
              <div className="min-w-0 flex-1">
                <p className="lw-label">{t.eyebrow}</p>
                <p className="mt-1.5 truncate text-base font-semibold text-foreground">
                  {local}
                  <span className="text-muted-foreground">@{domain}</span>
                </p>
              </div>
              <ClaimBadge done={done} label={done ? t.verified : t.unclaimed} />
            </div>
          </div>

          {done ? (
            <div
              key="done"
              className="animate-field-in space-y-1 text-center"
              aria-live="polite"
            >
              <DialogTitle className="text-balance text-2xl font-extrabold leading-[1.05] tracking-[-0.03em]">
                {t.successTitle}
              </DialogTitle>
              <DialogDescription>{t.successBody(address)}</DialogDescription>
            </div>
          ) : (
            <div key="ask" className="space-y-1.5 text-center">
              <DialogTitle className="text-balance text-2xl font-extrabold leading-[1.05] tracking-[-0.03em]">
                {t.title}
              </DialogTitle>
              <DialogDescription>{t.body(domain)}</DialogDescription>
            </div>
          )}

          {!done && (
            <details className="lw-inset group rounded-xl px-4 text-sm">
              <summary className="-mx-4 flex min-h-11 cursor-pointer list-none items-center gap-1.5 rounded-xl px-4 font-medium text-foreground focus-visible:-outline-offset-2 [&::-webkit-details-marker]:hidden">
                <ChevronRight className="size-4 text-muted-foreground transition-transform group-open:rotate-90" />
                {t.whatGetsPublished}
              </summary>
              <div className="animate-field-in space-y-2 pb-3.5">
                <code className="block overflow-x-auto whitespace-nowrap rounded-md bg-black/40 px-3 py-2 font-mono text-xs text-foreground">
                  {JSON.stringify(claim).replace(/,/g, ', ')}
                </code>
                <p className="text-xs text-muted-foreground">{t.tagHint}</p>
              </div>
            </details>
          )}

          <div className="flex flex-col gap-2">
            {done ? (
              <Button className="w-full" onClick={close}>
                {t.done}
              </Button>
            ) : (
              <>
                <Button
                  className="w-full"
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
                  className="w-full text-muted-foreground"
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

/**
 * Dashed "pending" ring that turns into a popping check once published. It
 * stays still while signing: the button's spinner is the one loop.
 */
function ClaimBadge({ done, label }: { done: boolean; label: string }) {
  return (
    <div
      className="relative grid size-10 shrink-0 place-items-center"
      role="img"
      aria-label={label}
    >
      {done ? (
        <>
          {/* One ring, once: the claim is not a loop. */}
          <span className="animate-ring-once absolute inset-0 rounded-full border-2 border-tone-light opacity-0" />
          <BadgeCheck className="animate-success-pop size-8 fill-primary text-primary-foreground" />
        </>
      ) : (
        <span className="size-8 rounded-full border-2 border-dashed border-tone-light/60" />
      )}
    </div>
  )
}

// The tone, its light step and white: one colour of light, no rainbow.
const CONFETTI_COLORS = [
  'var(--lw-tone)',
  'var(--lw-tone-light)',
  'var(--lw-color-white)'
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
