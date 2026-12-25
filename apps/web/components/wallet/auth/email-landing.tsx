'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
  ArrowRight,
  AtSign,
  Link2Off,
  Lock,
  Mail,
  RotateCw,
  ShieldCheck,
  Sparkles,
  Zap
} from 'lucide-react'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { BrandLogotype } from '@/components/ui/brand-logotype'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { useAuth } from '@/components/admin/auth-context'
import { createNsecSigner } from '@/lib/client/nostr-signer'
import {
  EmailLoginError,
  previewMagicLink,
  verifyEmailLink,
  verifyMagicLink
} from '@/lib/client/email-login-api'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { useTimeout } from '@/lib/client/hooks/use-timeout'
import { npubInitials } from '@/lib/client/format'
import { postAuthPath } from '@/lib/client/pending-activation'
import { useT } from '@/lib/client/i18n'
import { cn } from '@/lib/utils'
import {
  AUTH_BACKDROP,
  ErrorLine,
  riseDelay
} from '@/components/wallet/onboarding/auth-screen'
import type { EmailLoginPreviewResponse } from '@/lib/validation/schemas'

type Phase =
  | { kind: 'loading' }
  | { kind: 'invalid' }
  // The link could not be checked; it may still be good.
  | { kind: 'unchecked' }
  // The operator turned email sign-in off: no link works, new or old.
  | { kind: 'disabled' }
  | { kind: 'preview'; token: string; preview: EmailLoginPreviewResponse }
  | { kind: 'signing'; token: string; preview: EmailLoginPreviewResponse }
  | { kind: 'success'; preview: EmailLoginPreviewResponse; dest: string }
  // "Link this email to my account" links (`ctx=link`)
  | { kind: 'link'; token: string; linking: boolean }
  | { kind: 'linked'; merge: boolean; dest: string }

const REDIRECT_MS = 1600
/**
 * Magic-link landing. Reads the token from the URL fragment, previews WHO is
 * signing in (avatar + name) without consuming the token, and signs in only
 * on an explicit tap — so mail scanners that open links can't burn it.
 * Styled after the brand kit: Night with the tone as light, a mono eyebrow,
 * a heavy two-line headline with the tone on line two, one primary action.
 */
export function EmailLanding() {
  const t = useT().auth.emailLanding
  const router = useRouter()
  const { login } = useAuth()
  const { data: settings } = useSettings()
  const community = settings?.community_name?.trim() || 'LaWallet'
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' })
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  // Read once and keep in a ref: the effect re-runs (StrictMode) after the
  // hash has already been scrubbed below.
  const tokenRef = useRef<string | null | undefined>(undefined)
  // Where sign-in started: `/wallet/auth/email` continues in the wallet,
  // `/admin/auth/email` on the dashboard.
  const contextRef = useRef<'admin' | 'wallet' | 'link'>('admin')
  // Username picked on the landing claim dialog (`claim` in the link).
  const claimRef = useRef<string | null>(null)

  useEffect(() => {
    if (tokenRef.current === undefined) {
      const params = new URLSearchParams(window.location.hash.slice(1))
      tokenRef.current = params.get('token')
      // The link's path is where sign-in started; `ctx=link` marks an
      // email-confirmation link. (`ctx=wallet` is from older links.)
      const ctx = params.get('ctx')
      if (ctx === 'link') contextRef.current = 'link'
      else if (
        ctx === 'wallet' ||
        (!ctx && window.location.pathname.startsWith('/wallet/'))
      )
        contextRef.current = 'wallet'
      const claim = params.get('claim')
      if (claim && /^[a-z0-9]{1,16}$/.test(claim)) claimRef.current = claim
      // Drop the token from the address bar / history right away.
      window.history.replaceState(null, '', window.location.pathname)
    }
    const token = tokenRef.current
    if (!token) {
      setPhase({ kind: 'invalid' })
      return
    }
    // A link token isn't previewable (no account to show yet) — confirm on tap.
    if (contextRef.current === 'link') {
      setPhase({ kind: 'link', token, linking: false })
      return
    }
    let cancelled = false
    previewMagicLink(token)
      .then(preview => {
        if (!cancelled) setPhase({ kind: 'preview', token, preview })
      })
      .catch(err => {
        if (cancelled) return
        const status = err instanceof EmailLoginError ? err.status : undefined
        if (status === 404) return setPhase({ kind: 'disabled' })
        // Only these two are about the link: malformed, or expired and used.
        const badLink = status === 400 || status === 401
        setPhase({ kind: badLink ? 'invalid' : 'unchecked' })
      })
    return () => {
      cancelled = true
    }
  }, [attempt])

  function checkAgain() {
    setPhase({ kind: 'loading' })
    setAttempt(n => n + 1)
  }

  // The token is single-use: once verify succeeds, keep its result so a
  // failed session exchange can be retried without burning a new link.
  const verifiedRef = useRef<{ secretHex: string; isNew: boolean } | null>(null)

  const redirectLater = useTimeout()

  async function handleContinue() {
    if (phase.kind !== 'preview') return
    const { token, preview } = phase
    setError(null)
    setPhase({ kind: 'signing', token, preview })
    try {
      verifiedRef.current ??= await verifyMagicLink(token)
      const { secretHex, isNew } = verifiedRef.current
      await login(createNsecSigner(secretHex), 'email', { secret: secretHex })
      // Only a brand-new signup is offered profile setup; signing in never
      // detours through it, even for a nameless account.
      const dest = claimRef.current
        ? `/admin/addresses/register?username=${claimRef.current}`
        : contextRef.current !== 'wallet'
          ? '/admin'
          : isNew
            ? '/wallet/settings/profile'
            : '/wallet'
      setPhase({ kind: 'success', preview, dest })
      redirectLater(() => router.replace(postAuthPath(dest)), REDIRECT_MS)
    } catch (err) {
      const status = (err as { status?: number }).status
      if (status === 401) {
        setPhase({ kind: 'invalid' })
        return
      }
      setError(err instanceof Error ? err.message : String(err))
      setPhase({ kind: 'preview', token, preview })
    }
  }

  async function handleLinkEmail() {
    if (phase.kind !== 'link') return
    const { token } = phase
    setError(null)
    setPhase({ kind: 'link', token, linking: true })
    try {
      const res = await verifyEmailLink(token)
      // A merge ticket only works for the requesting account's session, so
      // both outcomes head back to that account's settings.
      const dest = res.mergeTicket
        ? `/admin/account?tab=login#merge=${encodeURIComponent(res.mergeTicket)}`
        : '/admin/account?tab=login'
      setPhase({ kind: 'linked', merge: !res.linked, dest })
      redirectLater(() => router.replace(dest), REDIRECT_MS)
    } catch (err) {
      if ((err as { status?: number }).status === 401) {
        setPhase({ kind: 'invalid' })
        return
      }
      setError(err instanceof Error ? err.message : String(err))
      setPhase({ kind: 'link', token, linking: false })
    }
  }

  return (
    // Outside the `(auth)` layout, so the screen brings the wallet's light
    // and its phone-width column itself.
    <div className={cn(AUTH_BACKDROP, 'flex min-h-dvh flex-1 flex-col')}>
      <div className="mx-auto flex w-full max-w-md flex-1 flex-col px-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] pt-[env(safe-area-inset-top)]">
        <header className="animate-fade flex h-[72px] shrink-0 items-center justify-center">
          <BrandLogotype
            width={140}
            height={28}
            alt={community}
            className="h-7 w-auto"
          />
        </header>

        {phase.kind === 'loading' && <LoadingState label={t.checking} />}
        {phase.kind === 'invalid' && <InvalidState />}
        {phase.kind === 'unchecked' && <UncheckedState onRetry={checkAgain} />}
        {phase.kind === 'disabled' && <DisabledState />}
        {(phase.kind === 'preview' || phase.kind === 'signing') && (
          <PreviewState
            preview={phase.preview}
            community={community}
            signing={phase.kind === 'signing'}
            error={error}
            onContinue={handleContinue}
          />
        )}
        {phase.kind === 'success' && (
          <SuccessState
            title={t.success}
            highlight={phase.preview.displayName}
            subtitle={
              phase.dest.startsWith('/admin')
                ? t.redirectingDashboard
                : phase.dest === '/wallet'
                  ? t.redirecting
                  : t.redirectingProfile
            }
          />
        )}
        {phase.kind === 'link' && (
          <LinkConfirmState
            community={community}
            linking={phase.linking}
            error={error}
            onConfirm={handleLinkEmail}
          />
        )}
        {phase.kind === 'linked' && (
          <SuccessState
            title={phase.merge ? t.linkMergeTitle : t.linkedTitle}
            subtitle={phase.merge ? t.redirectingMerge : t.redirectingAccount}
          />
        )}

        <footer className="mt-6 flex items-center justify-center gap-1.5 text-xs text-subtle">
          {t.poweredBy}
          <a
            href="https://lawallet.io"
            target="_blank"
            rel="noreferrer"
            className="font-semibold text-muted-foreground transition-colors hover:text-foreground"
          >
            LaWallet
          </a>
        </footer>
      </div>
    </div>
  )
}

/** The mono eyebrow over a headline: `// MAGIC LINK`. */
function Eyebrow({
  children,
  tone = 'accent'
}: {
  children: React.ReactNode
  tone?: 'accent' | 'muted'
}) {
  return (
    <p
      className={cn(
        'lw-label lw-label-slashes animate-rise',
        tone === 'muted' && 'text-muted-foreground!'
      )}
    >
      {children}
    </p>
  )
}

/** Two lines: what is happening in white, who or where in the tone. */
function Headline({ line1, line2 }: { line1: string; line2?: string | null }) {
  return (
    // Fixed size: the column is phone-width on every screen.
    <h1 className="lw-headline text-[2.5rem]! text-foreground">
      <span className="animate-rise block" style={riseDelay(1)}>
        {line1}
      </span>
      {line2 && (
        <span
          className="animate-rise block break-words text-tone-light"
          style={riseDelay(2)}
        >
          {line2}
        </span>
      )}
    </h1>
  )
}

/** The lead under a headline. */
function Lead({ children }: { children: React.ReactNode }) {
  return (
    <p
      className="animate-rise text-[17px] leading-relaxed text-muted-foreground"
      style={riseDelay(3)}
    >
      {children}
    </p>
  )
}

/** The mark that opens a state: a 64px disc, in the tone or quiet. */
function Mark({
  quiet = false,
  children
}: {
  quiet?: boolean
  children: React.ReactNode
}) {
  return (
    <span
      aria-hidden
      className={cn(
        'animate-pop grid size-16 place-items-center rounded-full [&_svg]:size-7',
        quiet ? 'bg-white/8 text-muted-foreground' : 'lw-tint text-tone-light'
      )}
    >
      {children}
    </span>
  )
}

/** The line under the main action: an error, or the one-time-link note. */
function ActionNote({ error, note }: { error: string | null; note: string }) {
  if (error) {
    return (
      <div className="flex justify-center">
        <ErrorLine>{error}</ErrorLine>
      </div>
    )
  }
  return (
    <p className="flex items-center justify-center gap-1.5 text-center text-[13px] text-subtle">
      <Lock className="size-3.5 shrink-0" />
      {note}
    </p>
  )
}

function LoadingState({ label }: { label: string }) {
  return (
    <main
      className="animate-fade flex flex-1 flex-col items-center justify-center gap-4"
      aria-busy
    >
      <div
        role="progressbar"
        aria-label={label}
        className="h-1.5 w-48 overflow-hidden rounded-pill bg-white/8"
      >
        <div className="h-full w-1/3 animate-progress-indeterminate rounded-pill bg-primary" />
      </div>
      <p className="text-[15px] text-muted-foreground">{label}</p>
    </main>
  )
}

function ProfileAvatar({ preview }: { preview: EmailLoginPreviewResponse }) {
  if (preview.isNew) {
    return (
      <Mark>
        <Sparkles />
      </Mark>
    )
  }
  return (
    <Avatar className="animate-pop size-20 ring-1 ring-white/14">
      {preview.picture && <AvatarImage src={preview.picture} alt="" />}
      <AvatarFallback className="text-xl font-semibold">
        {preview.pubkey
          ? npubInitials(preview.pubkey)
          : preview.email.slice(0, 2).toUpperCase()}
      </AvatarFallback>
    </Avatar>
  )
}

function PreviewState({
  preview,
  community,
  signing,
  error,
  onContinue
}: {
  preview: EmailLoginPreviewResponse
  community: string
  signing: boolean
  error: string | null
  onContinue: () => void
}) {
  const t = useT().auth.emailLanding
  const name = preview.displayName
  const [line1, line2] = preview.isNew
    ? [t.welcomeTo, community]
    : name
      ? [t.welcomeBack, name]
      : [t.signInTo, community]
  const cta = preview.isNew
    ? t.createAccount
    : name
      ? t.continueAs(name)
      : t.continue
  const perks = [
    { icon: Zap, label: t.perks.address },
    { icon: AtSign, label: t.perks.nostr },
    { icon: ShieldCheck, label: t.perks.custody }
  ]

  return (
    <>
      <main className="flex flex-1 flex-col justify-center gap-6 py-8">
        {/* A returning user without a picture gets no initials placeholder;
            new users keep the welcome badge. */}
        {(preview.isNew || preview.picture) && (
          <ProfileAvatar preview={preview} />
        )}

        <div className="flex flex-col gap-4">
          <Eyebrow>{t.eyebrow}</Eyebrow>
          <Headline line1={line1} line2={line2} />
          <Lead>{preview.isNew ? t.newBody : t.returningBody}</Lead>
        </div>

        <div className="animate-rise" style={riseDelay(4)}>
          <span className="inline-flex h-9 max-w-full items-center gap-2 rounded-pill bg-white/8 px-3.5 font-mono text-[13px] text-foreground inset-ring inset-ring-white/12">
            <Mail className="size-3.5 shrink-0 text-tone-light" />
            <span className="truncate">{preview.email}</span>
          </span>
        </div>

        {preview.isNew && (
          <ul
            className="lw-card animate-rise flex flex-col divide-y divide-white/8 rounded-3xl"
            style={riseDelay(4)}
          >
            {perks.map(({ icon: Icon, label }) => (
              <li key={label} className="flex items-center gap-3 p-4">
                <span
                  aria-hidden
                  className="grid size-10 shrink-0 place-items-center rounded-full bg-white/8 text-tone-light"
                >
                  <Icon className="size-5" />
                </span>
                <span className="text-[15px] leading-snug text-foreground">
                  {label}
                </span>
              </li>
            ))}
          </ul>
        )}
      </main>

      <div className="animate-rise flex flex-col gap-3" style={riseDelay(4)}>
        <Button
          size="lg"
          className="group w-full"
          disabled={signing}
          onClick={onContinue}
        >
          {signing ? (
            <>
              <Spinner size={16} />
              {t.signingIn}
            </>
          ) : (
            <>
              <span className="truncate">{cta}</span>
              <ArrowRight className="transition-transform group-hover:translate-x-0.5" />
            </>
          )}
        </Button>
        <ActionNote error={error} note={t.oneTime} />
      </div>
    </>
  )
}

function SuccessState({
  title,
  highlight,
  subtitle
}: {
  title: string
  highlight?: string | null
  subtitle: string
}) {
  return (
    <main
      className="flex flex-1 flex-col items-center justify-center gap-8 text-center"
      role="status"
    >
      {/* Success is the green of a confirmation, with its check. */}
      <span className="animate-success-pop grid size-24 place-items-center rounded-full bg-success/14 text-success inset-ring inset-ring-success/40">
        <svg viewBox="0 0 52 52" className="size-12" fill="none" aria-hidden>
          <path
            d="M14 27 L23 36 L39 18"
            stroke="currentColor"
            strokeWidth="4"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="animate-[draw-check_300ms_var(--lw-ease-out)_300ms_forwards] [stroke-dasharray:48] [stroke-dashoffset:48]"
          />
        </svg>
      </span>

      <div className="flex flex-col gap-4">
        <Headline line1={title} line2={highlight} />
        <Lead>{subtitle}</Lead>
      </div>

      <div className="h-1.5 w-40 overflow-hidden rounded-pill bg-white/8">
        <div
          className="h-full origin-left rounded-pill bg-primary"
          style={{ animation: `grow-x ${REDIRECT_MS}ms linear both` }}
        />
      </div>
    </main>
  )
}

function LinkConfirmState({
  community,
  linking,
  error,
  onConfirm
}: {
  community: string
  linking: boolean
  error: string | null
  onConfirm: () => void
}) {
  const t = useT().auth.emailLanding
  return (
    <>
      <main className="flex flex-1 flex-col justify-center gap-6 py-8">
        <Mark>
          <Mail />
        </Mark>
        <div className="flex flex-col gap-4">
          <Eyebrow>{t.linkEyebrow}</Eyebrow>
          <Headline line1={t.linkTitle} line2={community} />
          <Lead>{t.linkBody}</Lead>
        </div>
      </main>
      <div className="animate-rise flex flex-col gap-3" style={riseDelay(4)}>
        <Button
          size="lg"
          className="group w-full"
          disabled={linking}
          onClick={onConfirm}
        >
          {linking ? (
            <>
              <Spinner size={16} />
              {t.linking}
            </>
          ) : (
            <>
              {t.linkCta}
              <ArrowRight className="transition-transform group-hover:translate-x-0.5" />
            </>
          )}
        </Button>
        <ActionNote error={error} note={t.oneTime} />
      </div>
    </>
  )
}

/** The link did not open anything: why, and the one way on. */
function ProblemState({
  icon,
  eyebrow,
  title,
  body,
  action
}: {
  icon: React.ReactNode
  eyebrow: string
  title: string
  body: string
  action: React.ReactNode
}) {
  return (
    <>
      <main className="flex flex-1 flex-col justify-center gap-6 py-8">
        <Mark quiet>{icon}</Mark>
        <div className="flex flex-col gap-4">
          <Eyebrow tone="muted">{eyebrow}</Eyebrow>
          <Headline line1={title} />
          <Lead>{body}</Lead>
        </div>
      </main>
      <div className="animate-rise" style={riseDelay(4)}>
        {action}
      </div>
    </>
  )
}

function InvalidState() {
  const t = useT().auth.emailLanding
  return (
    <ProblemState
      icon={<Link2Off />}
      eyebrow={t.invalidEyebrow}
      title={t.invalidTitle}
      body={t.invalidBody}
      action={
        <Button asChild size="lg" className="w-full">
          <Link href="/wallet/login">
            {t.requestNew}
            <ArrowRight />
          </Link>
        </Button>
      }
    />
  )
}

function DisabledState() {
  const t = useT().auth.emailLanding
  return (
    <ProblemState
      icon={<Link2Off />}
      eyebrow={t.invalidEyebrow}
      title={t.disabledTitle}
      body={t.disabledBody}
      action={
        <Button asChild size="lg" className="w-full">
          <Link href="/wallet/login">
            {t.goToSignIn}
            <ArrowRight />
          </Link>
        </Button>
      }
    />
  )
}

function UncheckedState({ onRetry }: { onRetry: () => void }) {
  const t = useT().auth.emailLanding
  return (
    <ProblemState
      icon={<RotateCw />}
      eyebrow={t.eyebrow}
      title={t.uncheckedTitle}
      body={t.uncheckedBody}
      action={
        <Button size="lg" className="w-full" onClick={onRetry}>
          {t.checkAgain}
        </Button>
      }
    />
  )
}
