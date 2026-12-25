'use client'

import { useEffect, useMemo, useState } from 'react'
import Image from 'next/image'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
  Ban,
  Check,
  CreditCard,
  Link2,
  Pause,
  RefreshCw,
  TriangleAlert
} from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { NavTabbar } from '@/components/wallet/shared/nav-tabbar'
import { CardBalanceSharingSection } from '@/components/wallet/settings/card-balance-sharing-section'
import {
  SettingsEmpty,
  SettingsHeader
} from '@/components/wallet/settings/settings-ui'
import {
  useMyCardMutations,
  useMyCards,
  type CardData
} from '@/lib/client/hooks/use-cards'
import { useT } from '@/lib/client/i18n'
import { cn } from '@/lib/utils'

type CardStatus = 'Active' | 'Disabled' | 'Blocked'

export function CardsScreen() {
  const router = useRouter()
  const t = useT()
  const c = t.settings.cardsScreen
  const cardName = (card: CardData) => nameOf(card, c.fallbackName)
  const { data: cards, loading, error, refetch } = useMyCards()
  const { linkCardToDefaultWallet, setCardEnabled } = useMyCardMutations()
  const [pending, setPending] = useState<Set<string>>(() => new Set())
  const [linkPending, setLinkPending] = useState<Set<string>>(() => new Set())
  const [enabledOverrides, setEnabledOverrides] = useState<
    Record<string, boolean | undefined>
  >({})
  const [linkedOverrides, setLinkedOverrides] = useState<
    Record<string, boolean | undefined>
  >({})

  const sortedCards = useMemo(
    () =>
      [...(cards ?? [])].sort((a, b) => {
        if (a.blocked !== b.blocked) return a.blocked ? 1 : -1
        if (a.disabled !== b.disabled) return a.disabled ? 1 : -1
        return nameOf(a, '').localeCompare(nameOf(b, ''))
      }),
    [cards]
  )

  useEffect(() => {
    if (!cards) return

    setEnabledOverrides(prev => {
      let changed = false
      const next = { ...prev }

      for (const [id, enabled] of Object.entries(prev)) {
        if (enabled === undefined) continue

        const card = cards.find(item => item.id === id)
        const serverEnabled = card ? !card.disabled && !card.blocked : null

        if (serverEnabled === enabled) {
          next[id] = undefined
          changed = true
        }
      }

      return changed ? next : prev
    })

    setLinkedOverrides(prev => {
      let changed = false
      const next = { ...prev }

      for (const [id, linked] of Object.entries(prev)) {
        if (linked === undefined) continue

        const card = cards.find(item => item.id === id)
        const serverLinked =
          Boolean(card?.defaultRemoteWalletId) &&
          card?.remoteWalletId === card?.defaultRemoteWalletId

        if (serverLinked === linked) {
          next[id] = undefined
          changed = true
        }
      }

      return changed ? next : prev
    })
  }, [cards])

  async function handleToggle(card: CardData, enabled: boolean) {
    setPending(prev => new Set(prev).add(card.id))
    setEnabledOverrides(prev => ({ ...prev, [card.id]: enabled }))

    try {
      await setCardEnabled(card.id, enabled)
      toast.success(
        enabled
          ? c.enabledToast(cardName(card))
          : c.disabledToast(cardName(card))
      )
    } catch (err) {
      setEnabledOverrides(prev => ({ ...prev, [card.id]: undefined }))
      toast.error(err instanceof Error ? err.message : c.updateFailed)
    } finally {
      setPending(prev => {
        const next = new Set(prev)
        next.delete(card.id)
        return next
      })
    }
  }

  async function handleLinkWallet(card: CardData) {
    if (!card.defaultRemoteWalletId) return

    setLinkPending(prev => new Set(prev).add(card.id))
    setLinkedOverrides(prev => ({ ...prev, [card.id]: true }))

    try {
      await linkCardToDefaultWallet(card.id)
      toast.success(c.linkedToast(cardName(card)))
    } catch (err) {
      setLinkedOverrides(prev => ({ ...prev, [card.id]: undefined }))
      toast.error(err instanceof Error ? err.message : c.linkFailed)
    } finally {
      setLinkPending(prev => {
        const next = new Set(prev)
        next.delete(card.id)
        return next
      })
    }
  }

  return (
    <div className="flex flex-1 flex-col pb-36">
      <SettingsHeader title={t.settings.myCards} onBack={() => router.back()} />

      <main className="flex flex-1 flex-col gap-7 px-4 pt-4">
        {loading && !cards ? (
          <CardsSkeleton />
        ) : error && !cards ? (
          <ErrorState onRetry={refetch} />
        ) : sortedCards.length === 0 ? (
          <EmptyState />
        ) : (
          <section
            className="stagger-in flex flex-col gap-4"
            aria-label={c.available}
          >
            {sortedCards.map(card => {
              const isPending = pending.has(card.id)
              const isLinkPending = linkPending.has(card.id)
              const enabled =
                enabledOverrides[card.id] ?? (!card.disabled && !card.blocked)
              const linkedToDefault =
                linkedOverrides[card.id] ??
                (Boolean(card.defaultRemoteWalletId) &&
                  card.remoteWalletId === card.defaultRemoteWalletId)
              const linkNeeded =
                Boolean(card.defaultRemoteWalletId) &&
                !card.blocked &&
                !linkedToDefault

              return (
                <CardRow
                  key={card.id}
                  card={card}
                  enabled={enabled}
                  pending={isPending}
                  linkNeeded={linkNeeded}
                  linkPending={isLinkPending}
                  onToggle={next => handleToggle(card, next)}
                  onLinkWallet={() => handleLinkWallet(card)}
                />
              )
            })}
          </section>
        )}
        {sortedCards.length > 0 && <CardBalanceSharingSection />}
      </main>

      <NavTabbar />
    </div>
  )
}

function CardRow({
  card,
  enabled,
  pending,
  linkNeeded,
  linkPending,
  onLinkWallet,
  onToggle
}: {
  card: CardData
  enabled: boolean
  pending: boolean
  linkNeeded: boolean
  linkPending: boolean
  onLinkWallet: () => void
  onToggle: (enabled: boolean) => void
}) {
  const c = useT().settings.cardsScreen
  const name = nameOf(card, c.fallbackName)
  const blocked = card.blocked
  const dimmed = blocked || !enabled
  const status: CardStatus = blocked
    ? 'Blocked'
    : enabled
      ? 'Active'
      : 'Disabled'

  // The artwork on top, its controls on the card's own surface below: nothing
  // has to stay legible over a photo.
  return (
    <article className="lw-card flex flex-col rounded-3xl p-2">
      <CardArtwork card={card} dimmed={dimmed} />

      <div className="flex items-center gap-3 px-3 pb-2 pt-4">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h2 className="truncate text-lg font-semibold tracking-tight text-foreground">
            {name}
          </h2>
          <p className="truncate text-[13px] text-muted-foreground">
            {card.design?.description || shortCardId(card.id)}
          </p>
        </div>
        <StatusBadge status={status} />
      </div>

      <div className="mx-3 flex min-h-14 items-center justify-between gap-3 border-t border-white/8">
        <span className="text-[15px] font-medium text-foreground">
          {c.tapPayments}
        </span>
        <Switch
          checked={enabled}
          disabled={pending || blocked}
          aria-label={enabled ? c.disable(name) : c.enable(name)}
          onCheckedChange={onToggle}
        />
      </div>

      {linkNeeded && (
        <div className="px-1 pb-1">
          <Button
            type="button"
            variant="secondary"
            disabled={linkPending}
            onClick={onLinkWallet}
            className="w-full"
          >
            {linkPending ? <RefreshCw className="animate-spin" /> : <Link2 />}
            {c.linkToWallet}
          </Button>
        </div>
      )}
    </article>
  )
}

const STATUS_BADGE = {
  Active: { variant: 'success', icon: Check },
  Disabled: { variant: 'secondary', icon: Pause },
  Blocked: { variant: 'destructive', icon: Ban }
} as const

function StatusBadge({ status }: { status: CardStatus }) {
  const c = useT().settings.cardsScreen
  // The three labels share one grid cell, so the pill keeps the width of the
  // longest and the swap is a cross-fade, never a resize.
  return (
    <Badge
      variant={STATUS_BADGE[status].variant}
      aria-label={c.statusLabel(c.status[status])}
      className="grid shrink-0 place-items-center transition-colors duration-200"
    >
      {(['Active', 'Disabled', 'Blocked'] as const).map(label => {
        const Icon = STATUS_BADGE[label].icon
        return (
          <span
            key={label}
            aria-hidden
            className={cn(
              'col-start-1 row-start-1 inline-flex items-center gap-1.5 transition-[transform,translate,scale,rotate,opacity] duration-200 ease-out',
              status === label
                ? 'translate-y-0 scale-100 opacity-100'
                : 'translate-y-1 scale-95 opacity-0'
            )}
          >
            <Icon className="size-3" />
            {c.status[label]}
          </span>
        )
      })}
    </Badge>
  )
}

function CardArtwork({ card, dimmed }: { card: CardData; dimmed: boolean }) {
  const image = card.design?.image

  return (
    // The physical card's own ratio and corners, whatever the community's
    // rounding.
    <div className="lw-card-art relative overflow-hidden bg-white/5">
      {/* Dimmed by opacity alone, so the change fades; the badge names it. */}
      <div
        className={cn(
          'absolute inset-0 transition-opacity duration-200',
          dimmed && 'opacity-50'
        )}
      >
        {image ? (
          <Image
            src={image}
            alt=""
            fill
            sizes="(max-width: 768px) calc(100vw - 3rem), 416px"
            className="object-cover"
            unoptimized
          />
        ) : (
          <div className="flex h-full items-center justify-center">
            <CreditCard className="size-8 text-subtle" />
          </div>
        )}
      </div>
      {/* The rim, over the artwork. */}
      <span
        aria-hidden
        className="pointer-events-none absolute inset-0 rounded-[inherit] inset-ring inset-ring-white/12"
      />
    </div>
  )
}

function CardsSkeleton() {
  const c = useT().settings.cardsScreen
  return (
    // The whole list breathes as one: a single loop, not one per bone.
    <section
      className="flex animate-pulse flex-col gap-4"
      aria-label={c.loading}
    >
      {Array.from({ length: 2 }).map((_, index) => (
        <div key={index} className="lw-card flex flex-col rounded-3xl p-2">
          {/* The explicit radius lets tailwind-merge drop the bone's own. */}
          <Skeleton className="lw-card-art w-full animate-none rounded-[5%/7.93%]" />
          <div className="flex items-center justify-between gap-3 px-3 pb-3 pt-4">
            <div className="flex flex-col gap-2">
              <Skeleton className="h-5 w-28 animate-none" />
              <Skeleton className="h-4 w-36 animate-none" />
            </div>
            <Skeleton className="h-6 w-20 animate-none rounded-pill" />
          </div>
        </div>
      ))}
    </section>
  )
}

function EmptyState() {
  const c = useT().settings.cardsScreen
  return (
    <SettingsEmpty
      icon={<CreditCard />}
      title={c.emptyTitle}
      body={c.emptyBody}
      className="animate-fade"
    >
      <Button asChild variant="secondary">
        <Link href="/admin/cards">
          <CreditCard />
          {c.manage}
        </Link>
      </Button>
    </SettingsEmpty>
  )
}

function ErrorState({ onRetry }: { onRetry: () => Promise<void> }) {
  const t = useT()
  const c = t.settings.cardsScreen
  return (
    <SettingsEmpty
      icon={<TriangleAlert />}
      tone="danger"
      title={c.errorTitle}
      body={c.tryAgain}
      className="animate-fade"
    >
      <div className="flex flex-col gap-2 sm:flex-row">
        <Button
          type="button"
          variant="secondary"
          onClick={() => void onRetry()}
        >
          <RefreshCw />
          {t.common.retry}
        </Button>
        <Button asChild variant="ghost">
          <Link href="/admin/cards">
            <CreditCard />
            {c.manage}
          </Link>
        </Button>
      </div>
    </SettingsEmpty>
  )
}

function nameOf(card: CardData, fallback: string) {
  return card.title?.trim() || card.design?.description?.trim() || fallback
}

function shortCardId(id: string) {
  return id.length <= 12 ? id : `${id.slice(0, 6)}...${id.slice(-4)}`
}
