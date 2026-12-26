'use client'

import { ProtocolInfoTrigger } from '@/components/wallet/shared/protocol-info'
import {
  PROTOCOL_KEYS,
  PROTOCOL_REFERENCE,
  type ProtocolKey
} from '@/lib/protocols/reference'
import { cn } from '@/lib/utils'

export { PROTOCOL_KEYS, PROTOCOL_REFERENCE }
export type { ProtocolKey }

/**
 * The protocols an address speaks, at a glance. Each chip explains itself on
 * hover and opens the full reference on click.
 *
 * A protocol that could not be determined is drawn as neither on nor off — an
 * unprobed alias is not the same as one that answered "no".
 */
const CHIP =
  'block rounded-pill border px-2 py-1 font-mono text-[10px] font-medium leading-none'
const ON = 'border-success/40 bg-success/14 text-success'

export function ProtocolChips({
  protocols,
  bip353,
  className
}: {
  protocols: Partial<Record<ProtocolKey, boolean | null>>
  /** Shown only when the address publishes BIP-353 DNS instructions. */
  bip353?: boolean
  className?: string
}) {
  return (
    <div className={cn('flex flex-wrap gap-1', className)}>
      {PROTOCOL_KEYS.map(key => {
        const state = protocols[key]
        const unknown = state === null || state === undefined
        return (
          <ProtocolInfoTrigger key={key} protocolKey={key} state={state}>
            <span
              className={cn(
                CHIP,
                state === true && ON,
                state === false &&
                  'border-white/12 bg-white/5 text-subtle line-through decoration-white/40',
                unknown && 'border-dashed border-white/25 text-muted-foreground'
              )}
            >
              {PROTOCOL_REFERENCE[key].label}
            </span>
          </ProtocolInfoTrigger>
        )
      })}
      {bip353 && (
        <ProtocolInfoTrigger protocolKey="bip353" state>
          <span className={cn(CHIP, ON)}>
            {PROTOCOL_REFERENCE.bip353.label}
          </span>
        </ProtocolInfoTrigger>
      )}
    </div>
  )
}
