'use client'

import React, { useState, useEffect, useRef } from 'react'
import Image from 'next/image'
import { AlertCircle, ArrowRight, Check, ChevronDown } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { InputGroup, InputGroupText } from '@/components/ui/input-group'
import { Card, CardContent } from '@/components/ui/card'
import { Spinner } from '@/components/ui/spinner'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { useAuth } from '@/components/admin/auth-context'
import { useNostrProfile } from '@/lib/client/nostr-profile'
import { checkRootStatus, claimRootRole } from '@/lib/client/auth-api'
import { parseEndpoint } from '@/lib/public-url-utils'
import { truncateNpub } from '@/lib/client/format'
import { cn } from '@/lib/utils'
import { DEFAULT_ISOTYPO_SRC } from '@/lib/client/hooks/use-brand'
import { trackEvent } from '@/lib/analytics/gtag'
import { AnalyticsEvent } from '@/lib/analytics/events'

// Hostname only — no protocol, no path. Mirrors the validator used by
// the Infrastructure settings tab so onboarding rejects the same things
// the admin form rejects later (e.g. trailing slashes, schemes, IPs).
// Labels: 1–63 chars, letters/digits/hyphens, no leading/trailing hyphen.
// Total length 1–253 chars, ≥1 dot, TLD ≥2 letters.
const DOMAIN_PATTERN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i

function isValidDomain(value: string): boolean {
  return DOMAIN_PATTERN.test(value.trim())
}

type WizardStep =
  | 'idle'
  | 'confirm-root'
  | 'loading'
  | 'domain'
  | 'fetching'
  | 'confirm'
  | 'claiming'
  | 'hidden'

interface CommunityData {
  id: string
  title: string
  description?: string | null
  link?: string | null
  linkTwitter?: string | null
  linkEmail?: string | null
  npub?: string | null
  avatarImage?: string | null
  backgroundImage?: string | null
  country?: string | null
  city?: string | null
  domain?: string | null
}

// Strip protocol + an optional list of leading host paths so the value
// fits the `prefix + handle` shape the BrandingTab social fields expect
// (e.g. "https://twitter.com/foo" -> "foo" given prefix "twitter.com/").
function stripUrlPrefix(
  url: string | null | undefined,
  ...prefixes: string[]
): string {
  if (!url) return ''
  let s = url.trim().replace(/^https?:\/\//i, '')
  for (const p of prefixes) {
    if (s.toLowerCase().startsWith(p.toLowerCase())) {
      s = s.slice(p.length)
      break
    }
  }
  return s.replace(/\/+$/, '')
}

function buildCommunitySettings(c: CommunityData): Record<string, string> {
  const out: Record<string, string> = {
    is_community: 'true',
    community_id: c.id,
    community_name: c.title
  }
  if (c.avatarImage) {
    out.logotype_url = c.avatarImage
    out.isotypo_url = c.avatarImage
  }
  if (c.backgroundImage) out.hero_image_url = c.backgroundImage
  if (c.linkTwitter)
    out.social_twitter = stripUrlPrefix(c.linkTwitter, 'twitter.com/', 'x.com/')
  if (c.link) out.social_website = stripUrlPrefix(c.link)
  if (c.linkEmail) out.social_email = c.linkEmail.trim()
  if (c.npub) out.social_nostr = c.npub.trim()
  return out
}

// The three things the wizard settles, in order.
const WIZARD_STEPS = ['Account', 'Domain', 'Community'] as const

/**
 * The wizard's full-screen frame: logo, the stepper, then the step's content
 * centred in what is left. The current step takes the tone fill, finished
 * steps turn success with a check, upcoming ones keep a quiet rim.
 */
function WizardFrame({
  current,
  children
}: {
  current: number
  children: React.ReactNode
}) {
  return (
    <div className="fixed inset-0 z-60 animate-fade overflow-y-auto bg-background">
      <div className="lw-backdrop flex min-h-full flex-col items-center px-4 pb-10 pt-6">
        <Image
          src="/logos/lawallet.svg"
          alt="LaWallet"
          width={117}
          height={28}
          className="h-7 w-auto"
          priority
        />

        <ol
          aria-label="Setup progress"
          className="mt-8 flex w-full max-w-[420px] items-center gap-2.5"
        >
          {WIZARD_STEPS.map((label, i) => {
            const state = i < current ? 'done' : i === current ? 'now' : 'next'
            return (
              <React.Fragment key={label}>
                {i > 0 && (
                  <li
                    aria-hidden
                    className={cn(
                      'h-px min-w-3 flex-1 transition-colors duration-300',
                      i <= current ? 'bg-success/50' : 'bg-white/14'
                    )}
                  />
                )}
                <li
                  aria-current={state === 'now' ? 'step' : undefined}
                  className={cn(
                    'flex items-center gap-2 text-[13px] font-semibold transition-colors duration-300',
                    state === 'next' ? 'text-subtle' : 'text-foreground'
                  )}
                >
                  <span
                    className={cn(
                      'flex size-7 shrink-0 items-center justify-center rounded-full text-xs tabular-nums',
                      state === 'now' && 'lw-fill',
                      state === 'done' &&
                        'border border-success/50 bg-success/14 text-success',
                      state === 'next' && 'border border-input'
                    )}
                  >
                    {state === 'done' ? (
                      <Check className="size-3.5 animate-pop" strokeWidth={3} />
                    ) : (
                      i + 1
                    )}
                  </span>
                  <span className={cn(state !== 'now' && 'max-sm:sr-only')}>
                    {label}
                    {state === 'done' && (
                      <span className="sr-only"> (done)</span>
                    )}
                  </span>
                </li>
              </React.Fragment>
            )
          })}
        </ol>

        <div className="flex w-full flex-1 flex-col items-center justify-center py-8">
          {children}
        </div>
      </div>
    </div>
  )
}

export function SetupWizard() {
  const {
    status,
    signer,
    pubkey,
    role,
    login,
    loginMethod,
    logout,
    apiClient
  } = useAuth()
  const { profile, loading: profileLoading } = useNostrProfile(pubkey)
  const [step, setStep] = useState<WizardStep>('idle')
  const [domain, setDomain] = useState('')
  const [endpointUrl, setEndpointUrl] = useState('')
  const [showAdvance, setShowAdvance] = useState(false)
  const [loadingProgress, setLoadingProgress] = useState(0)
  const [fadeOut, setFadeOut] = useState(false)
  const [community, setCommunity] = useState<CommunityData | null>(null)
  const [claimingRoot, setClaimingRoot] = useState(false)
  const checkedRef = useRef(false)

  // When auth becomes ready, check if onboarding is needed
  useEffect(() => {
    if (status !== 'authenticated' || !signer || checkedRef.current) return
    if (role === 'ADMIN') return

    checkedRef.current = true

    async function checkOnboarding() {
      try {
        const rootStatus = await checkRootStatus(signer!)
        if (!rootStatus.hasRoot && rootStatus.canAssignRoot) {
          // Show the "is this you?" confirmation first; the actual claim
          // fires after the user confirms. The rest of the wizard runs
          // as ADMIN (settings POST needs SETTINGS_WRITE).
          setStep('confirm-root')
          trackEvent(AnalyticsEvent.SETUP_STARTED)
        }
      } catch {
        // API error — don't show onboarding
      }
    }

    checkOnboarding()
  }, [status, signer, role])

  // Reset check when user logs out
  useEffect(() => {
    if (status !== 'unauthenticated') return

    checkedRef.current = false
    const timeout = setTimeout(() => setStep('idle'), 0)
    return () => clearTimeout(timeout)
  }, [status])

  async function handleConfirmRoot() {
    if (!signer) return
    setClaimingRoot(true)
    try {
      await claimRootRole(signer)
      // Refresh the JWT so the in-memory role reflects the DB change
      // (settings POST needs ADMIN). Skip if loginMethod is gone — rare,
      // but the next reload will re-exchange anyway.
      if (loginMethod) await login(signer, loginMethod)
      trackEvent(AnalyticsEvent.SETUP_STEP_COMPLETED, { step: 'confirm_root' })
      setStep('loading')
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Failed to claim root role'
      )
    } finally {
      setClaimingRoot(false)
    }
  }

  function handleSwitchAccount() {
    // logout() clears the JWT/signer; the unauthenticated useEffect
    // resets the wizard to 'idle' and AdminLayoutShell shows the
    // login screen so the user can pick a different account.
    logout()
  }

  // Loading screen — preload assets then transition to domain
  useEffect(() => {
    if (step !== 'loading') return

    let done = false
    const initialProgressTimer = setTimeout(() => {
      if (!done) setLoadingProgress(20)
    }, 0)
    let fadeTimer: ReturnType<typeof setTimeout> | null = null

    async function preload() {
      await new Promise<void>(resolve => {
        const img = new window.Image()
        img.src = '/logos/lawallet.svg'
        img.onload = () => resolve()
        img.onerror = () => resolve()
      })
      if (done) return
      setLoadingProgress(100)

      await new Promise(r => setTimeout(r, 200))
      if (done) return

      setFadeOut(true)
      fadeTimer = setTimeout(() => {
        setFadeOut(false)
        setStep('domain')
      }, 400)
    }

    preload()

    return () => {
      done = true
      clearTimeout(initialProgressTimer)
      if (fadeTimer) clearTimeout(fadeTimer)
    }
  }, [step])

  async function handleNext() {
    if (!domain.trim()) return

    const cleanDomain = domain.trim().toLowerCase()
    setStep('fetching')
    setCommunity(null)

    try {
      const res = await fetch('https://veintiuno.lat/api/communities')
      if (res.ok) {
        const communities: CommunityData[] = await res.json()
        const match = communities.find(
          c => c.domain === cleanDomain || c.domain === `www.${cleanDomain}`
        )
        if (match) {
          setCommunity(match)
          // Preload community images
          if (match.backgroundImage) {
            const img = new window.Image()
            img.src = match.backgroundImage
          }
          if (match.avatarImage) {
            const img = new window.Image()
            img.src = match.avatarImage
          }
          setStep('confirm')
          return
        }
      }
    } catch {
      // Network error — skip community lookup
    }

    // No community found — finish setup directly
    await finishSetup()
  }

  async function finishSetup() {
    if (!signer) return

    setStep('claiming')
    try {
      // Root role + JWT refresh already happened in handleConfirmRoot;
      // by the time we reach finishSetup the user is ADMIN. All that's
      // left is persisting the chosen domain/community and importing
      // related assets.
      const cleanDomain = domain.trim().toLowerCase()
      const cleanEndpoint = endpointUrl.trim().replace(/\/+$/, '').toLowerCase()
      await apiClient.post('/api/settings', {
        domain: cleanDomain,
        endpoint: cleanEndpoint,
        ...(community ? buildCommunitySettings(community) : {})
      })

      // Auto-import card designs when a community matched. The endpoint
      // reads is_community + community_id from settings (just saved above)
      // and pulls matching designs from veintiuno.lat. Failure here is
      // non-fatal — the admin can re-run from /admin/designs later.
      if (community) {
        try {
          await apiClient.post('/api/card-designs/import', {})
        } catch (err) {
          console.warn('Card design import failed', err)
        }
      }

      trackEvent(AnalyticsEvent.SETUP_COMPLETED, {
        community: community ? 'matched' : 'none'
      })
      toast.success('Setup complete. You are now the root administrator.')
      setStep('hidden')
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : 'Failed to complete setup'
      )
      setStep('confirm')
    }
  }

  // Don't render anything if idle or hidden
  if (step === 'idle' || step === 'hidden') return null

  // First-login confirmation: show the user's Nostr identity and ask them
  // to confirm they want to become root, with a Switch button to log out
  // and try a different account.
  if (step === 'confirm-root') {
    const displayName =
      profile?.displayName ||
      profile?.name ||
      (pubkey ? truncateNpub(pubkey) : 'Unknown')
    const avatarFallback = (
      profile?.name?.[0] ||
      profile?.displayName?.[0] ||
      pubkey?.slice(0, 2) ||
      '??'
    ).toUpperCase()

    return (
      <WizardFrame current={0}>
        <div className="w-full max-w-[420px] animate-fade-in">
          <Card>
            <CardContent className="flex flex-col items-center gap-5 p-7 text-center">
              <div className="relative">
                <Avatar
                  className={cn(
                    'size-20 ring-1 ring-white/14 transition-opacity duration-300',
                    profileLoading ? 'opacity-50' : 'opacity-100'
                  )}
                >
                  {profile?.picture && (
                    <AvatarImage src={profile.picture} alt={displayName} />
                  )}
                  <AvatarFallback className="text-xl">
                    {avatarFallback}
                  </AvatarFallback>
                </Avatar>
                {profileLoading && (
                  <div className="absolute inset-0 flex items-center justify-center">
                    <Spinner size={24} />
                  </div>
                )}
              </div>

              <div className="space-y-2">
                <p className="lw-label lw-label-slashes">
                  Set up as root admin
                </p>
                <p className="text-2xl font-extrabold leading-tight tracking-[-0.03em]">
                  {displayName}
                </p>
                {profile?.nip05 && (
                  <p className="font-mono text-[13px] text-muted-foreground">
                    {profile.nip05}
                  </p>
                )}
              </div>

              <p className="text-sm leading-relaxed text-muted-foreground">
                You&apos;re about to become the root administrator of this
                LaWallet instance. Continue if this is the right account.
              </p>
            </CardContent>
          </Card>

          <div className="mt-4 flex gap-3">
            <Button
              variant="secondary"
              size="lg"
              className="flex-1"
              onClick={handleSwitchAccount}
              disabled={claimingRoot}
            >
              Switch
            </Button>
            <Button
              size="lg"
              className="flex-1"
              onClick={handleConfirmRoot}
              disabled={claimingRoot}
            >
              {claimingRoot ? (
                <>
                  <Spinner size={16} className="text-current" />
                  Claiming…
                </>
              ) : (
                'Confirm'
              )}
            </Button>
          </div>
        </div>
      </WizardFrame>
    )
  }

  // Loading screen
  if (step === 'loading') {
    return (
      <WizardFrame current={1}>
        <div
          className={cn(
            'flex flex-col items-center gap-4 transition-opacity duration-300',
            fadeOut ? 'opacity-0' : 'opacity-100'
          )}
        >
          <p className="text-sm text-muted-foreground">Getting things ready…</p>
          {/* Determinate, so it grows by transform: the track never reflows. */}
          <div
            role="progressbar"
            aria-label="Loading setup"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={loadingProgress}
            className="h-2 w-48 overflow-hidden rounded-pill bg-white/8"
          >
            <div
              className="h-full origin-left rounded-pill bg-primary transition-transform duration-200 ease-out"
              style={{ transform: `scaleX(${loadingProgress / 100})` }}
            />
          </div>
        </div>
      </WizardFrame>
    )
  }

  // Community lookup — same full-screen treatment as the loading step so
  // the transition from the domain form is a clean fade instead of the
  // form vanishing while a small spinner pops in mid-page.
  if (step === 'fetching') {
    return (
      <WizardFrame current={1}>
        <div className="flex animate-fade flex-col items-center gap-4">
          <Spinner size={24} className="text-tone-light" />
          <p className="text-sm text-muted-foreground">Looking up community…</p>
        </div>
      </WizardFrame>
    )
  }

  const fullDomain =
    parseEndpoint(endpointUrl)?.host || domain || 'your community'

  // No stock hero: without the community's own banner the page's tone light
  // is the header, and the LaWallet isotype stands in for a missing avatar.
  const heroImage = community?.backgroundImage
  const avatarImage = community?.avatarImage || DEFAULT_ISOTYPO_SRC
  const communityName = community?.title || fullDomain

  if (step === 'domain') {
    const domainInvalid = domain.trim() !== '' && !isValidDomain(domain)
    return (
      <WizardFrame current={1}>
        <div className="w-full max-w-[480px] animate-fade-in space-y-4">
          <Card>
            <CardContent className="space-y-5 p-6 sm:p-7">
              <div className="space-y-2">
                <p className="lw-label lw-label-slashes">Domain</p>
                <h2 className="text-2xl font-extrabold leading-tight tracking-[-0.03em]">
                  Where your addresses live.
                </h2>
                <p className="text-sm text-muted-foreground">
                  Configure your domain. Lightning addresses will read
                  username@domain.
                </p>
              </div>

              <div className="space-y-2">
                <InputGroup>
                  <InputGroupText>username@</InputGroupText>
                  <Input
                    placeholder="domain.com"
                    aria-label="Domain"
                    value={domain}
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    inputMode="url"
                    aria-invalid={domainInvalid || undefined}
                    onChange={e => {
                      // Force lowercase on input so the value the user
                      // sees matches what we save (DNS is
                      // case-insensitive, but Settings stores literal
                      // strings — keep it consistent).
                      setDomain(e.target.value.toLowerCase())
                    }}
                  />
                </InputGroup>
                {domainInvalid && (
                  <p className="flex animate-field-in items-start gap-1.5 text-[13px] leading-snug text-danger">
                    <AlertCircle className="mt-px size-4 shrink-0" />
                    Enter a valid domain (e.g. example.com) — no protocol or
                    path.
                  </p>
                )}
              </div>

              <button
                type="button"
                aria-expanded={showAdvance}
                onClick={() => {
                  const next = !showAdvance
                  setShowAdvance(next)
                  if (next && !endpointUrl && typeof window !== 'undefined') {
                    setEndpointUrl(window.location.origin)
                  }
                }}
                className="mx-auto flex h-11 items-center gap-1 rounded-pill px-4 text-sm font-medium text-muted-foreground transition-colors hover:bg-white/5 hover:text-foreground"
              >
                Advanced
                <ChevronDown
                  className={cn(
                    'size-4 transition-transform duration-200 ease-out',
                    showAdvance && 'rotate-180'
                  )}
                />
              </button>

              {showAdvance && (
                <div className="animate-field-in space-y-2">
                  <Label htmlFor="setup-endpoint">Endpoint URL</Label>
                  <Input
                    id="setup-endpoint"
                    type="url"
                    placeholder="https://admin.domain.com"
                    value={endpointUrl}
                    onChange={e => setEndpointUrl(e.target.value)}
                  />
                </div>
              )}
            </CardContent>
          </Card>

          <Button
            size="lg"
            className="w-full"
            disabled={!domain.trim() || domainInvalid}
            onClick={handleNext}
          >
            Next
            <ArrowRight />
          </Button>
        </div>
      </WizardFrame>
    )
  }

  // step === 'confirm' | 'claiming'
  return (
    <WizardFrame current={2}>
      <div className="w-full max-w-[480px] animate-fade-in space-y-4">
        <Card>
          {heroImage && (
            <div className="relative m-1.5 h-[180px] overflow-hidden rounded-2xl">
              <img
                src={heroImage}
                alt=""
                className="absolute inset-0 h-full w-full object-cover"
              />
            </div>
          )}
          <CardContent className="p-6 sm:p-7">
            <div className="flex items-center gap-4">
              <div className="relative size-14 shrink-0 overflow-hidden rounded-lg ring-1 ring-white/14">
                <img
                  src={avatarImage}
                  alt=""
                  className={cn(
                    'absolute inset-0 h-full w-full',
                    community?.avatarImage
                      ? 'object-cover'
                      : 'object-contain p-2.5'
                  )}
                />
              </div>
              <div className="min-w-0 space-y-1.5">
                <p className="lw-label lw-label-slashes">
                  Is this your community?
                </p>
                <p className="truncate text-xl font-extrabold leading-tight tracking-tight">
                  {communityName}
                </p>
                {community?.city && community?.country && (
                  <p className="text-[13px] text-muted-foreground">
                    {community.city}, {community.country}
                  </p>
                )}
              </div>
            </div>
          </CardContent>
        </Card>

        <div className="flex gap-3">
          <Button
            variant="secondary"
            size="lg"
            className="flex-1"
            onClick={() => {
              setCommunity(null)
              setStep('domain')
            }}
            disabled={step === 'claiming'}
          >
            Back
          </Button>
          <Button
            size="lg"
            className="flex-1"
            onClick={finishSetup}
            disabled={step === 'claiming'}
          >
            {step === 'claiming' ? (
              <>
                <Spinner size={16} className="text-current" />
                Setting up…
              </>
            ) : (
              'Confirm'
            )}
          </Button>
        </div>
      </div>
    </WizardFrame>
  )
}
