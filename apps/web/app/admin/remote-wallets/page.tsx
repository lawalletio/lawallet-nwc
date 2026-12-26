'use client'

import React from 'react'
import Link from 'next/link'
import { Plus, Star, Wallet } from 'lucide-react'
import { toast } from 'sonner'
import { AdminTopbar } from '@/components/admin/admin-topbar'
import { EndpointError } from '@/components/admin/endpoint-error'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger
} from '@/components/ui/tooltip'
import { TableSkeleton } from '@/components/admin/skeletons/table-skeleton'
import { CreateRemoteWalletDialog } from '@/components/admin/create-remote-wallet-dialog'
import { RemoteWalletRowActions } from '@/components/admin/remote-wallet-row-actions'
import { ArchivedWalletsSection } from '@/components/admin/archived-wallets-section'
import {
  CursorPagination,
  useLocalPagination
} from '@/components/wallet/shared/cursor-pagination'
import {
  useRemoteWallets,
  useRemoteWalletBalance,
  useRemoteWalletMutations,
  unreachableLabel,
  type RemoteWalletData
} from '@/lib/client/hooks/use-remote-wallets'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { EmptyStateHero } from '@/components/admin/empty-state'

/**
 * `/admin/remote-wallets` — the signed-in user's external wallets.
 *
 * Like `/admin/addresses`, this lives under `/admin` but the data is
 * per-user (the API scopes everything by the authenticated pubkey), so
 * plain USERs without an admin role still see — and only see — their own
 * wallets here. Cross-user views for admins are a follow-up.
 *
 * First slice covers read-only list + an "Add wallet" CTA. Per-row actions
 * (rename / set default / disable / revoke) and the add dialog land in
 * follow-up commits on this branch.
 */
export default function RemoteWalletsPage() {
  const { data: wallets, loading, error, refetch } = useRemoteWallets()
  // The live list hides DEAD wallets; fetch the archived "graveyard" separately.
  const { data: archived, refetch: refetchArchived } = useRemoteWallets({
    status: 'DEAD'
  })

  const refetchAll = () => {
    refetch()
    refetchArchived()
  }

  return (
    <div className="flex flex-col">
      <AdminTopbar title="Remote wallets" />

      <div className="flex flex-col gap-10 px-4 py-6 sm:px-6">
        <div className="flex flex-col gap-6">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
            <div className="flex flex-col gap-2">
              <span className="lw-label lw-label-slashes">Connections</span>
              <h2 className="text-3xl font-extrabold tracking-tight">
                Your wallets
              </h2>
              <p className="max-w-xl text-sm text-muted-foreground">
                External wallets your Lightning addresses and Cards can route
                payments through.
              </p>
            </div>
            <div className="shrink-0">
              <CreateRemoteWalletDialog onCreated={refetchAll} />
            </div>
          </div>

          {/* Above whatever rows are still on screen, never instead of them. */}
          <EndpointError
            error={error}
            label={
              wallets?.length
                ? 'Couldn’t load your wallets. These are the last ones that loaded.'
                : 'Couldn’t load your wallets'
            }
            onRetry={refetch}
          />
          {loading && !wallets ? (
            <TableSkeleton rows={3} columns={6} />
          ) : error && !wallets?.length ? null : !wallets ||
            wallets.length === 0 ? (
            <EmptyState onCreated={refetchAll} />
          ) : (
            <WalletsTable wallets={wallets} onChanged={refetchAll} />
          )}
        </div>

        <ArchivedWalletsSection
          wallets={archived ?? []}
          onChanged={refetchAll}
        />
      </div>
    </div>
  )
}

function EmptyState({ onCreated }: { onCreated: () => void }) {
  const { data: settings } = useSettings()
  const lncurlEnabled = settings?.lncurl_enabled === 'true'
  const { createLncurlWallet, loading } = useRemoteWalletMutations()

  async function handleCreate() {
    try {
      await createLncurlWallet()
      toast.success('LNCurl wallet created — your address and cards are ready')
      onCreated()
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Could not create LNCurl wallet'
      )
    }
  }

  return (
    <EmptyStateHero
      icon={<Wallet className="size-6" aria-hidden />}
      title="No wallets yet."
      body={
        lncurlEnabled
          ? 'Spin up a free disposable LNCurl wallet to start receiving — it becomes your primary wallet and binds to your Lightning address and cards automatically. Or add your own NWC wallet above.'
          : 'Add an NWC wallet to start routing payments through your Lightning addresses and Cards.'
      }
    >
      {lncurlEnabled && (
        <Button variant="secondary" onClick={handleCreate} disabled={loading}>
          {loading ? <Spinner className="size-4" /> : <Plus />}
          Create LNCurl wallet
        </Button>
      )}
    </EmptyStateHero>
  )
}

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

const WALLETS_PAGE_SIZE = 10

function WalletsTable({
  wallets,
  onChanged
}: {
  wallets: RemoteWalletData[]
  onChanged: () => void
}) {
  const pagination = useLocalPagination(wallets, WALLETS_PAGE_SIZE)
  return (
    <div className="lw-card overflow-hidden rounded-2xl">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Name</TableHead>
            <TableHead className="hidden sm:table-cell">Type</TableHead>
            <TableHead>Status</TableHead>
            <TableHead className="text-right">Balance</TableHead>
            <TableHead className="hidden md:table-cell">Created</TableHead>
            {/* `w-0` keeps the actions cell snug against the right edge —
                the icon button is fixed width, so no need to claim more. */}
            <TableHead className="w-0 text-right">
              <span className="sr-only">Actions</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {pagination.items.map(w => (
            <TableRow
              key={w.id}
              id={`wallet-${w.id}`}
              className="scroll-mt-24 target:bg-primary/12"
            >
              <TableCell className="font-medium">
                <span className="flex items-center gap-1.5">
                  <Link
                    href={`/admin/remote-wallets/${w.id}`}
                    className="-my-3 inline-block max-w-[9.5rem] truncate py-3 align-middle underline-offset-4 transition-colors hover:text-tone-light hover:underline sm:max-w-none"
                  >
                    {w.name}
                  </Link>
                  {w.isDefault && (
                    <TooltipProvider>
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Star
                            className="size-3.5 shrink-0 fill-current text-tone-light"
                            aria-label="Primary wallet"
                          />
                        </TooltipTrigger>
                        <TooltipContent>Primary wallet</TooltipContent>
                      </Tooltip>
                    </TooltipProvider>
                  )}
                </span>
              </TableCell>
              <TableCell className="hidden sm:table-cell">
                <Badge variant="outline">{w.type}</Badge>
              </TableCell>
              <TableCell>
                <Badge variant={STATUS_VARIANT[w.status]}>
                  {STATUS_LABEL[w.status]}
                </Badge>
              </TableCell>
              <TableCell className="whitespace-nowrap text-right">
                <WalletBalanceCell wallet={w} />
              </TableCell>
              <TableCell className="hidden whitespace-nowrap text-muted-foreground md:table-cell">
                {formatDate(w.createdAt)}
              </TableCell>
              <TableCell className="text-right">
                <RemoteWalletRowActions wallet={w} onChanged={onChanged} />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <CursorPagination
        label="wallets"
        page={pagination.page}
        hasNext={pagination.hasNext}
        loading={false}
        onPrevious={pagination.previous}
        onNext={pagination.next}
      />
    </div>
  )
}

/**
 * Live NWC balance for one row. Fetched per-row (not in the list query) so
 * the table renders instantly and balances stream in independently. REVOKED
 * wallets have no live balance, so we skip the fetch and show a dash.
 */
function WalletBalanceCell({ wallet }: { wallet: RemoteWalletData }) {
  const skip = wallet.status === 'REVOKED'
  const { data, loading, error } = useRemoteWalletBalance(
    skip ? null : wallet.id
  )

  if (skip) return <span className="text-subtle">—</span>
  if (loading)
    return <Spinner className="ml-auto size-3.5 text-muted-foreground" />
  if (error || !data) {
    return <span className="text-xs text-subtle">Unavailable</span>
  }
  const unreachable = unreachableLabel(data)
  if (unreachable) {
    return <span className="text-xs text-subtle">{unreachable}</span>
  }
  return (
    <span className="font-semibold">
      {data.balanceSats.toLocaleString()}{' '}
      <span className="font-normal text-muted-foreground">sats</span>
    </span>
  )
}

function formatDate(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric'
  })
}
