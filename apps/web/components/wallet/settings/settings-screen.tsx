'use client'

import React from 'react'
import Link from 'next/link'
import Image from 'next/image'
import { useRouter } from 'next/navigation'
import {
  Banknote,
  Bug,
  ChevronRight,
  CreditCard,
  ExternalLink,
  Languages,
  LifeBuoy,
  LogOut,
  ShieldCheck,
  UserRound,
  Volume2,
  Wallet,
  type LucideIcon
} from 'lucide-react'
import { NavTabbar } from '@/components/wallet/shared/nav-tabbar'
import {
  IconDisc,
  RowText,
  SettingsGroup,
  SettingsHeader,
  SettingsSection,
  settingsRowClass,
  settingsRowInteractiveClass
} from '@/components/wallet/settings/settings-ui'
import { useAuth } from '@/components/admin/auth-context'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { useBrandLogotypes } from '@/lib/client/hooks/use-brand'
import { useT, type Dict } from '@/lib/client/i18n'
import { cn } from '@/lib/utils'
import packageJson from '../../../package.json'

// Resolved at build-time from `apps/web/package.json` so a release bump
// flows through to the footer without a manual edit here.
const APP_VERSION = packageJson.version

type Item = {
  label: string
  href: string
  icon: LucideIcon
  external?: boolean
}

const accountItems = (t: Dict): Item[] => [
  {
    label: t.settings.profile,
    href: '/wallet/settings/profile',
    icon: UserRound
  },
  {
    label: t.settings.myCards,
    href: '/wallet/settings/cards',
    icon: CreditCard
  },
  {
    label: t.settings.security,
    href: '/wallet/settings/security',
    icon: ShieldCheck
  },
  {
    label: t.settings.remoteWallets,
    href: '/wallet/settings/remote-wallets',
    icon: Wallet
  }
]

const preferencesItems = (t: Dict): Item[] => [
  {
    label: t.settings.language,
    href: '/wallet/settings/language',
    icon: Languages
  },
  {
    label: t.settings.currencies,
    href: '/wallet/settings/currencies',
    icon: Banknote
  },
  {
    label: t.settings.paymentSound,
    href: '/wallet/settings/payment-sound',
    icon: Volume2
  }
]

const supportItems = (t: Dict): Item[] => [
  {
    label: t.settings.helpCenter,
    href: 'https://docs.lawallet.io',
    icon: LifeBuoy,
    external: true
  },
  {
    label: t.settings.reportBug,
    href: 'https://github.com/lawalletio/lawallet-nwc/issues',
    icon: Bug,
    external: true
  }
]

export function SettingsScreen() {
  const router = useRouter()
  const t = useT()
  const { logout } = useAuth()
  const { data: settings } = useSettings()
  const { isotypo } = useBrandLogotypes()
  const communityName = settings?.community_name?.trim() || 'LaWallet'

  function handleRemoveWallet() {
    const confirmed = window.confirm(t.settings.removeWalletConfirm)
    if (!confirmed) return
    logout()
    router.replace('/wallet/landing')
  }

  return (
    <div className="flex flex-1 flex-col pb-36">
      <SettingsHeader
        title={t.settings.title}
        onBack={() => router.replace('/wallet')}
      />

      <main className="stagger-in flex flex-1 flex-col gap-7 px-4 pt-4">
        <SettingsSection title={t.settings.account}>
          <ItemGroup items={accountItems(t)} />
        </SettingsSection>

        <SettingsSection title={t.settings.preferences}>
          <ItemGroup items={preferencesItems(t)} />
        </SettingsSection>

        <SettingsSection title={t.settings.support}>
          <ItemGroup items={supportItems(t)} />
        </SettingsSection>

        {/* Danger zone stays last, under everyday settings. */}
        <SettingsSection title={t.settings.dangerZone}>
          <SettingsGroup>
            <button
              type="button"
              onClick={handleRemoveWallet}
              className={cn(settingsRowClass, settingsRowInteractiveClass)}
            >
              <IconDisc tone="danger">
                <LogOut />
              </IconDisc>
              <span className="flex-1 text-base font-medium text-danger">
                {t.settings.removeWallet}
              </span>
            </button>
          </SettingsGroup>
        </SettingsSection>

        <CommunityFooter communityName={communityName} isotypo={isotypo} />
      </main>

      <NavTabbar />
    </div>
  )
}

function ItemGroup({ items }: { items: Item[] }) {
  return (
    <SettingsGroup>
      {items.map(item => (
        <SettingsRow key={item.href} item={item} />
      ))}
    </SettingsGroup>
  )
}

function SettingsRow({ item }: { item: Item }) {
  const Icon = item.icon
  const className = cn('group', settingsRowClass, settingsRowInteractiveClass)
  const lead = (
    <>
      <IconDisc>
        <Icon />
      </IconDisc>
      <RowText title={item.label} />
    </>
  )

  if (item.external) {
    return (
      <a
        href={item.href}
        target="_blank"
        rel="noopener noreferrer"
        className={className}
      >
        {lead}
        <ExternalLink className="size-4 shrink-0 text-subtle transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5" />
      </a>
    )
  }

  return (
    <Link href={item.href} className={className}>
      {lead}
      <ChevronRight className="size-5 shrink-0 text-subtle transition-transform group-hover:translate-x-0.5" />
    </Link>
  )
}

function CommunityFooter({
  communityName,
  isotypo
}: {
  communityName: string
  isotypo: string
}) {
  const t = useT()
  return (
    <div className="flex flex-col items-center gap-2 pb-2 pt-1 text-center">
      <div className="flex items-center gap-2">
        <span className="relative flex size-5 shrink-0 items-center justify-center overflow-hidden rounded-full">
          <Image
            src={isotypo}
            alt=""
            fill
            sizes="20px"
            className="object-contain"
            unoptimized
          />
        </span>
        <span className="text-sm font-semibold text-foreground">
          {communityName}
        </span>
      </div>
      <p className="text-[13px] text-muted-foreground">
        {t.settings.communityBy}
      </p>
      <p className="font-mono text-xs text-subtle">
        {t.settings.version(APP_VERSION)}
      </p>
    </div>
  )
}
