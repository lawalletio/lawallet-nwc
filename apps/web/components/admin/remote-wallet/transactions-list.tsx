'use client'

import React, { useState } from 'react'
import {
  ArrowDownLeft,
  ArrowUpRight,
  Check,
  Copy,
  FileJson,
  Radio,
  Zap
} from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import type { NwcTransaction } from '@/lib/client/nwc'
import { copyText } from '@/components/ui/copy-text'
import { useTimeout } from '@/lib/client/hooks/use-timeout'

export interface WalletTransactionZap {
  request: unknown
  requestJson: string
  receipt: unknown | null
  receiptJson: string | null
  receiptEventId: string | null
  receiptPublishedAt: string | null
  error: string | null
  nextRetryAt: string | null
}

export function WalletTransactionDetail({
  tx,
  zap = null,
  zapLoading = false
}: {
  tx: NwcTransaction
  zap?: WalletTransactionZap | null
  zapLoading?: boolean
}) {
  const incoming = tx.type === 'incoming'
  const [artifact, setArtifact] = useState<'request' | 'receipt' | null>(null)
  const artifactJson =
    artifact === 'request' ? zap?.requestJson : zap?.receiptJson
  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-3">
          <span
            className={cn(
              'flex size-9 shrink-0 items-center justify-center rounded-full',
              incoming ? 'bg-success/14 text-success' : 'bg-white/8'
            )}
          >
            {incoming ? (
              <ArrowDownLeft className="size-4" />
            ) : (
              <ArrowUpRight className="size-4" />
            )}
          </span>
          {incoming ? 'Received' : 'Sent'}
        </DialogTitle>
      </DialogHeader>

      <div className="flex flex-col gap-5">
        <div className="py-2 text-center">
          <span
            className={cn(
              'lw-balance text-5xl',
              incoming ? 'text-success' : 'text-foreground'
            )}
          >
            {incoming ? '+' : '−'}
            {tx.amountSats.toLocaleString()}
          </span>
          <span className="ml-2 text-lg text-muted-foreground">sats</span>
        </div>

        <dl className="flex flex-col divide-y divide-white/7 text-sm">
          <DetailRow
            label="Status"
            value={
              <Badge variant={tx.settledAt ? 'success' : 'secondary'}>
                {tx.settledAt ? 'Settled' : 'Pending'}
              </Badge>
            }
          />
          <DetailRow
            label="Date"
            value={formatFull(tx.settledAt ?? tx.createdAt)}
          />
          {tx.description && (
            <DetailRow label="Description" value={tx.description} />
          )}
          {!incoming && tx.feesPaidSats > 0 && (
            <DetailRow
              label="Fee paid"
              value={`${tx.feesPaidSats.toLocaleString()} sats`}
            />
          )}
          {tx.paymentHash && (
            <CopyRow label="Payment hash" value={tx.paymentHash} />
          )}
          {tx.preimage && <CopyRow label="Preimage" value={tx.preimage} />}
        </dl>

        {(zap || zapLoading) && (
          <section className="overflow-hidden rounded-2xl border border-border bg-white/4">
            <div className="flex items-start gap-3 border-b border-white/7 px-4 py-3.5">
              <span className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg bg-primary/14 text-tone-light">
                <Zap className="size-4" aria-hidden />
              </span>
              <div className="min-w-0">
                <div className="font-semibold">NIP-57 zap audit</div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Signed request and receipt are retained with this payment.
                </p>
              </div>
            </div>
            {zapLoading ? (
              <div className="flex items-center gap-2 px-4 py-3.5 text-sm text-muted-foreground">
                <Spinner size={16} />
                Loading zap artefacts…
              </div>
            ) : zap ? (
              <div className="divide-y divide-white/7">
                <ZapArtifactRow
                  icon={<FileJson className="size-4" />}
                  title="Zap request"
                  detail="Kind 9734 · captured with the invoice"
                  badge="Captured"
                  onOpen={() => setArtifact('request')}
                />
                <ZapArtifactRow
                  icon={<Radio className="size-4" />}
                  title="Zap receipt"
                  detail={receiptDetail(zap)}
                  badge={zap.receiptEventId ? 'Published' : 'Pending'}
                  pending={!zap.receiptEventId}
                  onOpen={
                    zap.receiptJson ? () => setArtifact('receipt') : undefined
                  }
                />
              </div>
            ) : null}
          </section>
        )}
      </div>
      <Dialog
        open={artifact !== null}
        onOpenChange={open => !open && setArtifact(null)}
      >
        <DialogContent className="max-h-[85vh] sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              {artifact === 'request' ? 'Zap request' : 'Zap receipt'}
            </DialogTitle>
          </DialogHeader>
          {artifactJson && (
            <ZapEventJson
              label={
                artifact === 'request' ? 'Kind 9734 event' : 'Kind 9735 event'
              }
              value={artifactJson}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}

function ZapArtifactRow({
  icon,
  title,
  detail,
  badge,
  pending = false,
  onOpen
}: {
  icon: React.ReactNode
  title: string
  detail: string
  badge: string
  pending?: boolean
  onOpen?: () => void
}) {
  const content = (
    <>
      <span
        className={cn(
          'flex size-9 shrink-0 items-center justify-center rounded-lg',
          pending
            ? 'bg-white/8 text-muted-foreground'
            : 'bg-success/14 text-success'
        )}
      >
        {icon}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium">{title}</span>
        <span className="block truncate text-xs text-muted-foreground">
          {detail}
        </span>
      </span>
      <Badge variant={pending ? 'secondary' : 'success'}>{badge}</Badge>
    </>
  )
  return onOpen ? (
    <button
      type="button"
      onClick={onOpen}
      className="flex min-h-11 w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-white/6 active:bg-white/10"
    >
      {content}
    </button>
  ) : (
    <div className="flex items-center gap-3 px-4 py-3">{content}</div>
  )
}

export function ZapEventJson({
  label,
  value
}: {
  label: string
  value: string
}) {
  const [copied, setCopied] = useState(false)
  const resetLater = useTimeout()
  async function copy() {
    if (await copyText(value)) {
      setCopied(true)
      toast.success(`${label} copied`)
      resetLater(() => setCopied(false), 1500)
    } else {
      toast.error('Copy failed')
    }
  }
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <span className="lw-label">{label}</span>
        <Button type="button" variant="outline" size="sm" onClick={copy}>
          {copied ? (
            <Check data-icon="inline-start" />
          ) : (
            <Copy data-icon="inline-start" />
          )}
          {copied ? 'Copied' : 'Copy JSON'}
        </Button>
      </div>
      <pre className="lw-inset max-h-[52vh] overflow-auto rounded-xl p-4 font-mono text-xs leading-relaxed text-muted-foreground">
        {prettyJson(value)}
      </pre>
    </div>
  )
}

function prettyJson(value: string) {
  try {
    return JSON.stringify(decodeNestedJson(JSON.parse(value)), null, 2)
  } catch {
    return value
  }
}

function decodeNestedJson(value: unknown, depth = 0): unknown {
  if (depth >= 4) return value
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        return decodeNestedJson(JSON.parse(trimmed), depth + 1)
      } catch {
        return value
      }
    }
    return value
  }
  if (Array.isArray(value)) {
    return value.map(item => decodeNestedJson(item, depth + 1))
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        decodeNestedJson(item, depth + 1)
      ])
    )
  }
  return value
}

function receiptDetail(zap: WalletTransactionZap) {
  if (zap.receiptEventId) {
    return zap.receiptPublishedAt
      ? `Kind 9735 · ${formatFull(Date.parse(zap.receiptPublishedAt))}`
      : 'Kind 9735 · published to requested relays'
  }
  if (zap.error) {
    return zap.nextRetryAt
      ? `Retrying after ${formatFull(Date.parse(zap.nextRetryAt))}: ${zap.error}`
      : zap.error
  }
  return 'Awaiting listener-confirmed settlement'
}

function DetailRow({
  label,
  value
}: {
  label: string
  value: React.ReactNode
}) {
  return (
    <div className="flex min-h-11 items-center justify-between gap-4 py-2">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-right font-medium">{value}</dd>
    </div>
  )
}

function CopyRow({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false)
  const resetLater = useTimeout()
  async function copy() {
    if (await copyText(value)) {
      setCopied(true)
      toast.success(`${label} copied`)
      resetLater(() => setCopied(false), 1500)
    } else {
      toast.error('Copy failed')
    }
  }
  return (
    <div className="flex min-h-11 items-center justify-between gap-3 py-1">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="flex min-w-0 items-center gap-1">
        <code className="truncate font-mono text-xs">{value}</code>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="relative -mr-2 shrink-0 text-muted-foreground before:absolute before:-inset-[5px] hover:text-foreground"
          onClick={copy}
          aria-label={`Copy ${label}`}
        >
          {copied ? <Check className="text-success" /> : <Copy />}
        </Button>
      </dd>
    </div>
  )
}

function formatFull(ms: number): string {
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return '—'
  return d.toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short'
  })
}
