'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Check,
  Copy
} from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { BrandSymbol } from '@/components/ui/brand-symbol'
import { cn } from '@/lib/utils'

/**
 * Centered Lightning Address display: a pill that copies the address on click
 * (the trailing icon flips to a check / alert for 3s), with the username as
 * the predominant part and the `@`/domain de-emphasized in their own colors.
 *
 * Shared between the admin dashboard (`/admin`) and the per-address edit page
 * so both render the exact same address treatment. Pass `configureHref` to
 * reveal a "Configure" shortcut below the pill for 4s after a click — the
 * dashboard uses it; the edit page omits it (you're already configuring).
 */
export function LightningAddressHero({
  address,
  label = 'Your Lightning Address',
  configureHref
}: {
  address: string
  /** Eyebrow label above the pill. Pass an empty string to hide it. */
  label?: string
  /** When set, clicking the pill reveals a "Configure" link below for 4s. */
  configureHref?: string
}) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'error'>(
    'idle'
  )
  const [showConfigure, setShowConfigure] = useState(false)
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const configureTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(
    () => () => {
      if (copiedTimer.current) clearTimeout(copiedTimer.current)
      if (configureTimer.current) clearTimeout(configureTimer.current)
    },
    []
  )

  const needsDomainSetup = address.endsWith('@undefined')
  const displayAddress = needsDomainSetup
    ? address.replace(/@undefined$/, '@…')
    : address
  // Split into username / @ / domain so the username reads as the predominant
  // part, with the @ and domain de-emphasized in their own colors.
  const atIndex = displayAddress.indexOf('@')
  const namePart =
    atIndex >= 0 ? displayAddress.slice(0, atIndex) : displayAddress
  const domainPart = atIndex >= 0 ? displayAddress.slice(atIndex + 1) : ''

  // Reflect the copy outcome in the trailing icon for 3s: check on success,
  // an alert on failure.
  function markCopyResult(result: 'copied' | 'error') {
    setCopyState(result)
    if (copiedTimer.current) clearTimeout(copiedTimer.current)
    copiedTimer.current = setTimeout(() => setCopyState('idle'), 3000)
  }

  function handleClick() {
    // Reveal the Configure link for 4s (only when a target is provided).
    if (configureHref) {
      setShowConfigure(true)
      if (configureTimer.current) clearTimeout(configureTimer.current)
      configureTimer.current = setTimeout(() => setShowConfigure(false), 4000)
    }

    const text = address
    if (!navigator.clipboard?.writeText) {
      // Fallback for non-secure contexts.
      try {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        const ok = document.execCommand('copy')
        document.body.removeChild(ta)
        if (ok) {
          toast.success('Copied to clipboard')
          markCopyResult('copied')
        } else {
          toast.error('Copy failed')
          markCopyResult('error')
        }
      } catch {
        toast.error('Copy failed')
        markCopyResult('error')
      }
      return
    }
    navigator.clipboard.writeText(text).then(
      () => {
        toast.success('Copied to clipboard')
        markCopyResult('copied')
      },
      () => {
        toast.error('Copy failed')
        markCopyResult('error')
      }
    )
  }

  return (
    <div className="flex w-full flex-col items-center gap-3 text-center">
      {label && <p className="lw-label">{label}</p>}
      <button
        type="button"
        onClick={handleClick}
        aria-label="Copy your Lightning Address"
        className="lw-glass group inline-flex h-14 max-w-full items-center gap-3 rounded-pill px-5 text-foreground transition-[transform,translate,scale,rotate,background-color] hover:bg-white/10 active:scale-[0.96] active:duration-80"
      >
        <BrandSymbol
          name="lightning"
          className="size-4 text-lw-lightning-light"
        />
        <span className="truncate text-lg tracking-tight sm:text-xl">
          <span className="font-semibold text-foreground">{namePart}</span>
          {domainPart && (
            <>
              <span className="font-semibold text-tone-light">@</span>
              <span className="font-medium text-muted-foreground">
                {domainPart}
              </span>
            </>
          )}
        </span>
        {/* Copy → Check (success) / alert (failure), cross-faded in place
            so the pill width stays stable. */}
        <span className="relative size-4 shrink-0">
          <Copy
            className={cn(
              'absolute inset-0 size-4 text-muted-foreground transition-[transform,translate,scale,rotate,opacity,color] duration-200 group-hover:text-foreground',
              copyState === 'idle'
                ? 'scale-100 opacity-100'
                : 'scale-75 opacity-0'
            )}
          />
          <Check
            className={cn(
              'absolute inset-0 size-4 text-success transition-[transform,translate,scale,rotate,opacity] duration-200',
              copyState === 'copied'
                ? 'scale-100 opacity-100'
                : 'scale-75 opacity-0'
            )}
          />
          <AlertCircle
            className={cn(
              'absolute inset-0 size-4 text-danger transition-[transform,translate,scale,rotate,opacity] duration-200',
              copyState === 'error'
                ? 'scale-100 opacity-100'
                : 'scale-75 opacity-0'
            )}
          />
        </span>
      </button>

      {/* Configure shortcut: slides + fades in on click, stays 4s, then leaves.
          grid-rows 0fr→1fr gives a smooth height transition with no magic
          max-height; the inner link adds a slight vertical slide. */}
      {configureHref && (
        <div
          className={cn(
            '-mt-1 grid w-full justify-items-center transition-[grid-template-rows,opacity] duration-200 ease-out',
            showConfigure
              ? 'grid-rows-[1fr] opacity-100'
              : 'grid-rows-[0fr] opacity-0'
          )}
        >
          <div className="overflow-hidden">
            <Link
              href={configureHref}
              tabIndex={showConfigure ? 0 : -1}
              aria-hidden={!showConfigure}
              className={cn(
                'inline-flex h-8 items-center gap-1 px-2 text-[13px] font-semibold text-tone-light underline-offset-4 transition-transform duration-200 ease-out hover:underline',
                showConfigure ? 'translate-y-0' : '-translate-y-1'
              )}
            >
              Configure
              <ArrowRight className="size-3.5" />
            </Link>
          </div>
        </div>
      )}

      {needsDomainSetup && (
        <Badge variant="warning">
          <AlertTriangle className="size-3" />
          Needs domain setup
        </Badge>
      )}
    </div>
  )
}
