'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import {
  Nfc,
  Plus,
  Radio,
  Copy,
  ExternalLink,
  Check,
  Ban,
  RefreshCw,
  Ticket,
  Zap,
  AtSign,
  FileText
} from 'lucide-react'
import { toast } from 'sonner'
import { useAuth } from '@/components/admin/auth-context'
import { Button } from '@/components/ui/button'
import { Alert } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { LightningAddressInput } from '@/components/wallet/shared/lightning-address-input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Spinner } from '@/components/ui/spinner'
import { DesignImage } from '@/components/admin/design-image'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  buildScanUrl,
  inspectPayLink,
  inspectPayRequest,
  payLinkFetchUrl,
  randomUid,
  type TapPC
} from '@/lib/client/card-emulator-crypto'
import { parseDestination } from '@/lib/client/nwc/parse-destination'
import { requestLnurlInvoice } from '@/lib/client/lnurl-invoice'
import { truncateNpub } from '@/lib/client/format'
import { parseSats } from '@/lib/client/parse-amount'
import { AmountHint, SATS_UNCLEAR } from '@/components/shared/amount-hint'
import { cn } from '@/lib/utils'
import { copyText } from '@/components/ui/copy-text'
import { useTimeout } from '@/lib/client/hooks/use-timeout'

interface ApiNtag {
  cid: string
  ctr: number
}
interface ApiCard {
  id: string
  title?: string
  design?: {
    id: string
    description: string | null
    imageUrl: string | null
  } | null
  ntag424?: ApiNtag | null
  pubkey?: string
  username?: string
  otc?: string | null
  remoteWalletId?: string | null
  lastUsedAt?: string | null
}

interface TapStep {
  label: string
  status: number
  ok: boolean
  body: unknown
}

type DestKind = 'address' | 'invoice'
type Verdict = { kind: 'ok' | 'error'; title: string; text: string }

export function CardEmulator() {
  const { apiClient } = useAuth()
  const origin = typeof window !== 'undefined' ? window.location.origin : ''

  const [cards, setCards] = useState<ApiCard[]>([])
  const [loadingCards, setLoadingCards] = useState(true)
  const [selectedId, setSelectedId] = useState<string>('')
  const [creating, setCreating] = useState(false)

  // Payment destination — the invoice the card's wallet is asked to pay.
  const [destKind, setDestKind] = useState<DestKind>('address')
  const [address, setAddress] = useState('')
  const [amount, setAmount] = useState('21')
  const amountSats = parseSats(amount)
  const [invoice, setInvoice] = useState('')

  const [emulatedCtr, setEmulatedCtr] = useState(0)
  const [inspecting, setInspecting] = useState(false)
  const [paying, setPaying] = useState(false)
  const [steps, setSteps] = useState<TapStep[]>([])
  // The `lnurlw://` URL the last emulated tap would have written to NDEF.
  const [tapUrl, setTapUrl] = useState<string | null>(null)
  const [verdict, setVerdict] = useState<Verdict | null>(null)

  const [activationUrl, setActivationUrl] = useState<string | null>(null)
  const [minting, setMinting] = useState(false)

  const selected = useMemo(
    () => cards.find(c => c.id === selectedId) ?? null,
    [cards, selectedId]
  )

  const loadCards = useCallback(async () => {
    setLoadingCards(true)
    try {
      const data = await apiClient.get<ApiCard[]>('/api/cards')
      setCards(data)
      return data
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to load cards')
      return []
    } finally {
      setLoadingCards(false)
    }
  }, [apiClient])

  useEffect(() => {
    loadCards()
  }, [loadCards])

  // Reset tap state when switching cards; seed the emulated counter from the
  // card's real server-side counter.
  useEffect(() => {
    setSteps([])
    setTapUrl(null)
    setVerdict(null)
    setActivationUrl(null)
    setEmulatedCtr(selected?.ntag424?.ctr ?? 0)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId])

  async function handleCreateFake() {
    setCreating(true)
    try {
      const designs = await apiClient.get<
        { id: string; archivedAt?: string | null }[]
      >('/api/card-designs/list')
      const design = designs.find(d => !d.archivedAt) ?? designs[0]
      if (!design) {
        toast.error('Create a card design first')
        return
      }
      const uid = randomUid()
      const card = await apiClient.post<ApiCard>('/api/cards', {
        id: uid,
        designId: design.id
      })
      await loadCards()
      setSelectedId(card.id)
      toast.success(`Fake card created — UID ${uid}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to create card')
    } finally {
      setCreating(false)
    }
  }

  /**
   * Resolve the payment destination to a bolt11 the card's wallet will pay:
   * either the pasted invoice, or an invoice freshly minted from a Lightning
   * address + amount via LUD-16.
   */
  async function resolveInvoice(): Promise<string> {
    if (destKind === 'invoice') {
      const parsed = parseDestination(invoice)
      if (parsed.kind !== 'invoice') {
        throw new Error('Paste a bolt11 invoice (lnbc…)')
      }
      return parsed.bolt11
    }
    const parsed = parseDestination(address)
    if (parsed.kind !== 'lnurl-pay') {
      throw new Error('Enter a Lightning address (name@host)')
    }
    if (!amountSats) {
      throw new Error('Enter an amount in sats')
    }
    const minted = await requestLnurlInvoice(
      parsed.lnurlpUrl,
      amountSats,
      'Card emulator tap'
    )
    return minted.paymentRequest
  }

  /**
   * Read-only tap: sign a SUN, GET `/scan`, and check the LUD-19 `payLink`.
   * Does not call the withdraw callback, so the counter is not consumed and
   * the card's wallet does not pay.
   */
  async function handleSimpleTap() {
    if (!selected?.ntag424) return
    setInspecting(true)
    setVerdict(null)
    const collected: TapStep[] = []
    try {
      const tap = await apiClient.post<{
        p: string
        c: string
        ctr: number
        url: string
      }>(`/api/cards/${selected.id}/emulate-tap`, {})
      const scanUrl = buildScanUrl(origin, selected.id, {
        p: tap.p,
        c: tap.c
      })
      setTapUrl(tap.url)
      const scanRes = await fetch(scanUrl)
      const scanBody = await scanRes.json().catch(() => null)
      collected.push({
        label: 'GET /scan — LNURL-withdraw request',
        status: scanRes.status,
        ok: scanRes.ok,
        body: scanBody
      })
      setSteps([...collected])

      if (!scanRes.ok) {
        setVerdict({
          kind: 'error',
          title: 'Invalid scan',
          text:
            (scanBody as { error?: { message?: string } } | null)?.error
              ?.message ?? `Scan failed (HTTP ${scanRes.status})`
        })
        toast.error('Invalid scan')
        return
      }

      const link = inspectPayLink(scanBody, selected.id)
      if (!link.ok || !link.payLink) {
        setVerdict({
          kind: 'error',
          title: 'payLink missing',
          text: link.reason
        })
        toast.error(link.reason)
        return
      }

      const payUrl = payLinkFetchUrl(link.payLink, origin)
      const payRes = await fetch(payUrl)
      const payBody = await payRes.json().catch(() => null)
      collected.push({
        label: 'GET payLink — LUD-06 payRequest',
        status: payRes.status,
        ok: payRes.ok,
        body: payBody
      })
      setSteps([...collected])

      const pay = inspectPayRequest(payBody, selected.id)
      if (!payRes.ok || !pay.ok) {
        const text = pay.ok
          ? `payLink returned HTTP ${payRes.status}`
          : pay.reason
        setVerdict({ kind: 'error', title: 'payLink failed', text })
        toast.error(text)
        return
      }

      setVerdict({
        kind: 'ok',
        title: 'payLink ok',
        text: link.payLink
      })
      toast.success('payLink ok')
    } catch (err) {
      const text = err instanceof Error ? err.message : 'Tap failed'
      setVerdict({ kind: 'error', title: 'Failed', text })
      toast.error(text)
    } finally {
      setInspecting(false)
    }
  }

  /**
   * Full tap: sign a SUN server-side (keys never reach the browser), hit the
   * live LNURL-withdraw `/scan`, then follow its callback with the resolved
   * invoice so the card's wallet actually pays it — identical to a physical tap.
   */
  async function handleTapAndPay() {
    if (!selected?.ntag424) return
    setPaying(true)
    setVerdict(null)
    const collected: TapStep[] = []
    try {
      // 1. Resolve the invoice first so a bad destination fails before tapping
      //    (which would otherwise waste a counter increment).
      const bolt11 = await resolveInvoice()

      // 2. Sign the tap.
      const tap = await apiClient.post<{
        p: string
        c: string
        ctr: number
        url: string
      }>(`/api/cards/${selected.id}/emulate-tap`, {})
      setEmulatedCtr(tap.ctr)
      const pc: TapPC = { p: tap.p, c: tap.c }

      // 3. GET /scan — the LNURL-withdraw request.
      const scanUrl = buildScanUrl(origin, selected.id, pc)
      setTapUrl(tap.url)
      const scanRes = await fetch(scanUrl)
      const scanBody = await scanRes.json().catch(() => null)
      collected.push({
        label: 'GET /scan — LNURL-withdraw request',
        status: scanRes.status,
        ok: scanRes.ok,
        body: scanBody
      })
      setSteps([...collected])

      const cbUrl =
        scanBody && typeof scanBody.callback === 'string'
          ? scanBody.callback
          : null
      if (!scanRes.ok || !cbUrl) {
        setVerdict({
          kind: 'error',
          title: 'Invalid scan',
          text:
            scanBody?.error?.message ?? `Scan failed (HTTP ${scanRes.status})`
        })
        toast.error('Invalid scan')
        await loadCards()
        return
      }

      // 4. GET /scan/cb with the real invoice → card's wallet pays.
      const payUrl = `${cbUrl}&pr=${encodeURIComponent(bolt11)}`
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 30000)
      let cbRes: Response
      let cbBody: { error?: { message?: string } } | null
      try {
        cbRes = await fetch(payUrl, { signal: controller.signal })
        cbBody = await cbRes.json().catch(() => null)
      } finally {
        clearTimeout(timer)
      }
      collected.push({
        label: 'GET /scan/cb — verify SUN + pay invoice',
        status: cbRes.status,
        ok: cbRes.ok,
        body: cbBody
      })
      setSteps([...collected])

      const message = cbBody?.error?.message
      if (cbRes.ok) {
        setVerdict({
          kind: 'ok',
          title: 'Payment sent',
          text: "The card's wallet paid the invoice."
        })
        toast.success('Payment sent')
      } else if (cbRes.status >= 500) {
        // SUN was valid (counter advanced) but the wallet couldn't pay.
        setVerdict({
          kind: 'error',
          title: 'Payment failed',
          text:
            message ?? `Wallet couldn't pay the invoice (HTTP ${cbRes.status})`
        })
        toast.error(message ?? 'Payment failed')
      } else {
        // 4xx — the scan itself was rejected (e.g. card not configured).
        setVerdict({
          kind: 'error',
          title: 'Scan rejected',
          text: message ?? `Rejected (HTTP ${cbRes.status})`
        })
        toast.error(message ?? 'Scan rejected')
      }
      await loadCards()
    } catch (err) {
      const text =
        err instanceof Error && err.name === 'AbortError'
          ? 'Wallet unreachable — request timed out'
          : err instanceof Error
            ? err.message
            : 'Tap failed'
      setVerdict({ kind: 'error', title: 'Failed', text })
      toast.error(text)
    } finally {
      setPaying(false)
    }
  }

  async function handleMintActivation() {
    if (!selected) return
    setMinting(true)
    try {
      const res = await apiClient.post<{ qrPayload: string }>(
        `/api/cards/${selected.id}/activation-tokens`,
        { qrKind: 'ONE_TIME' }
      )
      setActivationUrl(res.qrPayload)
      toast.success('Activation URL minted')
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to mint token')
    } finally {
      setMinting(false)
    }
  }

  const usableSelected = !!selected?.ntag424
  const busy = paying || inspecting
  const payDisabled =
    busy ||
    !usableSelected ||
    (destKind === 'invoice' ? !invoice.trim() : !address.trim() || !amountSats)

  return (
    <div className="mx-auto w-full max-w-3xl space-y-6 px-4 py-6 sm:px-6 sm:py-8">
      <header className="flex animate-fade flex-col gap-3">
        <span className="lw-label lw-label-slashes">Dev tool</span>
        <div className="flex items-center gap-3">
          <span className="flex size-11 shrink-0 items-center justify-center rounded-lg bg-primary/16 text-tone-light">
            <Nfc className="size-5" aria-hidden />
          </span>
          <h1 className="text-3xl font-extrabold tracking-tight">
            Card emulator
          </h1>
          <Badge variant="secondary">Admin only</Badge>
        </div>
        <p className="max-w-2xl text-sm text-muted-foreground">
          Impersonate a BoltCard tap end-to-end: the server signs the NTAG424
          SUN (keys never leave it), the emulator hits the live scan endpoint,
          and the card&apos;s wallet pays a real invoice. Admin-only.
        </p>
      </header>

      {/* Card picker */}
      <section className="lw-card rounded-3xl p-5 sm:p-6">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <div className="flex-1 space-y-2">
            <Label className="text-[13px] font-medium text-muted-foreground">
              Card to emulate
            </Label>
            <Select
              value={selectedId}
              onValueChange={setSelectedId}
              disabled={loadingCards}
            >
              <SelectTrigger>
                <SelectValue
                  placeholder={loadingCards ? 'Loading…' : 'Select a card'}
                />
              </SelectTrigger>
              <SelectContent>
                {cards.map(c => (
                  <SelectItem key={c.id} value={c.id}>
                    {(c.title || 'Card') +
                      ' · ' +
                      (c.ntag424?.cid ?? '????') +
                      ' · ' +
                      shortId(c.id) +
                      (c.username ? ` · @${c.username}` : '')}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex gap-2">
            <Button
              variant="ghost"
              size="icon"
              onClick={loadCards}
              disabled={loadingCards}
              title="Reload cards"
              aria-label="Reload cards"
            >
              <RefreshCw className={cn(loadingCards && 'animate-spin')} />
            </Button>
            <Button
              variant="secondary"
              onClick={handleCreateFake}
              disabled={creating}
              className="flex-1 sm:flex-none"
            >
              {creating ? <Spinner size={16} /> : <Plus />}
              Create fake card
            </Button>
          </div>
        </div>

        {selected && (
          <div className="mt-5 flex animate-fade flex-wrap items-center gap-2 border-t pt-4 lw-hairline">
            <Badge variant={selected.pubkey ? 'tone' : 'secondary'}>
              {selected.pubkey ? 'Paired' : 'Unpaired'}
            </Badge>
            <Badge variant={selected.lastUsedAt ? 'secondary' : 'outline'}>
              {selected.lastUsedAt ? 'Used' : 'Never tapped'}
            </Badge>
            <Badge variant="outline" className="font-mono tabular-nums">
              ctr {emulatedCtr}
            </Badge>
            {selected.pubkey && (
              <span className="text-xs text-muted-foreground">
                Owner{' '}
                <span className="font-medium text-foreground">
                  {ownerLabel(selected)}
                </span>
              </span>
            )}
            {!usableSelected && (
              <span className="flex items-center gap-1.5 text-xs font-medium text-danger">
                <Ban className="size-3.5" aria-hidden />
                No NTAG424 — can&apos;t emulate
              </span>
            )}
          </div>
        )}
      </section>

      {selected && (
        <Tabs defaultValue="pay" className="animate-fade">
          <TabsList className="w-full justify-start sm:w-auto">
            <TabsTrigger value="pay">
              <Zap className="mr-1.5 size-4" /> Pay
            </TabsTrigger>
            <TabsTrigger value="card">
              <Nfc className="mr-1.5 size-4" /> Card
            </TabsTrigger>
            <TabsTrigger value="activation">
              <Ticket className="mr-1.5 size-4" /> Activation
            </TabsTrigger>
          </TabsList>

          {/* ── Pay tab ─────────────────────────────────────────────── */}
          <TabsContent
            value="pay"
            className={cn(
              'space-y-4',
              !usableSelected && 'pointer-events-none opacity-50'
            )}
          >
            <section className="lw-card space-y-4 rounded-3xl p-5 sm:p-6">
              <PanelHeading
                icon={<Nfc className="size-4" />}
                title="Simple tap"
              >
                Sign a SUN and read the scan response. Checks that{' '}
                <Code>payLink</Code> is a raw <Code>lnurlp://</Code> URL for
                this card, then follows it. Does not pay or advance the counter.
              </PanelHeading>
              <Button
                variant="secondary"
                onClick={handleSimpleTap}
                disabled={!usableSelected || busy}
                className="w-full"
              >
                {inspecting ? <Spinner size={16} /> : <Nfc />}
                {inspecting ? 'Tapping…' : 'Simple tap'}
              </Button>
              {tapUrl && (
                <div className="animate-fade space-y-2">
                  <p className="lw-label">URL emitted by the card</p>
                  <div className="flex items-start gap-2 rounded-xl border border-border bg-black/30 py-1 pl-4 pr-1">
                    <code className="flex-1 break-all py-2.5 font-mono text-xs text-muted-foreground">
                      {tapUrl}
                    </code>
                    <CopyBtn value={tapUrl} />
                  </div>
                </div>
              )}
            </section>

            <section className="lw-card space-y-5 rounded-3xl p-5 sm:p-6">
              <PanelHeading
                icon={<Radio className="size-4" />}
                title="Tap & pay"
              >
                Choose what the card pays, then tap. The card&apos;s wallet
                settles the invoice over its NWC connection.
              </PanelHeading>

              <Tabs
                value={destKind}
                onValueChange={v => setDestKind(v as DestKind)}
              >
                <TabsList>
                  <TabsTrigger value="address">
                    <AtSign className="mr-1.5 size-3.5" /> Lightning address
                  </TabsTrigger>
                  <TabsTrigger value="invoice">
                    <FileText className="mr-1.5 size-3.5" /> Invoice
                  </TabsTrigger>
                </TabsList>

                <TabsContent value="address" className="space-y-4">
                  <div className="space-y-2">
                    <Label htmlFor="emu-address">Lightning address</Label>
                    <LightningAddressInput
                      id="emu-address"
                      value={address}
                      onChange={setAddress}
                      placeholder="satoshi@example.com"
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="emu-amount">Amount (sats)</Label>
                    <Input
                      id="emu-amount"
                      aria-describedby="emu-amount-hint"
                      inputMode="numeric"
                      value={amount}
                      onChange={e => setAmount(e.target.value)}
                      placeholder="21"
                      className="tabular-nums"
                    />
                    <AmountHint
                      id="emu-amount-hint"
                      text={amount}
                      understood={
                        amountSats === null
                          ? null
                          : `${amountSats.toLocaleString()} sats`
                      }
                      error={SATS_UNCLEAR}
                    />
                  </div>
                </TabsContent>

                <TabsContent value="invoice" className="space-y-2">
                  <Label htmlFor="emu-invoice">bolt11 invoice</Label>
                  <Textarea
                    id="emu-invoice"
                    value={invoice}
                    onChange={e => setInvoice(e.target.value)}
                    placeholder="lnbc…"
                    rows={3}
                    className="font-mono text-xs"
                    spellCheck={false}
                  />
                  <p className="text-xs text-subtle">
                    The amount is taken from the invoice.
                  </p>
                </TabsContent>
              </Tabs>

              <Button
                size="lg"
                onClick={handleTapAndPay}
                disabled={payDisabled}
                className="w-full"
              >
                {paying ? <Spinner size={16} /> : <Radio />}
                {paying ? 'Tapping…' : 'Tap card & pay'}
              </Button>
            </section>

            {verdict && (
              <Alert
                variant={verdict.kind === 'ok' ? 'success' : 'destructive'}
                role="status"
                className="animate-pop text-sm"
              >
                {verdict.kind === 'ok' ? (
                  <Check className="size-4" aria-hidden />
                ) : (
                  <Ban className="size-4" aria-hidden />
                )}
                <div className="min-w-0">
                  <p className="font-semibold">{verdict.title}</p>
                  <p className="mt-0.5 break-words text-[13px] text-muted-foreground">
                    {verdict.text}
                  </p>
                </div>
              </Alert>
            )}

            {steps.length > 0 && (
              <section className="lw-card space-y-3 rounded-3xl p-5 sm:p-6">
                <p className="lw-label">Request log</p>
                <div className="stagger-in space-y-3">
                  {steps.map((s, i) => (
                    <div
                      key={i}
                      className="rounded-xl border border-border bg-black/30 p-4"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-xs font-medium">
                          {s.label}
                        </span>
                        <Badge
                          variant={s.ok ? 'success' : 'destructive'}
                          className="font-mono tabular-nums"
                        >
                          {s.ok ? (
                            <Check className="size-3" aria-hidden />
                          ) : (
                            <Ban className="size-3" aria-hidden />
                          )}
                          {s.status}
                        </Badge>
                      </div>
                      <pre className="mt-3 max-h-56 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] leading-relaxed text-muted-foreground">
                        {JSON.stringify(s.body, null, 2)}
                      </pre>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </TabsContent>

          {/* ── Card tab ────────────────────────────────────────────── */}
          <TabsContent value="card">
            <section className="lw-card space-y-5 rounded-3xl p-5 sm:p-6">
              <h2 className="text-base font-semibold tracking-tight">
                Card status
              </h2>
              <div className="flex flex-col gap-6 sm:flex-row">
                <DesignImage
                  src={selected.design?.imageUrl ?? null}
                  alt={selected.design?.description ?? 'Card design'}
                  className="w-full shrink-0 self-start sm:w-56"
                />
                <dl className="grid flex-1 grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2">
                  <Field label="Card ID" value={selected.id} mono />
                  <Field
                    label="UID (cid)"
                    value={selected.ntag424?.cid ?? '—'}
                    mono
                  />
                  <Field
                    label="Server counter"
                    value={String(selected.ntag424?.ctr ?? '—')}
                  />
                  <Field
                    label="Design"
                    value={selected.design?.description ?? '—'}
                    href={
                      selected.design?.id
                        ? `/admin/card-designs/${selected.design.id}`
                        : undefined
                    }
                  />
                  <Field
                    label="Owner"
                    value={
                      selected.pubkey ? ownerLabel(selected) : 'Not paired'
                    }
                  />
                  <Field
                    label="Wallet binding"
                    value={
                      selected.remoteWalletId
                        ? shortId(selected.remoteWalletId)
                        : 'Default / unbound'
                    }
                  />
                  <Field
                    label="Last used"
                    value={
                      selected.lastUsedAt
                        ? new Date(selected.lastUsedAt).toLocaleString()
                        : '—'
                    }
                  />
                  <Field
                    label="OTC"
                    value={selected.otc ? shortId(selected.otc) : '—'}
                    mono={!!selected.otc}
                  />
                </dl>
              </div>
            </section>
          </TabsContent>

          {/* ── Activation tab ──────────────────────────────────────── */}
          <TabsContent value="activation">
            <section className="lw-card space-y-4 rounded-3xl p-5 sm:p-6">
              <PanelHeading
                icon={<Ticket className="size-4" />}
                title="Activation"
              >
                Mint a one-time activation URL for this card and open it in
                another tab to exercise the wallet activation flow.
              </PanelHeading>
              <Button
                variant="secondary"
                onClick={handleMintActivation}
                disabled={minting}
              >
                {minting ? <Spinner size={16} /> : <Ticket />}
                Mint activation URL
              </Button>
              {activationUrl && (
                <div className="flex animate-fade items-start gap-1 rounded-xl border border-border bg-black/30 py-1 pl-4 pr-1">
                  <a
                    href={activationUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="flex-1 break-all py-2.5 font-mono text-xs text-tone-light underline-offset-4 hover:underline"
                  >
                    {activationUrl}
                  </a>
                  <CopyBtn value={activationUrl} />
                  <a
                    href={activationUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-white/8 hover:text-foreground"
                    title="Open in a new tab"
                    aria-label="Open in a new tab"
                  >
                    <ExternalLink className="size-4" />
                  </a>
                </div>
              )}
            </section>
          </TabsContent>
        </Tabs>
      )}

      <p className="text-xs leading-relaxed text-subtle">
        Taps are signed server-side via <Code>/api/cards/[id]/emulate-tap</Code>{' '}
        (keys never reach the browser) and verified by the real{' '}
        <Code>/api/cards/[id]/scan/cb</Code> endpoint — identical math to a
        physical NTAG424 tag.
      </p>
    </div>
  )
}

/** A panel's title with its icon, and the sentence that explains it. */
function PanelHeading({
  icon,
  title,
  children
}: {
  icon: React.ReactNode
  title: string
  children: React.ReactNode
}) {
  return (
    <div className="space-y-1.5">
      <h2 className="flex items-center gap-2 text-base font-semibold tracking-tight">
        <span className="text-tone-light">{icon}</span>
        {title}
      </h2>
      <p className="text-sm text-muted-foreground">{children}</p>
    </div>
  )
}

function Code({ children }: { children: React.ReactNode }) {
  return (
    <code className="rounded-xs bg-white/8 px-1 py-0.5 font-mono text-[0.92em] text-foreground">
      {children}
    </code>
  )
}

function Field({
  label,
  value,
  mono,
  href
}: {
  label: string
  value: string
  mono?: boolean
  href?: string
}) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-subtle">{label}</dt>
      <dd
        className={cn(
          'mt-1 truncate text-sm font-medium',
          mono && 'font-mono font-normal'
        )}
      >
        {href ? (
          <Link
            href={href}
            className="text-tone-light underline-offset-4 hover:underline"
          >
            {value}
          </Link>
        ) : (
          value
        )}
      </dd>
    </div>
  )
}

function CopyBtn({ value }: { value: string }) {
  const [copied, setCopied] = useState(false)
  const resetLater = useTimeout()
  return (
    <button
      type="button"
      className="flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-white/8 hover:text-foreground"
      title="Copy"
      aria-label="Copy"
      onClick={async () => {
        if (await copyText(value)) {
          setCopied(true)
          resetLater(() => setCopied(false), 1500)
        } else {
          toast.error('Copy failed')
        }
      }}
    >
      {copied ? (
        <Check className="size-4 text-success" />
      ) : (
        <Copy className="size-4" />
      )}
    </button>
  )
}

/** `@username · npub1abc…xyz`, or just the npub when the owner has no address. */
function ownerLabel(card: ApiCard): string {
  const npub = card.pubkey ? truncateNpub(card.pubkey) : ''
  return card.username ? `@${card.username} · ${npub}` : npub
}

function shortId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id
}
