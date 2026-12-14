'use client'

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useSearchParams } from 'next/navigation'
import dynamic from 'next/dynamic'
import {
  AlertTriangle,
  Ban,
  Check,
  Globe,
  LogIn,
  RefreshCw
} from 'lucide-react'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { BrandLogotype } from '@/components/ui/brand-logotype'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Spinner } from '@/components/ui/spinner'
import { useAuth } from '@/components/admin/auth-context'
import { Role } from '@/lib/auth/permissions'
import { npubInitials, truncateNpub } from '@/lib/client/format'
import { useNostrProfile } from '@/lib/client/nostr-profile'
import { useBrandLogotypes } from '@/lib/client/hooks/use-brand'
import { useRemoteWallets } from '@/lib/client/hooks/use-remote-wallets'
import {
  WalletAccessPicker,
  defaultWalletSelection,
  walletSelectionValid,
  type WalletSelection
} from '@/components/oauth/wallet-access-picker'
import {
  checkAuthorizeRequest,
  submitAuthorizeDecision,
  type AuthorizeRequestCheck,
  type AuthorizeRequestDetails
} from '@/lib/client/oauth-api'
import {
  DEFAULT_OAUTH_SCOPES,
  OAUTH_SCOPES,
  type OAuthScope
} from '@/lib/oauth/constants'
import { cn } from '@/lib/utils'
import { ScopeOptions } from '@/components/oauth/scope-options'
import {
  SpendLimitField,
  parseSpendLimit,
  spendLimitValid
} from '@/components/oauth/spend-limit-field'

// Only shown when the visitor is signed out and chooses to sign in.
const LoginModal = dynamic(
  () => import('@/components/admin/login-modal').then(m => m.LoginModal),
  { ssr: false }
)

const SWITCH_ACCOUNT_CONFIRM =
  'Sign out to use a different account? If you signed in with a secret key, make sure you have a copy: it is removed from this browser.'

const LOOPBACK_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i

const HEADING =
  'text-balance text-center text-[26px] font-extrabold leading-[1.1] tracking-tight text-foreground'

/**
 * Sites of the MCP hosts we know, matched on the name a local or native-app
 * client registers (Claude Code redirects to localhost, Claude Desktop to
 * claude://). Only picks an icon: the name is still a claim, and the redirect
 * host shown below stays what the user should judge by.
 */
const KNOWN_CLIENT_SITES: [RegExp, string][] = [
  [/claude/i, 'claude.ai'],
  [/chatgpt|openai|codex/i, 'chatgpt.com'],
  [/cursor/i, 'cursor.com']
]

/**
 * The connecting app's icon. A web redirect names the site the code goes to,
 * so that site's own favicon is honest; anything else falls back to a known
 * host by name, else null (the initial is shown instead).
 */
export function clientIconSrc(details: AuthorizeRequestDetails): string | null {
  const host = details.redirectHost
  if (details.redirectUri.startsWith('https://') && !LOOPBACK_HOST.test(host)) {
    return `https://${host}/favicon.ico`
  }
  const site = KNOWN_CLIENT_SITES.find(([name]) =>
    name.test(details.client.name)
  )?.[1]
  return site ? `https://${site}/favicon.ico` : null
}

// assign() runs a javascript: URL on this origin, where the session lives.
// The server only returns registered redirect URIs whose scheme it vetted;
// this is the backstop at the sink.
function isNavigable(url: string): boolean {
  try {
    return !['javascript:', 'data:', 'vbscript:'].includes(
      new URL(url).protocol
    )
  } catch {
    return false
  }
}

/**
 * `/oauth/authorize` — the OAuth consent screen an MCP client (Claude,
 * ChatGPT, Cursor…) sends the user to. Validates the request, has the user
 * sign in in place (the query string never leaves the URL), then records
 * Approve/Deny and follows the redirect the server returns. An invalid
 * request is shown here and never redirected.
 */
export function ConsentScreen() {
  const searchParams = useSearchParams()
  const query = searchParams.toString()
  const { status, logout } = useAuth()
  const [check, setCheck] = useState<AuthorizeRequestCheck | null>(null)
  const [loginOpen, setLoginOpen] = useState(false)
  // Mount on first open and keep it mounted so closes still animate out.
  const [loginMounted, setLoginMounted] = useState(false)
  const openLogin = () => {
    setLoginMounted(true)
    setLoginOpen(true)
  }

  useEffect(() => {
    let cancelled = false
    void checkAuthorizeRequest(query).then(result => {
      if (!cancelled) setCheck(result)
    })
    return () => {
      cancelled = true
    }
  }, [query])

  function switchAccount() {
    if (!window.confirm(SWITCH_ACCOUNT_CONFIRM)) return
    logout()
    openLogin()
  }

  let content: ReactNode = <Loading />
  if (check && !check.ok) {
    content = (
      <InvalidRequest error={check.error} description={check.description} />
    )
  } else if (check?.ok && status === 'unauthenticated') {
    content = <SignedOut details={check.details} onSignIn={openLogin} />
  } else if (check?.ok && status === 'authenticated') {
    content = (
      <ConsentForm
        details={check.details}
        search={searchParams}
        onSwitchAccount={switchAccount}
      />
    )
  }

  return (
    <ConsentCard
      wide={check?.ok === true && status === 'authenticated'}
      details={check?.ok ? check.details : undefined}
    >
      {content}
      {loginMounted && (
        <LoginModal
          open={loginOpen && status === 'unauthenticated'}
          onOpenChange={setLoginOpen}
        />
      )}
    </ConsentCard>
  )
}

/** Suspense fallback for the page while `useSearchParams` resolves. */
export function ConsentFallback() {
  return (
    <ConsentCard>
      <Loading />
    </ConsentCard>
  )
}

function ConsentCard({
  children,
  wide = false,
  details
}: {
  children: ReactNode
  /** The consent form spreads to two columns where the screen allows. */
  wide?: boolean
  /** A valid request: the header shows this instance and the app side by side. */
  details?: AuthorizeRequestDetails
}) {
  return (
    // Night with one soft light from above: the page is about LaWallet
    // itself, so it takes the community's tone.
    <main className="lw-backdrop-soft flex flex-1 flex-col px-4 py-8">
      {/* my-auto centres the card without clipping it on short screens */}
      <Card
        className={cn(
          'animate-pop mx-auto my-auto flex w-full max-w-md flex-col gap-6 p-6 sm:p-7',
          wide && 'lg:max-w-4xl lg:p-9'
        )}
      >
        {details ? (
          <ConnectionHeader details={details} />
        ) : (
          <div className="flex justify-center">
            <BrandLogotype width={128} height={28} className="h-7" />
          </div>
        )}
        {children}
      </Card>
    </main>
  )
}

const ICON_TILE =
  'flex size-14 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-white/8 inset-ring inset-ring-white/14'

/** This instance's mark and the connecting app's icon, linked by dots. */
function ConnectionHeader({ details }: { details: AuthorizeRequestDetails }) {
  const { isotypo, loading } = useBrandLogotypes()
  return (
    <div className="flex items-center justify-center gap-3" aria-hidden>
      <span className={ICON_TILE}>
        {!loading && (
          // eslint-disable-next-line @next/next/no-img-element -- community logo is an external URL
          <img src={isotypo} alt="" className="size-9 object-contain" />
        )}
      </span>
      <span className="flex gap-1">
        {[0, 1, 2].map(i => (
          <span key={i} className="size-1.5 rounded-full bg-white/30" />
        ))}
      </span>
      <ClientIcon details={details} />
    </div>
  )
}

function ClientIcon({ details }: { details: AuthorizeRequestDetails }) {
  const src = clientIconSrc(details)
  const [failed, setFailed] = useState(false)
  const initial = Array.from(details.client.name)[0]?.toUpperCase() ?? '?'
  return (
    <span className={ICON_TILE}>
      {src && !failed ? (
        // eslint-disable-next-line @next/next/no-img-element -- third-party favicon
        <img
          src={src}
          alt=""
          referrerPolicy="no-referrer"
          className="size-9 object-contain"
          onError={() => setFailed(true)}
        />
      ) : (
        <span className="text-xl font-semibold text-muted-foreground">
          {initial}
        </span>
      )}
    </span>
  )
}

function Loading() {
  return (
    <div
      role="status"
      className="flex flex-col items-center gap-3 py-8 text-tone-light"
    >
      <Spinner size={24} />
      <p className="text-sm text-muted-foreground">Checking the request…</p>
    </div>
  )
}

function InvalidRequest({
  error,
  description
}: {
  error: string | null
  description: string
}) {
  return (
    <>
      <h1 className={HEADING}>Can&apos;t connect this app.</h1>
      <Alert variant="destructive">
        <AlertTriangle className="size-4" />
        <AlertTitle>This request is not valid</AlertTitle>
        <AlertDescription>
          <p className="wrap-break-word">{description}</p>
          {error && (
            <p className="mt-1.5 font-mono text-xs text-subtle">{error}</p>
          )}
        </AlertDescription>
      </Alert>
      <p className="text-pretty text-center text-sm leading-snug text-muted-foreground">
        Nothing was authorized. Close this page and start the connection again
        from the app.
      </p>
    </>
  )
}

function SignedOut({
  details,
  onSignIn
}: {
  details: AuthorizeRequestDetails
  onSignIn: () => void
}) {
  return (
    <>
      <h1 className={HEADING}>Connect an app</h1>
      <AppIdentity details={details} />
      <p className="text-pretty text-[15px] leading-snug text-muted-foreground">
        Sign in to see what this app is asking for. Nothing is shared until you
        approve.
      </p>
      <Button type="button" size="lg" className="w-full" onClick={onSignIn}>
        <LogIn />
        Sign in to continue
      </Button>
    </>
  )
}

/**
 * Who is asking. The redirect host leads because it is where the code goes;
 * the name is whatever the client registered, so it is shown as a claim.
 */
function AppIdentity({ details }: { details: AuthorizeRequestDetails }) {
  const host = details.redirectHost || details.redirectUri
  return (
    <div className="lw-inset flex items-start gap-3 rounded-2xl p-4">
      <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-white/8 text-tone-light">
        <Globe aria-hidden className="size-5" />
      </span>
      <div className="min-w-0 space-y-2">
        <p className="lw-label text-[11px]">Request from</p>
        {/* Mono: an address is data, and this is the line to judge by. */}
        <p className="break-all font-mono text-[17px] font-medium leading-tight text-foreground">
          {host}
        </p>
        <p className="wrap-break-word text-[13px] leading-snug text-muted-foreground">
          {LOOPBACK_HOST.test(host) && 'Runs on this computer. '}
          Calls itself{' '}
          {/* bdi: a client-chosen name must not reorder the text around it */}
          <bdi className="font-medium text-foreground">
            “{details.client.name}”
          </bdi>
          . Apps pick their own names, so judge it by the address above.
        </p>
      </div>
    </div>
  )
}

function AccountRow({
  onSwitch,
  disabled
}: {
  onSwitch: () => void
  disabled: boolean
}) {
  const { pubkey } = useAuth()
  const { profile } = useNostrProfile(pubkey)
  const npub = pubkey ? truncateNpub(pubkey) : 'Unknown account'
  const name = profile?.displayName || profile?.name

  return (
    // Stacked on a phone so the name keeps the row's width.
    <div className="lw-inset flex flex-col gap-3 rounded-2xl p-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 items-center gap-3">
        <Avatar className="size-10">
          {profile?.picture && <AvatarImage src={profile.picture} alt="" />}
          <AvatarFallback className="text-xs">
            {npubInitials(pubkey)}
          </AvatarFallback>
        </Avatar>
        <div className="min-w-0">
          <p className="text-[13px] text-muted-foreground">Signed in as</p>
          <p className="truncate text-[15px] font-semibold text-foreground">
            {name || npub}
          </p>
          {name && (
            <p className="truncate font-mono text-xs text-subtle">{npub}</p>
          )}
        </div>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="relative ml-[52px] shrink-0 self-start after:absolute after:-inset-[5px] sm:ml-0 sm:self-auto"
        onClick={onSwitch}
        disabled={disabled}
      >
        Switch account
      </Button>
    </div>
  )
}

function ConsentForm({
  details,
  search,
  onSwitchAccount
}: {
  details: AuthorizeRequestDetails
  search: URLSearchParams
  onSwitchAccount: () => void
}) {
  const { apiClient, role } = useAuth()
  const [selected, setSelected] = useState<OAuthScope[]>(() =>
    details.scopes.filter(scope => DEFAULT_OAUTH_SCOPES.includes(scope))
  )
  const [limitText, setLimitText] = useState(
    String(details.defaultSpendLimitSats)
  )
  const [pending, setPending] = useState<'approve' | 'deny' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<'approved' | 'denied' | null>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const walletList = useRemoteWallets()
  const wallets = walletList.data ?? []
  const walletsReady = walletList.data !== null && walletList.data !== undefined
  // Undefined until the user touches the picker: the default follows the
  // wallet list once it loads (the primary wallet only).
  const [walletChoice, setWalletChoice] = useState<WalletSelection | undefined>(
    undefined
  )
  const walletSelection =
    walletChoice === undefined ? defaultWalletSelection(wallets) : walletChoice

  // After signing in the login dialog's opener is gone, so focus would fall
  // back to <body>; land it on the question instead.
  useEffect(() => {
    headingRef.current?.focus()
  }, [])

  // write and spend both imply read (the server adds it to the grant), so read
  // is always offered and stays ticked and locked while either is chosen.
  const visible = OAUTH_SCOPES.filter(
    scope => scope === 'read' || details.scopes.includes(scope)
  )
  const readLocked = selected.includes('write') || selected.includes('spend')
  const chosen = OAUTH_SCOPES.filter(
    scope => selected.includes(scope) || (scope === 'read' && readLocked)
  )
  const spend = chosen.includes('spend')
  const limit = parseSpendLimit(limitText)
  const limitValid = spendLimitValid(limitText, details.maxSpendLimitSats)
  const canApprove =
    chosen.length > 0 &&
    // Wallets are chosen only for sending payments.
    (!spend ||
      (limitValid && walletsReady && walletSelectionValid(walletSelection)))
  const busy = pending !== null

  function toggle(scope: OAuthScope, checked: boolean) {
    setSelected(prev =>
      checked ? [...prev, scope] : prev.filter(s => s !== scope)
    )
  }

  async function decide(approve: boolean) {
    setPending(approve ? 'approve' : 'deny')
    setError(null)
    try {
      const { redirectTo } = await submitAuthorizeDecision(
        apiClient,
        search,
        approve
          ? {
              approve,
              scopes: chosen,
              ...(spend ? { spendLimitSats: limit } : {}),
              // Without spend the connection reads and invoices on every
              // wallet; the picker only narrows where payments can come from.
              walletIds: spend ? walletSelection : null
            }
          : { approve, scopes: [] }
      )
      if (!isNavigable(redirectTo)) {
        throw new Error('The server returned an invalid redirect address.')
      }
      // Custom-scheme redirects (cursor://…) leave this page open, so say
      // what happened instead of spinning forever; the code is single-use.
      setDone(approve ? 'approved' : 'denied')
      window.location.assign(redirectTo)
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Something went wrong. Please try again.'
      )
      setPending(null)
    }
  }

  if (done) {
    return (
      <div
        role="status"
        className="flex flex-col items-center py-6 text-center"
      >
        {/* The outcome as a mark and a word: green with a check when access
            was given, quiet glass when it was refused. */}
        <span
          className={cn(
            'animate-pop grid size-16 place-items-center rounded-full inset-ring',
            done === 'approved'
              ? 'bg-success/14 text-success inset-ring-success/40'
              : 'bg-white/8 text-muted-foreground inset-ring-white/14'
          )}
        >
          {done === 'approved' ? (
            <Check aria-hidden strokeWidth={2.5} className="size-7" />
          ) : (
            <Ban aria-hidden className="size-7" />
          )}
        </span>
        <p className="mt-5 text-[22px] font-extrabold leading-tight tracking-tight text-foreground">
          {done === 'approved' ? 'Access approved' : 'Request denied'}
        </p>
        <p className="mt-2 max-w-xs text-pretty text-[15px] leading-snug text-muted-foreground">
          Returning you to the app. If nothing happens, you can close this page.
        </p>
      </div>
    )
  }

  return (
    <>
      <h1
        ref={headingRef}
        tabIndex={-1}
        className={cn(HEADING, 'outline-hidden')}
      >
        Allow access to your account?
      </h1>

      {/* One column on phones and tablets; side by side where there is room:
          who is asking and as whom | what it may do and with which wallets. */}
      <div className="grid gap-6 lg:grid-cols-2 lg:gap-9">
        <div className="flex min-w-0 flex-col gap-3">
          <AppIdentity details={details} />
          <AccountRow onSwitch={onSwitchAccount} disabled={busy} />
          <p className="text-pretty px-1 pt-1 text-[13px] leading-snug text-muted-foreground">
            The app will act on this LaWallet instance as you
            {role && role !== Role.USER
              ? `, with your ${role.toLowerCase()} permissions`
              : ''}
            . You can revoke access at any time under Connected apps.
          </p>
        </div>

        <div className="flex min-w-0 flex-col gap-6">
          <ScopeOptions
            legend="It will be able to"
            scopes={visible}
            chosen={chosen}
            readLocked={readLocked}
            disabled={busy}
            onToggle={toggle}
          />

          {spend && (
            <SpendLimitField
              id="spend-limit"
              value={limitText}
              onChange={setLimitText}
              max={details.maxSpendLimitSats}
              disabled={busy}
            />
          )}

          {!spend ? null : walletList.error ? (
            <Alert variant="destructive">
              <AlertTriangle className="size-4" />
              <AlertTitle>Couldn&apos;t load your wallets</AlertTitle>
              <AlertDescription className="flex flex-col items-start gap-2">
                <span className="wrap-break-word">
                  {walletList.error.message}
                </span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void walletList.refetch()}
                >
                  <RefreshCw />
                  Retry
                </Button>
              </AlertDescription>
            </Alert>
          ) : (
            <WalletAccessPicker
              wallets={wallets}
              loading={!walletsReady}
              value={walletSelection}
              onChange={setWalletChoice}
              disabled={busy}
            />
          )}
        </div>
      </div>

      {error && (
        <Alert variant="destructive">
          <AlertTriangle className="size-4" />
          <AlertTitle>Could not complete the request</AlertTitle>
          <AlertDescription className="wrap-break-word">
            {error}
          </AlertDescription>
        </Alert>
      )}

      {/* One primary (Approve) beside a glass Deny, the same weight of
          target so refusing is never the harder tap. */}
      <div className="flex flex-col gap-3 lg:ml-auto lg:w-1/2 lg:pl-[18px]">
        {chosen.length === 0 && (
          <p className="text-center text-[13px] text-muted-foreground">
            Select at least one option to approve.
          </p>
        )}
        <div className="grid grid-cols-2 gap-3">
          <Button
            type="button"
            variant="secondary"
            size="lg"
            onClick={() => void decide(false)}
            disabled={busy}
          >
            {pending === 'deny' && <Spinner size={16} />}
            Deny
          </Button>
          <Button
            type="button"
            size="lg"
            onClick={() => void decide(true)}
            disabled={busy || !canApprove}
          >
            {pending === 'approve' && <Spinner size={16} />}
            Approve
          </Button>
        </div>
      </div>
    </>
  )
}
