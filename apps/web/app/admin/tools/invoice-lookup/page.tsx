'use client'

import React, { useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
  AlertCircle,
  ArrowDownLeft,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  ExternalLink,
  Globe,
  Loader2,
  ShieldCheck
} from 'lucide-react'
import { AdminTopbar } from '@/components/admin/admin-topbar'
import { useAuth } from '@/components/admin/auth-context'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { CopyButton } from '@/components/ui/copy-button'
import { InputWithQrScanner } from '@/components/ui/input-with-qr-scanner'
import { Skeleton } from '@/components/ui/skeleton'
import { Permission } from '@/lib/auth/permissions'
import { useApi, withQuery } from '@/lib/client/hooks/use-api'
import { useDebouncedValue } from '@/lib/client/hooks/use-debounced-value'
import {
  formatDateTime,
  formatMsats,
  humanizeStatus,
  truncateNpub
} from '@/lib/client/format'
import {
  decodeInvoiceFields,
  normalizeInvoice,
  type DecodedInvoiceFields
} from '@/lib/decode-invoice'
import type { InvoiceLookupResult } from '@/lib/invoice-lookup'

type LookupUser = NonNullable<
  NonNullable<InvoiceLookupResult['local']['invoice']>['user']
>

type Decoded =
  | { state: 'empty' }
  | { state: 'invalid'; message: string }
  | {
      state: 'ok'
      invoice: string
      fields: DecodedInvoiceFields
      expired: boolean
    }

/** Decoding is local and synchronous, so it runs on every keystroke. */
function decodeInput(raw: string): Decoded {
  if (!raw.trim()) return { state: 'empty' }
  try {
    const fields = decodeInvoiceFields(raw)
    return {
      state: 'ok',
      invoice: normalizeInvoice(raw),
      fields,
      expired: !!fields.expiresAt && Date.parse(fields.expiresAt) < Date.now()
    }
  } catch {
    return {
      state: 'invalid',
      message: 'Not a valid bolt11 invoice — check that it was pasted whole.'
    }
  }
}

export default function InvoiceLookupPage() {
  const router = useRouter()
  const [input, setInput] = useState('')
  const [decoded, setDecoded] = useState<Decoded>({ state: 'empty' })

  function change(value: string) {
    setInput(value)
    setDecoded(decodeInput(value))
  }

  // The server lookup only fires for input that already decodes locally.
  const lookupFor = useDebouncedValue(
    decoded.state === 'ok' ? decoded.invoice : null,
    250
  )
  const { data, error } = useApi<InvoiceLookupResult>(
    lookupFor
      ? withQuery('/api/admin/tools/invoice', { invoice: lookupFor })
      : null
  )
  const current = decoded.state === 'ok' ? decoded.invoice : null
  // Ignore a stale response for a previously pasted invoice.
  const result = data && data.invoice === current ? data : null
  const lookupError = current && lookupFor === current ? error : null

  return (
    <div className="flex flex-col">
      <AdminTopbar
        type="subpage"
        title="Lightning invoice lookup"
        subtitle="Paste a bolt11 to decode it and find everything we know about it."
        onBack={() => router.push('/admin/tools')}
      />
      <div className="flex max-w-3xl flex-col gap-6 px-4 py-6 sm:px-6">
        <div className="flex flex-col gap-2">
          <InputWithQrScanner
            value={input}
            onChange={change}
            onScan={change}
            placeholder="Paste or scan an invoice (lnbc…)"
            aria-label="Lightning invoice"
            aria-invalid={decoded.state === 'invalid'}
            autoFocus
            className="font-mono text-sm"
          />
          {decoded.state === 'invalid' && (
            <p className="flex animate-field-in items-center gap-1.5 px-1 text-[13px] text-danger">
              <AlertCircle aria-hidden className="size-3.5 shrink-0" />
              {decoded.message}
            </p>
          )}
          {decoded.state === 'empty' && (
            <p className="px-1 text-[13px] text-subtle">
              Decoding happens in your browser. Local records and the payee node
              are looked up once the invoice is valid.
            </p>
          )}
        </div>

        {decoded.state === 'ok' && (
          <div key={decoded.invoice} className="stagger-in flex flex-col gap-4">
            <SummaryCard
              decoded={decoded}
              result={result}
              failed={!!lookupError}
            />
            {lookupError ? (
              <LookupError message={lookupError.message} />
            ) : result ? (
              <LookupResult data={result} />
            ) : (
              <LookupSkeleton />
            )}
            <DetailsCard
              fields={decoded.fields}
              payeeNodeKey={result?.decoded.payeeNodeKey}
              verifying={!result && !lookupError}
            />
          </div>
        )}
      </div>
    </div>
  )
}

function SummaryCard({
  decoded,
  result,
  failed
}: {
  decoded: Extract<Decoded, { state: 'ok' }>
  result: InvoiceLookupResult | null
  failed: boolean
}) {
  const { fields, expired } = decoded
  const localStatus = result?.local.invoice?.status
  return (
    <Card>
      <CardContent className="flex flex-col gap-5 p-6 sm:p-7">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="lw-label lw-label-slashes">Invoice</p>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant={expired ? 'destructive' : 'success'}>
              <Clock aria-hidden className="size-3" />
              {expired ? 'Expired' : 'Unexpired'}
            </Badge>
            {result ? (
              <Badge
                variant={result.isLocal ? 'tone' : 'secondary'}
                className="animate-pop"
              >
                {result.isLocal
                  ? `Local${localStatus ? ` · ${humanizeStatus(localStatus)}` : ''}`
                  : 'External'}
              </Badge>
            ) : failed ? null : (
              <Badge variant="outline" className="text-muted-foreground">
                <Loader2 aria-hidden className="size-3 animate-spin" />
                Looking up…
              </Badge>
            )}
          </div>
        </div>
        <div className="min-w-0">
          <p className="lw-balance text-4xl sm:text-5xl">
            {fields.amountMsats
              ? formatMsats(fields.amountMsats)
              : 'Any amount'}
          </p>
          <p className="mt-2 break-words text-[15px] leading-relaxed text-muted-foreground">
            {fields.description ||
              (fields.descriptionHash
                ? 'Description committed by hash'
                : 'No description')}
          </p>
        </div>
        <div className="flex flex-wrap gap-x-5 gap-y-1.5 border-t border-white/7 pt-4 text-[13px] tabular-nums text-subtle">
          <span>Created {formatDateTime(fields.createdAt, '—')}</span>
          <span>
            {expired ? 'Expired' : 'Expires'}{' '}
            {formatDateTime(fields.expiresAt, '—')}
          </span>
          {fields.network && <span>Network {fields.network}</span>}
        </div>
      </CardContent>
    </Card>
  )
}

function LookupSkeleton() {
  return (
    <Card aria-busy="true">
      <CardHeader className="p-6 pb-4 sm:px-7">
        <div className="flex items-center gap-2.5 text-sm text-muted-foreground">
          <Loader2 aria-hidden className="size-4 animate-spin" />
          Searching local records and the Lightning graph…
        </div>
      </CardHeader>
      {/* The spinner above is the one loop; the placeholders hold still. */}
      <CardContent className="flex flex-col gap-3.5 px-6 pb-6 sm:px-7">
        {[40, 64, 52, 72].map((w, i) => (
          <div key={i} className="flex items-center gap-4">
            <Skeleton className="h-4 w-28 shrink-0 animate-none" />
            <Skeleton className="h-4 animate-none" style={{ width: `${w}%` }} />
          </div>
        ))}
      </CardContent>
    </Card>
  )
}

function LookupError({ message }: { message: string }) {
  return (
    <Alert variant="destructive">
      <AlertCircle aria-hidden className="size-4" />
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  )
}

function DetailsCard({
  fields,
  payeeNodeKey,
  verifying
}: {
  fields: DecodedInvoiceFields
  payeeNodeKey: string | null | undefined
  verifying: boolean
}) {
  return (
    <Section
      title="Invoice details"
      description="Decoded in your browser."
      badges={
        payeeNodeKey ? (
          <Badge variant="success" className="animate-fade">
            <ShieldCheck aria-hidden className="size-3" />
            Signature verified
          </Badge>
        ) : null
      }
    >
      <Field label="Payment hash" value={fields.paymentHash} mono copy />
      {verifying ? (
        <Row label="Payee node">
          <Skeleton className="h-4 w-3/4" />
        </Row>
      ) : (
        <Field label="Payee node" value={payeeNodeKey} mono copy />
      )}
      <Field label="Description hash" value={fields.descriptionHash} mono />
      <Field label="Payment secret" value={fields.paymentSecret} mono />
      <Field
        label="Min final CLTV"
        value={fields.minFinalCltvExpiry?.toString()}
      />
      <Field
        label="Features"
        value={fields.features.length ? fields.features.join(', ') : null}
      />
      {fields.routeHints.map((hop, i) => (
        <Field
          key={i}
          label={`Route hint ${i + 1}`}
          value={`${hop.pubkey} · ${hop.shortChannelId} · ${hop.feeBaseMsat} msat + ${hop.feeProportionalMillionths} ppm · Δ${hop.cltvExpiryDelta}`}
          mono
        />
      ))}
    </Section>
  )
}

function LookupResult({ data }: { data: InvoiceLookupResult }) {
  const canOpen = useCanOpen()
  const { local, node } = data
  const received = local.invoice
  const hasPayments = local.cardPayments.length > 0 || local.swaps.length > 0

  return (
    <>
      {received && (
        <Section
          icon={<ArrowDownLeft className="size-4 text-success" />}
          title="Received here"
          description="Minted by this instance for one of its users."
          badges={
            <Badge variant="tone">{humanizeStatus(received.status)}</Badge>
          }
        >
          <UserField user={received.user} />
          <Field
            label="Wallet"
            value={
              received.remoteWallet &&
              `${received.remoteWallet.name} · ${received.remoteWallet.type} · ${humanizeStatus(received.remoteWallet.status)}`
            }
            href={
              received.remoteWallet &&
              canOpen(received.user, Permission.REMOTE_WALLETS_READ)
                ? `/admin/remote-wallets/${received.remoteWallet.id}`
                : null
            }
          />
          <Field label="Purpose" value={humanizeStatus(received.purpose)} />
          <Field label="Preimage" value={received.preimage} mono copy />
          <Field label="Paid" value={formatDateTime(received.paidAt, '')} />
          <Field label="Zap receipt" value={received.zapReceiptEventId} mono />
          <Field
            label="Metadata"
            value={received.metadata ? JSON.stringify(received.metadata) : null}
            mono
          />
          {received.proxyPayment && (
            <>
              <Field
                label="Proxy forward"
                value={`${humanizeStatus(received.proxyPayment.status)} → ${received.proxyPayment.destination}`}
              />
              <Field
                label="Proxy preimage"
                value={received.proxyPayment.sourcePreimage}
                mono
                copy
              />
              <Field
                label="Proxy error"
                value={received.proxyPayment.lastError}
              />
            </>
          )}
        </Section>
      )}

      <PaymentsSection
        title="Paid from here"
        description="Local cards or swaps that paid this invoice."
        cardPayments={local.cardPayments.filter(p => p.status === 'SUCCEEDED')}
        swaps={local.swaps.filter(isPaidSwap)}
      />
      <PaymentsSection
        title="Other attempts"
        description="Local cards or swaps that used this invoice, with no confirmed payment."
        cardPayments={local.cardPayments.filter(p => p.status !== 'SUCCEEDED')}
        swaps={local.swaps.filter(s => !isPaidSwap(s))}
      />

      {node && <NodeSection node={node} />}

      {!received && !hasPayments && !node && (
        <Section
          icon={<CheckCircle2 className="size-4 text-muted-foreground" />}
          title="No local records"
          description="Nothing on this instance references this invoice."
        >
          {null}
        </Section>
      )}
    </>
  )
}

/** As on the page of the swap: a delivered one was paid, dated or not. */
const isPaidSwap = (swap: { status: string; paidAt: Date | null }) =>
  swap.paidAt !== null || swap.status === 'COMPLETED'

function PaymentsSection({
  title,
  description,
  cardPayments,
  swaps
}: {
  title: string
  description: string
} & Pick<InvoiceLookupResult['local'], 'cardPayments' | 'swaps'>) {
  const { isAuthorized } = useAuth()
  const canOpen = useCanOpen()
  if (cardPayments.length === 0 && swaps.length === 0) return null
  return (
    <Section
      icon={<ArrowUpRight className="size-4" />}
      title={title}
      description={description}
    >
      {cardPayments.map(p => (
        <React.Fragment key={p.id}>
          <Field
            label="Card"
            value={`${p.card.title ?? p.card.id} · ${humanizeStatus(p.status)} · ${p.transport}`}
            href={
              isAuthorized(Permission.CARDS_READ)
                ? `/admin/cards/${p.card.id}`
                : null
            }
          />
          <UserField user={p.card.user} />
          <Field
            label="Wallet"
            value={p.walletId}
            href={
              canOpen(p.card.user, Permission.REMOTE_WALLETS_READ)
                ? `/admin/remote-wallets/${p.walletId}`
                : null
            }
            mono
          />
          <Field label="Amount" value={formatMsats(p.amountMsats)} />
          <Field
            label="Fees"
            value={
              p.feesPaidMsats !== null
                ? formatMsats(String(p.feesPaidMsats))
                : null
            }
          />
          <Field label="Preimage" value={p.preimage} mono copy />
          <Field label="Error" value={p.errorCode} />
          <Field label="Tapped" value={formatDateTime(p.createdAt, '')} />
        </React.Fragment>
      ))}
      {swaps.map(s => (
        <React.Fragment key={s.id}>
          <Field
            label="Swap"
            value={`${s.provider} · ${humanizeStatus(s.status)} · ARS ${s.amountArs} → ${s.destination}`}
            href={canOpen(s.user) ? `/admin/swaps/${s.id}` : null}
          />
          <UserField user={s.user} />
          <Field label="Paid" value={formatDateTime(s.paidAt, '')} />
        </React.Fragment>
      ))}
    </Section>
  )
}

/**
 * Whether the reader can open something that belongs to `owner`. Anybody
 * else's is reported as missing, unless the route also accepts `permission`.
 */
function useCanOpen() {
  const { pubkey, isAuthorized } = useAuth()
  return (owner: LookupUser | null, permission?: Permission) =>
    (!!owner && owner.pubkey === pubkey) ||
    (!!permission && isAuthorized(permission))
}

function NodeSection({
  node
}: {
  node: NonNullable<InvoiceLookupResult['node']>
}) {
  if ('error' in node) {
    return (
      <Section
        icon={<Globe className="size-4 text-muted-foreground" />}
        title="Payee node"
        description={node.error}
      >
        {null}
      </Section>
    )
  }
  return (
    <Section
      icon={
        <span
          className="size-3.5 rounded-full bg-white/50"
          style={{ backgroundColor: node.color ?? undefined }}
        />
      }
      title={node.alias || 'Payee node'}
      description="External invoice — public data from Amboss."
      badges={
        <a
          href={node.url}
          target="_blank"
          rel="noreferrer"
          className="inline-flex min-h-11 items-center gap-1.5 text-[13px] font-medium text-tone-light underline-offset-4 hover:underline"
        >
          Amboss <ExternalLink aria-hidden className="size-3.5" />
        </a>
      }
    >
      <Field
        label="Capacity"
        value={
          node.capacitySats
            ? `${Number(node.capacitySats).toLocaleString()} sats${node.capacityRank ? ` · rank #${node.capacityRank}` : ''}`
            : null
        }
      />
      <Field
        label="Channels"
        value={
          node.channels !== null
            ? `${node.channels}${node.channelsRank ? ` · rank #${node.channelsRank}` : ''}`
            : null
        }
      />
      <Field label="Addresses" value={node.addresses.join(', ') || null} mono />
      <Field label="Last update" value={formatDateTime(node.lastUpdate, '')} />
      <Field label="Website" value={node.socials?.website} />
      <Field label="Twitter" value={node.socials?.twitter} />
      <Field label="Telegram" value={node.socials?.telegram} />
      <Field label="Nostr" value={node.socials?.nostr} mono />
      <Field
        label="Lightning address"
        value={node.socials?.lightning_address}
      />
      <Field label="Message" value={node.socials?.message} />
    </Section>
  )
}

function Section({
  icon,
  title,
  description,
  badges,
  children
}: {
  icon?: React.ReactNode
  title: string
  description?: React.ReactNode
  badges?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <Card>
      <CardHeader className="flex-row items-start gap-3.5 space-y-0 p-6 sm:px-7">
        {icon && (
          <span className="grid size-10 shrink-0 place-items-center rounded-full bg-white/8">
            {icon}
          </span>
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-h-6 flex-wrap items-center gap-2">
            <CardTitle className="text-base">{title}</CardTitle>
            <div className="ml-auto flex items-center gap-1.5">{badges}</div>
          </div>
          {description && (
            <p className="text-sm leading-relaxed text-muted-foreground">
              {description}
            </p>
          )}
        </div>
      </CardHeader>
      {children && (
        <CardContent className="px-6 pb-4 sm:px-7">
          <dl className="flex flex-col divide-y divide-white/7 border-t border-white/7">
            {children}
          </dl>
        </CardContent>
      )}
    </Card>
  )
}

function Row({
  label,
  children
}: {
  label: string
  children: React.ReactNode
}) {
  return (
    <div className="flex min-h-12 flex-col gap-1 py-2.5 text-sm sm:flex-row sm:items-center sm:gap-4">
      <dt className="shrink-0 text-muted-foreground sm:w-40">{label}</dt>
      <dd className="flex min-w-0 flex-1 items-center gap-1.5 tabular-nums">
        {children}
      </dd>
    </div>
  )
}

/** One label/value row; renders nothing for empty values. */
function Field({
  label,
  value,
  mono,
  copy,
  href
}: {
  label: string
  value: string | null | undefined
  mono?: boolean
  copy?: boolean
  href?: string | null
}) {
  if (!value) return null
  const text = (
    <span
      className={
        mono ? 'break-all font-mono text-xs leading-relaxed' : 'break-words'
      }
    >
      {value}
    </span>
  )
  return (
    <Row label={label}>
      {href ? (
        <Link
          href={href}
          className="min-w-0 text-tone-light underline-offset-4 hover:underline"
        >
          {text}
        </Link>
      ) : (
        text
      )}
      {copy && <CopyButton value={value} label={label} />}
    </Row>
  )
}

function UserField({ user }: { user: LookupUser | null }) {
  if (!user) return null
  return (
    <Field
      label="User"
      value={`${user.primaryAddress ?? truncateNpub(user.pubkey)} · ${humanizeStatus(user.role)}`}
      href={`/admin/users/${user.pubkey}`}
    />
  )
}
