'use client'

import { useState } from 'react'
import { Ban, KeyRound, ShieldAlert, RotateCcw } from 'lucide-react'
import { toast } from 'sonner'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog'
import { Button, buttonVariants } from '@/components/ui/button'
import { Alert } from '@/components/ui/alert'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Checkbox } from '@/components/ui/checkbox'
import { Separator } from '@/components/ui/separator'
import { Spinner } from '@/components/ui/spinner'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { QrDisplay } from '@/components/wallet/shared/qr-display'
import { UserSelector } from '@/components/admin/user-selector'
import {
  useGenerateDeviceToken,
  useRevokeDeviceToken,
  type GenerateDeviceTokenResult
} from '@/lib/client/hooks/use-device-tokens'
import { Permission, Role, getRolePermissions } from '@/lib/auth/permissions'
import { truncateNpub } from '@/lib/client/format'
import { useAuth } from '@/components/admin/auth-context'
import { useApi } from '@/lib/client/hooks/use-api'

/** Human labels for each grantable permission. */
const PERMISSION_LABELS: Record<Permission, string> = {
  [Permission.SETTINGS_READ]: 'Read settings',
  [Permission.SETTINGS_WRITE]: 'Write settings',
  [Permission.USERS_READ]: 'Read users',
  [Permission.USERS_WRITE]: 'Write users',
  [Permission.USERS_MANAGE_ROLES]: 'Manage user roles',
  [Permission.CARDS_READ]: 'Read cards',
  [Permission.CARDS_WRITE]: 'Write & pair cards',
  [Permission.CARD_DESIGNS_READ]: 'Read card designs',
  [Permission.CARD_DESIGNS_WRITE]: 'Write card designs',
  [Permission.ADDRESSES_READ]: 'Read lightning addresses',
  [Permission.ADDRESSES_WRITE]: 'Write lightning addresses',
  [Permission.NTAGS_READ]: 'Read NTAG424 keys',
  [Permission.NTAGS_WRITE]: 'Write NTAG424 keys',
  [Permission.ACTIVITY_READ]: 'Read activity log',
  [Permission.REMOTE_WALLETS_READ]: "View other users' remote wallets",
  [Permission.INTEGRATIONS_MANAGE]: 'Manage integrations & their API keys'
}

/** Permissions grouped by resource for a readable checklist. */
const PERMISSION_GROUPS: { label: string; permissions: Permission[] }[] = [
  {
    label: 'Cards',
    permissions: [
      Permission.CARDS_READ,
      Permission.CARDS_WRITE,
      Permission.NTAGS_READ,
      Permission.NTAGS_WRITE
    ]
  },
  {
    label: 'Card designs',
    permissions: [Permission.CARD_DESIGNS_READ, Permission.CARD_DESIGNS_WRITE]
  },
  {
    label: 'Lightning addresses',
    permissions: [Permission.ADDRESSES_READ, Permission.ADDRESSES_WRITE]
  },
  {
    label: 'Remote wallets',
    permissions: [Permission.REMOTE_WALLETS_READ]
  },
  {
    label: 'Users',
    permissions: [
      Permission.USERS_READ,
      Permission.USERS_WRITE,
      Permission.USERS_MANAGE_ROLES
    ]
  },
  {
    label: 'Platform',
    permissions: [
      Permission.SETTINGS_READ,
      Permission.SETTINGS_WRITE,
      Permission.ACTIVITY_READ,
      Permission.INTEGRATIONS_MANAGE
    ]
  }
]

/** Everything `card-installer` / `card-manager` need to provision cards. */
const CARD_PROVISIONING_PRESET: Permission[] = [
  Permission.CARDS_READ,
  Permission.CARDS_WRITE,
  Permission.CARD_DESIGNS_READ,
  Permission.CARD_DESIGNS_WRITE,
  Permission.NTAGS_READ,
  Permission.NTAGS_WRITE,
  Permission.ADDRESSES_READ
]

const EXPIRY_PRESETS: { value: string; label: string }[] = [
  { value: '1h', label: '1 hour' },
  { value: '8h', label: '8 hours' },
  { value: '24h', label: '24 hours' },
  { value: '7d', label: '7 days' },
  { value: 'custom', label: 'Custom…' }
]

/** `ADMIN` → `Admin`: sentence case everywhere outside mono labels. */
function roleLabel(role: string) {
  return role.charAt(0) + role.slice(1).toLowerCase()
}

/** A token id is the UUID its mint returned. */
const TOKEN_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/** Admin-only: revoke one token by its id, behind a confirmation. */
function RevokeDeviceToken() {
  const { revoke, loading: revoking } = useRevokeDeviceToken()
  const [tokenId, setTokenId] = useState('')
  const [confirming, setConfirming] = useState(false)
  const jti = tokenId.trim()

  async function handleRevoke() {
    try {
      await revoke(jti)
      setTokenId('')
      toast.success('Device token revoked')
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Failed to revoke device token'
      )
    }
  }

  return (
    <div className="grid grid-cols-1 gap-5 md:grid-cols-[260px_1fr] md:gap-10">
      <div>
        <h3 className="lw-label lw-label-slashes">Revoke a token</h3>
        <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
          A revoked token is refused from its next request. When you demote or
          remove a user, revoke the tokens minted for them.
        </p>
      </div>
      <div className="space-y-2">
        <Label htmlFor="device-token-revoke-id">Token ID</Label>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <Input
            id="device-token-revoke-id"
            placeholder="00000000-0000-0000-0000-000000000000"
            value={tokenId}
            onChange={e => setTokenId(e.target.value)}
            autoComplete="off"
            spellCheck={false}
            className="font-mono"
          />
          <Button
            type="button"
            variant="secondary"
            className="shrink-0"
            disabled={!TOKEN_ID.test(jti) || revoking}
            onClick={() => setConfirming(true)}
          >
            {revoking ? <Spinner size={16} /> : <Ban aria-hidden />}
            Revoke
          </Button>
        </div>
        <p className="text-[13px] leading-relaxed text-subtle">
          The token ID is shown when the token is generated and is in its
          &ldquo;Device token issued&rdquo; entry in the activity log.
        </p>
      </div>

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke this token?</AlertDialogTitle>
            <AlertDialogDescription>
              The device holding token{' '}
              <span className="break-all font-mono">{jti}</span> is signed out
              and needs a new token. This can&apos;t be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className={buttonVariants({ variant: 'destructive' })}
              onClick={() => void handleRevoke()}
            >
              Revoke
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

export function DeviceTokensTab() {
  const { generate, loading: generating } = useGenerateDeviceToken()
  const { role } = useAuth()
  const isAdmin = role === Role.ADMIN
  // Non-admins (OPERATOR) can only mint for themselves — the server enforces it.
  const { data: me } = useApi<{ userId?: string }>(
    isAdmin ? null : '/api/users/me'
  )
  const grantable = role ? getRolePermissions(role) : []
  const permissionGroups = PERMISSION_GROUPS.map(group => ({
    ...group,
    permissions: group.permissions.filter(p => grantable.includes(p))
  })).filter(group => group.permissions.length > 0)

  const [selectedUserId, setUserId] = useState('')
  const userId = isAdmin ? selectedUserId : (me?.userId ?? '')
  const [permissions, setPermissions] = useState<Permission[]>(
    CARD_PROVISIONING_PRESET
  )
  const [expiryPreset, setExpiryPreset] = useState('8h')
  const [customExpiry, setCustomExpiry] = useState('')
  const [result, setResult] = useState<GenerateDeviceTokenResult | null>(null)

  const expiresIn =
    expiryPreset === 'custom' ? customExpiry.trim() : expiryPreset

  const canGenerate =
    !!userId &&
    permissions.length > 0 &&
    (expiryPreset !== 'custom' || customExpiry.trim().length > 0) &&
    !generating

  function togglePermission(permission: Permission, checked: boolean) {
    setPermissions(prev =>
      checked
        ? prev.includes(permission)
          ? prev
          : [...prev, permission]
        : prev.filter(p => p !== permission)
    )
  }

  async function handleGenerate() {
    try {
      const res = await generate({ userId, permissions, expiresIn })
      setResult(res)
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Failed to generate device token'
      )
    }
  }

  function reset() {
    setResult(null)
  }

  // ── Result view: render the minted token as a QR ───────────────────────────
  if (result) {
    return (
      <div className="mx-auto w-full max-w-[560px] px-4 py-6 sm:px-6">
        <div className="lw-card flex animate-pop flex-col items-center gap-6 rounded-3xl p-5 sm:p-7">
          <div className="text-center">
            <h3 className="text-2xl font-extrabold leading-tight tracking-tight">
              Scan to sign in.
            </h3>
            <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
              Open{' '}
              <span className="font-medium text-foreground">
                card-installer
              </span>{' '}
              or{' '}
              <span className="font-medium text-foreground">card-manager</span>{' '}
              and scan this code. The token is also copyable below.
            </p>
          </div>

          <QrDisplay value={result.jwt} size={260} />

          <dl className="w-full text-sm">
            <div className="grid grid-cols-[100px_1fr] gap-3 border-b py-3 lw-hairline">
              <dt className="text-muted-foreground">Acts as</dt>
              <dd className="break-all font-mono">
                {result.user.pubkey
                  ? truncateNpub(result.user.pubkey)
                  : result.user.id}{' '}
                <span className="font-sans text-muted-foreground">
                  ({roleLabel(result.user.role)})
                </span>
              </dd>
            </div>
            <div className="grid grid-cols-[100px_1fr] gap-3 border-b py-3 lw-hairline">
              <dt className="text-muted-foreground">Expires in</dt>
              <dd className="font-medium tabular-nums">
                {String(result.expiresIn)}
              </dd>
            </div>
            <div className="grid grid-cols-[100px_1fr] gap-3 border-b py-3 lw-hairline">
              <dt className="text-muted-foreground">Token ID</dt>
              <dd className="break-all font-mono text-xs">{result.jti}</dd>
            </div>
            <div className="grid grid-cols-[100px_1fr] gap-3 py-3">
              <dt className="text-muted-foreground">Scopes</dt>
              <dd className="flex flex-wrap gap-1.5">
                {result.scopes.map(s => (
                  <span
                    key={s}
                    className="rounded-md bg-white/8 px-2 py-1 font-mono text-xs text-foreground"
                  >
                    {s}
                  </span>
                ))}
              </dd>
            </div>
          </dl>

          <Alert
            variant="warning"
            role="status"
            className="text-[13px] leading-relaxed text-muted-foreground"
          >
            <ShieldAlert className="size-4" aria-hidden />
            <p>
              Anyone holding this token can act as the selected user, with the
              scopes above, until it expires or an admin revokes it by its token
              ID — keep it private and prefer short expirations.
            </p>
          </Alert>

          <Button variant="secondary" onClick={reset} className="w-full">
            <RotateCcw aria-hidden />
            Generate another
          </Button>
        </div>
      </div>
    )
  }

  // ── Form view ───────────────────────────────────────────────────────────────
  return (
    <div className="mx-auto w-full max-w-[1024px] px-4 py-6 sm:px-6">
      <div className="lw-card flex animate-fade flex-col gap-7 rounded-3xl p-5 sm:p-7">
        <div className="grid grid-cols-1 gap-5 md:grid-cols-[260px_1fr] md:gap-10">
          <div>
            <h3 className="lw-label lw-label-slashes">Device tokens</h3>
            <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
              Generate a scoped, stateless login token for the card apps
              (card-installer, card-manager). Shown as a QR to scan.
            </p>
          </div>
          <div className="space-y-2">
            <Label htmlFor="device-token-user">User</Label>
            {isAdmin ? (
              <UserSelector
                value={userId}
                onValueChange={setUserId}
                placeholder="Select a user"
              />
            ) : (
              <p className="text-sm font-medium">You</p>
            )}
            <p className="text-[13px] leading-relaxed text-subtle">
              {isAdmin
                ? "The device authenticates as this user. Role-gated actions still respect the user's role; the scopes below narrow what the token can do."
                : 'The device authenticates as you. The scopes below narrow what the token can do.'}
            </p>
          </div>
        </div>

        <Separator />

        <div className="grid grid-cols-1 gap-5 md:grid-cols-[260px_1fr] md:gap-10">
          <div>
            <h3 className="lw-label lw-label-slashes">Permissions</h3>
            <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
              The token is limited to the scopes you tick. Must be a subset of
              your own permissions.
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setPermissions(CARD_PROVISIONING_PRESET)}
              >
                Card provisioning
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setPermissions([])}
              >
                Clear
              </Button>
            </div>
          </div>
          <div className="space-y-6">
            {permissionGroups.map(group => (
              <div key={group.label} className="space-y-1.5">
                <p className="lw-label text-[11px] text-subtle">
                  {group.label}
                </p>
                <div className="grid grid-cols-1 gap-x-4 sm:grid-cols-2">
                  {group.permissions.map(permission => {
                    const id = `perm-${permission}`
                    return (
                      <label
                        key={permission}
                        htmlFor={id}
                        className="flex min-h-11 cursor-pointer select-none items-center gap-3 text-[15px]"
                      >
                        <Checkbox
                          id={id}
                          checked={permissions.includes(permission)}
                          onCheckedChange={checked =>
                            togglePermission(permission, checked === true)
                          }
                        />
                        {PERMISSION_LABELS[permission]}
                      </label>
                    )
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>

        <Separator />

        <div className="grid grid-cols-1 gap-5 md:grid-cols-[260px_1fr] md:gap-10">
          <div>
            <h3 className="lw-label lw-label-slashes">Expiration</h3>
            <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
              From 1 minute to 30 days. A token can be revoked by its token ID,
              but prefer short lifetimes: a leaked token works until it expires
              or is revoked.
            </p>
          </div>
          <div className="space-y-3">
            <Select value={expiryPreset} onValueChange={setExpiryPreset}>
              <SelectTrigger id="device-token-expiry" className="sm:w-[240px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {EXPIRY_PRESETS.map(p => (
                  <SelectItem key={p.value} value={p.value}>
                    {p.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {expiryPreset === 'custom' && (
              <div className="animate-field-in space-y-2">
                <Input
                  placeholder="e.g. 12h, 3d, 90m"
                  value={customExpiry}
                  onChange={e => setCustomExpiry(e.target.value)}
                  className="sm:w-[240px]"
                />
                <p className="text-[13px] text-subtle [&>code]:font-mono [&>code]:text-muted-foreground">
                  A duration like <code>12h</code>, <code>3d</code>, or a number
                  of seconds.
                </p>
              </div>
            )}
          </div>
        </div>

        <Separator />

        <div className="flex justify-end">
          <Button
            disabled={!canGenerate}
            onClick={handleGenerate}
            className="w-full sm:w-auto"
          >
            {generating ? (
              <>
                <Spinner size={16} />
                Generating…
              </>
            ) : (
              <>
                <KeyRound aria-hidden />
                Generate token
              </>
            )}
          </Button>
        </div>

        {isAdmin && (
          <>
            <Separator />
            <RevokeDeviceToken />
          </>
        )}
      </div>
    </div>
  )
}
