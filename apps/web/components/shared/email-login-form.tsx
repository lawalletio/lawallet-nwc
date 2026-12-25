'use client'

import { useEffect, useState } from 'react'
import { Mail, MailCheck } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { FieldError } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { EmailLoginError, requestMagicLink } from '@/lib/client/email-login-api'
import { useLocale, useT } from '@/lib/client/i18n'
import { cn } from '@/lib/utils'
import type { EmailLoginContext } from '@/lib/validation/schemas'

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const RESEND_COOLDOWN_S = 30

interface EmailLoginFormProps {
  className?: string
  /** Where the magic link should land after sign-in. */
  context?: EmailLoginContext
  /** Username to resume claiming once the magic link signs in. */
  claimUsername?: string
  /** Fires when the form switches to / from its "check your inbox" state. */
  onSentChange?: (sent: boolean) => void
}

/**
 * One form for everybody: type an email, get a magic link. The server signs
 * in a known address and signs up an unknown one when the link is opened.
 */
export function EmailLoginForm({
  className,
  context,
  claimUsername,
  onSentChange
}: EmailLoginFormProps) {
  // Outside the wallet's I18nProvider (admin modal) this is English.
  const copy = useT().auth.emailLogin
  const locale = useLocale()
  const [email, setEmail] = useState('')
  const [sentTo, setSentToState] = useState<string | null>(null)
  function setSentTo(value: string | null) {
    setSentToState(value)
    onSentChange?.(value !== null)
  }
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [cooldown, setCooldown] = useState(0)

  useEffect(() => {
    if (cooldown <= 0) return
    const id = window.setTimeout(() => setCooldown(c => c - 1), 1000)
    return () => window.clearTimeout(id)
  }, [cooldown])

  async function send(target: string) {
    const normalized = target.trim().toLowerCase()
    if (!EMAIL_PATTERN.test(normalized)) {
      setError(copy.invalid)
      return
    }
    setSending(true)
    setError(null)
    try {
      await requestMagicLink(normalized, locale, context, claimUsername)
      setSentTo(normalized)
      setCooldown(RESEND_COOLDOWN_S)
    } catch (err) {
      // Never leave "check your inbox" up after a failed (re)send.
      setSentTo(null)
      // Only a refusal explains itself; the rest is raw technical text.
      const refused = err instanceof EmailLoginError && err.status < 500
      setError(refused ? err.message : copy.failed)
    } finally {
      setSending(false)
    }
  }

  if (sentTo) {
    return (
      <div
        className={cn(
          'lw-inset flex flex-col items-center gap-5 rounded-2xl p-6 text-center',
          className
        )}
        role="status"
      >
        {/* The mark pops and one ring leaves it, once. */}
        <div className="animate-success-pop relative grid size-16 place-items-center">
          <span
            aria-hidden
            className="animate-ring-once absolute inset-0 rounded-full border-2 border-tone-light opacity-0"
          />
          <span className="grid size-16 place-items-center rounded-full bg-primary/16 text-tone-light inset-ring inset-ring-primary/45">
            <MailCheck className="size-7" />
          </span>
        </div>
        <div className="animate-fade-in space-y-1.5">
          <p className="text-xl font-bold tracking-tight text-foreground">
            {copy.checkInbox}
          </p>
          <p className="text-pretty text-[15px] leading-snug text-muted-foreground">
            {copy.sentTo(sentTo)}
          </p>
        </div>
        {error && <FieldError>{error}</FieldError>}
        <div className="animate-fade-in flex w-full flex-col gap-1">
          <Button
            type="button"
            variant="secondary"
            className="w-full tabular-nums"
            disabled={cooldown > 0 || sending}
            onClick={() => send(sentTo)}
          >
            {sending ? (
              <Spinner size={16} />
            ) : cooldown > 0 ? (
              copy.resendIn(cooldown)
            ) : (
              copy.resend
            )}
          </Button>
          <button
            type="button"
            className="min-h-11 rounded-pill px-4 text-[13px] text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline"
            onClick={() => {
              setSentTo(null)
              setError(null)
            }}
          >
            {copy.useDifferent}
          </button>
        </div>
      </div>
    )
  }

  return (
    <form
      className={cn('flex flex-col gap-3', className)}
      onSubmit={e => {
        e.preventDefault()
        void send(email)
      }}
      noValidate
    >
      <label htmlFor="email-login" className="sr-only">
        {copy.label}
      </label>
      <div className="relative">
        <Mail
          aria-hidden
          className="pointer-events-none absolute left-4 top-1/2 size-[18px] -translate-y-1/2 text-subtle"
        />
        <Input
          id="email-login"
          type="email"
          inputMode="email"
          autoComplete="email"
          autoCapitalize="none"
          spellCheck={false}
          placeholder={copy.placeholder}
          value={email}
          onChange={e => {
            setEmail(e.target.value)
            if (error) setError(null)
          }}
          aria-invalid={error ? true : undefined}
          className="pl-11"
        />
      </div>
      {error && <FieldError>{error}</FieldError>}
      <Button
        type="submit"
        size="lg"
        className="w-full"
        disabled={sending || !email.trim()}
      >
        {sending ? (
          <>
            <Spinner size={16} />
            {copy.sending}
          </>
        ) : (
          copy.submit
        )}
      </Button>
    </form>
  )
}
