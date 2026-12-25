'use client'

import {
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode
} from 'react'
import dynamic from 'next/dynamic'
import {
  ArrowDownToLine,
  CircleAlert,
  ClipboardPaste,
  ExternalLink,
  Nfc,
  QrCode,
  Wallet
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { InputWithQrScanner } from '@/components/ui/input-with-qr-scanner'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Spinner } from '@/components/ui/spinner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { InlineAuth } from '@/components/activate/inline-auth'
import { useAuth } from '@/components/admin/auth-context'
import { ErrorLine } from '@/components/wallet/onboarding/auth-screen'
import { QrDisplay } from '@/components/wallet/shared/qr-display'
import { ApiClientError } from '@/lib/client/api-client'
import { useRemoteWallets } from '@/lib/client/hooks/use-remote-wallets'
import { useT } from '@/lib/client/i18n'
import { ndefRecordToUrl } from '@/lib/client/ndef-url'
import {
  classifyNfcStartError,
  getNDEFReader,
  isWebNfcSupported,
  readNfcPermission,
  type NDEFRecordLike
} from '@/lib/client/web-nfc'
import {
  parseDestination,
  type ClaimDestination
} from '@/lib/client/withdraw-destination'
import type { ClaimWithdrawLinkRequest } from '@/lib/validation/schemas'
import { cn } from '@/lib/utils'

const LoginModal = dynamic(
  () => import('@/components/admin/login-modal').then(m => m.LoginModal),
  { ssr: false }
)

export type ClaimStatus = 'PAID' | 'PENDING'

/** Rejections that mean the link itself changed: reload it instead of showing an error. */
const STALE = new Set(['ALREADY_CLAIMED', 'EXPIRED', 'REVOKED', 'NOT_FOUND'])

/**
 * How long a claim whose answer was lost can take to show on the link: the
 * server first gets an invoice from the visitor's wallet. A link still ACTIVE
 * after that was not claimed.
 */
const LOST_CLAIM_MS = 90_000

const noopSubscribe = () => () => {}

export function ClaimMethods({
  token,
  amountSats,
  lnurl,
  activeAt,
  onSending,
  onClaimed,
  onStale
}: {
  token: string
  amountSats: number
  lnurl: string
  /** When the link was last seen ACTIVE (client clock, ms). */
  activeAt: number
  /** A claim was sent (true), or its answer came or was lost (false). */
  onSending: (sending: boolean) => void
  onClaimed: (status: ClaimStatus, toOwnWallet: boolean) => void
  onStale: () => void
}) {
  const t = useT().withdrawLink
  const { apiClient } = useAuth()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // When the answer to a claim was lost, until the next claim.
  const [lostAt, setLostAt] = useState<number | null>(null)
  const unresolved = lostAt !== null && activeAt < lostAt + LOST_CLAIM_MS
  const locked = busy || unresolved
  const notice = unresolved
    ? t.errors.unknownOutcome
    : (error ?? (lostAt !== null ? t.errors.notClaimed : null))
  const nfc = useSyncExternalStore(
    noopSubscribe,
    isWebNfcSupported,
    () => false
  )
  const sats = amountSats.toLocaleString()

  async function claim(body: ClaimWithdrawLinkRequest) {
    if (locked) return
    setBusy(true)
    onSending(true)
    setError(null)
    setLostAt(null)
    try {
      const { status } = await apiClient.post<{ status: ClaimStatus }>(
        `/api/withdraw-links/claim/${token}`,
        body
      )
      onClaimed(status, body.method === 'wallet')
    } catch (err) {
      const code = err instanceof ApiClientError ? err.code : undefined
      if (code && STALE.has(code)) return onStale()
      const message = errorMessage(t.errors, code, err, sats)
      if (message) return setError(message)
      setLostAt(Date.now())
      onStale()
    } finally {
      setBusy(false)
      onSending(false)
    }
  }

  const claimTo = (dest: ClaimDestination) => {
    if (dest.kind === 'invoice')
      void claim({ method: 'invoice', invoice: dest.value })
    else if (dest.kind === 'address')
      void claim({ method: 'address', address: dest.value })
  }

  return (
    <div className="relative">
      {/* While a claim runs the methods step back (opacity only) and the
          status floats over them as a toast-like pill: no scrim, no blur. */}
      <div
        className={cn('transition-opacity duration-200', busy && 'opacity-20')}
      >
        <Tabs
          defaultValue="wallet"
          onValueChange={() => setError(null)}
          className="w-full"
        >
          <TabsList
            className="grid w-full items-stretch"
            style={{ gridTemplateColumns: `repeat(${nfc ? 4 : 3}, 1fr)` }}
          >
            <MethodTrigger
              value="wallet"
              icon={<Wallet />}
              label={t.methods.wallet}
            />
            <MethodTrigger
              value="paste"
              icon={<ClipboardPaste />}
              label={t.methods.paste}
            />
            {nfc && (
              <MethodTrigger value="nfc" icon={<Nfc />} label={t.methods.nfc} />
            )}
            <MethodTrigger
              value="external"
              icon={<QrCode />}
              label={t.methods.external}
            />
          </TabsList>

          <div className="mt-6">
            <Panel value="wallet">
              <WalletMethod
                sats={sats}
                busy={locked}
                onClaim={walletId => void claim({ method: 'wallet', walletId })}
              />
            </Panel>
            <Panel value="paste">
              <PasteMethod
                sats={sats}
                amountSats={amountSats}
                busy={locked}
                onClaim={claimTo}
              />
            </Panel>
            {nfc && (
              <Panel value="nfc">
                <NfcMethod busy={locked} onClaim={claimTo} />
              </Panel>
            )}
            <Panel value="external">
              <div className="flex flex-col items-center gap-5">
                <p className="text-pretty text-center text-[15px] leading-snug text-muted-foreground">
                  {t.external.intro}
                </p>
                <QrDisplay value={lnurl} size={220} className="w-full" />
                <Button asChild size="lg" className="w-full">
                  <a href={`lightning:${lnurl}`}>
                    <ExternalLink />
                    {t.external.open}
                  </a>
                </Button>
              </div>
            </Panel>
          </div>
        </Tabs>

        {notice && (
          <div className="mt-5">
            <ErrorLine>{notice}</ErrorLine>
          </div>
        )}
      </div>

      {busy && (
        <div className="absolute inset-0 z-10 grid place-items-center">
          <div
            className="lw-float animate-pop flex h-14 items-center gap-3 rounded-pill pl-5 pr-6 text-base font-medium text-foreground"
            role="status"
          >
            <Spinner size={24} className="text-tone-light" />
            {t.claiming}
          </div>
        </div>
      )}
    </div>
  )
}

/** Why the server refused the claim, or null when its answer was lost. */
function errorMessage(
  errors: ReturnType<typeof useT>['withdrawLink']['errors'],
  code: string | undefined,
  err: unknown,
  sats: string
): string | null {
  if (err instanceof ApiClientError && err.status === 429)
    return errors.RATE_LIMITED
  switch (code) {
    case 'WRONG_AMOUNT':
      return errors.WRONG_AMOUNT(sats)
    case 'INVALID_INVOICE':
    case 'WRONG_NETWORK':
    case 'INVOICE_EXPIRED':
    case 'INVOICE_ALREADY_USED':
    case 'SAME_WALLET':
    case 'DESTINATION_FAILED':
    case 'UNAVAILABLE':
      return errors[code]
    default:
      // No answer, a timeout (408) or a 5xx nobody explained: the claim may be
      // running.
      return err instanceof ApiClientError &&
        err.status < 500 &&
        err.status !== 408
        ? errors.generic
        : null
  }
}

function MethodTrigger({
  value,
  icon,
  label
}: {
  value: string
  icon: ReactNode
  label: string
}) {
  return (
    // Icon over label; a long label wraps to a second line instead of
    // truncating when NFC makes it four across.
    <TabsTrigger
      value={value}
      className="h-auto flex-col justify-start gap-1.5 whitespace-normal px-1 pb-2.5 pt-2 text-xs leading-tight [&_svg]:size-5"
    >
      {icon}
      <span className="text-balance">{label}</span>
    </TabsTrigger>
  )
}

/** The primitive's own `animate-fade` brings a panel in. */
function Panel({ value, children }: { value: string; children: ReactNode }) {
  return (
    <TabsContent value={value} className="mt-0 focus-visible:outline-none">
      {children}
    </TabsContent>
  )
}

function WalletMethod({
  sats,
  busy,
  onClaim
}: {
  sats: string
  busy: boolean
  onClaim: (walletId: string | undefined) => void
}) {
  const t = useT().withdrawLink
  const { status } = useAuth()
  const [loginOpen, setLoginOpen] = useState(false)
  const [loginMounted, setLoginMounted] = useState(false)

  if (status === 'loading') {
    return (
      <div className="grid place-items-center py-8 text-tone-light">
        <Spinner size={24} />
      </div>
    )
  }

  if (status !== 'authenticated') {
    return (
      <>
        <InlineAuth
          intent="withdraw"
          onAuthStart={() => {}}
          onHaveAccount={() => {
            setLoginMounted(true)
            setLoginOpen(true)
          }}
        />
        {loginMounted && (
          <LoginModal open={loginOpen} onOpenChange={setLoginOpen} />
        )}
      </>
    )
  }

  return <WalletPicker sats={sats} busy={busy} onClaim={onClaim} />
}

function WalletPicker({
  sats,
  busy,
  onClaim
}: {
  sats: string
  busy: boolean
  onClaim: (walletId: string | undefined) => void
}) {
  const t = useT().withdrawLink
  const { data: wallets, loading } = useRemoteWallets()
  const active = (wallets ?? []).filter(w => w.status === 'ACTIVE')
  const [picked, setPicked] = useState<string | null>(null)
  const selected =
    picked ?? active.find(w => w.isDefault)?.id ?? active[0]?.id ?? null

  return (
    <div className="animate-fade flex flex-col gap-5">
      {loading && !wallets ? (
        <p className="flex items-center justify-center gap-2 py-4 text-sm text-muted-foreground">
          <Spinner size={16} className="text-tone-light" />
          {t.wallet.loadingWallets}
        </p>
      ) : active.length === 0 ? (
        <p className="lw-inset flex items-center gap-3 rounded-2xl p-4 text-pretty text-[15px] leading-snug text-muted-foreground">
          <Wallet className="size-5 shrink-0 text-tone-light" aria-hidden />
          {t.wallet.noWallet}
        </p>
      ) : (
        <div className="space-y-3">
          <p className="lw-label">{t.wallet.receiveInto}</p>
          <RadioGroup
            value={selected ?? undefined}
            onValueChange={setPicked}
            className="gap-2"
          >
            {active.map(w => (
              // A choice row: glass until chosen, then tinted in the tone.
              <Label
                key={w.id}
                htmlFor={`wl-to-${w.id}`}
                className={cn(
                  'flex min-h-14 cursor-pointer select-none items-center gap-3 rounded-xl px-4 py-3 transition-[scale,background-color] active:scale-[0.985] active:duration-80',
                  w.id === selected
                    ? 'lw-tint'
                    : 'bg-white/5 inset-ring inset-ring-white/8 hover:bg-white/8'
                )}
              >
                <RadioGroupItem id={`wl-to-${w.id}`} value={w.id} />
                <span className="flex-1 truncate text-[15px] font-semibold">
                  {w.name}
                </span>
                {w.isDefault && (
                  <Badge variant="secondary">{t.wallet.primary}</Badge>
                )}
              </Label>
            ))}
          </RadioGroup>
        </div>
      )}
      <Button
        size="lg"
        className="w-full"
        disabled={busy || (loading && !wallets)}
        onClick={() => onClaim(selected ?? undefined)}
      >
        <ArrowDownToLine />
        {t.wallet.claim(sats)}
      </Button>
    </div>
  )
}

function PasteMethod({
  sats,
  amountSats,
  busy,
  onClaim
}: {
  sats: string
  amountSats: number
  busy: boolean
  onClaim: (dest: ClaimDestination) => void
}) {
  const t = useT().withdrawLink
  const [value, setValue] = useState('')
  const [hint, setHint] = useState<string | null>(null)

  function submit(raw: string) {
    const dest = parseDestination(raw)
    if (!dest) return
    if (dest.kind === 'paying') return setHint(t.paste.payingLink)
    if (dest.kind === 'invalidInvoice') return setHint(t.errors.INVALID_INVOICE)
    if (dest.kind === 'unsupported') return setHint(t.paste.unsupported)
    // Caught here so a wrong invoice never reaches the server.
    if (dest.kind === 'invoice' && dest.amountSats !== amountSats) {
      return setHint(t.errors.WRONG_AMOUNT(sats))
    }
    setHint(null)
    onClaim(dest)
  }

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={e => {
        e.preventDefault()
        submit(value)
      }}
    >
      <Label htmlFor="wl-destination">{t.paste.label}</Label>
      <InputWithQrScanner
        id="wl-destination"
        value={value}
        onChange={v => {
          setValue(v)
          setHint(null)
        }}
        onScan={text => {
          setValue(text)
          submit(text)
        }}
        placeholder={t.paste.placeholder}
        scanLabel={t.paste.scan}
        autoComplete="off"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        disabled={busy}
      />
      {/* The hint becomes the error in place: the danger colour with its icon. */}
      <p
        className={cn(
          'flex items-start gap-1.5 text-[13px] leading-snug',
          hint ? 'animate-fade text-danger' : 'text-muted-foreground'
        )}
      >
        {hint && (
          <CircleAlert className="mt-px size-3.5 shrink-0" aria-hidden />
        )}
        <span>{hint ?? t.paste.hint(sats)}</span>
      </p>
      <Button
        type="submit"
        size="lg"
        className="mt-2 w-full"
        disabled={busy || !value.trim()}
      >
        <ArrowDownToLine />
        {t.paste.claim}
      </Button>
    </form>
  )
}

/** Every reading of a tag: payment URLs, then raw text (addresses, invoices). */
function tagCandidates(records: readonly NDEFRecordLike[]): string[] {
  const out: string[] = []
  for (const record of records) {
    const url = ndefRecordToUrl(record)
    if (url) out.push(url)
    if (record.data) {
      const text = new TextDecoder()
        .decode(record.data)
        // A raw Text payload keeps its status byte and language code.
        .replace(/^[\u0000-\u001f][a-z]{2}(-[A-Za-z]{2})?/, '')
        .replace(/\u0000/g, '')
      if (text.trim()) out.push(text)
    }
  }
  return out
}

type NfcPhase = 'idle' | 'scanning'

function NfcMethod({
  busy,
  onClaim
}: {
  busy: boolean
  onClaim: (dest: ClaimDestination) => void
}) {
  const t = useT().withdrawLink
  const [phase, setPhase] = useState<NfcPhase>('idle')
  const [message, setMessage] = useState<string | null>(null)
  const [abort, setAbort] = useState<AbortController | null>(null)

  // Release the reader when the tab or page goes away mid-scan.
  useEffect(() => () => abort?.abort(), [abort])

  function stop() {
    abort?.abort()
    setAbort(null)
    setPhase('idle')
  }

  async function start() {
    const Reader = getNDEFReader()
    if (!Reader) return setMessage(t.nfc.unsupported)
    const controller = new AbortController()
    const reader = new Reader()
    setMessage(null)
    setAbort(controller)
    setPhase('scanning')
    reader.addEventListener('reading', event => {
      const dests = tagCandidates(event.message?.records ?? [])
        .map(parseDestination)
        .filter((d): d is ClaimDestination => d !== null)
      const usable = dests.find(
        d => d.kind === 'invoice' || d.kind === 'address'
      )
      controller.abort()
      setAbort(null)
      setPhase('idle')
      if (usable) {
        setMessage(
          t.nfc.found(
            usable.kind === 'address'
              ? usable.value
              : `${usable.value.slice(0, 12)}…`
          )
        )
        onClaim(usable)
      } else {
        setMessage(
          dests.some(d => d.kind === 'paying') ? t.nfc.cardPays : t.nfc.nothing
        )
      }
    })
    reader.addEventListener('readingerror', () => setMessage(t.nfc.failed))
    try {
      await reader.scan({ signal: controller.signal })
    } catch (err) {
      setAbort(null)
      setPhase('idle')
      const kind = classifyNfcStartError(err, await readNfcPermission())
      if (kind === 'aborted') return
      setMessage(
        kind === 'denied'
          ? t.nfc.denied
          : kind === 'unsupported'
            ? t.nfc.unsupported
            : t.nfc.failed
      )
    }
  }

  return (
    <div className="flex flex-col items-center gap-4 text-center">
      {/* While listening, one ring leaves the mark: the viewport's one loop. */}
      <span className="relative grid size-20 place-items-center">
        {phase === 'scanning' && (
          <span
            aria-hidden
            className="animate-ring-expand absolute inset-0 rounded-full bg-primary/30"
          />
        )}
        <span className="relative grid size-20 place-items-center rounded-full bg-primary/16 text-tone-light">
          <Nfc className="size-9" aria-hidden />
        </span>
      </span>
      <p
        className="text-pretty text-[15px] leading-snug text-muted-foreground"
        aria-live="polite"
      >
        {phase === 'scanning' ? t.nfc.scanning : t.nfc.intro}
      </p>
      {message && (
        <p className="animate-fade text-[15px] font-medium text-foreground">
          {message}
        </p>
      )}
      {phase === 'scanning' ? (
        <Button
          variant="secondary"
          size="lg"
          className="mt-2 w-full"
          onClick={stop}
        >
          {t.nfc.cancel}
        </Button>
      ) : (
        <Button
          size="lg"
          className="mt-2 w-full"
          disabled={busy}
          onClick={() => void start()}
        >
          <Nfc />
          {t.nfc.start}
        </Button>
      )}
    </div>
  )
}
