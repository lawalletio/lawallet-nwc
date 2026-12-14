'use client'

import { useRouter } from 'next/navigation'
import { Monitor, CreditCard, AtSign, Zap } from 'lucide-react'
import { AdminTopbar } from '@/components/admin/admin-topbar'
import { StatCard } from '@/components/admin/stat-card'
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
  useTotalUsers,
  useVolume,
  useSystemStatus,
  useRecentOnboarding,
  useRecentTransactions
} from '@/lib/client/hooks/use-home-stats'
import { useAuth } from '@/components/admin/auth-context'
import { Permission } from '@/lib/auth/permissions'
import { RegisterAddressBanner } from '@/components/admin/register-address-banner'
import { ClaimAddressEmptyState } from '@/components/admin/claim-address-empty-state'
import { EndpointError } from '@/components/admin/endpoint-error'
import { IdentityCircles } from '@/components/admin/identity-circles'
import { LightningAddressHero } from '@/components/admin/lightning-address-hero'
import { NwcCard } from '@/components/admin/nwc-card'
import {
  AddressRoutingShortcuts,
  AddressRedirectCard
} from '@/components/admin/address-routing-shortcuts'
import { useApi } from '@/lib/client/hooks/use-api'

const sourceIcons = {
  App: Monitor,
  Card: CreditCard,
  Address: AtSign
} as const

export default function AdminDashboardPage() {
  const { isAuthorized, role, status } = useAuth()
  const router = useRouter()

  // Track loading + error too. If `/api/users/me` (our core identity call)
  // fails or is still in flight, we hide every downstream card/banner so we
  // don't render UI built on assumptions about data we never successfully
  // loaded (wrong "no lightning address" CTAs, stat-cards with `null`, etc.).
  const {
    data: me,
    error: meError,
    loading: meLoading,
    refetch: refetchMe
  } = useApi<{
    userId: string
    lightningAddress: string | null
    // The primary address's configured mode drives which card renders
    // below. Null when the user has no primary address yet.
    primaryAddressMode: 'IDLE' | 'ALIAS' | 'PROXY_ALIAS' | 'CUSTOM_NWC' | null
    primaryUsername: string | null
    primaryRedirect: string | null
  }>(status === 'authenticated' ? '/api/users/me' : null)
  const canViewStats = isAuthorized(Permission.ADDRESSES_READ)

  const { data: userCounts, loading: usersLoading } = useTotalUsers()
  const { data: volume, loading: volumeLoading } = useVolume()
  const { data: systemStatus, loading: systemLoading } = useSystemStatus()
  const { data: onboarding } = useRecentOnboarding()
  const { data: transactions } = useRecentTransactions()

  return (
    <div className="flex flex-col">
      {/* No title: the home page leads with the brand logo + identity block,
          so a redundant "Home" heading is omitted (chromeless topbar). */}
      <AdminTopbar />

      <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-4 sm:px-6 sm:py-6 lg:p-8">
        {/* Hard gate: render nothing downstream until `/api/users/me`
            resolves successfully. Prevents flashing wrong empty states and
            stat cards full of `null` when the API / DB is unreachable. The
            error and loading branches live in their own short-circuit so
            the happy-path markup below can keep assuming `me` is available. */}
        {meError ? (
          <EndpointError
            error={meError}
            label="Couldn't load your account"
            onRetry={refetchMe}
          />
        ) : meLoading || !me ? (
          <div className="flex items-center justify-center py-24">
            <Spinner size={24} />
          </div>
        ) : (
          <>
            <RegisterAddressBanner
              lightningAddress={me?.lightningAddress ?? null}
            />

            {me?.lightningAddress && (
              <section className="lw-tint flex animate-fade flex-col items-center gap-5 rounded-3xl px-4 py-8 sm:py-10">
                <IdentityCircles />
                <LightningAddressHero
                  address={me.lightningAddress}
                  configureHref={`/admin/addresses/${encodeURIComponent(
                    me.lightningAddress.split('@')[0]
                  )}`}
                />
              </section>
            )}

            {/* IDLE / ALIAS primary addresses don't use NWC — swap the
            balance-and-wallet card for a purpose-built forwarding card.
            NwcCard stays for CUSTOM_NWC (and legacy users
            with no primary address mode recorded), preserving the
            "set up your NWC wallet" flow it ships. */}
            {me?.primaryAddressMode === 'IDLE' ||
            me?.primaryAddressMode === 'ALIAS' ||
            me?.primaryAddressMode === 'PROXY_ALIAS' ? (
              me.primaryUsername ? (
                // Already forwarding (ALIAS + a target) → show where it points
                // instead of the Connect-wallet / Redirect choice cards.
                (me.primaryAddressMode === 'ALIAS' ||
                  me.primaryAddressMode === 'PROXY_ALIAS') &&
                me.primaryRedirect ? (
                  <AddressRedirectCard
                    username={me.primaryUsername}
                    redirect={me.primaryRedirect}
                  />
                ) : (
                  <AddressRoutingShortcuts username={me.primaryUsername} />
                )
              ) : null
            ) : (
              <NwcCard username={me.primaryUsername} />
            )}

            {!canViewStats ? (
              // Only promote the "register your address" empty state when we
              // actually got a response back and it said the user has none.
              // An endpoint error (DB down, network, 5xx) is handled by the
              // EndpointError banner above; showing this below it would
              // contradict the true problem.
              !meError && !me?.lightningAddress ? (
                <ClaimAddressEmptyState
                  onClaim={() => router.push('/admin/addresses/register')}
                />
              ) : null
            ) : (
              <>
                <div className="grid grid-cols-2 gap-3 sm:gap-6 lg:grid-cols-3">
                  <StatCard
                    title="Total users"
                    value={userCounts?.total}
                    description="The number of registered users."
                    loading={usersLoading}
                    href="/admin/users"
                  />
                  <StatCard
                    title="Volume"
                    value={volume?.total?.toLocaleString()}
                    unit="sats"
                    badge={{ label: 'Estimated' }}
                    description="Economic activity, not confirmed."
                    loading={volumeLoading}
                  />
                  <StatCard
                    title="System"
                    value={systemStatus?.status}
                    badge={{ label: 'Stable', variant: 'success' }}
                    description={systemStatus?.lastIncident}
                    loading={systemLoading}
                    className="max-lg:col-span-2"
                  />
                </div>

                <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
                  <section className="lw-card flex min-w-0 flex-col rounded-3xl">
                    <header className="flex flex-col gap-1.5 p-4 pb-3 sm:p-6 sm:pb-4">
                      <h2 className="text-lg font-bold tracking-tight">
                        Recent onboarding
                      </h2>
                      <p className="text-sm text-muted-foreground">
                        Latest user registrations and card pairings.
                      </p>
                    </header>
                    <div className="mx-2 mb-2 min-w-0 overflow-hidden rounded-2xl sm:mx-3 sm:mb-3">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>Identity</TableHead>
                            <TableHead>Method</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {onboarding.length === 0 ? (
                            <TableRow>
                              <TableCell
                                colSpan={2}
                                className="py-10 text-center text-muted-foreground"
                              >
                                Nothing here yet
                              </TableCell>
                            </TableRow>
                          ) : (
                            onboarding.map((item, i) => (
                              <TableRow key={i}>
                                <TableCell className="text-sm">
                                  {item.identity}
                                </TableCell>
                                <TableCell>
                                  <Badge variant="secondary">
                                    {item.method}
                                  </Badge>
                                </TableCell>
                              </TableRow>
                            ))
                          )}
                        </TableBody>
                      </Table>
                    </div>
                  </section>

                  <section className="lw-card flex min-w-0 flex-col rounded-3xl">
                    <header className="flex flex-col gap-1.5 p-4 pb-3 sm:p-6 sm:pb-4">
                      <h2 className="text-lg font-bold tracking-tight">
                        Recent transactions
                      </h2>
                      <p className="text-sm text-muted-foreground">
                        Latest economic activity across the platform.
                      </p>
                    </header>
                    <div className="mx-2 mb-2 min-w-0 overflow-hidden rounded-2xl sm:mx-3 sm:mb-3">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>Source</TableHead>
                            <TableHead>Identity</TableHead>
                            <TableHead>Method</TableHead>
                            <TableHead className="text-right">Amount</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {transactions.length === 0 ? (
                            <TableRow>
                              <TableCell
                                colSpan={4}
                                className="py-10 text-center text-muted-foreground"
                              >
                                Nothing here yet
                              </TableCell>
                            </TableRow>
                          ) : (
                            transactions.map((tx, i) => {
                              const SourceIcon = sourceIcons[tx.source]
                              return (
                                <TableRow key={i}>
                                  <TableCell>
                                    <div className="flex items-center gap-2">
                                      <SourceIcon className="size-4 text-muted-foreground" />
                                      <span className="text-sm">
                                        {tx.source}
                                      </span>
                                    </div>
                                  </TableCell>
                                  <TableCell className="text-sm">
                                    {tx.identity}
                                  </TableCell>
                                  <TableCell>
                                    <Badge variant="secondary">
                                      {tx.method}
                                    </Badge>
                                  </TableCell>
                                  <TableCell className="text-right text-sm font-medium tabular-nums">
                                    {tx.amount.toLocaleString()} sats
                                  </TableCell>
                                </TableRow>
                              )
                            })
                          )}
                        </TableBody>
                      </Table>
                    </div>
                  </section>
                </div>
              </>
            )}
          </>
        )}
      </div>
    </div>
  )
}
