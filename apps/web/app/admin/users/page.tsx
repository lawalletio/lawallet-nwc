'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Search, ShieldCheck, Users } from 'lucide-react'
import { AdminTopbar } from '@/components/admin/admin-topbar'
import { EndpointError } from '@/components/admin/endpoint-error'
import { StatCard } from '@/components/admin/stat-card'
import {
  CursorPagination,
  useCursorPagination
} from '@/components/wallet/shared/cursor-pagination'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table'
import {
  useUserCounts,
  useUsersPage,
  type AdminUser
} from '@/lib/client/hooks/use-users'
import { useDebouncedValue } from '@/lib/client/hooks/use-debounced-value'
import { ImpersonateUserButton } from '@/components/admin/impersonate-user-button'
import { useNostrProfile } from '@/lib/client/nostr-profile'
import {
  truncateNpub,
  formatRelativeTime,
  npubInitials
} from '@/lib/client/format'
import { Role } from '@/lib/auth/permissions'

const ROLE_VARIANT: Record<Role, 'tone' | 'secondary' | 'outline'> = {
  ADMIN: 'tone',
  OPERATOR: 'secondary',
  VIEWER: 'secondary',
  USER: 'outline'
}

const PAGE_SIZE = 10

/** `ADMIN` → `Admin`: sentence case everywhere outside mono labels. */
function roleLabel(role: Role) {
  return role.charAt(0) + role.slice(1).toLowerCase()
}

export default function UsersPage() {
  const router = useRouter()
  const [search, setSearch] = useState('')
  // The server searches; wait for a pause in typing before asking it.
  const query = useDebouncedValue(search, 250)
  const pagination = useCursorPagination()
  const { data, loading, error, refetch } = useUsersPage({
    limit: PAGE_SIZE,
    cursor: pagination.cursor,
    q: query
  })
  const { data: totals, loading: totalsLoading } = useUserCounts()
  const users = data?.items ?? []

  function handleSearch(value: string) {
    setSearch(value)
    // A cursor belongs to the search it was issued for.
    pagination.reset()
  }

  return (
    <div className="flex flex-col">
      <AdminTopbar title="Users" subtitle="Everyone who has signed in." />

      <div className="flex flex-col gap-6 px-4 py-6 sm:px-6">
        <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
          <StatCard
            title="Total users"
            value={totals?.total}
            description="Signed-in pubkeys."
            loading={totalsLoading}
          />
          <StatCard
            title="With address"
            value={totals?.withAddress}
            description="Own at least one Lightning address."
            loading={totalsLoading}
          />
          <StatCard
            title="With NWC"
            value={totals?.withNwc}
            description="Have an NWC wallet configured."
            loading={totalsLoading}
          />
          <StatCard
            title="Admins"
            value={totals?.admins}
            description="Users with ADMIN role."
            loading={totalsLoading}
          />
        </div>

        {/* min-w-0 lets the table's internal overflow:auto actually kick in
            inside this flex column — without it the section expands to fit
            the table's natural width and pushes the whole page past the
            viewport on mobile. */}
        <div className="flex min-w-0 flex-col gap-4">
          <div className="relative w-full sm:max-w-sm">
            <Search
              className="pointer-events-none absolute left-4 top-1/2 size-4 -translate-y-1/2 text-subtle"
              aria-hidden
            />
            <Input
              placeholder="Search by pubkey or address..."
              aria-label="Search users"
              maxLength={200}
              value={search}
              onChange={e => handleSearch(e.target.value)}
              className="pl-11"
            />
          </div>

          <div className="lw-card overflow-hidden rounded-3xl">
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead className="whitespace-nowrap">User</TableHead>
                  <TableHead className="whitespace-nowrap">
                    Primary address
                  </TableHead>
                  <TableHead className="whitespace-nowrap">Role</TableHead>
                  {/* Joined column is low-priority metadata; drop it on
                      narrow screens so the higher-signal columns (avatar,
                      address, role) can keep their own widths. */}
                  <TableHead className="whitespace-nowrap hidden sm:table-cell">
                    Joined
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {/* Above whatever rows are still on screen, never instead of
                    them: a failed page or search is not an empty one. */}
                {error && (
                  <TableRow className="hover:bg-transparent">
                    <TableCell colSpan={4} className="p-4">
                      <EndpointError
                        error={error}
                        label={
                          users.length > 0
                            ? 'Couldn’t load the users. These are the last ones that loaded.'
                            : 'Couldn’t load the users'
                        }
                        onRetry={refetch}
                      />
                    </TableCell>
                  </TableRow>
                )}
                {loading ? (
                  <TableRow className="hover:bg-transparent">
                    <TableCell colSpan={4} className="py-16 text-center">
                      <Spinner size={24} className="mx-auto" />
                      <span className="sr-only">Loading...</span>
                    </TableCell>
                  </TableRow>
                ) : error && users.length === 0 ? null : users.length === 0 ? (
                  <TableRow className="hover:bg-transparent">
                    <TableCell colSpan={4} className="px-6 py-16 text-center">
                      <div className="mx-auto flex max-w-sm flex-col items-center gap-4">
                        <span className="flex size-12 items-center justify-center rounded-full bg-white/8 text-muted-foreground">
                          <Users className="size-5" aria-hidden />
                        </span>
                        <p className="text-sm text-muted-foreground">
                          No users found.
                        </p>
                        {search && (
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            onClick={() => handleSearch('')}
                          >
                            Clear search
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                ) : (
                  users.map(user => (
                    <UserRow
                      key={user.id}
                      user={user}
                      onOpen={() => router.push(`/admin/users/${user.id}`)}
                    />
                  ))
                )}
              </TableBody>
            </Table>
          </div>

          <CursorPagination
            label="users"
            page={pagination.page}
            hasNext={Boolean(data?.nextCursor)}
            // The cursor on screen belongs to `query`: until the debounce
            // catches up, Next would pair it with a different search.
            loading={loading || search !== query}
            onPrevious={pagination.previous}
            onNext={() => pagination.next(data?.nextCursor)}
          />
        </div>
      </div>
    </div>
  )
}

/**
 * Row-level component so each user's kind-0 profile is fetched in its own
 * hook instance — keeping the table parent re-render free when a single
 * profile resolves. Avatar falls back to the first 2 chars of the npub.
 */
function UserRow({ user, onOpen }: { user: AdminUser; onOpen: () => void }) {
  const { profile } = useNostrProfile(user.pubkey)
  const displayName =
    profile?.displayName ||
    profile?.name ||
    user.primaryAddress ||
    truncateNpub(user.pubkey)
  const fallback = npubInitials(user.pubkey)

  return (
    <TableRow onClick={onOpen} className="cursor-pointer hover:bg-white/5">
      <TableCell>
        <div className="flex items-center gap-3">
          <Avatar className="size-9 shrink-0">
            {profile?.picture && (
              <AvatarImage src={profile.picture} alt={displayName} />
            )}
            <AvatarFallback className="text-xs">{fallback}</AvatarFallback>
          </Avatar>
          <div className="flex min-w-0 flex-col">
            {/* stopPropagation so the row does not navigate a second time. */}
            <Link
              href={`/admin/users/${user.id}`}
              onClick={e => e.stopPropagation()}
              className="truncate rounded-md text-sm font-medium underline-offset-4 hover:underline"
            >
              {displayName}
            </Link>
            {/* Two variants so we don't need a runtime media query: the
                short 4-char truncation renders on phones, the more
                readable 8-char version kicks in from `sm` up. Both carry
                the full pubkey in `title` for hover. */}
            <span
              className="truncate font-mono text-xs text-subtle sm:hidden"
              title={user.pubkey}
            >
              {truncateNpub(user.pubkey, 4)}
            </span>
            <span
              className="hidden truncate font-mono text-xs text-subtle sm:inline"
              title={user.pubkey}
            >
              {truncateNpub(user.pubkey)}
            </span>
          </div>
        </div>
      </TableCell>
      <TableCell>
        {user.primaryAddress ? (
          <span className="text-sm">{user.primaryAddress}</span>
        ) : (
          <span className="text-sm text-subtle">—</span>
        )}
        {user.addressCount > 1 && (
          <span className="ml-2 text-xs tabular-nums text-subtle">
            +{user.addressCount - 1} more
          </span>
        )}
      </TableCell>
      <TableCell>
        <div className="flex items-center gap-2">
          <Badge variant={ROLE_VARIANT[user.role]}>
            {user.role === Role.ADMIN && (
              <ShieldCheck className="size-3" aria-hidden />
            )}
            {roleLabel(user.role)}
          </Badge>
          {/* Dev-only: view the app as this user. Renders nothing in prod. */}
          <ImpersonateUserButton pubkey={user.pubkey} className="-my-1" />
        </div>
      </TableCell>
      <TableCell className="hidden text-sm text-muted-foreground sm:table-cell">
        {formatRelativeTime(user.createdAt)}
      </TableCell>
    </TableRow>
  )
}
