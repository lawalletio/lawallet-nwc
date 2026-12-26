'use client'

import { Volume2, VolumeX } from 'lucide-react'
import { useRouter } from 'next/navigation'
import { NavTabbar } from '@/components/wallet/shared/nav-tabbar'
import {
  IconDisc,
  RadioMark,
  RowText,
  SettingsGroup,
  SettingsHeader,
  SettingsSection,
  settingsRowClass,
  settingsRowInteractiveClass
} from '@/components/wallet/settings/settings-ui'
import { useT } from '@/lib/client/i18n'
import {
  PAYMENT_SOUND_IDS,
  playPaymentSuccessSound,
  setPaymentSound,
  usePaymentSound,
  type PaymentSoundId
} from '@/lib/client/payment-sound'
import { cn } from '@/lib/utils'

export function PaymentSoundScreen() {
  const router = useRouter()
  const selected = usePaymentSound()
  const t = useT()
  const s = t.settings.paymentSoundScreen

  function choose(id: PaymentSoundId) {
    setPaymentSound(id)
    playPaymentSuccessSound(id)
  }

  return (
    <div className="flex flex-1 flex-col pb-36">
      <SettingsHeader
        title={t.settings.paymentSound}
        onBack={() => router.back()}
      />

      <main className="flex flex-1 flex-col px-4 pt-4">
        <SettingsSection title={s.successful} className="animate-fade">
          <SettingsGroup role="radiogroup" aria-label={s.radioLabel}>
            {PAYMENT_SOUND_IDS.map(id => {
              const checked = id === selected
              const sound = s.sounds[id]
              return (
                <button
                  key={id}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  onClick={() => choose(id)}
                  className={cn(settingsRowClass, settingsRowInteractiveClass)}
                >
                  <IconDisc tone={checked ? 'tone' : 'neutral'}>
                    {id === 'off' ? <VolumeX /> : <Volume2 />}
                  </IconDisc>
                  <RowText title={sound.label} hint={sound.description} />
                  <RadioMark checked={checked} />
                </button>
              )
            })}
          </SettingsGroup>
        </SettingsSection>
      </main>
      <NavTabbar />
    </div>
  )
}
