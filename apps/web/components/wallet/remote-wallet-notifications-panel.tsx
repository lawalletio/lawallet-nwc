'use client'

import React, { useState } from 'react'
import {
  AlertTriangle,
  BellRing,
  CheckCircle2,
  Clock3,
  Code2,
  Eye,
  LockKeyhole,
  Pause,
  Play,
  Plus,
  Radio,
  RotateCcw,
  Send,
  Webhook
} from 'lucide-react'
import { toast } from 'sonner'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import {
  CursorPagination,
  useCursorPagination
} from '@/components/wallet/shared/cursor-pagination'
import { ForwardingStatusBadge } from '@/components/wallet/shared/forwarding-status'
import { errorMessage } from '@/lib/error-message'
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
import { Label } from '@/components/ui/label'
import { NativeSelect } from '@/components/ui/native-select'
import { Spinner } from '@/components/ui/spinner'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { humanizeStatus } from '@/lib/client/format'
import {
  useRemoteWalletNotificationDeliveries,
  useRemoteWalletNotificationMutations,
  useRemoteWalletNotifications,
  type CreateRemoteWalletNotificationInput,
  type RemoteWalletNotificationAction,
  type RemoteWalletNotificationData,
  type RemoteWalletNotificationDeliveryData
} from '@/lib/client/hooks/use-remote-wallet-notifications'
import { useLocale, useT } from '@/lib/client/i18n'
import { cn } from '@/lib/utils'

const PAGE_SIZE = 8

// A 34px inline button keeps its look and still offers a 44px touch target.
const TOUCH_44 = 'relative after:absolute after:inset-x-0 after:-inset-y-[5px]'

export function RemoteWalletNotificationsPanel({
  walletId
}: {
  walletId: string
}) {
  const rw = useT().remoteWallets
  const n = rw.notifications
  const notifications = useRemoteWalletNotifications(walletId)
  const pagination = useCursorPagination()
  const deliveries = useRemoteWalletNotificationDeliveries(walletId, {
    cursor: pagination.cursor,
    limit: PAGE_SIZE
  })
  const mutations = useRemoteWalletNotificationMutations(walletId)
  const [createOpen, setCreateOpen] = useState(false)
  const [selected, setSelected] =
    useState<RemoteWalletNotificationDeliveryData | null>(null)

  async function toggle(notification: RemoteWalletNotificationData) {
    try {
      await mutations.setEnabled(notification.id, !notification.enabled)
      toast.success(notification.enabled ? n.pausedToast : n.resumedToast)
      await Promise.all([notifications.refetch(), deliveries.refetch()])
    } catch (error) {
      toast.error(errorMessage(error))
    }
  }

  async function retry(deliveryId: string) {
    try {
      await mutations.retry(deliveryId)
      toast.success(n.retryQueued)
      await deliveries.refetch()
    } catch (error) {
      toast.error(errorMessage(error))
    }
  }

  return (
    <section className="lw-card overflow-hidden rounded-3xl">
      <div className="flex flex-col gap-5 p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
        <div className="flex items-start gap-4">
          <span className="grid size-11 shrink-0 place-items-center rounded-lg bg-primary/14 text-tone-light">
            <BellRing className="size-5" aria-hidden />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
              <h2 className="text-lg font-semibold leading-tight tracking-tight">
                {n.title}
              </h2>
              <Badge variant="secondary">
                {n.channels(notifications.data?.notifications.length ?? 0)}
              </Badge>
            </div>
            <p className="mt-1.5 max-w-2xl text-sm text-muted-foreground">
              {n.subtitle}
            </p>
          </div>
        </div>
        {/* Glass, not the primary fill: this panel shares the page with the
            forwarding plan, which owns the page's one primary action. */}
        <Button
          variant="secondary"
          className="shrink-0"
          onClick={() => setCreateOpen(true)}
        >
          <Plus data-icon="inline-start" />
          {n.add}
        </Button>
      </div>

      <div className="border-t lw-hairline p-5 sm:p-6">
        {notifications.loading && !notifications.data ? (
          <div className="flex justify-center py-10">
            <Spinner />
          </div>
        ) : notifications.error ? (
          <Alert variant="destructive">
            <AlertTriangle className="size-4" aria-hidden />
            <AlertDescription className="text-foreground">
              {n.unavailable}
            </AlertDescription>
          </Alert>
        ) : notifications.data?.notifications.length ? (
          <div className="stagger-in grid gap-3 md:grid-cols-2">
            {notifications.data.notifications.map(notification => (
              <NotificationCard
                key={notification.id}
                notification={notification}
                busy={mutations.loading}
                onToggle={() => void toggle(notification)}
              />
            ))}
          </div>
        ) : (
          <div className="flex flex-col items-center rounded-2xl border border-dashed border-input px-5 py-10 text-center">
            <span className="grid size-12 place-items-center rounded-full bg-white/8 text-muted-foreground">
              <BellRing className="size-5" aria-hidden />
            </span>
            <p className="mt-4 text-[15px] font-semibold">{n.emptyTitle}</p>
            <p className="mt-1 max-w-sm text-sm text-muted-foreground">
              {n.emptyBody}
            </p>
          </div>
        )}
      </div>

      <div className="border-t lw-hairline">
        <div className="flex items-start justify-between gap-4 px-5 py-4 sm:px-6">
          <div>
            <h3 className="text-[15px] font-semibold">{n.journal}</h3>
            <p className="mt-0.5 text-[13px] text-muted-foreground">
              {n.journalBody}
            </p>
          </div>
          <span className="mt-0.5 flex shrink-0 items-center gap-1.5 text-xs font-medium text-success">
            <Radio className="size-3.5" aria-hidden /> {rw.live}
          </span>
        </div>
        <div className="divide-y divide-white/6 border-t lw-hairline">
          {deliveries.loading && !deliveries.data ? (
            <div className="flex justify-center py-10">
              <Spinner />
            </div>
          ) : deliveries.data?.deliveries.length ? (
            deliveries.data.deliveries.map(delivery => (
              <DeliveryRow
                key={delivery.id}
                delivery={delivery}
                busy={mutations.loading}
                onInspect={() => setSelected(delivery)}
                onRetry={() => void retry(delivery.id)}
              />
            ))
          ) : (
            <div className="px-5 py-10 text-center text-sm text-muted-foreground sm:px-6">
              {n.journalEmpty}
            </div>
          )}
        </div>
        <CursorPagination
          label="deliveries"
          page={pagination.page}
          hasNext={Boolean(deliveries.data?.nextCursor)}
          loading={deliveries.loading}
          onPrevious={pagination.previous}
          onNext={() => pagination.next(deliveries.data?.nextCursor)}
        />
      </div>

      <CreateNotificationDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        loading={mutations.loading}
        onCreate={async input => {
          await mutations.create(input)
          await Promise.all([notifications.refetch(), deliveries.refetch()])
        }}
      />
      <DeliveryDetailDialog
        delivery={selected}
        open={Boolean(selected)}
        onOpenChange={open => !open && setSelected(null)}
      />
    </section>
  )
}

function NotificationCard({
  notification,
  busy,
  onToggle
}: {
  notification: RemoteWalletNotificationData
  busy: boolean
  onToggle: () => void
}) {
  const t = useT()
  const rw = t.remoteWallets
  const n = rw.notifications
  const statuses: Record<string, string | undefined> =
    t.shared.forwarding.statuses
  const latest = notification.deliveries[0]
  const channelLabel =
    notification.channel === 'WEBHOOK'
      ? notification.webhookUrl
      : n.kind(notification.nostrKind ?? '')
  return (
    <article className="lw-inset min-w-0 rounded-2xl p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          {/* A paused channel steps back through its tile and badge; the
              text keeps its contrast. */}
          <span
            className={cn(
              'grid size-10 shrink-0 place-items-center rounded-lg',
              notification.enabled
                ? 'bg-white/10 text-foreground'
                : 'bg-white/5 text-subtle'
            )}
          >
            {notification.channel === 'WEBHOOK' ? (
              <Webhook className="size-4" aria-hidden />
            ) : (
              <Send className="size-4" aria-hidden />
            )}
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="truncate text-[15px] font-semibold">
                {notification.name}
              </h3>
              <Badge variant={notification.enabled ? 'success' : 'secondary'}>
                {notification.enabled ? rw.live : rw.paused}
              </Badge>
            </div>
            <p className="mt-1 truncate font-mono text-xs text-muted-foreground">
              {channelLabel}
            </p>
          </div>
        </div>
        <Button
          variant="outline"
          size="sm"
          className={cn('shrink-0', TOUCH_44)}
          disabled={busy}
          onClick={onToggle}
        >
          {notification.enabled ? <Pause /> : <Play />}
          {/* Icon only on a phone; the label stays as the button's name. */}
          <span className="max-sm:sr-only">
            {notification.enabled ? rw.pause : rw.resume}
          </span>
        </Button>
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2 border-t lw-hairline pt-3 text-xs text-muted-foreground">
        <Badge variant="outline">
          {n.trigger[notification.action] ??
            `On ${notification.action.toLowerCase()}`}
        </Badge>
        {notification.nip44 && (
          <Badge variant="outline">
            <LockKeyhole className="size-3" aria-hidden />
            NIP-44
          </Badge>
        )}
        <span className="ml-auto">
          {latest
            ? n.last(
                (
                  statuses[latest.status.toUpperCase()] ??
                  humanizeStatus(latest.status)
                ).toLowerCase()
              )
            : n.waitingFirst}
        </span>
      </div>
    </article>
  )
}

function DeliveryRow({
  delivery,
  busy,
  onInspect,
  onRetry
}: {
  delivery: RemoteWalletNotificationDeliveryData
  busy: boolean
  onInspect: () => void
  onRetry: () => void
}) {
  const t = useT()
  const n = t.remoteWallets.notifications
  const locale = useLocale()
  const retryable =
    delivery.status === 'REJECTED' ||
    delivery.status === 'EXPIRED' ||
    (delivery.status === 'UNKNOWN' &&
      delivery.notification?.channel === 'NOSTR')
  const failed = delivery.status === 'REJECTED' || delivery.status === 'EXPIRED'
  return (
    <div className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:px-6">
      <div className="flex min-w-0 flex-1 items-start gap-3 sm:items-center">
        <span
          className={cn(
            'grid size-[38px] shrink-0 place-items-center rounded-full',
            delivery.status === 'SUCCEEDED'
              ? 'bg-success/14 text-success'
              : delivery.status === 'UNKNOWN'
                ? 'bg-warning/14 text-warning'
                : failed
                  ? 'bg-danger/14 text-danger'
                  : 'bg-white/8 text-muted-foreground'
          )}
        >
          {delivery.status === 'SUCCEEDED' ? (
            <CheckCircle2 className="size-4" aria-hidden />
          ) : failed ? (
            <AlertTriangle className="size-4" aria-hidden />
          ) : (
            <Clock3 className="size-4" aria-hidden />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[15px] font-medium">
              {delivery.notification?.name ?? n.removed}
            </span>
            <ForwardingStatusBadge status={delivery.status} />
            <Badge variant="outline">
              {n.trigger[delivery.action] ?? humanizeStatus(delivery.action)}
            </Badge>
          </div>
          <p className="mt-1 truncate text-[13px] text-muted-foreground">
            {new Date(delivery.createdAt).toLocaleString(locale)} ·{' '}
            {n.attemptCount(delivery.attemptCount)}
            {delivery.lastError ? ` · ${delivery.lastError}` : ''}
          </p>
        </div>
      </div>
      <div className="flex gap-2 pl-[50px] sm:pl-0">
        {retryable && (
          <Button
            size="sm"
            variant="secondary"
            className={TOUCH_44}
            disabled={busy}
            onClick={onRetry}
          >
            <RotateCcw />
            {t.common.retry}
          </Button>
        )}
        <Button
          size="sm"
          variant="outline"
          className={TOUCH_44}
          onClick={onInspect}
        >
          <Eye />
          {n.details}
        </Button>
      </div>
    </div>
  )
}

function CreateNotificationDialog({
  open,
  onOpenChange,
  loading,
  onCreate
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  loading: boolean
  onCreate: (input: CreateRemoteWalletNotificationInput) => Promise<void>
}) {
  const t = useT()
  const n = t.remoteWallets.notifications
  const [channel, setChannel] = useState<'WEBHOOK' | 'NOSTR'>('WEBHOOK')
  const [name, setName] = useState('')
  const [action, setAction] =
    useState<RemoteWalletNotificationAction>('RECEIVED')
  const [webhookUrl, setWebhookUrl] = useState('')
  const [kind, setKind] = useState('1')
  const [pTag, setPTag] = useState('')
  const [relays, setRelays] = useState('wss://relay.damus.io\nwss://nos.lol')
  const [content, setContent] = useState('{{payload}}')
  const [nip44, setNip44] = useState(false)

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    try {
      if (!name.trim()) throw new Error(n.nameRequired)
      const input: CreateRemoteWalletNotificationInput =
        channel === 'WEBHOOK'
          ? {
              name: name.trim(),
              channel,
              action,
              webhookUrl: webhookUrl.trim()
            }
          : {
              name: name.trim(),
              channel,
              action,
              kind: Number(kind),
              pTag: pTag.trim(),
              relays: relays.split(/\s+/).filter(Boolean),
              content,
              nip44
            }
      await onCreate(input)
      toast.success(n.liveToast)
      onOpenChange(false)
    } catch (error) {
      toast.error(errorMessage(error))
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <form onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>{n.addTitle}</DialogTitle>
            <DialogDescription>{n.addBody}</DialogDescription>
          </DialogHeader>
          <div className="mt-6 space-y-5">
            <ToggleGroup
              type="single"
              value={channel}
              onValueChange={value => {
                if (value) setChannel(value as 'WEBHOOK' | 'NOSTR')
              }}
              aria-label={n.channelLabel}
              className="grid w-full grid-cols-2"
            >
              <ToggleGroupItem value="WEBHOOK" className="gap-2">
                <Webhook className="size-4" />
                Webhook
              </ToggleGroupItem>
              <ToggleGroupItem value="NOSTR" className="gap-2">
                <Send className="size-4" />
                Nostr
              </ToggleGroupItem>
            </ToggleGroup>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label={n.name}>
                <Input
                  value={name}
                  onChange={event => setName(event.target.value)}
                  placeholder={n.namePlaceholder}
                />
              </Field>
              <Field label={n.action}>
                <NativeSelect
                  value={action}
                  onChange={event =>
                    setAction(
                      event.target.value as RemoteWalletNotificationAction
                    )
                  }
                >
                  <option value="RECEIVED">{n.actionReceived}</option>
                  <option value="FORWARDED">{n.actionForwarded}</option>
                </NativeSelect>
              </Field>
            </div>
            {channel === 'WEBHOOK' ? (
              <div className="lw-inset animate-fade space-y-3 rounded-2xl p-4">
                <Field label={n.endpoint}>
                  <Input
                    type="url"
                    value={webhookUrl}
                    onChange={event => setWebhookUrl(event.target.value)}
                    placeholder="https://example.com/hooks/wallet"
                  />
                </Field>
                <p className="text-[13px] leading-relaxed text-muted-foreground">
                  {n.webhookHint.before}{' '}
                  <InlineCode>Idempotency-Key</InlineCode> {n.webhookHint.and}{' '}
                  <InlineCode>X-LaWallet-Event</InlineCode>
                  {n.webhookHint.after}
                </p>
              </div>
            ) : (
              <div className="lw-inset animate-fade space-y-4 rounded-2xl p-4">
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label={n.eventKind}>
                    <Input
                      type="number"
                      min={0}
                      value={kind}
                      onChange={event => setKind(event.target.value)}
                    />
                  </Field>
                  <Field label={n.pTag}>
                    <Input
                      value={pTag}
                      onChange={event => setPTag(event.target.value)}
                      placeholder="npub1…"
                    />
                  </Field>
                </div>
                <Field label={n.relays}>
                  <Textarea
                    value={relays}
                    onChange={event => setRelays(event.target.value)}
                    className="min-h-24"
                  />
                </Field>
                <Field label={n.content}>
                  <Textarea
                    value={content}
                    onChange={event => setContent(event.target.value)}
                    className="min-h-28"
                  />
                </Field>
                <p className="text-[13px] leading-relaxed text-muted-foreground">
                  {n.tokens} {'{{payload}}'}, {'{{action}}'}, {'{{walletId}}'},{' '}
                  {'{{paymentHash}}'}, {'{{amountMsats}}'}.
                </p>
                <div className="flex items-center justify-between gap-4 border-t lw-hairline pt-4">
                  <div>
                    <Label htmlFor="notification-nip44">{n.encrypt}</Label>
                    <p className="mt-1.5 text-[13px] text-muted-foreground">
                      {n.encryptHint}
                    </p>
                  </div>
                  <Switch
                    id="notification-nip44"
                    checked={nip44}
                    onCheckedChange={setNip44}
                  />
                </div>
              </div>
            )}
          </div>
          <DialogFooter className="mt-6">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              {t.common.cancel}
            </Button>
            <Button type="submit" disabled={loading}>
              {loading && <Spinner className="size-4" />}
              {n.create}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function DeliveryDetailDialog({
  delivery,
  open,
  onOpenChange
}: {
  delivery: RemoteWalletNotificationDeliveryData | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const rw = useT().remoteWallets
  const n = rw.notifications
  const locale = useLocale()
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2">
            <Code2 className="size-5 text-tone-light" aria-hidden />
            {n.deliveryTitle}{' '}
            {delivery && <ForwardingStatusBadge status={delivery.status} />}
          </DialogTitle>
          <DialogDescription className="break-all font-mono text-xs">
            {delivery?.eventKey}
          </DialogDescription>
        </DialogHeader>
        {delivery && (
          <div className="space-y-6">
            <div className="lw-inset grid divide-y divide-white/6 rounded-2xl sm:grid-cols-3 sm:divide-x sm:divide-y-0">
              <Metric
                label={n.action}
                value={
                  n.trigger[delivery.action] ?? humanizeStatus(delivery.action)
                }
              />
              <Metric
                label={n.attempts}
                value={String(delivery.attemptCount)}
              />
              <Metric
                label={n.created}
                value={new Date(delivery.createdAt).toLocaleString(locale)}
              />
            </div>
            {delivery.lastError && (
              <Alert variant="destructive" role="status">
                <AlertTriangle className="size-4" aria-hidden />
                <AlertDescription className="wrap-break-word text-foreground">
                  {delivery.lastError}
                </AlertDescription>
              </Alert>
            )}
            <div>
              <h4 className="lw-label mb-3">{n.attempts}</h4>
              <div className="lw-inset divide-y divide-white/6 rounded-2xl">
                {delivery.attempts.length ? (
                  delivery.attempts.map(attempt => (
                    <div
                      key={attempt.id}
                      className="grid items-center gap-x-3 gap-y-1.5 px-4 py-3 text-sm sm:grid-cols-[100px_1fr_auto]"
                    >
                      <span className="font-medium">
                        {rw.attempt(attempt.attemptNo)}
                      </span>
                      <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
                        {attempt.errorMessage ??
                          attempt.nostrEventId ??
                          attempt.requestId}
                      </span>
                      <ForwardingStatusBadge
                        status={attempt.status}
                        className="justify-self-start"
                      />
                    </div>
                  ))
                ) : (
                  <div className="p-4 text-sm text-muted-foreground">
                    {n.noAttempt}
                  </div>
                )}
              </div>
            </div>
            <div>
              <h4 className="lw-label mb-3">{n.payload}</h4>
              <pre className="max-h-80 overflow-auto rounded-xl border border-border bg-black/30 p-4 font-mono text-xs leading-relaxed text-white/80">
                {JSON.stringify(delivery.payload, null, 2)}
              </pre>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

function Field({
  label,
  children
}: {
  label: string
  children: React.ReactNode
}) {
  return (
    <div className="space-y-2">
      <Label>{label}</Label>
      {children}
    </div>
  )
}

function InlineCode({ children }: { children: React.ReactNode }) {
  return (
    <code className="whitespace-nowrap rounded-md bg-white/8 px-1.5 py-0.5 font-mono text-xs text-foreground">
      {children}
    </code>
  )
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0 px-4 py-3.5">
      <div className="lw-label text-[10px] text-subtle">{label}</div>
      <div className="mt-2 truncate text-sm font-medium tabular-nums">
        {value}
      </div>
    </div>
  )
}
