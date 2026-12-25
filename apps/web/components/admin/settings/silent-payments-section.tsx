'use client'

import React, { useState } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { SettingSwitch } from '@/components/admin/settings/auto-save-controls'
import {
  Field,
  SettingRow,
  SettingsSection
} from '@/components/admin/settings/settings-layout'
import {
  DNS_INTEGRATION_IDS,
  INTEGRATIONS,
  BOLT12_ENABLED_KEY,
  SP_ENABLED_KEY,
  SP_PROVIDER_KEY,
  availableFlag
} from '@/lib/integrations/catalog'
import type { SettingsData } from '@/lib/client/hooks/use-settings'

interface Props {
  settings: SettingsData | null | undefined
  saveSetting: (patch: Record<string, string>) => Promise<void>
}

/**
 * BIP-353 silent payments: pick which DNS integration publishes the
 * `<user>.user._bitcoin-payment.<domain>` TXT records, and switch the
 * feature on. Credentials live on the Integrations page.
 */
export function SilentPaymentsSection({ settings, saveSetting }: Props) {
  // The parent keys this section on the stored values, so state re-seeds.
  const flags = (settings ?? {}) as Record<string, string | undefined>
  const [enabled, setEnabled] = useState(flags[SP_ENABLED_KEY] === 'true')
  const [bolt12, setBolt12] = useState(flags[BOLT12_ENABLED_KEY] === 'true')
  const [provider, setProvider] = useState(flags[SP_PROVIDER_KEY] ?? '')

  const available = (id: string) =>
    flags[availableFlag(id as (typeof DNS_INTEGRATION_IDS)[number])] === 'true'

  // Without its provider a feature cannot be turned on, but it can always be
  // turned off.
  const canPublish = !!provider && available(provider)

  async function changeProvider(next: string) {
    const prev = provider
    setProvider(next)
    try {
      await saveSetting({ [SP_PROVIDER_KEY]: next })
    } catch (err) {
      setProvider(prev)
      toast.error(err instanceof Error ? err.message : 'Failed to save')
    }
  }

  return (
    <SettingsSection
      title="DNS payment instructions (BIP-353)"
      description={
        <>
          Let users attach a silent payment address and/or a BOLT12 offer to
          their lightning address. Both are published in one DNS TXT record so
          wallets can pay{' '}
          <code className="font-mono text-foreground">₿user@domain</code>{' '}
          onchain or over BOLT12. The zone should be signed with DNSSEC.
        </>
      }
    >
      <Field
        label="DNS provider"
        htmlFor="sp-provider"
        className="max-w-sm"
        hint={
          <>
            Add credentials and enable a provider on the{' '}
            <Link
              href="/admin/integrations"
              className="font-medium text-tone-light underline-offset-4 hover:underline"
            >
              Integrations
            </Link>{' '}
            page.
          </>
        }
      >
        <Select value={provider} onValueChange={changeProvider}>
          <SelectTrigger id="sp-provider" className="w-full">
            <SelectValue placeholder="Choose a DNS integration" />
          </SelectTrigger>
          <SelectContent>
            {DNS_INTEGRATION_IDS.map(id => (
              <SelectItem key={id} value={id} disabled={!available(id)}>
                {INTEGRATIONS[id].name}
                {!available(id) && ' (not set up)'}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      <SettingRow
        title="Enable silent payments"
        description="Publish each member's silent payment address for onchain payments."
        htmlFor="sp-enabled"
      >
        <SettingSwitch
          id="sp-enabled"
          checked={enabled}
          onCheckedChange={setEnabled}
          disabled={!enabled && !canPublish}
          save={next =>
            saveSetting({ [SP_ENABLED_KEY]: next ? 'true' : 'false' })
          }
        />
      </SettingRow>
      <SettingRow
        title="Enable BOLT12 offers"
        description="Publish each member's BOLT12 offer in the same record."
        htmlFor="bolt12-enabled"
      >
        <SettingSwitch
          id="bolt12-enabled"
          checked={bolt12}
          onCheckedChange={setBolt12}
          disabled={!bolt12 && !canPublish}
          save={next =>
            saveSetting({ [BOLT12_ENABLED_KEY]: next ? 'true' : 'false' })
          }
        />
      </SettingRow>
    </SettingsSection>
  )
}
