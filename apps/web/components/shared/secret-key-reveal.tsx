'use client'

import { useState } from 'react'
import { Check, Copy, Eye, EyeOff, TriangleAlert } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { cn } from '@/lib/utils'
import { useT } from '@/lib/client/i18n'
import { copyText } from '@/components/ui/copy-text'
import { useTimeout } from '@/lib/client/hooks/use-timeout'

interface SecretKeyRevealProps {
  /** The bech32 nsec (or any secret string) to reveal/copy. */
  nsec: string
  disabled?: boolean
  /**
   * When provided, renders the "I've saved my key" acknowledgment checkbox
   * and reports its state — used by flows that gate a continue button on it.
   */
  confirmed?: boolean
  onConfirmedChange?: (confirmed: boolean) => void
  confirmLabel?: string
}

/**
 * Hidden-by-default secret reveal with copy + optional save-acknowledgment.
 * Shared by the create-account flows and the passkey nsec-export dialog so
 * every place a private key is shown behaves identically.
 */
export function SecretKeyReveal({
  nsec,
  disabled,
  confirmed,
  onConfirmedChange,
  confirmLabel
}: SecretKeyRevealProps) {
  const t = useT()
  const [revealed, setRevealed] = useState(false)
  const [copied, setCopied] = useState(false)
  const resetLater = useTimeout()

  async function handleCopy() {
    if (await copyText(nsec)) {
      setCopied(true)
      toast.success(t.auth.keyCopied)
      resetLater(() => setCopied(false), 2000)
    } else {
      toast.error(t.auth.keyCopyFailed)
    }
  }

  return (
    <div className="space-y-3">
      {/* The key: mono on glass. Until asked for, dots of the same length, so
          the panel keeps its size and the key is not in the page. */}
      <div className="lw-inset flex items-center gap-1 rounded-xl py-1.5 pl-4 pr-1.5">
        <span
          aria-hidden={!revealed}
          className={cn(
            'min-w-0 flex-1 break-all py-1.5 font-mono text-[13px] leading-relaxed text-foreground',
            !revealed && 'select-none blur-xs'
          )}
        >
          {revealed ? nsec : '•'.repeat(nsec.length)}
        </span>
        <button
          type="button"
          onClick={() => setRevealed(v => !v)}
          aria-label={revealed ? t.auth.hideKey : t.auth.revealKey}
          className="grid size-11 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-white/8 hover:text-foreground active:bg-white/14"
        >
          {revealed ? (
            <EyeOff className="size-5" />
          ) : (
            <Eye className="size-5" />
          )}
        </button>
      </div>

      <Button
        type="button"
        variant="secondary"
        onClick={handleCopy}
        className="w-full"
        disabled={disabled}
      >
        {copied ? <Check className="animate-pop text-success" /> : <Copy />}
        {copied ? t.common.copied : t.auth.copyKey}
      </Button>

      {/* The acknowledgment is the warning: amber light, an icon and the
          words, so the colour never carries it alone. */}
      {onConfirmedChange && (
        <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-warning/40 bg-linear-135 from-warning/20 to-warning/4 to-70% p-4 text-sm text-foreground has-disabled:cursor-not-allowed">
          <Checkbox
            checked={confirmed}
            onCheckedChange={v => onConfirmedChange(v === true)}
            disabled={disabled}
          />
          <span className="min-w-0 flex-1 leading-snug">
            {confirmLabel ?? t.auth.savedKeyConfirm}
          </span>
          <TriangleAlert
            aria-hidden
            className="mt-0.5 size-4 shrink-0 text-warning"
          />
        </label>
      )}
    </div>
  )
}
