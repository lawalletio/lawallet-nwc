'use client'

import React, { Suspense } from 'react'
import Link from 'next/link'
import { usePathname, useRouter, useSearchParams } from 'next/navigation'
import {
  Home,
  UserCog,
  Users,
  CreditCard,
  AtSign,
  Wallet,
  Network,
  Activity,
  RadioTower,
  Plug,
  Wrench,
  ArrowLeftRight,
  Settings,
  ChevronLeft,
  Nfc,
  Ticket,
  MoreVertical,
  Copy,
  LogOut,
  ChevronRight,
  ExternalLink,
  Gift
} from 'lucide-react'
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarSeparator,
  useSidebar
} from '@/components/ui/sidebar'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger
} from '@/components/ui/collapsible'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { VerifiedBadge } from '@/components/shared/verified-badge'
import { useVerifiedNip05 } from '@/lib/client/nip05-claim-status'
import { Permission, Role } from '@/lib/auth/permissions'
import { useAuth } from '@/components/admin/auth-context'
import { useNostrProfile } from '@/lib/client/nostr-profile'
import { useApi } from '@/lib/client/hooks/use-api'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { usePlugins } from '@/lib/client/hooks/use-plugins'
import { pluginNavItems } from '@/plugins/client'
import { BrandLogotype } from '@/components/ui/brand-logotype'
import { WhatsNewDialog } from '@/components/admin/whats-new-dialog'
import { truncateNpub, npubInitials, toNpub } from '@/lib/client/format'
import { toast } from 'sonner'
import packageJson from '../../package.json'
import { copyText } from '@/components/ui/copy-text'

interface NavItem {
  title: string
  href: string
  icon: React.ComponentType<{ className?: string }>
  permission?: Permission
}

const platformItems: NavItem[] = [
  {
    title: 'Home',
    href: '/admin',
    icon: Home
  },
  {
    title: 'Users',
    href: '/admin/users',
    icon: Users,
    permission: Permission.ADDRESSES_READ
  },
  // Cards is shown to every authenticated user — no `permission` set. The
  // page adapts: admins (CARDS_READ) get the instance-wide list, while a plain
  // USER sees only the cards paired to themselves (via /api/wallet/cards), with
  // no create action and no Designs section.
  {
    title: 'Cards',
    href: '/admin/cards',
    icon: CreditCard
  },
  // Vouchers is shown to every authenticated user — no `permission` set. The
  // stash is per-user (scoped by the caller's pubkey via
  // /api/wallet/vouchers), and vouchers are deposited by external coupon
  // services rather than created here, so there is nothing admin-only about it.
  {
    title: 'Vouchers',
    href: '/admin/vouchers',
    icon: Ticket
  },
  // Withdraw links are per-user too: each user funds them from their own
  // wallets, so there is no permission gate.
  {
    title: 'Withdraw links',
    href: '/admin/withdraw-links',
    icon: Gift
  },
  // Addresses is shown to every authenticated user — no `permission` set.
  // The page itself is per-user (driven by the caller's pubkey via
  // /api/wallet/addresses), so even plain USERs see their own rows here.
  {
    title: 'Addresses',
    href: '/admin/addresses',
    icon: AtSign
  },
  // Remote wallets is the connection abstraction Cards + Addresses bind
  // through. Same per-user scoping as Addresses — every authenticated user
  // sees their own wallets, no permission gate.
  {
    title: 'Remote wallets',
    href: '/admin/remote-wallets',
    icon: Wallet
  },
  // Connection Map — visual graph of address/card → wallet bindings.
  // Fully per-user now: every column (addresses, cards, wallets) shows only
  // what the logged-in account owns, even for admins.
  {
    title: 'Connections',
    href: '/admin/connections',
    icon: Network
  },
  // Swaps — Lightning → ARS cash-out. Per-user (every user swaps from their
  // own wallets); only listed while Bull Bitcoin or Wapu is enabled.
  {
    title: 'Swaps',
    href: '/admin/swaps',
    icon: ArrowLeftRight
  }
]

const systemItems: NavItem[] = [
  // Account — the caller's own login methods (Nostr identities + passkeys),
  // key export, and account linking/merge. Per-user data, so no permission
  // gate: every authenticated user manages their own account.
  {
    title: 'Account',
    href: '/admin/account',
    icon: UserCog
  },
  {
    title: 'Activity',
    href: '/admin/activity',
    icon: Activity,
    permission: Permission.ACTIVITY_READ
  },
  {
    title: 'NWC listener',
    href: '/admin/listener',
    icon: RadioTower,
    permission: Permission.SETTINGS_READ
  },
  // Third-party integrations (cash-out providers, alias lookup) and their API
  // keys. INTEGRATIONS_MANAGE is ADMIN-only.
  {
    title: 'Integrations',
    href: '/admin/integrations',
    icon: Plug,
    permission: Permission.INTEGRATIONS_MANAGE
  },
  // Operator utilities (invoice lookup, …). Tools read other users' data, so
  // the page is gated like the Users list.
  {
    title: 'Tools',
    href: '/admin/tools',
    icon: Wrench,
    permission: Permission.USERS_READ
  }
]

const settingsSubItems = [
  { title: 'Infrastructure', tab: 'infrastructure' },
  { title: 'Branding', tab: 'branding' },
  { title: 'Wallet', tab: 'wallet' },
  { title: 'NWC services', tab: 'nwc-services' },
  { title: 'Backup & restore', tab: 'backup' }
]

// Nav rows: 40px in the mobile sheet (the primitive lifts them to 44), 32px on
// the desktop panel so the whole nav fits a laptop screen; tile radius. Active
// is a white 8% fill with the icon in the tone's light step; hover is white 5%.
// No transition-* here: the primitive's transition-[color,background-color,
// scale] is what eases the press.
const NAV_ITEM =
  'h-10 md:h-8 gap-3 rounded-lg px-3 text-sm font-medium text-muted-foreground hover:bg-white/5 hover:text-foreground active:bg-white/8 data-[active=true]:bg-white/8 data-[active=true]:font-semibold data-[active=true]:text-foreground data-[state=open]:hover:bg-white/5 [&>svg]:size-[18px] data-[active=true]:[&>svg:first-child]:text-tone-light'
const NAV_SUB_ITEM =
  'h-9 md:h-8 rounded-md px-3 text-[13px] font-medium text-muted-foreground transition-colors hover:bg-white/5 hover:text-foreground data-[active=true]:bg-white/8 data-[active=true]:text-foreground'
const NAV_GROUP_LABEL = 'lw-label h-8 px-3 text-[11px] text-subtle'

/** Default tab the settings page lands on when no `?tab=` is present. */
const DEFAULT_SETTINGS_TAB = 'infrastructure'
const APP_VERSION = packageJson.version

type VersionCheck = {
  currentVersion: string
  latestVersion: string | null
  releaseUrl: string
  updateAvailable: boolean
}

/**
 * The collapsible "Settings" nav item with its tab sub-items. Split out from
 * {@link AdminSidebar} so the `useSearchParams` read (needed to highlight the
 * sub-item matching the active tab) can live under its own Suspense boundary.
 * Reading the query reactively here is what keeps the highlight in sync when
 * the user switches tabs — `usePathname` alone never changes on `?tab=` edits.
 */
function SettingsNav({
  disabled = false,
  revealKey
}: {
  disabled?: boolean
  /** Changes when rows above load in (settings, plugins), moving the group. */
  revealKey?: string
}) {
  const pathname = usePathname()
  const router = useRouter()
  const searchParams = useSearchParams()
  const { isMobile, setOpenMobile } = useSidebar()
  const submenuRef = React.useRef<HTMLUListElement>(null)

  const onSettings = pathname === '/admin/settings'
  const activeTab = searchParams.get('tab') || DEFAULT_SETTINGS_TAB
  const [open, setOpen] = React.useState(pathname.startsWith('/admin/settings'))

  // Scroll the nav so the open sub-menu is not left below the fold.
  const revealSubmenu = React.useCallback(() => {
    requestAnimationFrame(() => {
      const submenu = submenuRef.current
      const content = submenu?.closest<HTMLElement>('[data-sidebar="content"]')
      if (!submenu || !content) return

      const contentRect = content.getBoundingClientRect()
      const submenuRect = submenu.getBoundingClientRect()
      const hiddenBottom = submenuRect.bottom - contentRect.bottom

      if (hiddenBottom > 0) {
        content.scrollTo({
          top: content.scrollTop + hiddenBottom + 12,
          behavior: 'smooth'
        })
      }
    })
  }, [])

  const handleOpenChange = React.useCallback(
    (nextOpen: boolean) => {
      setOpen(nextOpen)
      if (nextOpen) revealSubmenu()
    },
    [revealSubmenu]
  )

  // Landing on a settings page opens the group: keep the active tab in view,
  // again whenever rows above it load in and push it down.
  React.useEffect(() => {
    if (open) revealSubmenu()
    // Not on `open`: user opens go through handleOpenChange.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealKey])

  function closeMobile() {
    if (isMobile) setOpenMobile(false)
  }

  return (
    <Collapsible open={open} onOpenChange={handleOpenChange} asChild>
      <SidebarMenuItem className="group/collapsible">
        <CollapsibleTrigger asChild>
          <SidebarMenuButton
            className={NAV_ITEM}
            isActive={pathname.startsWith('/admin/settings')}
            disabled={disabled}
            onClick={() => {
              if (disabled) return
              if (!open) {
                router.push('/admin/settings')
                closeMobile()
              }
            }}
          >
            <Settings />
            <span>Settings</span>
            <ChevronRight className="ml-auto size-4! text-subtle transition-transform! duration-200 ease-out group-data-[state=open]/collapsible:rotate-90" />
          </SidebarMenuButton>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <SidebarMenuSub
            ref={submenuRef}
            className="lw-hairline mx-0 ml-[21px] gap-0.5 px-2 py-1"
          >
            {settingsSubItems.map(sub => (
              <SidebarMenuSubItem key={sub.tab}>
                {disabled ? (
                  <SidebarMenuSubButton
                    className={NAV_SUB_ITEM}
                    aria-disabled="true"
                    isActive={onSettings && activeTab === sub.tab}
                  >
                    {sub.title}
                  </SidebarMenuSubButton>
                ) : (
                  <SidebarMenuSubButton
                    className={NAV_SUB_ITEM}
                    asChild
                    isActive={onSettings && activeTab === sub.tab}
                  >
                    <Link
                      href={`/admin/settings?tab=${sub.tab}`}
                      onClick={closeMobile}
                    >
                      {sub.title}
                    </Link>
                  </SidebarMenuSubButton>
                )}
              </SidebarMenuSubItem>
            ))}
          </SidebarMenuSub>
        </CollapsibleContent>
      </SidebarMenuItem>
    </Collapsible>
  )
}

export function AdminSidebar({ disabled = false }: { disabled?: boolean }) {
  const pathname = usePathname()
  const router = useRouter()
  const { pubkey, role, loginMethod, logout, isAuthorized } = useAuth()
  const { profile } = useNostrProfile(pubkey)
  const verifiedNip05 = useVerifiedNip05()
  const { data: settings, loading: settingsLoading } = useSettings(!disabled)
  const swapsEnabled =
    settings?.integration_bullbitcoin === 'true' ||
    settings?.integration_wapu === 'true'
  // With the providers off, whoever has swaps must still reach them.
  const { data: ownSwaps } = useApi<{ total: number }>(
    !disabled && !settingsLoading && !swapsEnabled
      ? '/api/wallet/swaps?page=1&pageSize=1'
      : null
  )
  const showSwaps = swapsEnabled || (ownSwaps?.total ?? 0) > 0
  const { isMobile, setOpenMobile } = useSidebar()
  const [versionCheck, setVersionCheck] = React.useState<VersionCheck | null>(
    null
  )
  const [footerCardIndex, setFooterCardIndex] = React.useState(0)
  const [releaseNotesOpen, setReleaseNotesOpen] = React.useState(false)

  React.useEffect(() => {
    if (disabled) return

    let cancelled = false

    fetch('/api/version')
      .then(res => (res.ok ? res.json() : null))
      .then((data: VersionCheck | null) => {
        if (!cancelled && data) setVersionCheck(data)
      })
      .catch(() => {
        if (!cancelled) setVersionCheck(null)
      })

    return () => {
      cancelled = true
    }
  }, [disabled])

  // Close the mobile drawer after navigation
  function closeMobile() {
    if (isMobile) setOpenMobile(false)
  }

  function isActive(href: string): boolean {
    if (href === '/admin') return pathname === '/admin'
    return pathname.startsWith(href)
  }

  function filterByPermission(items: NavItem[]): NavItem[] {
    return items.filter(
      item => !item.permission || isAuthorized(item.permission)
    )
  }

  async function copyPubkey() {
    if (!pubkey) return
    if (await copyText(toNpub(pubkey))) toast.success('npub copied')
    else toast.error('Could not copy')
  }

  // Enabled plugins contribute nav items; the same permission filter below
  // applies, so plugin entries get RBAC gating for free.
  const { data: pluginData } = usePlugins(!disabled)
  const enabledPluginIds = new Set(
    (pluginData?.plugins ?? []).filter(p => p.enabled).map(p => p.id)
  )

  const visiblePlatform = filterByPermission([
    ...platformItems,
    ...pluginNavItems('platform', enabledPluginIds)
  ]).filter(item => item.href !== '/admin/swaps' || showSwaps)
  // The NWC Listener page only makes sense when the listener integration is
  // on — `listener_enabled` is the EFFECTIVE state computed server-side
  // (Settings DB merged over env; see lib/listener-config.ts). Toggling it in
  // Settings → NWC Services adds/removes the item live via the settings SSE
  // refetch. Permission gating still applies on top.
  const listenerEnabled = settings?.listener_enabled === 'true'
  const visibleSystem = filterByPermission([
    ...systemItems,
    ...pluginNavItems('system', enabledPluginIds)
  ]).filter(item => item.href !== '/admin/listener' || listenerEnabled)
  // Settings is ADMIN-only. VIEWER has SETTINGS_READ for API reads (public
  // settings hydrate branding for all authed users) but must not see the
  // settings UI in the nav.
  const showSettings = role === Role.ADMIN
  const hasDomain = !!settings?.domain?.trim()
  const domainVerified = settings?.domain_verified === 'true'
  // Settings that could not be read say nothing about the domain.
  const needsDomainSetup =
    role === Role.ADMIN && !!settings && (!hasDomain || !domainVerified)
  const updateAvailable = role === Role.ADMIN && !!versionCheck?.updateAvailable

  const loginMethodLabel =
    loginMethod === 'extension'
      ? 'Extension'
      : loginMethod === 'nsec'
        ? 'Private key'
        : loginMethod === 'bunker'
          ? 'Bunker'
          : loginMethod === 'email'
            ? 'Email'
            : ''

  const displayName =
    profile?.displayName ||
    profile?.name ||
    (pubkey ? truncateNpub(pubkey) : 'Unknown')
  const avatarFallback = npubInitials(pubkey)
  const footerCards = [
    ...(needsDomainSetup
      ? [
          {
            id: 'domain',
            title: 'Set up domain',
            description:
              'Verify .well-known routing to enable Lightning Addresses and wallet features.',
            actionLabel: 'Configure now',
            action: () => {
              router.push('/admin/settings?tab=infrastructure')
              closeMobile()
            },
            external: true
          }
        ]
      : []),
    ...(updateAvailable
      ? [
          {
            id: 'update',
            title: 'Update available',
            description: `LaWallet ${versionCheck?.latestVersion} is ready to install.`,
            actionLabel: 'View release',
            action: () => {
              window.open(
                versionCheck?.releaseUrl ||
                  'https://github.com/lawalletio/lawallet-nwc/releases',
                '_blank',
                'noopener,noreferrer'
              )
            },
            external: true
          }
        ]
      : [])
  ]
  const activeFooterCard = footerCards.length
    ? footerCards[footerCardIndex % footerCards.length]
    : null

  function showPreviousFooterCard() {
    if (footerCards.length <= 1) return
    setFooterCardIndex(
      prev => (prev - 1 + footerCards.length) % footerCards.length
    )
  }

  function showNextFooterCard() {
    if (footerCards.length <= 1) return
    setFooterCardIndex(prev => (prev + 1) % footerCards.length)
  }

  const userIdentity = (
    <>
      <Avatar className="size-9 shrink-0">
        {profile?.picture && (
          <AvatarImage src={profile.picture} alt={displayName} />
        )}
        <AvatarFallback className="text-xs">{avatarFallback}</AvatarFallback>
      </Avatar>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1 text-sm font-semibold leading-tight">
          <span className="truncate">{displayName}</span>
          {verifiedNip05 && (
            <VerifiedBadge
              label={`Verified as ${verifiedNip05}`}
              className="ml-auto"
            />
          )}
        </span>
        {loginMethodLabel && (
          <span className="text-xs leading-tight text-muted-foreground">
            {loginMethodLabel}
          </span>
        )}
      </div>
    </>
  )

  return (
    <>
      <Sidebar className="lw-hairline">
        <SidebarHeader className="px-6 pb-2 pt-6">
          <Link
            href="/admin"
            aria-disabled={disabled}
            tabIndex={disabled ? -1 : undefined}
            className={`flex w-fit items-center rounded-md ${disabled ? 'pointer-events-none opacity-60' : ''}`}
            onClick={closeMobile}
          >
            <BrandLogotype width={120} height={28} className="h-7 w-auto" />
          </Link>
        </SidebarHeader>

        <SidebarContent>
          {visiblePlatform.length > 0 && (
            <SidebarGroup className="px-3 py-2">
              <SidebarGroupLabel className={NAV_GROUP_LABEL}>
                Platform
              </SidebarGroupLabel>
              <SidebarGroupContent>
                <SidebarMenu>
                  {visiblePlatform.map(item => (
                    <SidebarMenuItem key={item.href}>
                      {disabled ? (
                        <SidebarMenuButton
                          className={NAV_ITEM}
                          disabled
                          isActive={isActive(item.href)}
                        >
                          <item.icon />
                          <span>{item.title}</span>
                        </SidebarMenuButton>
                      ) : (
                        <SidebarMenuButton
                          className={NAV_ITEM}
                          asChild
                          isActive={isActive(item.href)}
                        >
                          <Link href={item.href} onClick={closeMobile}>
                            <item.icon />
                            <span>{item.title}</span>
                          </Link>
                        </SidebarMenuButton>
                      )}
                    </SidebarMenuItem>
                  ))}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          )}

          {(visibleSystem.length > 0 || showSettings) && (
            <>
              <SidebarSeparator className="mx-6 bg-white/6" />
              <SidebarGroup className="px-3 py-2">
                <SidebarGroupLabel className={NAV_GROUP_LABEL}>
                  System
                </SidebarGroupLabel>
                <SidebarGroupContent>
                  <SidebarMenu>
                    {visibleSystem.map(item => (
                      <SidebarMenuItem key={item.href}>
                        {disabled ? (
                          <SidebarMenuButton
                            className={NAV_ITEM}
                            disabled
                            isActive={isActive(item.href)}
                          >
                            <item.icon />
                            <span>{item.title}</span>
                          </SidebarMenuButton>
                        ) : (
                          <SidebarMenuButton
                            className={NAV_ITEM}
                            asChild
                            isActive={isActive(item.href)}
                          >
                            <Link href={item.href} onClick={closeMobile}>
                              <item.icon />
                              <span>{item.title}</span>
                            </Link>
                          </SidebarMenuButton>
                        )}
                      </SidebarMenuItem>
                    ))}

                    {/* Card Emulator — ADMIN-only dev/test tool (forges NTAG424
                      taps with raw keys), so it's gated tighter than Cards. */}
                    {role === Role.ADMIN && (
                      <SidebarMenuItem>
                        {disabled ? (
                          <SidebarMenuButton
                            className={NAV_ITEM}
                            disabled
                            isActive={isActive('/admin/emulator')}
                          >
                            <Nfc />
                            <span>Card emulator</span>
                          </SidebarMenuButton>
                        ) : (
                          <SidebarMenuButton
                            className={NAV_ITEM}
                            asChild
                            isActive={isActive('/admin/emulator')}
                          >
                            <Link href="/admin/emulator" onClick={closeMobile}>
                              <Nfc />
                              <span>Card emulator</span>
                            </Link>
                          </SidebarMenuButton>
                        )}
                      </SidebarMenuItem>
                    )}

                    {showSettings && (
                      // `SettingsNav` reads the active tab from the URL query via
                      // `useSearchParams`, which must sit under a Suspense boundary.
                      <Suspense fallback={null}>
                        <SettingsNav
                          disabled={disabled}
                          revealKey={`${visiblePlatform.length}:${visibleSystem.length}`}
                        />
                      </Suspense>
                    )}
                  </SidebarMenu>
                </SidebarGroupContent>
              </SidebarGroup>
            </>
          )}
          {/* In the scroll, after the nav: a notice never pushes the
              active page below the fold. mt-auto keeps it at the bottom
              when the nav is short. */}
          {activeFooterCard && (
            <div className="mt-auto px-3 pb-1 pt-4">
              <Card className="rounded-2xl">
                <CardContent className="space-y-3 p-4">
                  <div className="flex items-center gap-2">
                    <p className="min-w-0 flex-1 text-sm font-semibold">
                      {activeFooterCard.title}
                    </p>
                    {footerCards.length > 1 && (
                      <div className="-mr-1.5 flex shrink-0 items-center">
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="size-7 text-muted-foreground hover:text-foreground"
                          disabled={disabled}
                          aria-label="Previous sidebar message"
                          onClick={showPreviousFooterCard}
                        >
                          <ChevronLeft />
                        </Button>
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          className="size-7 text-muted-foreground hover:text-foreground"
                          disabled={disabled}
                          aria-label="Next sidebar message"
                          onClick={showNextFooterCard}
                        >
                          <ChevronRight />
                        </Button>
                      </div>
                    )}
                  </div>
                  <p className="line-clamp-2 text-[13px] leading-snug text-muted-foreground">
                    {activeFooterCard.description}
                  </p>
                  {/* Glass, not the tone fill: the page keeps its one primary. */}
                  <Button
                    variant="secondary"
                    size="sm"
                    className="w-full"
                    disabled={disabled}
                    onClick={() => {
                      if (disabled) return
                      activeFooterCard.action()
                    }}
                  >
                    {activeFooterCard.actionLabel}
                    {activeFooterCard.external && <ExternalLink />}
                  </Button>
                </CardContent>
              </Card>
            </div>
          )}
        </SidebarContent>

        <SidebarFooter className="gap-3 px-3 pb-3 pt-2">
          <div className="lw-glass flex items-center gap-1 rounded-2xl p-1.5">
            {pubkey ? (
              <Link
                href={`/admin/users/${pubkey}`}
                className={`flex min-w-0 flex-1 items-center gap-2.5 rounded-xl p-1 transition-colors ${
                  disabled
                    ? 'pointer-events-none opacity-60'
                    : 'hover:bg-white/8'
                }`}
                aria-disabled={disabled}
                tabIndex={disabled ? -1 : undefined}
                aria-label="View my profile"
                onClick={() => setOpenMobile(false)}
              >
                {userIdentity}
              </Link>
            ) : (
              <div className="flex min-w-0 flex-1 items-center gap-2.5 p-1">
                {userIdentity}
              </div>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="relative shrink-0 text-muted-foreground after:absolute after:-inset-1.5 hover:text-foreground data-[state=open]:bg-white/14 data-[state=open]:text-foreground"
                  disabled={disabled}
                  aria-label="Open account menu"
                >
                  <MoreVertical />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" side="top">
                {/* Mirror of the wallet avatar's "Admin dashboard" item — lets
                  the user hop to their personal wallet without logging out. */}
                <DropdownMenuItem
                  onClick={() => {
                    closeMobile()
                    router.push('/wallet')
                  }}
                >
                  <Wallet className="size-4 mr-2" />
                  Switch to wallet view
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={copyPubkey}>
                  <Copy className="size-4 mr-2" />
                  Copy npub
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={logout}>
                  <LogOut className="size-4 mr-2" />
                  Sign out
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          <button
            type="button"
            className="mx-auto flex h-7 items-center justify-center rounded-pill px-3 font-mono text-[11px] leading-none text-subtle underline-offset-4 transition-colors hover:text-foreground hover:underline"
            aria-label={`LaWallet version ${APP_VERSION}, view release notes`}
            onClick={() => {
              closeMobile()
              setReleaseNotesOpen(true)
            }}
          >
            v{APP_VERSION}
          </button>
        </SidebarFooter>
      </Sidebar>
      {/* Outside <Sidebar>: on mobile the sidebar is a sheet that unmounts
        when closed, which would kill the auto-open. */}
      <WhatsNewDialog
        open={releaseNotesOpen}
        onOpenChange={setReleaseNotesOpen}
        autoOpen={!disabled}
      />
    </>
  )
}
