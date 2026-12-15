'use client'

import Link from 'next/link'
import { ArrowRight, Forward, Wallet } from 'lucide-react'
import { cn } from '@/lib/utils'

interface AddressRoutingShortcutsProps {
  username: string | null | undefined
  className?: string
}

function addressConfigureHref(
  username: string | null | undefined,
  mode: 'wallet' | 'redirect'
) {
  const query =
    mode === 'redirect'
      ? 'configure=redirect&mode=alias&focus=redirect'
      : 'configure=wallet&mode=custom_nwc&focus=wallet'
  if (!username) return `/admin/addresses?${query}`
  return `/admin/addresses/${encodeURIComponent(username)}?${query}`
}

export function AddressRoutingShortcuts({
  username,
  className
}: AddressRoutingShortcutsProps) {
  const options = [
    {
      label: 'Connect wallet',
      hint: 'Receive straight into a wallet you control.',
      icon: Wallet,
      href: addressConfigureHref(username, 'wallet')
    },
    {
      label: 'Redirect',
      hint: 'Forward payments to another Lightning address.',
      icon: Forward,
      href: addressConfigureHref(username, 'redirect')
    }
  ] as const

  return (
    <div
      className={cn(
        'grid w-full grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-6',
        className
      )}
    >
      {options.map(option => (
        <Link
          key={option.label}
          href={option.href}
          className="lw-card group relative isolate flex min-h-40 flex-col gap-4 overflow-hidden rounded-3xl p-5 text-left transition-transform active:scale-[0.985] active:duration-80 sm:min-h-52 sm:p-6"
        >
          {/* The choice, drawn large and quiet behind the words. */}
          <option.icon
            className="pointer-events-none absolute -bottom-6 -right-4 z-[-1] size-40 stroke-[1.25] text-tone-light opacity-10 transition-[opacity,transform,translate,scale,rotate] duration-200 ease-out group-hover:-translate-y-1 group-hover:opacity-20 sm:size-52"
            aria-hidden
          />
          <span className="flex size-11 items-center justify-center rounded-lg bg-primary/20 text-tone-light">
            <option.icon className="size-5" aria-hidden />
          </span>
          <span className="mt-auto flex flex-col gap-1">
            <span className="flex items-center gap-1.5 text-xl font-bold leading-tight tracking-tight text-foreground">
              {option.label}
              <ArrowRight
                className="size-4 text-subtle transition-[transform,translate,scale,rotate,color] group-hover:translate-x-0.5 group-hover:text-foreground"
                aria-hidden
              />
            </span>
            <span className="text-sm text-muted-foreground">{option.hint}</span>
          </span>
        </Link>
      ))}
    </div>
  )
}

interface AddressRedirectCardProps {
  username: string | null | undefined
  redirect: string
  className?: string
}

/**
 * Status card shown on the admin home when the primary address is already set
 * to forward (mode ALIAS). Replaces the "Connect wallet / Redirect" choice
 * cards: the redirect target is configured, so we surface where it points and
 * link to the config to change or remove it.
 */
export function AddressRedirectCard({
  username,
  redirect,
  className
}: AddressRedirectCardProps) {
  return (
    <Link
      href={addressConfigureHref(username, 'redirect')}
      className={cn(
        'lw-tint group flex w-full items-center gap-4 rounded-3xl p-4 text-left transition-transform active:scale-[0.985] active:duration-80 sm:p-5',
        className
      )}
    >
      <span className="flex size-11 shrink-0 items-center justify-center rounded-lg bg-primary/20 text-tone-light">
        <Forward className="size-5" aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <p className="lw-label text-[11px]">Redirecting to</p>
        <p className="mt-1.5 truncate text-base font-semibold text-foreground sm:text-lg">
          {redirect}
        </p>
      </div>
      <ArrowRight
        className="size-5 shrink-0 text-subtle transition-[transform,translate,scale,rotate,color] group-hover:translate-x-0.5 group-hover:text-foreground"
        aria-hidden
      />
    </Link>
  )
}
