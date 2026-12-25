'use client'

import { CircleAlert, RefreshCw, TriangleAlert, Wallet } from 'lucide-react'
import { useParams, useRouter } from 'next/navigation'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { RemoteWalletForwardingPanel } from '@/components/wallet/remote-wallet-forwarding-panel'
import { RemoteWalletReceiveProtocols } from '@/components/wallet/remote-wallet-receive-protocols'
import { RemoteWalletNotificationsPanel } from '@/components/wallet/remote-wallet-notifications-panel'
import { NavTabbar } from '@/components/wallet/shared/nav-tabbar'
import {
  IconDisc,
  SettingsEmpty,
  SettingsHeader
} from '@/components/wallet/settings/settings-ui'
import { isNotFound } from '@/lib/client/api-client'
import { useT } from '@/lib/client/i18n'
import { useNwcTransactions } from '@/lib/client/hooks/use-nwc-transactions'
import {
  useRemoteWallet,
  useRemoteWalletConnectionString
} from '@/lib/client/hooks/use-remote-wallets'

export default function WalletRemoteWalletDetailPage() {
  const router = useRouter()
  const t = useT()
  const params = useParams<{ id: string }>()
  const wallet = useRemoteWallet(params?.id ?? null)
  const isActive = wallet.data?.status === 'ACTIVE'
  // An admin can reach this URL for somebody else's wallet. Same rule as the
  // admin page: read-only, and never ask for the owner's connection string.
  const isOwner = wallet.data?.isOwner !== false
  const connection = useRemoteWalletConnectionString(
    isActive && isOwner ? (wallet.data?.id ?? null) : null
  )
  const transactions = useNwcTransactions(
    connection.data?.connectionString ?? null,
    100
  )

  return (
    <div className="flex flex-1 flex-col pb-36">
      <SettingsHeader
        title={t.remoteWallets.detail.title}
        onBack={() => router.push('/wallet/settings/remote-wallets')}
      />
      <main className="flex flex-1 flex-col gap-5 px-4 pt-4">
        {wallet.loading && !wallet.data ? (
          <div className="flex flex-1 items-center justify-center">
            <Spinner />
          </div>
        ) : wallet.error && !wallet.data && !isNotFound(wallet.error) ? (
          <SettingsEmpty
            icon={<TriangleAlert />}
            tone="danger"
            title={t.remoteWallets.detail.loadFailed}
            body={t.remoteWallets.list.tryAgain}
            className="animate-fade"
          >
            <Button
              type="button"
              variant="secondary"
              onClick={() => void wallet.refetch()}
            >
              <RefreshCw />
              {t.common.retry}
            </Button>
          </SettingsEmpty>
        ) : !wallet.data || isNotFound(wallet.error) ? (
          <div className="lw-card flex items-center gap-3 rounded-2xl p-4 text-sm text-muted-foreground">
            <IconDisc tone="danger">
              <CircleAlert />
            </IconDisc>
            {t.remoteWallets.detail.notFound}
          </div>
        ) : (
          <>
            <div className="flex animate-fade items-center gap-3 px-1">
              <IconDisc className="size-11">
                <Wallet />
              </IconDisc>
              <div className="min-w-0 flex-1">
                <h2 className="truncate text-xl font-semibold tracking-tight">
                  {wallet.data.name}
                </h2>
                <div className="mt-1.5 flex gap-2">
                  <Badge variant="outline">{wallet.data.type}</Badge>
                  <Badge variant="secondary">{wallet.data.status}</Badge>
                </div>
              </div>
            </div>
            <RemoteWalletReceiveProtocols
              active={isActive}
              capabilities={wallet.data.receiveCapabilities}
            />
            <RemoteWalletForwardingPanel
              walletId={wallet.data.id}
              transactions={transactions.data ?? []}
              transactionsLoading={transactions.loading || connection.loading}
              transactionsError={transactions.error}
              walletActive={isActive}
              readOnly={!isOwner}
            />
            {isOwner && (
              <RemoteWalletNotificationsPanel walletId={wallet.data.id} />
            )}
          </>
        )}
      </main>
      <NavTabbar />
    </div>
  )
}
