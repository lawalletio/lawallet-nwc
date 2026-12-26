import { Check, Minus } from 'lucide-react'
import { ProtocolInfoTrigger } from '@/components/wallet/shared/protocol-info'
import {
  PROTOCOL_REFERENCE,
  type ProtocolInfoKey,
  type ProtocolState
} from '@/lib/protocols/reference'
import { cn } from '@/lib/utils'

/**
 * One protocol at a glance: a circled check when it's live, grayed out when
 * it isn't. Everything else — what the protocol does, and why it is or isn't
 * on here — is one click away in the shared protocol dialog.
 *
 * `state` is deliberately tri-state. `null` means "not checked": an aliased
 * address doesn't advertise its capabilities, and rendering it as unsupported
 * would be a claim nobody verified. It reads as off but carries a dashed
 * outline, and the tooltip and dialog say so in words.
 */
export function ProtocolChip({
  protocolKey,
  state,
  detail
}: {
  protocolKey: ProtocolInfoKey
  state: ProtocolState
  detail?: string | null
}) {
  const unknown = state === null || state === undefined
  return (
    <ProtocolInfoTrigger
      protocolKey={protocolKey}
      state={state}
      detail={detail}
    >
      <span
        className={cn(
          'inline-flex h-7 items-center gap-1.5 rounded-pill border pl-1 pr-2.5 text-xs font-semibold',
          state
            ? 'border-success/40 bg-success/14 text-success'
            : unknown
              ? 'border-dashed border-white/25 text-muted-foreground'
              : 'border-white/12 bg-white/5 text-muted-foreground'
        )}
      >
        <span
          className={cn(
            'flex size-[18px] items-center justify-center rounded-full',
            state ? 'bg-success/20' : 'bg-white/10'
          )}
        >
          {state ? (
            <Check className="size-3" aria-hidden />
          ) : (
            <Minus className="size-3" aria-hidden />
          )}
        </span>
        {PROTOCOL_REFERENCE[protocolKey].label}
      </span>
    </ProtocolInfoTrigger>
  )
}
