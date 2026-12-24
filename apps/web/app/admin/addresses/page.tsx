'use client'

import React, { useState } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import {
  ArrowDownLeft,
  ArrowUpRight,
  AtSign,
  Copy,
  Forward,
  MoreHorizontal,
  Plus,
  ScanSearch,
  Search,
  Star
} from 'lucide-react'
import { toast } from 'sonner'
import { AdminTopbar } from '@/components/admin/admin-topbar'
import { EndpointError } from '@/components/admin/endpoint-error'
import { ProtocolChips } from '@/components/wallet/shared/protocol-chips'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import {
  CursorPagination,
  useCursorPagination
} from '@/components/wallet/shared/cursor-pagination'
import { useDebouncedValue } from '@/lib/client/hooks/use-debounced-value'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Spinner } from '@/components/ui/spinner'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger
} from '@/components/ui/tooltip'
import { useSettings } from '@/lib/client/hooks/use-settings'
import {
  useMyAddresses,
  useAddressMutations,
  type WalletAddress
} from '@/lib/client/hooks/use-wallet-addresses'
import {
  useAddressesPage,
  type AddressData
} from '@/lib/client/hooks/use-addresses'
import { NewAddressDialog } from '@/components/wallet/new-address-dialog'
import { VerifyProtocolsDialog } from '@/components/admin/verify-protocols-dialog'
import { Switch } from '@/components/ui/switch'
import { Label } from '@/components/ui/label'
import { useAuth } from '@/components/admin/auth-context'
import { Role } from '@/lib/auth/permissions'
import { truncateNpub } from '@/lib/client/format'
import { cn } from '@/lib/utils'

const PAGE_SIZE = 10

const NWC_LABEL: Record<WalletAddress['nwcMode'], string> = {
  NONE: 'None',
  RECEIVE: 'Receive only',
  SEND_RECEIVE: 'Send and receive'
}

/**
 * The wallet's direction as arrows. The label stays as the accessible name and
 * tooltip, so nothing is lost for screen readers or for anyone who does not
 * read the icons the same way.
 */
function NwcCapabilityIcons({ mode }: { mode: WalletAddress['nwcMode'] }) {
  if (mode === 'NONE') return null
  return (
    <span
      className="inline-flex items-center gap-0.5 text-muted-foreground"
      title={NWC_LABEL[mode]}
      aria-label={NWC_LABEL[mode]}
    >
      <ArrowDownLeft className="size-3.5 text-success" aria-hidden />
      {mode === 'SEND_RECEIVE' && (
        <ArrowUpRight className="size-3.5" aria-hidden />
      )}
    </span>
  )
}

/**
 * Human label for the configured `LightningAddress.mode` — what the user
 * actually picked on the edit page. Distinct from NWC_LABEL above, which
 * describes the *derived* effective capability.
 */
const MODE_LABEL: Record<WalletAddress['mode'], string> = {
  IDLE: 'Idle',
  ALIAS: 'Alias',
  PROXY_ALIAS: 'Deferred proxy',
  CUSTOM_NWC: 'NWC'
}

/**
 * /admin/addresses — the signed-in user's own lightning addresses.
 *
 * Even though this route lives under /admin, the data is per-user (driven by
 * the authenticated pubkey via /api/wallet/addresses). Plain USERs without
 * the ADDRESSES_READ permission still see this page; the admin sidebar
 * routes everyone here. This used to live at /wallet/addresses — moved on
 * 2026-04-16 so address management is a single page regardless of role.
 */
export default function AdminAddressesPage() {
  const router = useRouter()
  const { data: settings, loading: settingsLoading } = useSettings()
  const { role } = useAuth()
  const isAdmin = role === Role.ADMIN
  const [showAllUsers, setShowAllUsers] = useState(false)
  const adminView = isAdmin && showAllUsers

  const mine = useMyAddresses()
  // All users: the server searches and pages; wait for a pause in typing
  // before asking it. The first page is prefetched for admins so the "all
  // users" toggle switches instantly; non-admins (who'd get a 403) never
  // request it.
  const [search, setSearch] = useState('')
  const query = useDebouncedValue(search, 250)
  const pagination = useCursorPagination()
  const all = useAddressesPage(
    { limit: PAGE_SIZE, cursor: pagination.cursor, q: query },
    isAdmin
  )
  const data = adminView ? all.data?.items : mine.data
  const { loading, error, refetch } = adminView ? all : mine

  function handleSearch(value: string) {
    setSearch(value)
    // A cursor belongs to the search it was issued for.
    pagination.reset()
  }

  const { setAsPrimary, settingPrimary } = useAddressMutations()
  const [createOpen, setCreateOpen] = useState(false)
  const [verifyOpen, setVerifyOpen] = useState(false)

  const domain = settings?.domain || 'your-domain'
  const userRegistrationEnabled =
    (settings?.registration_user_enabled ?? 'true') === 'true'
  const creationRestricted =
    !settingsLoading && !isAdmin && !userRegistrationEnabled
  const createDisabled = settingsLoading || creationRestricted
  const createDisabledMessage = creationRestricted
    ? 'Only admins can create Lightning Addresses on this instance.'
    : settingsLoading
      ? 'Checking registration policy...'
      : null

  function openCreateDialog() {
    if (createDisabled) return
    setCreateOpen(true)
  }

  // Optimistic override for Set-as-primary. When the user clicks "Set as
  // primary" we flip the star visually before the POST returns — on success
  // the refetched data agrees and we drop the override; on failure we drop
  // it and the star snaps back to the server's reality (plus a toast).
  // Null when no optimistic flip is in flight.
  const [optimisticPrimary, setOptimisticPrimary] = useState<string | null>(
    null
  )

  async function handleSetPrimary(username: string) {
    setOptimisticPrimary(username)
    try {
      await setAsPrimary(username)
      // Await the refetch so the real data has landed *before* we clear the
      // override — otherwise there's a one-frame window where both the
      // override is gone and the fetched list still shows the old primary.
      await refetch()
      toast.success(`${username}@${domain} is now primary`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to set primary')
    } finally {
      setOptimisticPrimary(null)
    }
  }

  // Apply the optimistic override on top of the server data. When active,
  // exactly one row is primary (the one the user just clicked) and every
  // other row is non-primary, even if the server hasn't confirmed yet.
  // In admin-view (all users) the override is inert — we never flip primary
  // there — so the cast to the shared read-only shape is safe.
  const displayedAddresses: Array<WalletAddress | AddressData> | undefined =
    data?.map(a =>
      !adminView && optimisticPrimary !== null
        ? { ...a, isPrimary: a.username === optimisticPrimary }
        : a
    )

  /**
   * Copy the full lightning address (username@domain) to the clipboard.
   * Falls back to a textarea + execCommand in insecure contexts (http:// in
   * local dev). Toast confirms success either way.
   */
  async function handleCopyAddress(username: string) {
    const full = `${username}@${domain}`
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(full)
      } else {
        const ta = document.createElement('textarea')
        ta.value = full
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        document.execCommand('copy')
        ta.remove()
      }
      toast.success(`Copied ${full}`)
    } catch {
      toast.error('Could not copy to clipboard')
    }
  }

  return (
    <div className="flex flex-col">
      <AdminTopbar
        title="Addresses"
        subtitle={
          adminView
            ? 'Viewing all users’ Lightning addresses.'
            : 'Manage your Lightning addresses.'
        }
        actions={
          <div className="flex items-center gap-3">
            {isAdmin && (
              // Phones: the icon alone, so the primary action stays on screen.
              <Button
                variant="outline"
                onClick={() => setVerifyOpen(true)}
                className="max-md:size-[46px] max-md:px-0"
              >
                <ScanSearch data-icon="inline-start" />
                <span className="max-md:sr-only">Verify protocols</span>
              </Button>
            )}
            {isAdmin && (
              <div className="flex items-center gap-2">
                <Switch
                  id="admin-all-users"
                  checked={showAllUsers}
                  onCheckedChange={setShowAllUsers}
                />
                <Label
                  htmlFor="admin-all-users"
                  className="text-sm text-muted-foreground"
                >
                  All users
                </Label>
              </div>
            )}
            {!adminView &&
              (createDisabledMessage ? (
                <TooltipProvider delayDuration={150}>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span className="inline-flex" tabIndex={0}>
                        <Button disabled title={createDisabledMessage}>
                          <Plus className="size-4" />
                          New address
                        </Button>
                      </span>
                    </TooltipTrigger>
                    <TooltipContent>{createDisabledMessage}</TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              ) : (
                <Button onClick={openCreateDialog}>
                  <Plus className="size-4" />
                  New address
                </Button>
              ))}
          </div>
        }
      />

      {/* TooltipProvider scoped to the page body so any tooltip trigger
          inside the table (e.g. the Primary-address star) mounts without
          callers needing to remember the provider. `delayDuration={150}`
          feels responsive on hover while still avoiding accidental fires
          on quick mouse passes. */}
      <TooltipProvider delayDuration={150}>
        <div className="flex flex-col gap-4 px-4 py-6 sm:px-6">
          {adminView && (
            <div className="relative w-full sm:max-w-sm">
              <Search
                className="pointer-events-none absolute left-4 top-1/2 size-4 -translate-y-1/2 text-subtle"
                aria-hidden
              />
              <Input
                placeholder="Search by address or pubkey..."
                aria-label="Search addresses"
                maxLength={200}
                value={search}
                onChange={e => handleSearch(e.target.value)}
                className="pl-11"
              />
            </div>
          )}
          <div className="lw-card animate-fade overflow-hidden rounded-3xl">
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className="whitespace-nowrap">Address</TableHead>
                  {adminView && (
                    <TableHead className="whitespace-nowrap">Owner</TableHead>
                  )}
                  <TableHead className="whitespace-nowrap">Mode</TableHead>
                  <TableHead className="whitespace-nowrap">Protocols</TableHead>
                  <TableHead className="whitespace-nowrap w-12 text-right">
                    Actions
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {loading ? (
                  <TableRow className="hover:bg-transparent">
                    <TableCell
                      colSpan={adminView ? 5 : 4}
                      className="py-16 text-center"
                    >
                      <Spinner size={24} className="mx-auto" />
                    </TableCell>
                  </TableRow>
                ) : error ? (
                  <TableRow className="hover:bg-transparent">
                    <TableCell colSpan={adminView ? 5 : 4} className="p-4">
                      <EndpointError
                        error={error}
                        label="Couldn’t load the addresses"
                        onRetry={refetch}
                      />
                    </TableCell>
                  </TableRow>
                ) : !displayedAddresses || displayedAddresses.length === 0 ? (
                  <TableRow className="hover:bg-transparent">
                    <TableCell
                      colSpan={adminView ? 5 : 4}
                      className="px-6 py-16 text-center"
                    >
                      <div className="mx-auto flex max-w-sm flex-col items-center gap-4">
                        <span className="flex size-12 items-center justify-center rounded-full bg-white/8 text-muted-foreground">
                          <AtSign className="size-5" aria-hidden />
                        </span>
                        <p className="text-sm text-muted-foreground">
                          {adminView ? (
                            pagination.page > 1 ? (
                              <>No more addresses.</>
                            ) : query.trim() ? (
                              <>No addresses match your search.</>
                            ) : (
                              <>No Lightning addresses exist yet.</>
                            )
                          ) : creationRestricted ? (
                            <>
                              You don&rsquo;t have any addresses yet. Ask an
                              admin to create one for you.
                            </>
                          ) : (
                            <>You don&rsquo;t have any addresses yet.</>
                          )}
                        </p>
                        {!adminView && !creationRestricted && (
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            onClick={openCreateDialog}
                          >
                            Create your first one
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                ) : (
                  displayedAddresses.map(addr => (
                    <TableRow key={addr.username}>
                      <TableCell>
                        <div className="flex items-center gap-2">
                          {/* The address text itself is now the primary
                            affordance for navigating to the edit page;
                            Copy (button next to it) and Edit (dropdown)
                            are peers rather than the only ways in. Mobile
                            hides @domain since it consumes too much room
                            next to the star + actions. */}
                          <Link
                            href={`/admin/addresses/${encodeURIComponent(addr.username)}`}
                            className="font-medium underline-offset-4 hover:underline"
                          >
                            {addr.username}
                            <span className="hidden sm:inline">@{domain}</span>
                          </Link>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            className="text-muted-foreground hover:text-foreground"
                            onClick={() => handleCopyAddress(addr.username)}
                            aria-label={`Copy ${addr.username}@${domain}`}
                          >
                            <Copy className="size-3.5" />
                          </Button>
                          {addr.isPrimary && (
                            <>
                              {/* Narrow: compact star with a hover/focus
                                tooltip — there's no room for a full
                                "Primary" pill next to the copy button
                                and the @domain-less address. Kept up to
                                `md` (not just `sm`) since the mobile
                                @domain suffix reappearing at `sm` leaves
                                even less room for the text pill. */}
                              <Tooltip>
                                <TooltipTrigger asChild>
                                  <span
                                    className="inline-flex size-5 items-center justify-center text-tone-light md:hidden"
                                    aria-label="Primary address"
                                  >
                                    <Star
                                      className="size-4 fill-current"
                                      aria-hidden
                                    />
                                  </span>
                                </TooltipTrigger>
                                <TooltipContent>Primary</TooltipContent>
                              </Tooltip>
                              {/* Wide: full Primary badge with a star
                                prefix. No tooltip needed here since the
                                label is already readable. */}
                              <Badge
                                variant="tone"
                                className="hidden md:inline-flex"
                              >
                                <Star
                                  className="size-3 fill-current"
                                  aria-hidden
                                />
                                Primary
                              </Badge>
                            </>
                          )}
                        </div>
                      </TableCell>
                      {adminView && (
                        <TableCell>
                          {'pubkey' in addr ? (
                            <Link
                              href={`/admin/users/${encodeURIComponent(addr.pubkey)}`}
                              className="rounded-md font-mono text-xs text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline"
                              title={`View ${truncateNpub(addr.pubkey)} user profile`}
                              aria-label={`View user profile for ${truncateNpub(addr.pubkey)}`}
                            >
                              {truncateNpub(addr.pubkey)}
                            </Link>
                          ) : (
                            <span className="font-mono text-xs text-muted-foreground">
                              —
                            </span>
                          )}
                        </TableCell>
                      )}
                      <TableCell>
                        <div className="flex flex-col items-start gap-1">
                          {/* Column shows the *configured* LightningAddress
                            mode (what the user picked on the edit page).
                            For NWC modes the sub-line discloses the
                            *derived* capability (Receive / Send & Receive /
                            None) so the row tells you both intent and
                            effective state without the columns drifting. */}
                          {/* Redirect modes get a single condensed badge
                            `[→ target]` instead of the generic "Alias"
                            label plus a separate redirect sub-line — the
                            target address *is* the mode in this case, so
                            surfacing it as the badge content keeps the
                            cell to one row and conveys both intent and
                            destination at once. */}
                          <div className="flex items-center gap-2">
                            {addr.mode === 'ALIAS' ||
                            addr.mode === 'PROXY_ALIAS' ? (
                              addr.redirect && (
                                <Badge
                                  variant="outline"
                                  className="h-auto min-h-6 w-fit whitespace-normal py-1 font-mono font-normal"
                                >
                                  <Forward
                                    className="size-3 shrink-0"
                                    aria-hidden
                                  />
                                  <span className="break-all">
                                    {addr.mode === 'PROXY_ALIAS'
                                      ? `Proxy → ${addr.redirect}`
                                      : addr.redirect}
                                  </span>
                                </Badge>
                              )
                            ) : (
                              <Badge
                                variant={
                                  addr.mode === 'IDLE' ||
                                  (addr.mode === 'CUSTOM_NWC' &&
                                    addr.nwcMode === 'NONE')
                                    ? 'outline'
                                    : 'tone'
                                }
                                className={cn(
                                  'w-fit',
                                  addr.mode === 'IDLE' &&
                                    'text-muted-foreground'
                                )}
                              >
                                {MODE_LABEL[addr.mode]}
                              </Badge>
                            )}

                            {/* Only surface the derived NWC capability when
                            we actually resolved one. A "None" sub-line
                            under the badge duplicated the outline badge's
                            own muted styling and wasted a row of height. */}
                            {addr.mode === 'CUSTOM_NWC' && (
                              <NwcCapabilityIcons mode={addr.nwcMode} />
                            )}
                          </div>

                          {/* Name of the bound RemoteWallet, linking to its
                            detail page. Only linkable in the "mine" view —
                            the remote-wallet API is owner-gated, so an admin
                            browsing another user's address would 404. */}
                          {addr.mode === 'CUSTOM_NWC' &&
                            addr.remoteWalletId &&
                            addr.remoteWalletName &&
                            (adminView ? (
                              <span className="truncate text-xs text-muted-foreground">
                                {addr.remoteWalletName}
                              </span>
                            ) : (
                              <Link
                                href={`/admin/remote-wallets/${encodeURIComponent(addr.remoteWalletId)}`}
                                className="truncate text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                              >
                                {addr.remoteWalletName}
                              </Link>
                            ))}
                        </div>
                      </TableCell>
                      <TableCell>
                        <ProtocolChips
                          protocols={addr.protocols?.protocols ?? {}}
                          bip353={
                            'bip353' in addr
                              ? addr.bip353
                              : !!(
                                  addr.silentPaymentAddress || addr.bolt12Offer
                                )
                          }
                        />
                      </TableCell>
                      <TableCell className="text-right">
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon"
                              aria-label={`Actions for ${addr.username}@${domain}`}
                            >
                              <MoreHorizontal className="size-4" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem
                              onClick={() =>
                                router.push(
                                  `/admin/addresses/${encodeURIComponent(addr.username)}`
                                )
                              }
                            >
                              {adminView ? 'View details' : 'Edit'}
                            </DropdownMenuItem>
                            {!adminView && (
                              <DropdownMenuItem
                                disabled={addr.isPrimary || settingPrimary}
                                onClick={() => handleSetPrimary(addr.username)}
                              >
                                Set as primary
                              </DropdownMenuItem>
                            )}
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
            {adminView && (
              <CursorPagination
                label="addresses"
                page={pagination.page}
                hasNext={Boolean(all.data?.nextCursor)}
                // The cursor on screen belongs to `query`: until the debounce
                // catches up, Next would page the previous search.
                loading={all.loading || search !== query}
                onPrevious={pagination.previous}
                onNext={() => pagination.next(all.data?.nextCursor)}
              />
            )}
          </div>
        </div>
      </TooltipProvider>

      <NewAddressDialog
        open={createOpen && !creationRestricted}
        onOpenChange={setCreateOpen}
        onCreated={refetch}
      />

      <VerifyProtocolsDialog
        open={verifyOpen}
        onOpenChange={setVerifyOpen}
        domain={domain}
        onComplete={() => {
          void all.refetch()
          void mine.refetch()
        }}
      />
    </div>
  )
}
