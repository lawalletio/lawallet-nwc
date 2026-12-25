'use client'

import { useState } from 'react'
import Link from 'next/link'
import dynamic from 'next/dynamic'
import { useParams } from 'next/navigation'
import {
  ArrowLeft,
  ExternalLink,
  Eye,
  Star,
  TriangleAlert,
  Wallet,
  Zap
} from 'lucide-react'
import { AdminTopbar } from '@/components/admin/admin-topbar'
import { EndpointError } from '@/components/admin/endpoint-error'
import { isNotFound } from '@/lib/client/api-client'
import { Badge } from '@/components/ui/badge'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Spinner } from '@/components/ui/spinner'
import { cn } from '@/lib/utils'
import {
  useRemoteWallet,
  useLiveRemoteWalletBalance,
  useRemoteWalletConnectionString,
  type RemoteWalletData
} from '@/lib/client/hooks/use-remote-wallets'
import { useNwcTransactions } from '@/lib/client/hooks/use-nwc-transactions'
import { useAnimatedNumber } from '@/lib/client/hooks/use-animated-number'
import { DEFAULT_LNCURL_SERVER } from '@/lib/lncurl'
import { truncateNpub } from '@/lib/client/format'
import { RemoteWalletRowActions } from '@/components/admin/remote-wallet-row-actions'
import { WalletActions } from '@/components/admin/connection-map/wallet-detail-dialog'
import { LncurlCountdown } from '@/components/admin/remote-wallet/lncurl-countdown'
import { RemoteWalletForwardingPanel } from '@/components/wallet/remote-wallet-forwarding-panel'
import { RemoteWalletReceiveProtocols } from '@/components/wallet/remote-wallet-receive-protocols'
import { RemoteWalletNotificationsPanel } from '@/components/wallet/remote-wallet-notifications-panel'

// recharts is only needed once the wallet has loaded and its owner is
// looking at it, so it stays out of the page's first load. The placeholder
// is the chart's own height, so the card does not jump.
const WalletBalanceChart = dynamic(
  () =>
    import('@/components/admin/remote-wallet/balance-chart').then(
      m => m.WalletBalanceChart
    ),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-[220px] items-center justify-center">
        <Spinner />
      </div>
    )
  }
)

const STATUS_VARIANT: Record<
  RemoteWalletData['status'],
  'success' | 'secondary' | 'destructive' | 'outline'
> = {
  ACTIVE: 'success',
  DISABLED: 'secondary',
  REVOKED: 'outline',
  DEAD: 'destructive'
}

const STATUS_LABEL: Record<RemoteWalletData['status'], string> = {
  ACTIVE: 'Active',
  DISABLED: 'Disabled',
  REVOKED: 'Revoked',
  DEAD: 'Dead'
}

export default function RemoteWalletDetailPage() {
  const params = useParams<{ id: string }>()
  const id = params?.id ?? null

  const { data: wallet, loading, error, refetch } = useRemoteWallet(id)

  // An admin holding REMOTE_WALLETS_READ can open somebody else's wallet.
  // That view is strictly read-only, and the owner-only endpoints below are
  // never even called: balance and the NWC connection string stay private, and
  // holding the connection string would BE the ability to spend.
  // (Older responses omit the field → treat as owned.)
  const isOwner = wallet?.isOwner !== false

  // Only ACTIVE wallets have a live connection: skip the balance/transaction
  // round-trips (and the secret connection-string fetch) for the rest.
  const isActive = wallet?.status === 'ACTIVE'
  const canConnect = isActive && isOwner
  const balance = useLiveRemoteWalletBalance(canConnect ? id : null)
  const connection = useRemoteWalletConnectionString(canConnect ? id : null)
  const txs = useNwcTransactions(connection.data?.connectionString ?? null, 100)

  const balanceSats = balance.data?.balanceSats ?? null
  const animatedSats = useAnimatedNumber(balanceSats)
  const isLncurl = wallet?.provider === 'lncurl'
  // True while a WebLN-funded receive is in flight — drives the balance
  // "incoming" loading animation.
  const [receiving, setReceiving] = useState(false)

  return (
    <div className="flex flex-col">
      <AdminTopbar title={wallet?.name ?? 'Wallet'} subtitle="Remote wallet" />

      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 py-6 sm:px-6">
        <Link
          href="/admin/remote-wallets"
          className="-my-2 inline-flex min-h-11 w-fit items-center gap-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
        >
          <ArrowLeft className="size-4" />
          Remote wallets
        </Link>

        {loading && !wallet ? (
          <div className="flex items-center justify-center py-24">
            <Spinner size={24} className="text-muted-foreground" />
          </div>
        ) : error && !wallet && !isNotFound(error) ? (
          <EndpointError
            error={error}
            label="Couldn’t load this wallet"
            onRetry={() => void refetch()}
          />
        ) : !wallet || isNotFound(error) ? (
          <div
            role="alert"
            className="lw-tint lw-tint-danger flex animate-fade flex-col items-center gap-3 rounded-3xl px-6 py-12 text-center text-sm"
          >
            <span className="flex size-12 items-center justify-center rounded-full bg-danger/14 text-danger">
              <TriangleAlert className="size-5" aria-hidden />
            </span>
            Wallet not found.
          </div>
        ) : (
          <>
            {/* Header */}
            <div className="flex animate-fade items-start justify-between gap-4">
              <div className="flex min-w-0 flex-col gap-3">
                <h1 className="flex items-center gap-3 text-3xl font-extrabold tracking-tight">
                  <span className="flex size-11 shrink-0 items-center justify-center rounded-full bg-primary/12 text-tone-light">
                    <Wallet className="size-5" aria-hidden />
                  </span>
                  <span className="break-all">{wallet.name}</span>
                  {wallet.isDefault && (
                    <Star
                      className="size-4 shrink-0 fill-current text-tone-light"
                      aria-label="Primary"
                    />
                  )}
                </h1>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline">{wallet.type}</Badge>
                  <Badge variant={STATUS_VARIANT[wallet.status]}>
                    {STATUS_LABEL[wallet.status]}
                  </Badge>
                  {isLncurl && (
                    <a
                      href={wallet.lncurlServerUrl ?? DEFAULT_LNCURL_SERVER}
                      target="_blank"
                      rel="noreferrer"
                      title="Open the LNCurl server that created this wallet"
                      className="rounded-pill"
                    >
                      <Badge
                        variant="secondary"
                        className="transition-colors hover:bg-white/14"
                      >
                        <Zap className="size-3" />
                        LNCurl
                        <ExternalLink className="size-3" />
                      </Badge>
                    </a>
                  )}
                  {wallet.isDefault && (
                    <Badge variant="tone">
                      <Star className="size-3 fill-current" />
                      Primary
                    </Badge>
                  )}
                </div>
              </div>
              {isOwner && (
                <RemoteWalletRowActions wallet={wallet} onChanged={refetch} />
              )}
            </div>

            {!isOwner && (
              <div className="lw-inset flex items-start gap-3 rounded-xl px-4 py-3.5 text-sm text-muted-foreground">
                <Eye className="mt-0.5 size-4 shrink-0" aria-hidden />
                <span>
                  Viewing another user’s wallet (read-only). Its balance and
                  connection are private to the owner
                  {wallet.ownerPubkey ? (
                    <>
                      {' '}
                      <Link
                        href={`/admin/users/${wallet.ownerPubkey}`}
                        className="font-mono text-tone-light underline-offset-4 hover:underline"
                      >
                        {truncateNpub(wallet.ownerPubkey)}
                      </Link>
                    </>
                  ) : null}
                  .
                </span>
              </div>
            )}

            {!isActive && (
              <Alert variant="warning" role="status">
                <TriangleAlert className="size-4" aria-hidden />
                <AlertDescription>
                  This wallet is {wallet.status.toLowerCase()} — its live
                  balance and activity aren’t available.
                </AlertDescription>
              </Alert>
            )}

            <RemoteWalletReceiveProtocols
              active={isActive}
              capabilities={wallet.receiveCapabilities}
            />

            {/* Balance + chart — owner only; both need the wallet's secret */}
            {isOwner && (
              <div className="grid gap-6 lg:grid-cols-2">
                <div className="flex flex-col gap-4">
                  <BalanceHero
                    wallet={wallet}
                    animatedSats={animatedSats}
                    hasBalance={isActive && balance.data != null}
                    state={
                      !isActive
                        ? 'disabled'
                        : balance.error
                          ? 'error'
                          : balance.data != null
                            ? 'connected'
                            : 'searching'
                    }
                    onPaid={() => {
                      // Payment just landed — refresh balance + activity right
                      // away rather than waiting for the next poll.
                      balance.refetch()
                      txs.refetch()
                    }}
                    receiving={receiving}
                    onReceivingChange={setReceiving}
                  />
                  {isLncurl && isActive && (
                    <LncurlCountdown balanceSats={balanceSats} />
                  )}
                </div>

                <div className="lw-card flex flex-col gap-4 rounded-3xl p-6">
                  <h2 className="lw-label">Balance over time</h2>
                  <WalletBalanceChart
                    transactions={txs.data ?? []}
                    currentBalanceSats={balanceSats}
                  />
                </div>
              </div>
            )}

            <RemoteWalletForwardingPanel
              walletId={wallet.id}
              transactions={txs.data ?? []}
              transactionsLoading={txs.loading || connection.loading}
              transactionsError={txs.error}
              walletActive={isActive}
              readOnly={!isOwner}
            />

            {isOwner && <RemoteWalletNotificationsPanel walletId={wallet.id} />}
          </>
        )}
      </div>
    </div>
  )
}

// ── Balance hero (mirrors the connection-map dialog's hero) ─────────────────

function BalanceHero({
  wallet,
  animatedSats,
  hasBalance,
  state,
  onPaid,
  receiving,
  onReceivingChange
}: {
  wallet: RemoteWalletData
  animatedSats: number
  hasBalance: boolean
  state: 'connected' | 'searching' | 'error' | 'disabled'
  onPaid?: () => void
  receiving?: boolean
  onReceivingChange?: (receiving: boolean) => void
}) {
  const stateLabel = {
    connected: 'Connected',
    searching: 'Searching…',
    error: 'Unavailable',
    disabled: 'Disabled'
  }[state]

  return (
    <div className="lw-card flex flex-col gap-6 rounded-3xl p-6">
      <div className="flex items-center justify-between gap-3">
        <span className="lw-label">Balance</span>
        <span
          className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground"
          aria-label={`Balance ${state}`}
        >
          <span
            className={cn(
              'inline-block size-1.5 shrink-0 rounded-full',
              state === 'connected' && 'bg-success',
              state === 'searching' && 'bg-warning',
              state === 'error' && 'bg-danger',
              state === 'disabled' && 'bg-white/50'
            )}
          />
          {stateLabel}
        </span>
      </div>

      <div className="flex flex-col items-center gap-2 py-2 text-center">
        <div className="flex items-baseline justify-center gap-2">
          <span
            className={cn(
              'lw-balance text-5xl transition-colors sm:text-6xl',
              !hasBalance && 'text-subtle',
              receiving && 'text-success'
            )}
          >
            {hasBalance ? animatedSats.toLocaleString() : '—'}
          </span>
          <span className="text-lg text-muted-foreground">sats</span>
        </div>
        {receiving && (
          <div className="flex animate-fade items-center justify-center gap-1.5 text-xs font-medium text-success">
            <Spinner className="size-3" />
            Incoming payment…
          </div>
        )}
      </div>

      <div>
        <WalletActions
          walletId={wallet.id}
          walletName={wallet.name}
          disabled={wallet.status !== 'ACTIVE'}
          onPaid={onPaid}
          onReceivingChange={onReceivingChange}
        />
      </div>
    </div>
  )
}
