'use client'

import { useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { copyText } from '@/components/ui/copy-text'
import { useTimeout } from '@/lib/client/hooks/use-timeout'
import { cn } from '@/lib/utils'

/** Copy-to-clipboard button with a transient confirmation. */
export function CopyButton({
  value,
  label,
  className,
  variant = 'ghost',
  size = 'icon'
}: {
  value: string
  /** Used for the accessible name and the toast, e.g. "Payment hash". */
  label: string
  className?: string
  variant?: 'ghost' | 'outline' | 'secondary'
  size?: 'icon' | 'sm'
}) {
  const [copied, setCopied] = useState(false)
  const resetLater = useTimeout()

  async function copy() {
    if (await copyText(value)) {
      setCopied(true)
      resetLater(() => setCopied(false), 1600)
      toast.success(`${label} copied`)
    } else {
      toast.error(`Could not copy ${label.toLowerCase()}`)
    }
  }

  return (
    <Button
      type="button"
      variant={variant}
      // Inline by nature: the 34px disc, with `after:` widening the hit area
      // to 44px so dense rows stay tappable.
      size={size === 'icon' ? 'icon-sm' : size}
      onClick={() => void copy()}
      aria-label={`Copy ${label.toLowerCase()}`}
      className={cn(
        size === 'icon' &&
          'relative shrink-0 after:absolute after:-inset-[5px]',
        className
      )}
    >
      {copied ? (
        <Check data-icon="inline-start" className="animate-pop text-success" />
      ) : (
        <Copy data-icon="inline-start" />
      )}
    </Button>
  )
}
