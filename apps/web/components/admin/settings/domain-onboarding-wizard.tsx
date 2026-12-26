'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  CircleAlert,
  CircleDashed,
  Copy,
  ExternalLink,
  Globe2,
  LockKeyhole,
  RefreshCw,
  Route,
  Search,
  Sparkles,
  WandSparkles
} from 'lucide-react'
import { toast } from 'sonner'
import type {
  DomainProbeResult,
  InstructionProfile,
  ProbeCheck
} from '@/lib/domain-onboarding'
import { useAuth } from '@/components/admin/auth-context'
import { invalidateApiPath } from '@/lib/client/hooks/use-api'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import {
  InputGroup,
  InputGroupPrefix,
  InputGroupText
} from '@/components/ui/input-group'
import { Badge } from '@/components/ui/badge'
import { BrandSymbol } from '@/components/ui/brand-symbol'
import { Spinner } from '@/components/ui/spinner'
import {
  DataTile,
  Field,
  Notice
} from '@/components/admin/settings/settings-layout'
import { cn } from '@/lib/utils'
import { copyText } from '@/components/ui/copy-text'
import { isValidDomain } from '@/lib/public-url-utils'

const WORDPRESS_PLUGIN_URL =
  'https://wordpress.org/plugins/lawallet-lightning-address/'

type WizardStep = 'input' | 'checking' | 'result'

interface ProbeRunOptions {
  preserveVisibleResult?: boolean
}

interface DomainOnboardingWizardProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  initialDomain: string
  initialEndpoint: string
  /** The operator's `PUBLIC_URL`: what a blank endpoint means when set. */
  publicUrl?: string
  currentOrigin: string
  latestProbeResult?: DomainProbeResult | null
  latestProbeError?: string | null
  latestProbeChecking?: boolean
  onConfigured: (values: { domain: string; endpoint: string }) => void
  updateSettings: (data: Record<string, string>) => Promise<unknown>
}

interface ActiveProbe {
  domain: string
  endpoint: string
  startedAt: number
}

const ACTIVE_PROBE_STORAGE_KEY = 'lawallet-domain-wizard-active-probe'
const ACTIVE_PROBE_RESULT_STORAGE_KEY =
  'lawallet-domain-wizard-active-probe-result'
const ACTIVE_PROBE_TTL_MS = 2 * 60 * 1000

function normalizeEndpoint(endpoint: string): string {
  return endpoint.trim().replace(/\/+$/, '').toLowerCase()
}

function readActiveProbe(): ActiveProbe | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.sessionStorage.getItem(ACTIVE_PROBE_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<ActiveProbe>
    if (
      typeof parsed.domain !== 'string' ||
      typeof parsed.endpoint !== 'string' ||
      typeof parsed.startedAt !== 'number' ||
      Date.now() - parsed.startedAt > ACTIVE_PROBE_TTL_MS
    ) {
      window.sessionStorage.removeItem(ACTIVE_PROBE_STORAGE_KEY)
      return null
    }
    return {
      domain: parsed.domain,
      endpoint: parsed.endpoint,
      startedAt: parsed.startedAt
    }
  } catch {
    window.sessionStorage.removeItem(ACTIVE_PROBE_STORAGE_KEY)
    return null
  }
}

function writeActiveProbe(
  domain: string,
  endpoint: string
): ActiveProbe | null {
  if (typeof window === 'undefined') return null
  const activeProbe = { domain, endpoint, startedAt: Date.now() }
  window.sessionStorage.setItem(
    ACTIVE_PROBE_STORAGE_KEY,
    JSON.stringify(activeProbe)
  )
  return activeProbe
}

function clearActiveProbe() {
  if (typeof window !== 'undefined') {
    window.sessionStorage.removeItem(ACTIVE_PROBE_STORAGE_KEY)
    window.sessionStorage.removeItem(ACTIVE_PROBE_RESULT_STORAGE_KEY)
  }
}

function probeMatchesActive(
  result: DomainProbeResult,
  activeProbe: ActiveProbe
): boolean {
  return (
    result.domain === activeProbe.domain &&
    normalizeEndpoint(result.endpoint) ===
      normalizeEndpoint(activeProbe.endpoint)
  )
}

function readActiveProbeResult(
  activeProbe: ActiveProbe
): DomainProbeResult | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.sessionStorage.getItem(ACTIVE_PROBE_RESULT_STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as {
      savedAt?: number
      result?: DomainProbeResult
    }
    if (
      typeof parsed.savedAt !== 'number' ||
      !parsed.result ||
      Date.now() - parsed.savedAt > ACTIVE_PROBE_TTL_MS ||
      !probeMatchesActive(parsed.result, activeProbe)
    ) {
      window.sessionStorage.removeItem(ACTIVE_PROBE_RESULT_STORAGE_KEY)
      return null
    }
    return parsed.result
  } catch {
    window.sessionStorage.removeItem(ACTIVE_PROBE_RESULT_STORAGE_KEY)
    return null
  }
}

function writeActiveProbeResult(result: DomainProbeResult) {
  if (typeof window !== 'undefined') {
    window.sessionStorage.setItem(
      ACTIVE_PROBE_RESULT_STORAGE_KEY,
      JSON.stringify({ savedAt: Date.now(), result })
    )
  }
}

function StatusIcon({ check }: { check: ProbeCheck }) {
  if (check.state === 'pass')
    return <CheckCircle2 className="size-4 text-success" />
  if (check.state === 'skip')
    return <AlertTriangle className="size-4 text-warning" />
  return <CircleAlert className="size-4 text-danger" />
}

function checkingDetailFor(label: string) {
  if (label === 'LNURL') return 'Checking Lightning Address discovery.'
  if (label === 'NIP-05') return 'Checking Nostr identity discovery.'
  return 'Checking discovery.'
}

const CHECK_LIST =
  'lw-inset divide-y divide-white/6 overflow-hidden rounded-2xl text-left'

/** One discovery check: its state, its protocol name in mono, what was seen. */
function CheckRow({
  label,
  detail,
  children
}: {
  label: string
  detail: string
  /** The state glyph. */
  children: React.ReactNode
}) {
  return (
    <div className="flex gap-3 p-3.5">
      <span className="grid size-7 shrink-0 place-items-center rounded-full bg-white/8">
        {children}
      </span>
      <div className="min-w-0">
        <p className="font-mono text-[13px] font-medium leading-7">{label}</p>
        <p className="text-[13px] leading-relaxed text-muted-foreground">
          {detail}
        </p>
      </div>
    </div>
  )
}

/** A check still running. Static: the step's one spinner lives elsewhere. */
function PendingGlyph() {
  return <CircleDashed className="size-4 text-tone-light" />
}

function DiscoveryStatusList({
  checks,
  loading = false
}: {
  checks: ProbeCheck[]
  loading?: boolean
}) {
  return (
    <div className={CHECK_LIST}>
      {checks.map(check => (
        <CheckRow
          key={check.label}
          label={check.label}
          detail={loading ? checkingDetailFor(check.label) : check.detail}
        >
          {loading ? <PendingGlyph /> : <StatusIcon check={check} />}
        </CheckRow>
      ))}
    </div>
  )
}

function DiscoveryCheckingList() {
  const checks = [
    {
      label: 'LNURL',
      detail: 'Checking Lightning Address discovery.'
    },
    {
      label: 'NIP-05',
      detail: 'Checking Nostr identity discovery.'
    }
  ]

  return (
    <div className={CHECK_LIST}>
      {checks.map(check => (
        <CheckRow key={check.label} label={check.label} detail={check.detail}>
          <PendingGlyph />
        </CheckRow>
      ))}
    </div>
  )
}

/** WordPress brand mark from Simple Icons, rendered inline to avoid a dependency. */
function WordPressIcon(props: React.SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden {...props}>
      <path d="M21.469 6.825c.84 1.537 1.318 3.3 1.318 5.175 0 3.979-2.156 7.456-5.363 9.325l3.295-9.527c.615-1.54.82-2.771.82-3.864 0-.405-.026-.78-.07-1.11m-7.981.105c.647-.03 1.232-.105 1.232-.105.582-.075.514-.93-.067-.899 0 0-1.755.135-2.88.135-1.064 0-2.85-.15-2.85-.15-.585-.03-.661.855-.075.885 0 0 .54.061 1.125.09l1.68 4.605-2.37 7.08L5.354 6.9c.649-.03 1.234-.1 1.234-.1.585-.075.516-.93-.065-.896 0 0-1.746.138-2.874.138-.2 0-.438-.008-.69-.015C4.911 3.15 8.235 1.215 12 1.215c2.809 0 5.365 1.072 7.286 2.833-.046-.003-.091-.009-.141-.009-1.06 0-1.812.923-1.812 1.914 0 .89.513 1.643 1.06 2.531.411.72.89 1.643.89 2.977 0 .915-.354 1.994-.821 3.479l-1.075 3.585-3.9-11.61.001.014zM12 22.784c-1.059 0-2.081-.153-3.048-.437l3.237-9.406 3.315 9.087c.024.053.05.101.078.149-1.12.393-2.325.609-3.582.609M1.211 12c0-1.564.336-3.05.935-4.39L7.29 21.709C3.694 19.96 1.212 16.271 1.211 12M12 0C5.385 0 0 5.385 0 12s5.385 12 12 12 12-5.385 12-12S18.615 0 12 0" />
    </svg>
  )
}

function PlatformBadge({
  platform
}: {
  platform: DomainProbeResult['platform']
}) {
  if (platform.kind === 'wordpress') {
    return (
      <Badge variant="secondary">
        <WordPressIcon className="size-3.5" />
        WordPress
      </Badge>
    )
  }

  return <Badge variant="outline">{platform.label}</Badge>
}

function WordPressPluginCallout({ endpoint }: { endpoint: string }) {
  async function copyEndpoint() {
    if (await copyText(endpoint)) toast.success('Instance URL copied')
    else toast.error('Could not copy')
  }

  return (
    <div className="lw-inset flex flex-col gap-4 rounded-2xl p-4">
      <div className="flex min-w-0 items-center gap-3.5">
        <span className="grid size-11 shrink-0 place-items-center rounded-lg bg-white/10 text-foreground">
          <WordPressIcon className="size-6" />
        </span>
        <div className="min-w-0">
          <p className="text-[15px] font-semibold leading-snug">
            WordPress detected
          </p>
          <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">
            Set up the plugin to connect to this instance.
          </p>
        </div>
      </div>

      <DataTile label="Plugin instance URL" value={endpoint}>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="-mr-2 shrink-0"
          onClick={copyEndpoint}
          aria-label="Copy plugin instance URL"
        >
          <Copy />
        </Button>
      </DataTile>

      <Button asChild variant="secondary" className="w-full">
        <a
          href={WORDPRESS_PLUGIN_URL}
          target="_blank"
          rel="noopener noreferrer"
        >
          <WordPressIcon />
          Download plugin
          <ExternalLink />
        </a>
      </Button>
    </div>
  )
}

// Nine pieces in the page tone, its light step and white: a short burst
// behind the checkmark, never a rain of colours.
const CONFETTI_COLORS = [
  'var(--lw-tone)',
  'var(--lw-tone-light)',
  'var(--lw-color-white)'
]

const CONFETTI_PIECES = [
  { left: '8%', delay: '0ms', size: 7, travel: -68, rotate: -24 },
  { left: '18%', delay: '70ms', size: 5, travel: -88, rotate: 31 },
  { left: '29%', delay: '35ms', size: 8, travel: -76, rotate: 42 },
  { left: '39%', delay: '115ms', size: 5, travel: -94, rotate: -38 },
  { left: '50%', delay: '15ms', size: 7, travel: -84, rotate: 28 },
  { left: '61%', delay: '95ms', size: 6, travel: -72, rotate: -30 },
  { left: '72%', delay: '45ms', size: 8, travel: -90, rotate: 36 },
  { left: '84%', delay: '125ms', size: 5, travel: -78, rotate: -27 },
  { left: '93%', delay: '60ms', size: 7, travel: -86, rotate: 24 }
]

function SuccessConfetti() {
  return (
    <div
      className="pointer-events-none absolute inset-x-3 top-4 h-32 overflow-hidden"
      aria-hidden="true"
    >
      {/* Static and compositor-only (opacity + transform); per-piece values
          arrive through inline CSS variables. Reduced motion is global: every
          piece lands on its last, invisible frame. */}
      <style>
        {`
          @keyframes domain-confetti-pop {
            0% { opacity: 0; transform: translate3d(0, 28px, 0) scale(0.45) rotate(0deg); }
            18% { opacity: 1; }
            100% { opacity: 0; transform: translate3d(var(--confetti-x), var(--confetti-y), 0) scale(1) rotate(var(--confetti-rotate)); }
          }
        `}
      </style>
      {CONFETTI_PIECES.map((piece, index) => (
        <span
          key={`${piece.left}-${index}`}
          className="absolute bottom-0"
          style={{
            left: piece.left,
            width: piece.size,
            height: piece.size + 4,
            backgroundColor: CONFETTI_COLORS[index % CONFETTI_COLORS.length],
            animation:
              'domain-confetti-pop var(--lw-duration-reveal) var(--lw-ease-out) both',
            animationDelay: piece.delay,
            ['--confetti-x' as string]: `${(index % 2 === 0 ? 1 : -1) * (18 + index * 3)}px`,
            ['--confetti-y' as string]: `${piece.travel}px`,
            ['--confetti-rotate' as string]: `${piece.rotate * 6}deg`
          }}
        />
      ))}
    </div>
  )
}

function SuccessCheckmark() {
  return (
    <div className="relative mx-auto grid size-20 place-items-center rounded-full bg-success/14 inset-ring inset-ring-success/35">
      <span className="grid size-14 animate-pop place-items-center rounded-full bg-success text-lw-night">
        <Check className="size-7" strokeWidth={3} />
      </span>
    </div>
  )
}

function ConnectedMetric({
  label,
  value,
  icon: Icon
}: {
  label: string
  value: string
  icon: React.ComponentType<React.SVGProps<SVGSVGElement>>
}) {
  return (
    <div className="flex min-w-0 items-center gap-3 rounded-lg bg-black/30 p-3 inset-ring inset-ring-white/8">
      <span className="grid size-9 shrink-0 place-items-center rounded-md bg-white/8 text-muted-foreground">
        <Icon className="size-4" />
      </span>
      <div className="min-w-0">
        <p className="lw-label">{label}</p>
        <p className="mt-1.5 truncate font-mono text-[13px]" title={value}>
          {value}
        </p>
      </div>
    </div>
  )
}

function ConnectedCheckPill({ check }: { check: ProbeCheck }) {
  return (
    <div className="flex min-w-0 items-center gap-2.5 rounded-lg bg-black/30 px-3 py-2.5 inset-ring inset-ring-white/8">
      <span className="grid size-7 shrink-0 place-items-center rounded-full bg-white/8">
        <StatusIcon check={check} />
      </span>
      <div className="min-w-0">
        <p className="truncate font-mono text-[13px] font-medium">
          {check.label}
        </p>
        <p className="text-xs text-muted-foreground">Ready</p>
      </div>
    </div>
  )
}

/** "Re-checking", shown while a visible result is probed again. Static: the
    Re-check button carries the one spinner. */
function RecheckingBadge({ probing }: { probing: boolean }) {
  return (
    <Badge
      variant="outline"
      className={cn(
        'transition-opacity duration-200',
        probing ? 'opacity-100' : 'invisible opacity-0'
      )}
    >
      <RefreshCw className="size-3" />
      Re-checking
    </Badge>
  )
}

function DomainConnectedScreen({
  result,
  domain,
  endpoint,
  probing
}: {
  result: DomainProbeResult
  domain: string
  endpoint: string
  probing: boolean
}) {
  return (
    <div className="lw-tint lw-tint-success relative isolate min-w-0 overflow-hidden rounded-2xl p-4 sm:p-5">
      <SuccessConfetti />
      <div className="relative space-y-5">
        <SuccessCheckmark />

        <div className="mx-auto max-w-sm space-y-2.5 text-center">
          <Badge variant="success">
            <Check className="size-3" strokeWidth={3} />
            Domain verified
          </Badge>
          <h3 className="text-xl font-semibold leading-tight tracking-tight">
            Domain successfully connected
          </h3>
          <p className="text-sm leading-relaxed text-muted-foreground">
            LNURL and NIP-05 discovery are now routed through this LaWallet
            instance.
          </p>
        </div>

        <div className="grid min-w-0 gap-2 sm:grid-cols-2">
          <ConnectedMetric
            label="Domain"
            value={domain || result.domain}
            icon={Globe2}
          />
          <ConnectedMetric
            label="Instance"
            value={endpoint || result.endpoint}
            icon={LockKeyhole}
          />
        </div>

        <div className="grid min-w-0 gap-2 sm:grid-cols-2">
          <ConnectedCheckPill check={result.checks.lnurl} />
          <ConnectedCheckPill check={result.checks.nip05} />
        </div>

        {result.platform.kind === 'wordpress' && (
          <WordPressPluginCallout endpoint={endpoint} />
        )}

        <div className="flex justify-center">
          <RecheckingBadge probing={probing} />
        </div>
      </div>
    </div>
  )
}

function InstructionChooser({
  options,
  selected,
  search,
  onSearchChange,
  onSelect
}: {
  options: InstructionProfile[]
  selected?: InstructionProfile
  search: string
  onSearchChange: (value: string) => void
  onSelect: (option: InstructionProfile) => void
}) {
  const filtered = options.filter(option => {
    const query = search.trim().toLowerCase()
    const haystack =
      `${option.label ?? ''} ${option.title} ${option.summary}`.toLowerCase()
    return haystack.includes(query)
  })

  return (
    <div className="flex flex-col gap-3">
      <InputGroup>
        <InputGroupPrefix>
          <Search />
        </InputGroupPrefix>
        <Input
          value={search}
          onChange={event => onSearchChange(event.target.value)}
          placeholder="Search infrastructure"
          aria-label="Search infrastructure"
          className="h-11 px-3 text-sm"
        />
      </InputGroup>
      <div className="flex max-h-32 flex-wrap gap-2 overflow-y-auto py-1">
        {filtered.map(option => {
          const active = selected?.kind === option.kind
          return (
            <button
              key={option.kind ?? option.title}
              type="button"
              aria-pressed={active}
              onClick={() => onSelect(option)}
              className={cn(
                // 36px to the eye, 44px to the finger.
                'relative h-9 rounded-pill px-3.5 text-[13px] font-medium transition-[color,background-color,transform,translate,scale,rotate] before:absolute before:inset-x-0 before:-inset-y-1 active:scale-96 active:duration-80',
                active
                  ? 'lw-tint text-foreground'
                  : 'bg-white/6 text-muted-foreground inset-ring inset-ring-white/10 hover:bg-white/10 hover:text-foreground'
              )}
            >
              {option.label ?? option.title}
            </button>
          )
        })}
        {filtered.length === 0 && (
          <p className="px-1 py-2 text-[13px] text-muted-foreground">
            No matching infrastructure.
          </p>
        )}
      </div>
    </div>
  )
}

/** The route the wizard sets up: the domain on one side, this instance on the
    other, joined by a line in the page tone. */
function RouteIllustration() {
  const node =
    'grid size-14 shrink-0 place-items-center rounded-full bg-white/6 inset-ring inset-ring-white/12'
  return (
    <div
      className="flex items-center justify-center gap-3 py-3"
      aria-hidden="true"
    >
      <span className={cn(node, 'text-muted-foreground')}>
        <BrandSymbol name="address" className="size-6" />
      </span>
      <span className="h-0.5 w-24 rounded-pill bg-linear-to-r from-white/15 to-tone-light" />
      <span className={cn(node, 'lw-tint text-tone-light')}>
        <BrandSymbol name="server" className="size-6" />
      </span>
    </div>
  )
}

const WIZARD_STEPS: { id: WizardStep; label: string }[] = [
  { id: 'input', label: 'Domain' },
  { id: 'checking', label: 'Check' },
  { id: 'result', label: 'Result' }
]

/** The kit's stepper: done steps fill with the tone and their line draws in. */
function WizardSteps({
  step,
  complete
}: {
  step: WizardStep
  /** The last step succeeded, so it counts as done too. */
  complete: boolean
}) {
  const current = WIZARD_STEPS.findIndex(item => item.id === step)
  return (
    <ol className="flex min-w-0 items-center gap-2.5">
      {WIZARD_STEPS.map((item, index) => {
        const last = index === WIZARD_STEPS.length - 1
        const done = index < current || (last && complete && index === current)
        const now = index === current && !done
        return (
          <li
            key={item.id}
            aria-current={index === current ? 'step' : undefined}
            className={cn(
              'flex items-center gap-2.5',
              !last && 'min-w-0 flex-1'
            )}
          >
            <span
              className={cn(
                'grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold tabular-nums transition-colors duration-300',
                done
                  ? 'bg-primary text-primary-foreground'
                  : now
                    ? 'bg-primary/16 text-tone-light inset-ring-2 inset-ring-tone-light'
                    : 'text-subtle inset-ring-2 inset-ring-white/20'
              )}
            >
              {done ? (
                <Check className="size-3.5 animate-pop" strokeWidth={3} />
              ) : (
                index + 1
              )}
            </span>
            <span
              className={cn(
                'text-[13px] font-medium transition-colors duration-300',
                done || now ? 'text-foreground' : 'text-subtle'
              )}
            >
              {item.label}
            </span>
            {!last && (
              <span className="h-0.5 min-w-3 flex-1 overflow-hidden rounded-pill bg-white/12">
                <span
                  className={cn(
                    'block h-full origin-left bg-primary transition-transform duration-300 ease-out',
                    index < current ? 'scale-x-100' : 'scale-x-0'
                  )}
                />
              </span>
            )}
          </li>
        )
      })}
    </ol>
  )
}

export function DomainOnboardingWizard({
  open,
  onOpenChange,
  initialDomain,
  initialEndpoint,
  publicUrl,
  currentOrigin,
  latestProbeResult,
  latestProbeError,
  latestProbeChecking = false,
  onConfigured,
  updateSettings
}: DomainOnboardingWizardProps) {
  const { apiClient } = useAuth()
  const [step, setStep] = useState<WizardStep>('input')
  const [domain, setDomain] = useState(initialDomain)
  const [endpoint, setEndpoint] = useState(initialEndpoint)
  const [saving, setSaving] = useState(false)
  const [probing, setProbing] = useState(false)
  const [result, setResult] = useState<DomainProbeResult | null>(null)
  const [probeError, setProbeError] = useState<string | null>(null)
  const [instructionSearch, setInstructionSearch] = useState('')
  const [selectedInstructionKind, setSelectedInstructionKind] = useState<
    string | null
  >(null)
  const openInitializedRef = useRef(false)
  const activeProbeRef = useRef<ActiveProbe | null>(null)
  const resumedProbeKeyRef = useRef<string | null>(null)

  const cleanDomain = domain.trim().toLowerCase()
  const endpointValue = normalizeEndpoint(endpoint)
  // A blank endpoint defaults to PUBLIC_URL, else the domain itself — what the
  // settings route does with one, so what we probe is what gets saved. When the
  // domain fronts another stack the probe falls back to `apiGatewayEndpoint`
  // (this origin) on its own, so this costs nothing in the rewrite setup.
  const probeEndpointValue =
    endpointValue ||
    publicUrl ||
    (cleanDomain ? `https://${cleanDomain}` : currentOrigin)
  const invalidDomain = cleanDomain !== '' && !isValidDomain(cleanDomain)
  const lawalletHost = useMemo(
    () => (cleanDomain ? `lawallet.${cleanDomain}` : 'lawallet.example.com'),
    [cleanDomain]
  )

  useEffect(() => {
    if (!open) {
      openInitializedRef.current = false
      return
    }
    if (openInitializedRef.current) return
    openInitializedRef.current = true

    const activeProbe = readActiveProbe()
    const activeProbeResult = activeProbe
      ? readActiveProbeResult(activeProbe)
      : null
    activeProbeRef.current = activeProbe
    setDomain(activeProbe?.domain ?? initialDomain)
    setEndpoint(activeProbe?.endpoint ?? initialEndpoint)
    setStep(activeProbeResult ? 'result' : activeProbe ? 'checking' : 'input')
    setResult(activeProbeResult)
    setProbeError(null)
    setInstructionSearch('')
    setSelectedInstructionKind(null)
  }, [initialDomain, initialEndpoint, open])

  useEffect(() => {
    if (!open || step !== 'input') return
    setDomain(prev => prev || initialDomain)
    setEndpoint(prev => prev || initialEndpoint)
  }, [initialDomain, initialEndpoint, open, step])

  useEffect(() => {
    if (!open || saving || probing) return

    const activeProbe = activeProbeRef.current ?? readActiveProbe()
    if (!activeProbe) return
    activeProbeRef.current = activeProbe

    if (latestProbeChecking && step !== 'result' && !result && !probeError) {
      setStep('checking')
      return
    }

    const latestProbeMatches =
      latestProbeResult?.domain === activeProbe.domain &&
      normalizeEndpoint(latestProbeResult.endpoint) ===
        normalizeEndpoint(activeProbe.endpoint)

    if (latestProbeMatches) {
      writeActiveProbeResult(latestProbeResult)
      setDomain(activeProbe.domain)
      setEndpoint(activeProbe.endpoint)
      setResult(latestProbeResult)
      setProbeError(null)
      setInstructionSearch('')
      setSelectedInstructionKind(null)
      setStep('result')
      return
    }

    if (latestProbeError) {
      setProbeError(latestProbeError)
      setResult(null)
      setStep('result')
    }
  }, [
    latestProbeChecking,
    latestProbeError,
    latestProbeResult,
    open,
    probing,
    probeError,
    result,
    saving,
    step
  ])

  const runProbe = useCallback(
    async (
      nextDomain = cleanDomain,
      nextEndpoint = probeEndpointValue,
      options: ProbeRunOptions = {}
    ) => {
      const preserveVisibleResult =
        options.preserveVisibleResult === true &&
        step === 'result' &&
        Boolean(result || probeError)

      setProbing(true)
      if (!preserveVisibleResult) {
        setStep('checking')
        setResult(null)
        setProbeError(null)
      }
      try {
        const probe = await apiClient.post<DomainProbeResult>(
          '/api/settings/domain-probe',
          {
            domain: nextDomain,
            endpoint: nextEndpoint,
            apiGatewayEndpoint: currentOrigin
          }
        )
        writeActiveProbeResult(probe)
        setResult(probe)
        setProbeError(null)
        setInstructionSearch('')
        setSelectedInstructionKind(null)
        setStep('result')
        invalidateApiPath('/api/settings')
      } catch (error) {
        const message =
          error instanceof Error ? error.message : 'Domain check failed'
        setProbeError(message)
        if (!preserveVisibleResult) setResult(null)
        toast.error(message)
        setStep('result')
      } finally {
        setProbing(false)
      }
    },
    [
      apiClient,
      cleanDomain,
      currentOrigin,
      probeEndpointValue,
      probeError,
      result,
      step
    ]
  )

  useEffect(() => {
    if (!open || saving || probing || step !== 'checking') return

    const activeProbe = activeProbeRef.current ?? readActiveProbe()
    if (!activeProbe) return
    activeProbeRef.current = activeProbe

    const probeKey = `${activeProbe.domain}|${activeProbe.endpoint}|${activeProbe.startedAt}`
    if (resumedProbeKeyRef.current === probeKey) return
    resumedProbeKeyRef.current = probeKey

    void runProbe(activeProbe.domain, activeProbe.endpoint)
  }, [open, probing, runProbe, saving, step])

  async function handleStart() {
    if (!cleanDomain || invalidDomain) {
      toast.error('Enter a valid domain first')
      return
    }

    activeProbeRef.current = writeActiveProbe(cleanDomain, probeEndpointValue)
    setResult(null)
    setProbeError(null)
    setStep('checking')
    setSaving(true)
    try {
      await updateSettings({
        domain: cleanDomain,
        endpoint: probeEndpointValue
      })
      onConfigured({
        domain: cleanDomain,
        endpoint: probeEndpointValue
      })
      toast.success('Domain saved')
      setSaving(false)
      await runProbe(cleanDomain, probeEndpointValue)
    } catch (error) {
      activeProbeRef.current = null
      clearActiveProbe()
      setStep('input')
      setResult(null)
      setProbeError(null)
      toast.error(
        error instanceof Error ? error.message : 'Could not save domain'
      )
    } finally {
      setSaving(false)
    }
  }

  async function copySnippet() {
    if (!selectedInstruction) return
    if (await copyText(selectedInstruction.snippet)) toast.success('Copied')
    else toast.error('Could not copy')
  }

  function resetAndClose(nextOpen: boolean) {
    if (!nextOpen && (saving || probing)) return
    onOpenChange(nextOpen)
    if (!nextOpen) {
      activeProbeRef.current = null
      clearActiveProbe()
      setStep('input')
      setResult(null)
      setProbeError(null)
      setInstructionSearch('')
      setSelectedInstructionKind(null)
      setSaving(false)
      setProbing(false)
    }
  }

  const ready = !probeError && result?.status === 'ready'
  const rewriteNeeded = !probeError && result?.status === 'rewrite-needed'
  const requiresInstructionChoice = Boolean(
    result &&
    result.status !== 'ready' &&
    (result.instructions.kind === 'unknown' ||
      result.platform.kind === 'unknown' ||
      result.platform.confidence === 'low' ||
      (result.platform.kind === 'lawallet' &&
        result.checks.instance.state !== 'pass'))
  )
  const selectedInstruction =
    result?.instructionOptions.find(
      option => option.kind === selectedInstructionKind
    ) ?? (requiresInstructionChoice ? undefined : result?.instructions)
  const wordpressDetected = result?.platform.kind === 'wordpress'
  const showManualInstructions = Boolean(result && !wordpressDetected)

  function renderStepPanel(
    panelStep: WizardStep,
    children: React.ReactNode,
    className?: string
  ) {
    const active = step === panelStep

    return (
      <div
        aria-hidden={!active}
        className={cn(
          'col-start-1 row-start-1 min-w-0 transition-opacity duration-200 ease-out',
          active
            ? 'visible opacity-100'
            : 'pointer-events-none invisible opacity-0',
          className
        )}
      >
        {children}
      </div>
    )
  }

  return (
    <Dialog open={open} onOpenChange={resetAndClose}>
      <DialogContent
        className="w-[calc(100vw-2rem)] max-w-[calc(100vw-2rem)] min-w-0 max-h-[92vh] overflow-x-hidden overflow-y-auto sm:max-w-[560px]"
        onChange={event => event.stopPropagation()}
      >
        <DialogHeader className="min-w-0 pr-6">
          <DialogTitle className="flex items-center gap-3">
            <span className="grid size-9 shrink-0 place-items-center rounded-lg bg-primary/16 text-tone-light">
              <WandSparkles className="size-[18px]" />
            </span>
            Domain setup
          </DialogTitle>
          <DialogDescription>
            Save the domain, then check wallet discovery.
          </DialogDescription>
        </DialogHeader>

        <WizardSteps step={step} complete={Boolean(ready)} />

        <div className="grid min-w-0 min-h-[340px] overflow-hidden">
          {renderStepPanel(
            'input',
            <>
              <RouteIllustration />

              <div className="grid min-w-0 gap-5">
                <Field
                  label="Domain"
                  htmlFor="domain-setup-domain"
                  error={
                    invalidDomain &&
                    'Enter a valid domain (e.g. example.com), without the protocol.'
                  }
                >
                  <InputGroup className="min-w-0">
                    <InputGroupText>https://</InputGroupText>
                    <Input
                      id="domain-setup-domain"
                      autoFocus
                      placeholder="example.com"
                      value={domain}
                      onChange={event => setDomain(event.target.value)}
                      aria-invalid={invalidDomain || undefined}
                    />
                  </InputGroup>
                </Field>

                <Field
                  label="LaWallet endpoint"
                  htmlFor="domain-setup-endpoint"
                >
                  <Input
                    id="domain-setup-endpoint"
                    className="min-w-0"
                    placeholder={currentOrigin || lawalletHost}
                    value={endpoint}
                    onChange={event => setEndpoint(event.target.value)}
                  />
                </Field>
              </div>

              <Notice icon={Route} title="Flexible hosting">
                Host LaWallet at{' '}
                <span className="font-mono text-foreground wrap-anywhere">
                  {lawalletHost}
                </span>{' '}
                and keep your main landing page on the root domain.
              </Notice>
            </>,
            // Room for the field's focus halo inside the clipped grid.
            'space-y-5 p-1'
          )}

          {renderStepPanel(
            'checking',
            <>
              <div className="flex flex-col items-center gap-3 text-center">
                <Spinner size={32} className="text-tone-light" />
                <div className="space-y-1.5">
                  <h3 className="text-[17px] font-semibold leading-snug tracking-tight">
                    {saving ? 'Saving domain' : 'Checking routes'}
                  </h3>
                  <p className="text-sm leading-relaxed text-muted-foreground">
                    LNURL and NIP-05 discovery are being tested from the server.
                  </p>
                </div>
              </div>
              <DiscoveryCheckingList />
            </>,
            'flex min-w-0 min-h-[340px] flex-col justify-center gap-5'
          )}

          {renderStepPanel(
            'result',
            <>
              {ready && result ? (
                <DomainConnectedScreen
                  result={result}
                  domain={cleanDomain}
                  endpoint={probeEndpointValue}
                  probing={probing}
                />
              ) : (
                <>
                  <div className="flex min-h-6 flex-wrap items-center gap-2">
                    {result && <PlatformBadge platform={result.platform} />}
                    <RecheckingBadge probing={probing} />
                  </div>

                  <div className="space-y-1.5">
                    <h3 className="text-[19px] font-semibold leading-snug tracking-tight">
                      {probeError
                        ? 'Check could not finish'
                        : wordpressDetected
                          ? 'Install the WordPress plugin'
                          : rewriteNeeded
                            ? 'Route .well-known here'
                            : 'Saved. Check routing next.'}
                    </h3>
                    {!wordpressDetected && (
                      <p className="text-sm leading-relaxed text-muted-foreground">
                        {requiresInstructionChoice && !selectedInstruction
                          ? 'Choose your backend to see the right rewrite instructions.'
                          : (probeError ??
                            result?.instructions.summary ??
                            'The domain was saved, but the check could not finish.')}
                      </p>
                    )}
                  </div>

                  {result && (
                    <>
                      {result.platform.kind === 'wordpress' && (
                        <WordPressPluginCallout
                          endpoint={result.endpoint || probeEndpointValue}
                        />
                      )}

                      <DiscoveryStatusList
                        checks={[result.checks.lnurl, result.checks.nip05]}
                        loading={probing}
                      />

                      {showManualInstructions && requiresInstructionChoice && (
                        <InstructionChooser
                          options={result.instructionOptions}
                          selected={selectedInstruction}
                          search={instructionSearch}
                          onSearchChange={setInstructionSearch}
                          onSelect={option =>
                            setSelectedInstructionKind(
                              option.kind ?? option.title
                            )
                          }
                        />
                      )}

                      {showManualInstructions && selectedInstruction ? (
                        <div className="animate-fade overflow-hidden rounded-2xl bg-lw-night inset-ring inset-ring-white/12">
                          <div className="lw-hairline flex items-center justify-between gap-3 border-b px-4 py-3">
                            <div className="min-w-0">
                              <p className="text-sm font-semibold leading-snug">
                                {selectedInstruction.title}
                              </p>
                              <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">
                                {selectedInstruction.tip}
                              </p>
                            </div>
                            <Button
                              variant="secondary"
                              size="sm"
                              className="shrink-0"
                              onClick={copySnippet}
                            >
                              <Copy />
                              Copy
                            </Button>
                          </div>
                          <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-all p-4 font-mono text-xs leading-relaxed">
                            <code>{selectedInstruction.snippet}</code>
                          </pre>
                        </div>
                      ) : showManualInstructions ? (
                        <div className="rounded-2xl border border-dashed border-input p-4 text-sm text-muted-foreground">
                          Choose an infrastructure option first.
                        </div>
                      ) : null}
                    </>
                  )}
                </>
              )}
            </>,
            'min-w-0 space-y-4 p-1'
          )}
        </div>

        <DialogFooter className="min-h-[46px]">
          {step === 'input' ? (
            <Button
              onClick={handleStart}
              disabled={saving || !cleanDomain || invalidDomain}
            >
              {saving ? <Spinner size={16} /> : <Sparkles />}
              Verify
            </Button>
          ) : (
            <>
              <Button
                variant="outline"
                onClick={() =>
                  runProbe(undefined, undefined, {
                    preserveVisibleResult: true
                  })
                }
                disabled={saving || probing || !cleanDomain}
              >
                {/* While the checking step is up, its own spinner is the one
                    in view. */}
                {probing && step === 'result' ? (
                  <Spinner size={16} />
                ) : (
                  <RefreshCw />
                )}
                Re-check
              </Button>
              <Button
                onClick={() => resetAndClose(false)}
                disabled={saving || probing}
              >
                {ready ? <Check /> : <Globe2 />}
                Done
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
