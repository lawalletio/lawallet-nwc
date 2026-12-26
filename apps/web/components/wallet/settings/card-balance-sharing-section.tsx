'use client'

import { useState } from 'react'
import { Wallet } from 'lucide-react'
import { toast } from 'sonner'
import { Switch } from '@/components/ui/switch'
import { useApi, useMutation } from '@/lib/client/hooks/use-api'
import { useT } from '@/lib/client/i18n'
import {
  IconDisc,
  RowText,
  SettingsGroup,
  SettingsHint,
  settingsRowClass
} from '@/components/wallet/settings/settings-ui'

/**
 * Owner toggle for reporting the wallet balance to the point of sale after a
 * card tap (LNURL-withdraw callback). On by default. Optimistic, rolled back
 * on failure.
 */
export function CardBalanceSharingSection() {
  const s = useT().settings.cardsScreen.balanceSharing
  const { data } = useApi<{ cardBalanceShared?: boolean }>('/api/users/me')
  const { mutate, loading } = useMutation<
    { enabled: boolean },
    { cardBalanceShared: boolean }
  >(['/api/users/me'])
  const [override, setOverride] = useState<boolean | undefined>(undefined)

  const loaded = typeof data?.cardBalanceShared === 'boolean'
  const enabled = override ?? data?.cardBalanceShared ?? true

  async function handleToggle(next: boolean) {
    setOverride(next)
    try {
      await mutate('put', '/api/users/me/card-balance-sharing', {
        enabled: next
      })
      toast.success(next ? s.enabled : s.disabled)
    } catch (err) {
      setOverride(undefined)
      toast.error(err instanceof Error ? err.message : s.failed)
    }
  }

  return (
    <section className="flex flex-col gap-3">
      <SettingsGroup>
        <div className={settingsRowClass}>
          <IconDisc>
            <Wallet />
          </IconDisc>
          <RowText title={s.toggle} />
          <Switch
            checked={enabled}
            disabled={!loaded || loading}
            aria-label={s.toggle}
            onCheckedChange={next => void handleToggle(next)}
          />
        </div>
      </SettingsGroup>
      <SettingsHint>{s.hint}</SettingsHint>
    </section>
  )
}
