'use client'

import { useEffect, useState, useSyncExternalStore } from 'react'
import {
  Bot,
  ChevronRight,
  CircleAlert,
  ExternalLink,
  Layers,
  RefreshCw,
  ShieldAlert,
  SlidersHorizontal,
  Wallet
} from 'lucide-react'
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
import { Badge } from '@/components/ui/badge'
import { Button, buttonVariants } from '@/components/ui/button'
import { CopyButton } from '@/components/ui/copy-button'
import { Spinner } from '@/components/ui/spinner'
import { useAuth } from '@/components/admin/auth-context'
import { useApi, useMutation } from '@/lib/client/hooks/use-api'
import { formatDateTime, formatRelativeTime } from '@/lib/client/format'
import { GRANTS_PATH, type OAuthGrantSummary } from '@/lib/client/oauth-api'
import { MCP_PATH } from '@/lib/oauth/constants'
import { ManageAppDialog } from '@/components/oauth/manage-app-dialog'

export const MCP_DOCS_URL = 'https://docs.lawallet.io/docs/guides/mcp'

const noSubscription = () => () => {}

// Glass, not cards: this block is mounted inside a host's own panel (the
// wallet's Security screen, the admin Account page), so it never nests a
// card in a card.
/** A value to copy: mono on glass with its copy button. */
const CODE_BOX =
  'flex gap-2 rounded-xl bg-white/5 py-1.5 pl-4 pr-1.5 inset-ring inset-ring-white/14'

/**
 * Ready-to-paste client configs with the canonical URL baked in, so nobody
 * hand-edits a URL into a config file. `--scope user`: the default `local`
 * scope only applies in the directory the command ran in.
 */
export function clientSnippets(mcpUrl: string) {
  return [
    {
      label: 'Claude Code command',
      value: `claude mcp add --transport http --scope user lawallet ${mcpUrl}`
    },
    {
      label: 'Cursor and other mcp.json clients',
      value: JSON.stringify(
        { mcpServers: { lawallet: { type: 'http', url: mcpUrl } } },
        null,
        2
      )
    }
  ]
}

/**
 * Apps (AI assistants over MCP) the signed-in user has authorized, with
 * revoke, plus this instance's MCP URL so they can connect one. Mounted in
 * the wallet Security screen and the admin Account Settings page.
 */
export function ConnectedApps() {
  const { status } = useAuth()
  const { data, loading, error, refetch } = useApi<{
    grants: OAuthGrantSummary[]
  }>(status === 'authenticated' ? GRANTS_PATH : null)
  const revoke = useMutation<undefined, { success: true }>([GRANTS_PATH])
  const [target, setTarget] = useState<OAuthGrantSummary | null>(null)
  const [managing, setManaging] = useState<OAuthGrantSummary | null>(null)
  // Tokens are bound to the canonical MCP URL (from the `endpoint` setting),
  // which can differ from the host this page was opened on, and claude.ai
  // refuses a connector whose URL differs from it. Until the metadata answers,
  // or if it can't, fall back to this origin, read on the client only so
  // hydration never mismatches.
  const [canonicalUrl, setCanonicalUrl] = useState<string | null>(null)
  const originUrl = useSyncExternalStore(
    noSubscription,
    () => `${window.location.origin}${MCP_PATH}`,
    () => ''
  )
  const mcpUrl = canonicalUrl ?? originUrl
  const grants = data?.grants ?? []

  useEffect(() => {
    let cancelled = false
    void fetch('/.well-known/oauth-protected-resource')
      .then(response => (response.ok ? response.json() : null))
      .then(metadata => {
        if (!cancelled && typeof metadata?.resource === 'string') {
          setCanonicalUrl(metadata.resource)
        }
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [])

  async function handleRevoke(grant: OAuthGrantSummary) {
    try {
      await revoke.mutate(
        'del',
        `${GRANTS_PATH}/${encodeURIComponent(grant.id)}`
      )
      toast.success(`Access revoked for ${grant.clientName}`)
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Could not revoke access'
      )
    }
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="lw-inset flex flex-col gap-3 rounded-2xl p-4 sm:p-5">
        <div className="flex items-center justify-between gap-3">
          <span className="lw-label">MCP server URL</span>
          <a
            href={MCP_DOCS_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="-my-3 inline-flex min-h-11 items-center gap-1.5 text-[13px] font-medium text-tone-light underline-offset-4 hover:underline"
          >
            Setup guide
            <ExternalLink aria-hidden className="size-3.5" />
          </a>
        </div>
        <div className={`${CODE_BOX} items-center`}>
          <code className="min-w-0 flex-1 break-all font-mono text-[13px] leading-relaxed text-foreground">
            {mcpUrl}
          </code>
          <CopyButton value={mcpUrl} label="MCP server URL" />
        </div>
        <p className="text-pretty text-[13px] leading-snug text-muted-foreground">
          Add it as a connector in Claude, ChatGPT or Cursor to let an AI
          assistant use your account. You choose what each app may do when you
          connect it.
        </p>
        <details className="group text-[13px] text-muted-foreground">
          <summary className="flex min-h-11 cursor-pointer select-none list-none items-center gap-1.5 font-medium transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
            <ChevronRight
              aria-hidden
              className="size-4 shrink-0 text-subtle transition-transform duration-200 ease-out group-open:rotate-90"
            />
            Setup for Claude Code, Cursor and other clients
          </summary>
          <div className="animate-fade flex flex-col gap-3 pt-1">
            {clientSnippets(mcpUrl).map(snippet => (
              <div key={snippet.label} className="flex flex-col gap-1.5">
                <span>{snippet.label}</span>
                <div className={`${CODE_BOX} items-start`}>
                  <pre className="min-w-0 flex-1 overflow-x-auto py-2 font-mono text-xs leading-relaxed text-foreground">
                    {snippet.value}
                  </pre>
                  <CopyButton value={snippet.value} label={snippet.label} />
                </div>
              </div>
            ))}
            <p className="leading-snug">
              Then sign in when the client asks (in Claude Code: run{' '}
              <code className="font-mono text-foreground">/mcp</code> and pick{' '}
              <code className="font-mono text-foreground">lawallet</code>).
            </p>
          </div>
        </details>
      </div>

      <div className="lw-inset flex flex-col divide-y divide-white/6 overflow-hidden rounded-2xl">
        {error && !data ? (
          <div
            role="alert"
            className="flex flex-col items-start gap-3 p-4 text-sm text-foreground"
          >
            <span className="flex items-start gap-2 leading-snug">
              <CircleAlert
                aria-hidden
                className="mt-0.5 size-4 shrink-0 text-danger"
              />
              <span>Couldn&apos;t load connected apps: {error.message}</span>
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void refetch()}
            >
              <RefreshCw />
              Retry
            </Button>
          </div>
        ) : loading && grants.length === 0 ? (
          <div className="flex min-h-16 items-center justify-center text-tone-light">
            <Spinner size={16} />
          </div>
        ) : grants.length === 0 ? (
          <p className="text-pretty p-4 text-sm leading-snug text-muted-foreground">
            No apps connected yet. To connect one, add the MCP server URL above
            as a connector in Claude or ChatGPT.
          </p>
        ) : (
          grants.map(grant => (
            <div
              key={grant.id}
              className="flex flex-col gap-3 p-4 sm:flex-row sm:items-start sm:justify-between"
            >
              <div className="flex min-w-0 items-start gap-3">
                <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-white/8 text-tone-light">
                  <Bot aria-hidden className="size-5" />
                </span>
                <div className="min-w-0 space-y-2">
                  <p className="wrap-break-word text-base font-semibold leading-snug text-foreground">
                    <bdi>{grant.clientName}</bdi>
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {grant.scopes.map(scope =>
                      scope === 'spend' ? (
                        // Moves funds: amber, an icon and the word.
                        <Badge key={scope} variant="warning">
                          <ShieldAlert aria-hidden className="size-3" />
                          Spend
                          {grant.spendLimitSats !== null &&
                            ` · ${grant.spendLimitSats.toLocaleString()} sats/day`}
                        </Badge>
                      ) : (
                        <Badge
                          key={scope}
                          variant="secondary"
                          className="capitalize"
                        >
                          {scope}
                        </Badge>
                      )
                    )}
                  </div>
                  {/* Wallets only narrow where payments come from. */}
                  {grant.scopes.includes('spend') && (
                    <WalletAccessSummary wallets={grant.wallets} />
                  )}
                  <p className="text-[13px] leading-snug text-subtle">
                    Connected <DateText value={grant.createdAt} />
                    {' · '}
                    {grant.lastUsedAt ? (
                      <>
                        Last used <DateText value={grant.lastUsedAt} />
                      </>
                    ) : (
                      'Not used yet'
                    )}
                  </p>
                </div>
              </div>
              {/* 34px to the eye, 44px to the finger. */}
              <div className="flex shrink-0 items-center gap-2 pl-[52px] sm:pl-0">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="relative after:absolute after:-inset-y-[5px] after:inset-x-0"
                  onClick={() => setManaging(grant)}
                  disabled={revoke.loading}
                  aria-label={`Manage access for ${grant.clientName}`}
                >
                  <SlidersHorizontal />
                  Manage
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="relative text-danger after:absolute after:-inset-y-[5px] after:inset-x-0 hover:text-danger"
                  onClick={() => setTarget(grant)}
                  disabled={revoke.loading}
                  aria-label={`Revoke access for ${grant.clientName}`}
                >
                  Revoke
                </Button>
              </div>
            </div>
          ))
        )}
      </div>

      <ManageAppDialog
        grant={managing}
        onOpenChange={open => {
          if (!open) setManaging(null)
        }}
      />

      <AlertDialog
        open={!!target}
        onOpenChange={open => {
          if (!open) setTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke access?</AlertDialogTitle>
            <AlertDialogDescription>
              <bdi>{target?.clientName}</bdi> is disconnected right away and
              can&apos;t use your account until you connect it again.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className={buttonVariants({ variant: 'destructive' })}
              onClick={() => {
                if (target) void handleRevoke(target)
              }}
            >
              Revoke
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

/** Which wallets a connection reaches, as a compact line under its scopes. */
function WalletAccessSummary({
  wallets
}: {
  wallets: OAuthGrantSummary['wallets']
}) {
  if (wallets === null) {
    return (
      <p className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
        <Layers aria-hidden className="size-3.5 shrink-0" />
        All wallets
      </p>
    )
  }
  if (wallets.length === 0) {
    return (
      <p className="flex items-center gap-1.5 text-[13px] text-danger">
        <CircleAlert aria-hidden className="size-3.5 shrink-0" />
        No wallets: the ones it had were removed
      </p>
    )
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <Wallet aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="sr-only">Wallets:</span>
      {wallets.map(wallet => (
        <Badge key={wallet.id} variant="outline" className="font-normal">
          {wallet.name}
        </Badge>
      ))}
    </div>
  )
}

function DateText({ value }: { value: string }) {
  return (
    <time dateTime={value} title={formatDateTime(value)}>
      {formatRelativeTime(value)}
    </time>
  )
}
