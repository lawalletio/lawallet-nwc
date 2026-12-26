'use client'

import { useState, type ReactNode } from 'react'
import { Check, ExternalLink } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger
} from '@/components/ui/tooltip'
import {
  PROTOCOL_REFERENCE,
  type ProtocolInfoKey,
  type ProtocolState
} from '@/lib/protocols/reference'
import { useT, type Dict } from '@/lib/client/i18n'
import { cn } from '@/lib/utils'

function protocolStateLabel(state: ProtocolState, t: Dict): string {
  if (state === null || state === undefined) return t.shared.protocol.notChecked
  return state ? t.shared.protocol.supported : t.shared.protocol.notSupported
}

function StateBadge({ state }: { state: ProtocolState }) {
  const t = useT()
  const unknown = state === null || state === undefined
  return (
    <Badge
      variant={state ? 'success' : unknown ? 'outline' : 'secondary'}
      // Not checked is neither on nor off: a dashed rim instead of a solid one.
      className={cn(
        unknown &&
          'border border-dashed border-white/25 text-muted-foreground inset-ring-0'
      )}
    >
      {state ? <Check className="size-3" aria-hidden /> : null}
      {protocolStateLabel(state, t)}
    </Badge>
  )
}

/**
 * Everything a reader might want about one protocol: what it is, what it makes
 * possible, whether this address has it, and where the spec lives.
 */
export function ProtocolInfoDialog({
  protocolKey,
  state,
  detail,
  open,
  onOpenChange
}: {
  protocolKey: ProtocolInfoKey
  state: ProtocolState
  /** This address's specific situation, when there is something to add. */
  detail?: string | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const t = useT()
  const info = PROTOCOL_REFERENCE[protocolKey]
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle>
              <span className="font-mono text-sm">{info.label}</span>{' '}
              <span>· {info.name}</span>
            </DialogTitle>
            <StateBadge state={state} />
          </div>
          <DialogDescription className="text-left">
            {info.summary}
          </DialogDescription>
        </DialogHeader>

        <p className="text-[15px] leading-relaxed text-muted-foreground">
          {info.description}
        </p>

        {detail && (
          <div className="lw-inset rounded-xl p-4">
            <p className="lw-label">{t.shared.protocol.onThisAddress}</p>
            <p className="mt-2 text-[13px] leading-relaxed text-muted-foreground">
              {detail}
            </p>
          </div>
        )}

        <div>
          <p className="lw-label">{t.shared.protocol.useCases}</p>
          <ul className="mt-3 space-y-2">
            {info.useCases.map(useCase => (
              <li
                key={useCase}
                className="flex gap-2 text-[13px] leading-relaxed text-muted-foreground"
              >
                <span aria-hidden className="text-subtle">
                  —
                </span>
                <span>{useCase}</span>
              </li>
            ))}
          </ul>
        </div>

        <div>
          <p className="lw-label">{t.shared.protocol.specification}</p>
          <ul className="mt-3 space-y-2">
            {info.specs.map(spec => (
              <li key={spec.href}>
                <a
                  href={spec.href}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="inline-flex items-center gap-1.5 text-[13px] font-medium text-tone-light underline-offset-4 hover:underline"
                >
                  {spec.label}
                  <ExternalLink className="size-3" aria-hidden />
                </a>
              </li>
            ))}
          </ul>
        </div>
      </DialogContent>
    </Dialog>
  )
}

/**
 * A protocol as an interactive badge: hover for the one-liner, click for the
 * full explanation. Wraps whatever visual the surface wants — a round icon on
 * the address page, a compact chip in the list.
 */
export function ProtocolInfoTrigger({
  protocolKey,
  state,
  detail,
  children,
  className,
  ariaLabel
}: {
  protocolKey: ProtocolInfoKey
  state: ProtocolState
  detail?: string | null
  children: ReactNode
  className?: string
  ariaLabel?: string
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const info = PROTOCOL_REFERENCE[protocolKey]

  return (
    <>
      <TooltipProvider delayDuration={150}>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              onClick={() => setOpen(true)}
              aria-label={
                ariaLabel ??
                t.shared.protocol.openDetails(
                  info.label,
                  protocolStateLabel(state, t)
                )
              }
              className={cn(
                'rounded-pill transition-[transform,translate,scale,rotate,opacity] duration-140 ease-ui hover:opacity-80 active:scale-[0.96] active:duration-80',
                className
              )}
            >
              {children}
            </button>
          </TooltipTrigger>
          <TooltipContent className="max-w-[16rem]">
            <p className="font-medium">
              {info.label} · {info.name}
            </p>
            <p className="mt-1 text-xs opacity-70">{info.summary}</p>
            {/* What is true HERE — who serves it when this address aliases
            another, or why it is off. Worth reading on hover, not only after
            opening the dialog. */}
            {detail && <p className="mt-1 text-xs opacity-70">{detail}</p>}
            <p className="mt-1 text-xs">
              {protocolStateLabel(state, t)} ·{' '}
              {t.shared.protocol.clickForDetails}
            </p>
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
      <ProtocolInfoDialog
        protocolKey={protocolKey}
        state={state}
        detail={detail}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  )
}
