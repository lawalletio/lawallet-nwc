'use client'

import { useEffect, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import {
  AlertTriangle,
  Copy,
  Link2,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  ShieldCheck,
  Star,
  Unlink
} from 'lucide-react'
import { toast } from 'sonner'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Badge } from '@/components/ui/badge'
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger
} from '@/components/ui/tooltip'
import { Button, buttonVariants } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Spinner } from '@/components/ui/spinner'
import { AdminTopbar } from '@/components/admin/admin-topbar'
import { MergeDialog } from '@/components/admin/account/merge-dialog'
import { EmailsSection } from '@/components/admin/account/emails-section'
import { PasskeysSection } from '@/components/wallet/settings/passkeys-section'
import { ConnectedApps } from '@/components/oauth/connected-apps'
import { DeviceTokensTab } from '@/components/admin/account/device-tokens-tab'
import { Role, hasRole } from '@/lib/auth/permissions'
import { useAuth } from '@/components/admin/auth-context'
import { useAccount } from '@/lib/client/hooks/use-account'
import { useNostrProfile } from '@/lib/client/nostr-profile'
import {
  formatRelativeTime,
  npubInitials,
  toNpub,
  truncateNpub
} from '@/lib/client/format'
import type { NostrIdentitySummary } from '@/lib/validation/schemas'
import { copyText } from '@/components/ui/copy-text'

const ACCOUNT_TABS = [
  { tab: 'login', label: 'Login methods' },
  { tab: 'apps', label: 'Connected apps' },
  { tab: 'device-tokens', label: 'Device tokens' }
]

/**
 * One panel of the account page: the kit's card with a mono eyebrow, a
 * sentence, then its rows.
 */
function Panel({
  title,
  description,
  children
}: {
  title: string
  description: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <section className="lw-card rounded-3xl p-5 sm:p-7">
      <h2 className="lw-label lw-label-slashes">{title}</h2>
      <p className="mt-3 max-w-prose text-sm leading-relaxed text-muted-foreground">
        {description}
      </p>
      <div className="mt-5">{children}</div>
    </section>
  )
}

/**
 * `/admin/account` — the signed-in user's own login methods: linked Nostr
 * identities (primary/rename/unlink), passkeys, the server-custodied secret
 * key (when present), and the link-or-merge flow for absorbing another
 * account. Tabs (`?tab=`): login methods, connected apps, and — for OPERATOR
 * and up — device tokens for the card apps.
 */
export function AccountScreen() {
  const { requestSigner, refreshSession, role } = useAuth()
  const router = useRouter()
  const searchParams = useSearchParams()
  // Device tokens delegate the caller's own RBAC to a card app, so the tab only
  // exists for roles that hold card permissions (OPERATOR and up).
  const tabs = ACCOUNT_TABS.filter(
    t => t.tab !== 'device-tokens' || (role && hasRole(role, Role.OPERATOR))
  )
  const requestedTab = searchParams.get('tab')
  const activeTab = tabs.some(t => t.tab === requestedTab)
    ? requestedTab
    : tabs[0].tab
  const {
    account,
    identities,
    loading,
    error,
    refetch,
    setPrimary,
    renameIdentity,
    unlinkIdentity,
    updating,
    unlinking
  } = useAccount()

  const [mergeOpen, setMergeOpen] = useState(false)
  const [mergeInitialTab, setMergeInitialTab] = useState<'nostr' | 'passkey'>(
    'nostr'
  )
  const [mergeHint, setMergeHint] = useState<string | undefined>(undefined)
  const [mergeTicket, setMergeTicket] = useState<string | undefined>(undefined)

  // An email-link confirmation for an email that signs in to another account
  // lands here with `#merge=<ticket>`: open the wizard straight at preview.
  useEffect(() => {
    const ticket = new URLSearchParams(window.location.hash.slice(1)).get(
      'merge'
    )
    if (!ticket) return
    window.history.replaceState(
      null,
      '',
      window.location.pathname + window.location.search
    )
    setMergeTicket(ticket)
    setMergeHint(
      'That email signs in to another account. Review and merge it into this one.'
    )
    setMergeOpen(true)
  }, [])
  const [renameTarget, setRenameTarget] = useState<NostrIdentitySummary | null>(
    null
  )
  const [renameValue, setRenameValue] = useState('')
  const [unlinkTarget, setUnlinkTarget] = useState<NostrIdentitySummary | null>(
    null
  )

  function openMergeDialog(tab: 'nostr' | 'passkey', hint?: string) {
    setMergeInitialTab(tab)
    setMergeHint(hint)
    setMergeOpen(true)
  }

  async function handleMakePrimary(identity: NostrIdentitySummary) {
    try {
      const sessionRefreshed = await setPrimary(identity.pubkey)
      if (!sessionRefreshed) {
        // Signer-less session: the server-side switch succeeded but the
        // session token still presents the old primary. Unlock a signer and
        // re-mint so the visible npub/avatar flip right away; if the user
        // dismisses the dialog, be honest about when it will take effect.
        try {
          const signer = await requestSigner()
          await refreshSession(signer)
        } catch {
          toast.info(
            'Primary updated — the new identity shows after your next sign-in'
          )
          return
        }
      }
      toast.success('Primary identity updated')
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Could not update primary identity'
      )
    }
  }

  async function handleRename() {
    if (!renameTarget) return
    try {
      await renameIdentity(renameTarget.pubkey, renameValue.trim() || null)
      toast.success('Identity renamed')
      setRenameTarget(null)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Rename failed')
    }
  }

  async function handleUnlink() {
    if (!unlinkTarget) return
    try {
      await unlinkIdentity(unlinkTarget.pubkey)
      toast.success('Identity unlinked')
    } catch (err) {
      // The server rejects unlinking the primary or the last identity (409)
      // with an explanatory message — surface it instead of a generic error.
      toast.error(err instanceof Error ? err.message : 'Unlink failed')
    } finally {
      setUnlinkTarget(null)
    }
  }

  return (
    <div className="flex flex-col">
      <AdminTopbar
        title="Account settings"
        subtitle="The identities and login methods that open this account"
        tabs={tabs.map(t => ({
          label: t.label,
          active: activeTab === t.tab,
          onClick: () => router.push(`/admin/account?tab=${t.tab}`)
        }))}
      />

      {activeTab === 'device-tokens' && <DeviceTokensTab />}

      {activeTab === 'apps' && (
        <div className="flex w-full max-w-3xl animate-fade flex-col gap-5 px-4 py-6 sm:px-6">
          {/* ── Connected apps (MCP / OAuth grants) ──────────────────── */}
          <Panel
            title="Connected apps"
            description="AI assistants and other apps you allowed to use this account."
          >
            <ConnectedApps />
          </Panel>
        </div>
      )}

      {activeTab === 'login' && (
        <div className="stagger-in flex w-full max-w-3xl flex-col gap-5 px-4 py-6 sm:px-6">
          {error && !account ? (
            <div
              role="alert"
              className="lw-tint lw-tint-danger flex flex-col items-center gap-4 rounded-3xl px-6 py-10 text-center"
            >
              <span className="flex size-12 items-center justify-center rounded-full bg-danger/14 text-danger">
                <AlertTriangle className="size-5" aria-hidden />
              </span>
              <div className="flex flex-col gap-1.5">
                <h2 className="text-lg font-semibold tracking-tight">
                  Couldn&apos;t load your account
                </h2>
                <p className="text-sm text-muted-foreground">{error.message}</p>
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => void refetch()}
              >
                <RefreshCw aria-hidden />
                Retry
              </Button>
            </div>
          ) : (
            <>
              {/* ── Nostr identities ─────────────────────────────────────── */}
              <Panel
                title="Nostr identities"
                description="Public keys linked to this account. Any of them can sign you in; the primary one is how the platform presents you."
              >
                {loading ? (
                  <div className="flex min-h-20 items-center justify-center">
                    <Spinner size={24} />
                  </div>
                ) : (
                  <div className="-mx-2 flex flex-col sm:-mx-3">
                    {identities.map(identity => (
                      <IdentityRow
                        key={identity.pubkey}
                        identity={identity}
                        busy={updating || unlinking}
                        onMakePrimary={() => void handleMakePrimary(identity)}
                        onRename={() => {
                          setRenameTarget(identity)
                          setRenameValue(identity.label ?? '')
                        }}
                        onUnlink={() => setUnlinkTarget(identity)}
                      />
                    ))}
                  </div>
                )}
              </Panel>

              {/* ── Passkeys ─────────────────────────────────────────────── */}
              <Panel
                title="Passkeys"
                description="Sign in with Face ID, Touch ID, or your device screen lock — no keys to paste."
              >
                <div className="space-y-3">
                  <PasskeysSection
                    onDuplicatePasskey={() =>
                      openMergeDialog(
                        'passkey',
                        'That passkey already belongs to another account. Prove it below to merge the two accounts into this one.'
                      )
                    }
                  />
                </div>
              </Panel>

              {/* ── Emails ───────────────────────────────────────────────── */}
              <Panel
                title="Emails"
                description="Sign in with a magic link sent to any of these addresses. The server keeps a sign-in key for email access."
              >
                <EmailsSection />
              </Panel>

              {/* ── Link / merge another account ─────────────────────────── */}
              <Panel
                title="Link another account"
                description="Merge another Nostr account or key into this one — prove you control it by signing or with its passkey. To merge an email account, add its email above."
              >
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => openMergeDialog('nostr')}
                >
                  <Link2 aria-hidden />
                  Link / merge account
                </Button>
              </Panel>
            </>
          )}
        </div>
      )}

      <MergeDialog
        open={mergeOpen}
        onOpenChange={open => {
          setMergeOpen(open)
          if (!open) setMergeTicket(undefined)
        }}
        initialTab={mergeInitialTab}
        hint={mergeHint}
        initialMergeTicket={mergeTicket}
      />

      {/* Rename dialog */}
      <Dialog
        open={!!renameTarget}
        onOpenChange={open => {
          if (!open) setRenameTarget(null)
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Rename identity</DialogTitle>
            <DialogDescription className="font-mono text-xs">
              {renameTarget ? truncateNpub(renameTarget.pubkey) : ''}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="identity-label">Label</Label>
            <Input
              id="identity-label"
              value={renameValue}
              onChange={e => setRenameValue(e.target.value)}
              placeholder="e.g. Work key"
              maxLength={64}
            />
            <p className="text-[13px] text-subtle">
              Leave empty to remove the label.
            </p>
          </div>
          <DialogFooter>
            <Button
              type="button"
              className="w-full"
              onClick={() => void handleRename()}
              disabled={updating}
            >
              {updating ? <Spinner size={16} /> : null}
              Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Unlink confirmation */}
      <AlertDialog
        open={!!unlinkTarget}
        onOpenChange={open => {
          if (!open) setUnlinkTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Unlink this identity?</AlertDialogTitle>
            <AlertDialogDescription>
              {unlinkTarget ? `${truncateNpub(unlinkTarget.pubkey)} — ` : ''}
              you will no longer be able to sign in to this account with this
              key. The key itself is untouched.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className={buttonVariants({ variant: 'destructive' })}
              onClick={() => void handleUnlink()}
            >
              {unlinking ? <Spinner size={16} /> : null}
              Unlink
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

function IdentityRow({
  identity,
  busy,
  onMakePrimary,
  onRename,
  onUnlink
}: {
  identity: NostrIdentitySummary
  busy: boolean
  onMakePrimary: () => void
  onRename: () => void
  onUnlink: () => void
}) {
  const { profile } = useNostrProfile(identity.pubkey)

  async function handleCopy() {
    if (await copyText(toNpub(identity.pubkey))) {
      toast.success('npub copied to clipboard')
    } else {
      toast.error('Could not copy')
    }
  }

  return (
    <div className="flex items-center justify-between gap-3 border-b px-2 py-3 lw-hairline last:border-b-0 sm:px-3">
      <div className="flex min-w-0 items-center gap-3">
        <Avatar className="size-[38px] shrink-0">
          {profile?.picture ? (
            <AvatarImage src={profile.picture} alt="" />
          ) : null}
          <AvatarFallback>{npubInitials(identity.pubkey)}</AvatarFallback>
        </Avatar>
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <button
              type="button"
              onClick={handleCopy}
              title="Copy npub"
              className="group flex min-w-0 items-center gap-1.5 rounded-md text-left font-mono text-sm text-foreground transition-colors hover:text-tone-light"
            >
              <span className="truncate">{truncateNpub(identity.pubkey)}</span>
              <Copy
                className="size-3 shrink-0 text-subtle opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
                aria-hidden
              />
            </button>
            {identity.isPrimary && (
              <Badge variant="tone">
                <Star className="size-3 fill-current" aria-hidden />
                Primary
              </Badge>
            )}
            {identity.custodied && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Badge variant="secondary" className="cursor-default">
                    <ShieldCheck className="size-3" aria-hidden />
                    Custodied
                  </Badge>
                </TooltipTrigger>
                <TooltipContent className="max-w-[220px]">
                  This identity&apos;s Nostr secret key (nsec) is stored on this
                  server and unlocked by your passkey. Export it any time to
                  take self-custody.
                </TooltipContent>
              </Tooltip>
            )}
          </div>
          <p className="mt-0.5 truncate text-[13px] text-muted-foreground">
            {identity.label ? `${identity.label} · ` : ''}
            Linked {formatRelativeTime(identity.createdAt)}
          </p>
        </div>
      </div>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            disabled={busy}
            aria-label="Identity actions"
          >
            <MoreHorizontal className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {!identity.isPrimary && (
            <DropdownMenuItem onClick={onMakePrimary}>
              <Star className="size-4" />
              Make primary
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onClick={onRename}>
            <Pencil className="size-4" />
            Rename
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={onUnlink}
            className="text-danger focus:text-danger"
          >
            <Unlink className="size-4" />
            Unlink
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
