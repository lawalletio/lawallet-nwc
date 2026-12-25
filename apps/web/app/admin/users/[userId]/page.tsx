'use client'

import { use, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
  ArrowLeft,
  Camera,
  Copy,
  AtSign,
  Forward,
  MoreHorizontal,
  Pencil,
  Radio,
  ShieldCheck,
  Star,
  UserX
} from 'lucide-react'
import { toast } from 'sonner'
import { AdminTopbar } from '@/components/admin/admin-topbar'
import { EndpointError } from '@/components/admin/endpoint-error'
import { StatCard } from '@/components/admin/stat-card'
import { Button } from '@/components/ui/button'
import { Badge } from '@/components/ui/badge'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table'
import { Spinner } from '@/components/ui/spinner'
import { isNotFound } from '@/lib/client/api-client'
import { useUser, useUserMutations } from '@/lib/client/hooks/use-users'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { useNostrProfile } from '@/lib/client/nostr-profile'
import { EditProfileDialog } from '@/components/admin/edit-profile-dialog'
import { RelayEditorDialog } from '@/components/admin/relay-editor-dialog'
import { ImpersonateUserButton } from '@/components/admin/impersonate-user-button'
import { useAuth } from '@/components/admin/auth-context'
import { VerifiedBadge } from '@/components/shared/verified-badge'
import { useVerifiedNip05 } from '@/lib/client/nip05-claim-status'
import {
  truncateNpub,
  formatRelativeTime,
  npubInitials,
  toNpub
} from '@/lib/client/format'
import { Role, Permission } from '@/lib/auth/permissions'
import {
  type WalletAddress,
  useAddressMutations
} from '@/lib/client/hooks/use-wallet-addresses'
import { cn } from '@/lib/utils'
import { copyText } from '@/components/ui/copy-text'

const ROLE_OPTIONS: Role[] = [Role.ADMIN, Role.OPERATOR, Role.VIEWER, Role.USER]

const ROLE_VARIANT: Record<Role, 'tone' | 'secondary' | 'outline'> = {
  ADMIN: 'tone',
  OPERATOR: 'secondary',
  VIEWER: 'secondary',
  USER: 'outline'
}

/** `ADMIN` → `Admin`: sentence case everywhere outside mono labels. */
function roleLabel(role: Role) {
  return role.charAt(0) + role.slice(1).toLowerCase()
}

const MODE_LABEL: Record<WalletAddress['mode'], string> = {
  IDLE: 'Idle',
  ALIAS: 'Alias',
  PROXY_ALIAS: 'Deferred proxy',
  CUSTOM_NWC: 'Custom NWC'
}

/**
 * /admin/users/[userId] — admin-only profile view for a single user.
 * Shows the Nostr kind-0 profile, their lightning addresses and a
 * transaction summary from the Invoice table.
 */
export default function UserDetailPage({
  params
}: {
  params: Promise<{ userId: string }>
}) {
  const router = useRouter()
  const { userId } = use(params)
  const { data: user, error, refetch } = useUser(userId)
  const { data: settings } = useSettings()
  const {
    profile,
    retryLookup: retryProfileLookup,
    updateProfile
  } = useNostrProfile(user?.pubkey ?? null, { force: true })
  const { pubkey: callerPubkey, role: callerRole, isAuthorized } = useAuth()
  const { updateUserRole, loading: roleUpdating } = useUserMutations()
  const { setAsPrimary, settingPrimary } = useAddressMutations()
  const [editingProfile, setEditingProfile] = useState(false)
  const [editingRelays, setEditingRelays] = useState(false)
  // Optimistic primary override so the star flips before the server
  // confirms, matching /admin/addresses. Only meaningful when isSelf.
  const [optimisticPrimary, setOptimisticPrimary] = useState<string | null>(
    null
  )

  const canManageRoles = isAuthorized(Permission.USERS_MANAGE_ROLES)
  const isSelf = user?.pubkey === callerPubkey
  // The verified state is the caller's own, so it only shows on their profile.
  const verifiedNip05 = useVerifiedNip05()
  const isAdmin = callerRole === Role.ADMIN
  // Permission to open an address row: viewing yourself or any ADMIN
  // viewing anyone. Non-admins viewing another user keep the read-only
  // table.
  const canManageAddresses = isSelf || isAdmin

  // ROLE_OPTIONS is ordered highest → lowest. A caller can assign any role at
  // or below their own rank — the same index or higher — so an ADMIN can
  // grant ADMIN. Mirroring the server guard keeps the picker from offering a
  // role the API would reject.
  const callerIndex = callerRole ? ROLE_OPTIONS.indexOf(callerRole) : -1
  function isAssignable(role: Role): boolean {
    if (callerIndex < 0) return false
    return ROLE_OPTIONS.indexOf(role) >= callerIndex
  }

  async function handleRoleChange(next: Role) {
    if (!user || next === user.role) return
    try {
      await updateUserRole(user.id, next)
      toast.success(`Role updated to ${roleLabel(next)}`)
      await refetch()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to update role')
      // Roll the Radix Select back to the server's truth — its internal
      // state already flipped to the rejected option and would otherwise
      // stay divergent until the user navigated away.
      await refetch()
    }
  }

  const domain = settings?.domain || 'your-domain'
  const displayName =
    profile?.displayName ||
    profile?.name ||
    (user ? truncateNpub(user.pubkey) : '')
  const fallback = npubInitials(user?.pubkey)

  async function handleCopyPubkey() {
    if (!user) return
    if (await copyText(toNpub(user.pubkey))) {
      toast.success('npub copied')
    } else {
      toast.error('Could not copy')
    }
  }

  async function handleCopyAddress(username: string) {
    const full = `${username}@${domain}`
    if (await copyText(full)) toast.success(`Copied ${full}`)
    else toast.error('Could not copy to clipboard')
  }

  async function handleSetPrimary(username: string) {
    // Only makes sense when the viewer is the owner — the API is
    // pubkey-scoped. For admins viewing another user, the dropdown
    // hides the Set-as-primary action entirely.
    if (!isSelf) return
    setOptimisticPrimary(username)
    try {
      await setAsPrimary(username)
      await refetch()
      toast.success(`${username}@${domain} is now primary`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to set primary')
    } finally {
      setOptimisticPrimary(null)
    }
  }

  return (
    <div className="flex flex-col">
      <AdminTopbar
        actions={
          <Button variant="outline" size="sm" asChild>
            <Link href="/admin/users">
              <ArrowLeft className="size-4" />
              Back
            </Link>
          </Button>
        }
      />

      <div className="flex flex-col gap-6 px-4 pb-6 pt-4 sm:px-6 sm:pt-6">
        {!user && !error ? (
          <div className="flex h-48 items-center justify-center">
            <Spinner size={24} />
          </div>
        ) : !user && !isNotFound(error) ? (
          <EndpointError
            error={error}
            label="Could not load the user"
            onRetry={() => void refetch()}
          />
        ) : !user ? (
          <div className="flex animate-fade flex-col items-center gap-3 rounded-3xl border border-dashed border-input px-6 py-14 text-center">
            <span className="flex size-12 items-center justify-center rounded-full bg-white/8 text-muted-foreground">
              <UserX className="size-5" aria-hidden />
            </span>
            <p className="text-sm text-muted-foreground">User not found</p>
          </div>
        ) : (
          <>
            <div className="lw-card animate-fade overflow-hidden rounded-3xl">
              {/* Cover / banner. The tone's light is always there; the kind-0
                  banner paints over it, so a banner that fails to load (or a
                  user who never set one) still gets a lit cover. */}
              <div className="relative h-32 w-full bg-[radial-gradient(120%_140%_at_0_0,rgb(var(--lw-tone-rgb)/0.5),transparent_60%),radial-gradient(90%_120%_at_100%_100%,rgb(var(--lw-tone-rgb)/0.2),transparent_65%)] sm:h-44">
                {profile?.banner && (
                  <div
                    className="absolute inset-0"
                    style={{
                      backgroundImage: `url("${profile.banner}")`,
                      backgroundSize: 'cover',
                      backgroundPosition: 'center'
                    }}
                  />
                )}
                {/* When viewing your own profile, the cover is a shortcut into
                    the editor (same Blossom upload flow as the dialog). */}
                {isSelf && (
                  <button
                    type="button"
                    onClick={() => setEditingProfile(true)}
                    aria-label="Change cover image"
                    className="group absolute inset-0 flex items-center justify-center rounded-t-3xl focus-visible:-outline-offset-4"
                  >
                    <span className="flex h-[34px] items-center gap-2 rounded-pill bg-black/60 px-4 text-[13px] font-semibold text-foreground opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-visible:opacity-100">
                      <Camera className="size-4" />
                      Change cover
                    </span>
                  </button>
                )}
              </div>

              <div className="relative px-5 pb-5 pt-0 sm:px-7 sm:pb-7">
                {/* Avatar overlaps the cover/body boundary. The ring creates
                    a clean cutout against the card bg, matching the common
                    social-media treatment. */}
                {isSelf ? (
                  <button
                    type="button"
                    onClick={() => setEditingProfile(true)}
                    aria-label="Change avatar"
                    className="group absolute -top-10 left-5 size-20 rounded-full ring-4 ring-card sm:-top-12 sm:left-7 sm:size-24"
                  >
                    <Avatar className="size-full">
                      {profile?.picture && (
                        <AvatarImage src={profile.picture} alt={displayName} />
                      )}
                      <AvatarFallback className="text-lg">
                        {fallback}
                      </AvatarFallback>
                    </Avatar>
                    <span className="absolute inset-0 flex items-center justify-center rounded-full bg-black/55 opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-visible:opacity-100">
                      <Camera className="size-5 text-foreground" aria-hidden />
                    </span>
                    {verifiedNip05 && (
                      <span className="pointer-events-none absolute -bottom-1 -right-1 grid place-items-center rounded-full bg-card p-0.5">
                        <VerifiedBadge
                          label={`Verified as ${verifiedNip05}`}
                          className="size-6 sm:size-7"
                        />
                      </span>
                    )}
                  </button>
                ) : (
                  <Avatar className="absolute -top-10 left-5 size-20 shrink-0 ring-4 ring-card sm:-top-12 sm:left-7 sm:size-24">
                    {profile?.picture && (
                      <AvatarImage src={profile.picture} alt={displayName} />
                    )}
                    <AvatarFallback className="text-lg">
                      {fallback}
                    </AvatarFallback>
                  </Avatar>
                )}

                {/* Action row sits to the right of the avatar so the
                    overlap doesn't steal space from the edit/role button.
                    The relay badge sits below the button; it's tappable when
                    viewing your own profile (opens the relay editor) and a
                    read-only count for everyone else. */}
                <div className="flex min-h-12 flex-col items-end gap-2 pt-4">
                  {isSelf && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setEditingProfile(true)}
                    >
                      <Pencil className="size-3.5" />
                      Edit profile
                    </Button>
                  )}
                  {isAdmin && !isSelf && (
                    <ImpersonateUserButton pubkey={user.pubkey} showLabel />
                  )}
                  {isSelf ? (
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      onClick={() => setEditingRelays(true)}
                      aria-label="Edit Nostr relays"
                    >
                      <Radio aria-hidden />
                      <span className="tabular-nums">
                        {user.relays.length}{' '}
                        {user.relays.length === 1 ? 'relay' : 'relays'}
                      </span>
                      <Pencil className="text-subtle" aria-hidden />
                    </Button>
                  ) : (
                    <Badge variant="secondary">
                      <Radio className="size-3" aria-hidden />
                      {user.relays.length}{' '}
                      {user.relays.length === 1 ? 'relay' : 'relays'}
                    </Badge>
                  )}
                </div>

                <div className="mt-2 flex min-w-0 flex-col gap-1.5">
                  <div className="flex flex-wrap items-center gap-3">
                    <h2 className="truncate text-2xl font-extrabold leading-tight tracking-tight sm:text-[28px]">
                      {displayName}
                    </h2>
                    {canManageRoles ? (
                      <Select
                        value={user.role}
                        onValueChange={v => handleRoleChange(v as Role)}
                        disabled={roleUpdating || isSelf}
                      >
                        <SelectTrigger
                          aria-label="Change role"
                          className="lw-glass h-[34px] w-auto gap-1.5 rounded-pill border-0 px-4 py-0 text-[13px] font-semibold"
                        >
                          <SelectValue>{roleLabel(user.role)}</SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {ROLE_OPTIONS.map(role => {
                            const disabled =
                              !isAssignable(role) && role !== user.role
                            return (
                              <SelectItem
                                key={role}
                                value={role}
                                disabled={disabled}
                              >
                                {roleLabel(role)}
                              </SelectItem>
                            )
                          })}
                        </SelectContent>
                      </Select>
                    ) : (
                      <Badge variant={ROLE_VARIANT[user.role]}>
                        {user.role === Role.ADMIN && (
                          <ShieldCheck className="size-3" aria-hidden />
                        )}
                        {roleLabel(user.role)}
                      </Badge>
                    )}
                  </div>
                  {profile?.nip05 && (
                    <span className="truncate text-sm text-tone-light">
                      {profile.nip05}
                    </span>
                  )}
                  <div className="flex items-center gap-1">
                    <span
                      className="truncate font-mono text-xs text-muted-foreground"
                      title={user.pubkey}
                    >
                      {truncateNpub(user.pubkey, 12)}
                    </span>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="text-muted-foreground hover:text-foreground"
                      onClick={handleCopyPubkey}
                      aria-label="Copy npub"
                    >
                      <Copy className="size-3.5" />
                    </Button>
                  </div>
                  {profile?.about && (
                    <p className="mt-2 max-w-prose whitespace-pre-wrap text-sm leading-relaxed text-muted-foreground">
                      {profile.about}
                    </p>
                  )}
                  <span className="mt-2 text-xs text-subtle">
                    Joined {formatRelativeTime(user.createdAt)}
                  </span>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-3 sm:gap-4">
              <StatCard
                title="Lightning addresses"
                titleMobile="Addresses"
                value={user.addresses.length}
                description="Owned by this user."
              />
              <StatCard
                title="Transactions"
                titleMobile="Invoices"
                value={user.transactions.total}
                description={`${user.transactions.paid} paid`}
              />
              <StatCard
                title="Paid volume"
                titleMobile="Volume"
                value={user.transactions.paidSats.toLocaleString()}
                unit="sats"
                description="Sats received in paid invoices."
              />
            </div>

            <div className="flex min-w-0 flex-col gap-3">
              <h3 className="lw-label lw-label-slashes px-1">
                Lightning addresses
              </h3>
              <div className="lw-card overflow-hidden rounded-3xl">
                <Table>
                  <TableHeader>
                    <TableRow className="hover:bg-transparent">
                      <TableHead className="whitespace-nowrap">
                        Address
                      </TableHead>
                      <TableHead className="whitespace-nowrap">Mode</TableHead>
                      <TableHead className="whitespace-nowrap hidden sm:table-cell">
                        Created
                      </TableHead>
                      {canManageAddresses && (
                        <TableHead className="w-12">
                          <span className="sr-only">Actions</span>
                        </TableHead>
                      )}
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {user.addresses.length === 0 ? (
                      <TableRow className="hover:bg-transparent">
                        <TableCell
                          colSpan={canManageAddresses ? 4 : 3}
                          className="px-6 py-12 text-center"
                        >
                          <div className="mx-auto flex max-w-sm flex-col items-center gap-4">
                            <span className="flex size-12 items-center justify-center rounded-full bg-white/8 text-muted-foreground">
                              <AtSign className="size-5" aria-hidden />
                            </span>
                            <p className="text-sm text-muted-foreground">
                              This user has no Lightning addresses.
                            </p>
                          </div>
                        </TableCell>
                      </TableRow>
                    ) : (
                      user.addresses.map(addr => {
                        // Apply the optimistic primary flip on top of the
                        // server data so the star moves to the row the
                        // viewer just clicked before the refetch lands.
                        const isPrimary =
                          isSelf && optimisticPrimary !== null
                            ? addr.username === optimisticPrimary
                            : addr.isPrimary
                        return (
                          <TableRow key={addr.username}>
                            <TableCell>
                              <div className="flex items-center gap-2">
                                {canManageAddresses ? (
                                  <Link
                                    href={`/admin/addresses/${encodeURIComponent(addr.username)}`}
                                    className="rounded-md font-medium underline-offset-4 hover:underline"
                                  >
                                    {addr.username}
                                    <span className="hidden text-muted-foreground sm:inline">
                                      @{domain}
                                    </span>
                                  </Link>
                                ) : (
                                  <span className="font-medium">
                                    {addr.username}
                                    <span className="hidden text-muted-foreground sm:inline">
                                      @{domain}
                                    </span>
                                  </span>
                                )}
                                <Button
                                  variant="ghost"
                                  size="icon-sm"
                                  className="text-muted-foreground hover:text-foreground"
                                  onClick={() =>
                                    handleCopyAddress(addr.username)
                                  }
                                  aria-label={`Copy ${addr.username}@${domain}`}
                                >
                                  <Copy className="size-3.5" />
                                </Button>
                                {isPrimary && (
                                  <Badge variant="tone">
                                    <Star
                                      className="size-3 fill-current"
                                      aria-hidden
                                    />
                                    Primary
                                  </Badge>
                                )}
                              </div>
                            </TableCell>
                            <TableCell>
                              {(addr.mode === 'ALIAS' ||
                                addr.mode === 'PROXY_ALIAS') &&
                              addr.redirect ? (
                                <Badge
                                  variant="outline"
                                  title={addr.redirect}
                                  className="max-w-[160px] font-mono font-normal"
                                >
                                  <Forward
                                    className="size-3 shrink-0"
                                    aria-hidden
                                  />
                                  <span className="truncate">
                                    {addr.mode === 'PROXY_ALIAS'
                                      ? `Proxy → ${addr.redirect}`
                                      : addr.redirect}
                                  </span>
                                </Badge>
                              ) : (
                                <Badge
                                  variant={
                                    addr.mode === 'IDLE' ? 'outline' : 'tone'
                                  }
                                  className={cn(
                                    addr.mode === 'IDLE' &&
                                      'text-muted-foreground'
                                  )}
                                >
                                  {MODE_LABEL[addr.mode]}
                                </Badge>
                              )}
                            </TableCell>
                            <TableCell className="hidden text-sm text-muted-foreground sm:table-cell">
                              {formatRelativeTime(addr.createdAt)}
                            </TableCell>
                            {canManageAddresses && (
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
                                      Edit
                                    </DropdownMenuItem>
                                    {/* Set-as-primary is intrinsically
                                        a user-scoped write — the API
                                        sets the caller's primary. Only
                                        offer it when viewing your own
                                        profile; admins looking at other
                                        users can edit but not reorder. */}
                                    {isSelf && (
                                      <DropdownMenuItem
                                        disabled={isPrimary || settingPrimary}
                                        onClick={() =>
                                          handleSetPrimary(addr.username)
                                        }
                                      >
                                        Set as primary
                                      </DropdownMenuItem>
                                    )}
                                  </DropdownMenuContent>
                                </DropdownMenu>
                              </TableCell>
                            )}
                          </TableRow>
                        )
                      })
                    )}
                  </TableBody>
                </Table>
              </div>
            </div>
          </>
        )}
      </div>

      {isSelf && user && (
        <EditProfileDialog
          open={editingProfile}
          onOpenChange={setEditingProfile}
          profile={profile}
          retryLookup={retryProfileLookup}
          pubkey={user.pubkey}
          onPublished={next => updateProfile(next)}
        />
      )}

      {isSelf && user && (
        <RelayEditorDialog
          open={editingRelays}
          onOpenChange={setEditingRelays}
          userId={user.id}
          relays={user.relays}
          onSaved={() => refetch()}
        />
      )}
    </div>
  )
}
