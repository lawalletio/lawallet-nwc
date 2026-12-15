'use client'

import {
  Eye,
  PencilLine,
  Send,
  ShieldAlert,
  type LucideIcon
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { CheckboxCard } from '@/components/ui/checkbox-card'
import { Fieldset, FieldsetLegend } from '@/components/ui/field'
import type { OAuthScope } from '@/lib/oauth/constants'
import { cn } from '@/lib/utils'

/** How each OAuth scope is described to the user (consent and Connected apps). */
export const SCOPE_COPY: Record<OAuthScope, { label: string; detail: string }> =
  {
    read: {
      label: 'View balances, addresses, cards and activity',
      detail: "Read-only: it can't change anything."
    },
    write: {
      label: 'Create and change addresses, invoices and wallet settings',
      detail:
        'Includes choosing which of your own wallets receives payments. It cannot send funds.'
    },
    spend: {
      label: 'Send payments from your wallets',
      detail: 'Moves your funds, up to a daily limit you set.'
    }
  }

/** One line icon per permission: look, change, send. */
const SCOPE_ICON: Record<OAuthScope, LucideIcon> = {
  read: Eye,
  write: PencilLine,
  spend: Send
}

/**
 * The permission checkboxes of a connection (consent screen and Manage).
 * `read` is ticked and locked while `write` or `spend` is chosen, since both
 * imply it; `spend` moves funds, so it carries a warning badge (icon and
 * word) and its card turns amber when chosen: never the colour alone.
 */
export function ScopeOptions({
  legend,
  scopes,
  chosen,
  readLocked,
  disabled,
  onToggle
}: {
  legend: string
  /** The scopes offered, in display order. */
  scopes: readonly OAuthScope[]
  chosen: readonly OAuthScope[]
  readLocked: boolean
  disabled?: boolean
  onToggle: (scope: OAuthScope, checked: boolean) => void
}) {
  const spend = chosen.includes('spend')
  return (
    <Fieldset className="gap-2.5">
      <FieldsetLegend className="mb-3 text-[15px]">{legend}</FieldsetLegend>
      {scopes.map(scope => {
        const locked = scope === 'read' && readLocked
        const Icon = SCOPE_ICON[scope]
        return (
          <CheckboxCard
            key={scope}
            checked={chosen.includes(scope)}
            onCheckedChange={checked => onToggle(scope, checked)}
            disabled={disabled || locked}
            title={
              <span className="flex items-start gap-2">
                <Icon
                  aria-hidden
                  className={cn(
                    'mt-0.5 size-4 shrink-0',
                    scope === 'spend' ? 'text-warning' : 'text-tone-light'
                  )}
                />
                <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1.5">
                  {SCOPE_COPY[scope].label}
                  {scope === 'spend' && (
                    <Badge variant="warning">
                      <ShieldAlert aria-hidden className="size-3" />
                      Sensitive
                    </Badge>
                  )}
                </span>
              </span>
            }
            description={locked ? undefined : SCOPE_COPY[scope].detail}
            className={cn(
              // Implied and always on: locked, but still a line to read.
              locked && !disabled && 'opacity-70',
              // Chosen, spend's `lw-tint` takes the warning colour.
              scope === 'spend' && spend && 'lw-tint-warning'
            )}
          />
        )
      })}
    </Fieldset>
  )
}
