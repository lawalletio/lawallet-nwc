'use client'

import { useMemo, useState } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import {
  ChevronRight,
  RefreshCw,
  Star,
  TriangleAlert,
  Wallet
} from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { CreateRemoteWalletDialog } from '@/components/admin/create-remote-wallet-dialog'
import { CreateProxyWalletDialog } from '@/components/wallet/create-proxy-wallet-dialog'
import { NavTabbar } from '@/components/wallet/shared/nav-tabbar'
import {
  SettingsEmpty,
  SettingsHeader
} from '@/components/wallet/settings/settings-ui'
import {
  useRemoteWalletMutations,
  useRemoteWallets,
  type RemoteWalletData
} from '@/lib/client/hooks/use-remote-wallets'
import { useLocale, useT } from '@/lib/client/i18n'
import { cn } from '@/lib/utils'

type PendingAction = 'primary' | 'status'

export function RemoteWalletsScreen() {
  const router = useRouter()
  const { data: wallets, loading, error, refetch } = useRemoteWallets()
  const { setPrimary, setStatus } = useRemoteWalletMutations()
  const t = useT()
  const l = t.remoteWallets.list
  const [pending, setPending] = useState<{
    id: string
    action: PendingAction
  } | null>(null)

  const sortedWallets = useMemo(
    () =>
      [...(wallets ?? [])].sort((a, b) => {
        if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1
        if (a.status !== b.status) return a.status === 'ACTIVE' ? -1 : 1
        return a.name.localeCompare(b.name)
      }),
    [wallets]
  )

  async function runAction(
    wallet: RemoteWalletData,
    action: PendingAction,
    work: () => Promise<unknown>,
    success: string
  ) {
    setPending({ id: wallet.id, action })
    try {
      await work()
      toast.success(success)
      await refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : l.updateFailed)
    } finally {
      setPending(null)
    }
  }

  function handleSetPrimary(wallet: RemoteWalletData) {
    void runAction(
      wallet,
      'primary',
      () => setPrimary(wallet.id),
      l.nowPrimary(wallet.name)
    )
  }

  function handleToggleStatus(wallet: RemoteWalletData, checked: boolean) {
    void runAction(
      wallet,
      'status',
      () => setStatus(wallet.id, checked ? 'ACTIVE' : 'DISABLED'),
      checked ? l.enabledToast(wallet.name) : l.disabledToast(wallet.name)
    )
  }

  return (
    <div className="flex flex-1 flex-col pb-36">
      <SettingsHeader
        title={t.settings.remoteWallets}
        onBack={() => router.back()}
      />

      <main className="flex flex-1 flex-col gap-4 px-4 pt-4">
        {loading && !wallets ? (
          <WalletSkeleton />
        ) : error && !wallets ? (
          <ErrorState onRetry={refetch} />
        ) : sortedWallets.length === 0 ? (
          <EmptyState onCreated={refetch} />
        ) : (
          <>
            {/* Side by side when both fit at their natural width; stacked on a
                narrow phone or with longer labels. */}
            <div className="flex flex-wrap gap-2 *:flex-auto">
              <CreateProxyWalletDialog
                wallets={sortedWallets}
                onChanged={refetch}
              />
              <CreateRemoteWalletDialog onCreated={refetch} />
            </div>
            <section
              className="stagger-in flex flex-col gap-3"
              aria-label={t.settings.remoteWallets}
            >
              {sortedWallets.map(wallet => (
                <WalletRow
                  key={wallet.id}
                  wallet={wallet}
                  pending={pending}
                  onSetPrimary={() => handleSetPrimary(wallet)}
                  onToggleStatus={checked =>
                    handleToggleStatus(wallet, checked)
                  }
                />
              ))}
            </section>
          </>
        )}
      </main>

      <NavTabbar />
    </div>
  )
}

/**
 * One wallet, after the kit's wallet deck: a 24px card with a 44px tile. The
 * primary wallet is lit in the page tone; the others sit on a plain card.
 */
function WalletRow({
  wallet,
  pending,
  onSetPrimary,
  onToggleStatus
}: {
  wallet: RemoteWalletData
  pending: { id: string; action: PendingAction } | null
  onSetPrimary: () => void
  onToggleStatus: (checked: boolean) => void
}) {
  const l = useT().remoteWallets.list
  const locale = useLocale()
  const updated = l.updated(
    wallet.type,
    new Date(wallet.updatedAt).toLocaleDateString(locale, {
      day: 'numeric',
      month: 'short'
    })
  )
  const rowPending = pending?.id === wallet.id
  const active = wallet.status === 'ACTIVE'
  const primary = wallet.isDefault
  const canSetPrimary = !wallet.isDefault && active
  const showMeta = primary || Boolean(wallet.provider) || canSetPrimary

  return (
    <article
      className={cn(
        'flex flex-col gap-3 rounded-2xl p-4',
        primary ? 'lw-tint' : 'lw-card'
      )}
    >
      <div className="flex items-center gap-3">
        <span
          aria-hidden
          className={cn(
            'flex size-11 shrink-0 items-center justify-center rounded-lg transition-opacity duration-200',
            primary
              ? 'bg-primary/25 text-tone-light'
              : 'bg-white/8 text-foreground',
            !active && 'opacity-50'
          )}
        >
          <Wallet className="size-5" />
        </span>
        <Link
          href={`/wallet/settings/remote-wallets/${wallet.id}`}
          className="group flex min-w-0 flex-1 items-center justify-between gap-2 rounded-md py-1"
        >
          <div className="flex min-w-0 flex-col gap-0.5">
            <h2
              className={cn(
                'truncate text-base font-semibold transition-colors',
                active ? 'text-foreground' : 'text-muted-foreground'
              )}
            >
              {wallet.name}
            </h2>
            <p className="truncate text-[13px] text-muted-foreground">
              {updated}
            </p>
          </div>
          <ChevronRight className="size-4 shrink-0 text-subtle transition-transform group-hover:translate-x-0.5" />
        </Link>
        <Switch
          checked={active}
          disabled={rowPending}
          aria-label={active ? l.disable(wallet.name) : l.enable(wallet.name)}
          onCheckedChange={onToggleStatus}
        />
      </div>

      {showMeta && (
        <div className="flex flex-wrap items-center gap-2 pl-14">
          {primary && (
            <Badge variant="tone">
              <Star className="size-3" />
              {l.primary}
            </Badge>
          )}
          {wallet.provider && <Badge variant="secondary">LNCurl</Badge>}
          {canSetPrimary && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={rowPending}
              onClick={onSetPrimary}
              // The pill is 34px; the pseudo-element makes the target 46.
              className="relative ml-auto after:absolute after:inset-x-0 after:-inset-y-1.5"
            >
              {pending?.id === wallet.id && pending.action === 'primary' ? (
                <Spinner size={16} />
              ) : (
                <Star />
              )}
              {l.setPrimary}
            </Button>
          )}
        </div>
      )}
    </article>
  )
}

function WalletSkeleton() {
  const l = useT().remoteWallets.list
  return (
    // The whole list breathes as one: a single loop, not one per bone.
    <section
      className="flex animate-pulse flex-col gap-3"
      aria-label={l.loading}
    >
      {Array.from({ length: 3 }).map((_, index) => (
        <div
          key={index}
          className="lw-card flex items-center gap-3 rounded-2xl p-4"
        >
          <Skeleton className="size-11 animate-none rounded-lg" />
          <div className="flex flex-1 flex-col gap-2">
            <Skeleton className="h-5 w-32 animate-none" />
            <Skeleton className="h-4 w-44 animate-none" />
          </div>
          <Skeleton className="h-6 w-11 animate-none rounded-pill" />
        </div>
      ))}
    </section>
  )
}

function EmptyState({ onCreated }: { onCreated: () => Promise<void> }) {
  const l = useT().remoteWallets.list
  return (
    <SettingsEmpty
      icon={<Wallet />}
      title={l.emptyTitle}
      body={l.emptyBody}
      className="animate-fade"
    >
      <CreateRemoteWalletDialog onCreated={onCreated} />
    </SettingsEmpty>
  )
}

function ErrorState({ onRetry }: { onRetry: () => Promise<void> }) {
  const t = useT()
  return (
    <SettingsEmpty
      icon={<TriangleAlert />}
      tone="danger"
      title={t.remoteWallets.list.errorTitle}
      body={t.remoteWallets.list.tryAgain}
      className="animate-fade"
    >
      <Button type="button" variant="secondary" onClick={() => void onRetry()}>
        <RefreshCw />
        {t.common.retry}
      </Button>
    </SettingsEmpty>
  )
}
