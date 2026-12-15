'use client'

import { Globe } from 'lucide-react'
import { useRouter } from 'next/navigation'
import { NavTabbar } from '@/components/wallet/shared/nav-tabbar'
import {
  IconDisc,
  RadioMark,
  RowText,
  SettingsGroup,
  SettingsHeader,
  settingsRowClass,
  settingsRowInteractiveClass
} from '@/components/wallet/settings/settings-ui'
import {
  LOCALES,
  matchLocale,
  setLocalePreference,
  useLocalePreference,
  useT,
  type Locale
} from '@/lib/client/i18n'
import { cn } from '@/lib/utils'

export function LanguageScreen() {
  const router = useRouter()
  const t = useT()
  const preference = useLocalePreference()
  const deviceLocale = matchLocale(
    typeof navigator === 'undefined' ? [] : navigator.languages
  )
  const options: { id: Locale | null; label: string; hint?: string }[] = [
    {
      id: null,
      label: t.settings.languageScreen.automatic,
      hint: t.settings.languageScreen.automaticHint(LOCALES[deviceLocale])
    },
    ...(Object.keys(LOCALES) as Locale[]).map(id => ({
      id,
      label: LOCALES[id]
    }))
  ]

  return (
    <div className="flex flex-1 flex-col pb-36">
      <SettingsHeader
        title={t.settings.language}
        onBack={() => router.back()}
      />

      <main className="flex flex-1 flex-col px-4 pt-4">
        <SettingsGroup
          role="radiogroup"
          aria-label={t.settings.language}
          className="animate-fade"
        >
          {options.map(option => {
            const checked = option.id === preference
            return (
              <button
                key={option.id ?? 'auto'}
                type="button"
                role="radio"
                aria-checked={checked}
                lang={option.id ?? undefined}
                onClick={() => setLocalePreference(option.id)}
                className={cn(settingsRowClass, settingsRowInteractiveClass)}
              >
                <IconDisc tone={checked ? 'tone' : 'neutral'}>
                  {option.id ? (
                    <span className="font-mono text-xs font-medium">
                      {option.id.toUpperCase()}
                    </span>
                  ) : (
                    <Globe />
                  )}
                </IconDisc>
                <RowText title={option.label} hint={option.hint} />
                <RadioMark checked={checked} />
              </button>
            )
          })}
        </SettingsGroup>
      </main>
      <NavTabbar />
    </div>
  )
}
