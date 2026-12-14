'use client'

import {
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode
} from 'react'
import dynamic from 'next/dynamic'
import { ClipboardPaste, ExternalLink, Nfc, QrCode, Wallet } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { InputWithQrScanner } from '@/components/ui/input-with-qr-scanner'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Spinner } from '@/components/ui/spinner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { InlineAuth } from '@/components/activate/inline-auth'
import { useAuth } from '@/components/admin/auth-context'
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

const LoginModal = dynamic(
  () => import('@/components/admin/login-modal').then(m => m.LoginModal),
  { ssr: false }
)

export type ClaimStatus = 'PAID' | 'PENDING'

/** Rejections that mean the link itself changed: reload it instead of showing an error. */
const STALE = new Set(['ALREADY_CLAIMED', 'EXPIRED', 'REVOKED', 'NOT_FOUND'])

const noopSubscribe = () => () => {}

export function ClaimMethods({
  token,
  amountSats,
  lnurl,
  onClaimed,
  onStale
}: {
  token: string
  amountSats: number
  lnurl: string
  onClaimed: (status: ClaimStatus, toOwnWallet: boolean) => void
  onStale: () => void
}) {
  const t = useT().withdrawLink
  const { apiClient } = useAuth()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const nfc = useSyncExternalStore(
    noopSubscribe,
    isWebNfcSupported,
    () => false
  )
  const sats = amountSats.toLocaleString()

  async function claim(body: ClaimWithdrawLinkRequest) {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      const { status } = await apiClient.post<{ status: ClaimStatus }>(
        `/api/withdraw-links/claim/${token}`,
        body
      )
      onClaimed(status, body.method === 'wallet')
    } catch (err) {
      const code = err instanceof ApiClientError ? err.code : undefined
      if (code && STALE.has(code)) return onStale()
      setError(errorMessage(t.errors, code, err, sats))
    } finally {
      setBusy(false)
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
      <Tabs
        defaultValue="wallet"
        onValueChange={() => setError(null)}
        className="w-full"
      >
        <TabsList
          className="grid h-auto w-full gap-1 p-1"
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

        <div className="mt-5">
          <Panel value="wallet">
            <WalletMethod
              sats={sats}
              busy={busy}
              onClaim={walletId => void claim({ method: 'wallet', walletId })}
            />
          </Panel>
          <Panel value="paste">
            <PasteMethod
              sats={sats}
              amountSats={amountSats}
              busy={busy}
              onClaim={claimTo}
            />
          </Panel>
          {nfc && (
            <Panel value="nfc">
              <NfcMethod busy={busy} onClaim={claimTo} />
            </Panel>
          )}
          <Panel value="external">
            <div className="flex flex-col items-center gap-4">
              <p className="text-center text-sm text-muted-foreground">
                {t.external.intro}
              </p>
              <QrDisplay value={lnurl} size={220} className="w-full" />
              <Button asChild variant="outline" className="h-11 w-full gap-2">
                <a href={`lightning:${lnurl}`}>
                  <ExternalLink className="size-4" />
                  {t.external.open}
                </a>
              </Button>
            </div>
          </Panel>
        </div>
      </Tabs>

      {error && (
        <p
          role="alert"
          className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 p-3 text-center text-sm text-destructive animate-in fade-in-0 slide-in-from-top-1"
        >
          {error}
        </p>
      )}

      {busy && (
        <div className="absolute inset-0 z-10 grid place-items-center rounded-xl bg-background/80 backdrop-blur-sm animate-in fade-in-0">
          <div className="flex flex-col items-center gap-3" role="status">
            <Spinner size={32} />
            <p className="text-sm font-medium">{t.claiming}</p>
          </div>
        </div>
      )}
    </div>
  )
}

function errorMessage(
  errors: ReturnType<typeof useT>['withdrawLink']['errors'],
  code: string | undefined,
  err: unknown,
  sats: string
): string {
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
      return errors.generic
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
    <TabsTrigger
      value={value}
      className="flex h-auto flex-col gap-1 px-1 py-2 text-[11px] leading-tight [&_svg]:size-4"
    >
      {icon}
      <span className="truncate">{label}</span>
    </TabsTrigger>
  )
}

function Panel({ value, children }: { value: string; children: ReactNode }) {
  return (
    <TabsContent
      value={value}
      className="mt-0 animate-in fade-in-0 slide-in-from-bottom-2 duration-300 focus-visible:outline-none"
    >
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
      <div className="grid place-items-center py-8">
        <Spinner />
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
    <div className="flex flex-col gap-4 animate-in fade-in-0">
      {loading && !wallets ? (
        <p className="flex items-center justify-center gap-2 py-4 text-sm text-muted-foreground">
          <Spinner size={12} /> {t.wallet.loadingWallets}
        </p>
      ) : active.length === 0 ? (
        <p className="rounded-lg border border-dashed p-4 text-center text-sm text-muted-foreground">
          {t.wallet.noWallet}
        </p>
      ) : (
        <div className="space-y-2">
          <Label className="text-xs text-muted-foreground">
            {t.wallet.receiveInto}
          </Label>
          <RadioGroup
            value={selected ?? undefined}
            onValueChange={setPicked}
            className="gap-2"
          >
            {active.map(w => (
              <Label
                key={w.id}
                htmlFor={`wl-to-${w.id}`}
                className="flex cursor-pointer items-center gap-3 rounded-lg border p-3 transition-colors hover:bg-muted/50 has-[[data-state=checked]]:border-primary has-[[data-state=checked]]:bg-primary/5"
              >
                <RadioGroupItem id={`wl-to-${w.id}`} value={w.id} />
                <span className="flex-1 truncate font-medium">{w.name}</span>
                {w.isDefault && (
                  <span className="text-xs text-muted-foreground">
                    {t.wallet.primary}
                  </span>
                )}
              </Label>
            ))}
          </RadioGroup>
        </div>
      )}
      <Button
        className="h-12 w-full"
        disabled={busy || (loading && !wallets)}
        onClick={() => onClaim(selected ?? undefined)}
      >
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
      <p
        className={
          hint
            ? 'text-xs text-destructive animate-in fade-in-0'
            : 'text-xs text-muted-foreground'
        }
      >
        {hint ?? t.paste.hint(sats)}
      </p>
      <Button type="submit" className="h-12" disabled={busy || !value.trim()}>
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
      <span className="relative grid size-20 place-items-center rounded-full border bg-muted/40">
        {phase === 'scanning' && (
          <span className="absolute inset-0 animate-ping rounded-full border-2 border-primary/50 motion-reduce:hidden" />
        )}
        <Nfc className="size-9 text-primary" aria-hidden />
      </span>
      <p className="text-sm text-muted-foreground" aria-live="polite">
        {phase === 'scanning' ? t.nfc.scanning : t.nfc.intro}
      </p>
      {message && (
        <p className="text-sm font-medium animate-in fade-in-0">{message}</p>
      )}
      {phase === 'scanning' ? (
        <Button variant="secondary" className="h-12 w-full" onClick={stop}>
          {t.nfc.cancel}
        </Button>
      ) : (
        <Button
          className="h-12 w-full"
          disabled={busy}
          onClick={() => void start()}
        >
          {t.nfc.start}
        </Button>
      )}
    </div>
  )
}
