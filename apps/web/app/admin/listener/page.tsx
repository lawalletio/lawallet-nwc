'use client'

import React, { Suspense, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { AlertCircle, CloudOff, Inbox } from 'lucide-react'
import { AdminTopbar } from '@/components/admin/admin-topbar'
import { StatCard } from '@/components/admin/stat-card'
import { DataTablePagination } from '@/components/admin/data-table-pagination'
import { TableSkeleton } from '@/components/admin/skeletons/table-skeleton'
import { Badge, type BadgeProps } from '@/components/ui/badge'
import { BrandSymbol } from '@/components/ui/brand-symbol'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table'
import { useApi } from '@/lib/client/hooks/use-api'
import { formatRelativeTime, truncateHex } from '@/lib/client/format'
import type {
  ListenerConnection,
  ListenerRecentEvent,
  ListenerStatusProxyResponse,
  ListenerStatusResponse
} from '@lawallet-nwc/shared'
import { useVisibleInterval } from '@/lib/client/hooks/use-visible-interval'

const STATE_BADGE: Record<
  ListenerConnection['state'],
  { label: string; variant: BadgeProps['variant'] }
> = {
  ready: { label: 'Ready', variant: 'success' },
  connecting: { label: 'Connecting', variant: 'warning' },
  negotiating: { label: 'Negotiating', variant: 'warning' },
  disconnected: { label: 'Disconnected', variant: 'secondary' },
  error: { label: 'Error', variant: 'destructive' },
  closed: { label: 'Closed', variant: 'secondary' }
}

const WEBHOOK_BADGE: Record<
  ListenerRecentEvent['webhookStatus'],
  { label: string; variant: BadgeProps['variant'] }
> = {
  delivered: { label: 'Delivered', variant: 'success' },
  pending: { label: 'Pending', variant: 'warning' },
  failed: { label: 'Failed', variant: 'destructive' }
}

function relayHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`
  if (seconds < 86400)
    return `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`
  return `${Math.floor(seconds / 86400)}d ${Math.floor((seconds % 86400) / 3600)}h`
}

/**
 * Uptime that actually ticks, derived from the listener's own `startedAt`
 * rather than the `uptimeSeconds` snapshot — that only moves on the 6s poll,
 * so a seconds-resolution counter visibly stutters.
 *
 * The timer runs at the resolution on screen: 1s while seconds show, 1m while
 * minutes are the smallest unit (`12m` and `3h 4m` alike), 1h once the format
 * drops to days and hours. No re-render buys a number that cannot change.
 */
function useLiveUptimeSeconds(startedAt: string | undefined): number | null {
  const startedMs = useMemo(
    () => (startedAt ? Date.parse(startedAt) : Number.NaN),
    [startedAt]
  )
  const [now, setNow] = useState(() => Date.now())
  const seconds = Number.isNaN(startedMs)
    ? null
    : Math.max(0, Math.floor((now - startedMs) / 1000))
  const tickMs =
    seconds === null
      ? null
      : seconds < 60
        ? 1000
        : seconds < 86400
          ? 60000
          : 3600000
  // Keyed on tickMs, so crossing a unit boundary swaps the timer instead of
  // leaving a 1s interval running for the rest of the process's life.
  useEffect(() => {
    if (tickMs === null) return
    const id = setInterval(() => setNow(Date.now()), tickMs)
    return () => clearInterval(id)
  }, [tickMs])
  return seconds
}

/** Shared link target: the remote wallet behind an NWC connection. */
function walletHref(walletId: string): string {
  return `/admin/remote-wallets/${walletId}`
}

const PAGE_SIZE = 20

/** ISO timestamp → epoch ms (0 when null/absent, so it sorts last). */
function tsMs(iso: string | null | undefined): number {
  return iso ? new Date(iso).getTime() : 0
}

/** A connection's most recent activity across event / error / catch-up. */
function connLastActivity(c: ListenerConnection): number {
  return Math.max(
    tsMs(c.lastEventAt),
    tsMs(c.lastErrorAt),
    tsMs(c.lastCatchupAt)
  )
}

/**
 * Client-side pagination for a pre-sorted list. The page is display-clamped to
 * the current row count so a shrinking live feed never lands on an empty page.
 */
function usePaginatedRows<T>(rows: T[]): {
  pageRows: T[]
  page: number
  totalPages: number
  setPage: (p: number) => void
} {
  const [page, setPage] = useState(1)
  const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE))
  const safePage = Math.min(page, totalPages)
  const pageRows = rows.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE)
  return { pageRows, page: safePage, totalPages, setPage }
}

/** How often the dashboard re-polls the listener status (realtime feel). */
const POLL_MS = 6000

type ConnState =
  | 'loading'
  | 'connected'
  | 'degraded'
  | 'reconnecting'
  | 'unreachable'
  | 'disabled'

/**
 * Realtime connection state for the indicator. `reconnecting` (transient
 * unreachable while we still hold a last-good snapshot) is deliberately
 * distinct from `unreachable` (never answered) so a slow-host blip doesn't
 * read as an outage. `degraded` = the listener answered but flagged part of
 * its `/status` stale (e.g. the DB-backed events feed).
 */
function getConnState(
  data: ListenerStatusProxyResponse | null,
  loading: boolean,
  lastGood: ListenerStatusResponse | null
): ConnState {
  if (!data) return loading ? 'loading' : 'loading'
  if (data.state === 'disabled') return 'disabled'
  if (data.state === 'unreachable')
    return lastGood ? 'reconnecting' : 'unreachable'
  return data.status.degraded && data.status.degraded.length > 0
    ? 'degraded'
    : 'connected'
}

const CONN_META: Record<
  ConnState,
  {
    label: string
    dot: string
    badge: BadgeProps['variant']
    /** The page's one looping animation: the dot of a feed that is live. */
    pulse: boolean
    /**
     * Feed chip. Only states where the listener is actually answering may
     * claim "live" — a hardcoded chip next to "Reconnecting…" reads as though
     * the numbers below it are current when they are the last-known ones.
     */
    chip: string | null
  }
> = {
  loading: {
    label: 'Checking…',
    dot: 'bg-white/50',
    badge: 'secondary',
    // The skeletons below are already moving while this state shows, and
    // the title already says it.
    pulse: false,
    chip: null
  },
  connected: {
    label: 'Connected',
    dot: 'bg-success',
    badge: 'success',
    pulse: true,
    chip: 'Live'
  },
  degraded: {
    label: 'Connected · feed degraded',
    dot: 'bg-warning',
    badge: 'warning',
    pulse: true,
    chip: 'Live'
  },
  reconnecting: {
    label: 'Reconnecting…',
    dot: 'bg-warning',
    badge: 'warning',
    pulse: true,
    chip: 'Disconnected'
  },
  unreachable: {
    label: 'Unreachable',
    dot: 'bg-danger',
    badge: 'destructive',
    pulse: false,
    chip: 'Disconnected'
  },
  disabled: {
    label: 'Not configured',
    dot: 'bg-white/50',
    badge: 'secondary',
    pulse: false,
    chip: null
  }
}

/**
 * Live listener-connection indicator — a pulsing status dot that reflects the
 * REAL current state each poll, plus a one-line detail. Stays visible across
 * all tabs so you can always tell whether the feed you're seeing is live.
 */
function ConnectionStatusBanner({
  state,
  status,
  error
}: {
  state: ConnState
  status: ListenerStatusResponse | null
  error?: string
}) {
  const meta = CONN_META[state]
  const uptimeSeconds = useLiveUptimeSeconds(status?.startedAt)
  return (
    <section className="lw-card flex items-start gap-4 rounded-3xl p-5 sm:p-6">
      <span className="grid size-11 shrink-0 place-items-center rounded-full bg-white/8">
        <span className="relative flex size-2.5">
          {meta.pulse && (
            <span
              className={cn(
                'absolute inline-flex size-full animate-ring-expand rounded-full',
                meta.dot
              )}
            />
          )}
          <span
            className={cn(
              'relative inline-flex size-2.5 rounded-full',
              meta.dot
            )}
          />
        </span>
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
          <h2 className="text-lg font-semibold leading-tight tracking-tight">
            Listener {meta.label.toLowerCase()}
          </h2>
          {meta.chip && <Badge variant={meta.badge}>{meta.chip}</Badge>}
          {status?.version && (
            <span className="font-mono text-xs text-subtle">
              v{status.version}
            </span>
          )}
        </div>
        <p className="mt-1.5 max-w-prose text-sm leading-relaxed text-muted-foreground tabular-nums">
          {state === 'connected' && status && (
            <>
              Up {formatUptime(uptimeSeconds ?? status.uptimeSeconds)} ·{' '}
              {status.counters.webhooksDelivered} webhooks delivered
              {status.counters.webhooksFailed > 0 &&
                ` · ${status.counters.webhooksFailed} failed`}
              {(status.counters.eventsRecovered ?? 0) > 0 &&
                ` · ${status.counters.eventsRecovered} recovered`}
            </>
          )}
          {state === 'degraded' &&
            'The listener is up but part of its status feed is momentarily unavailable — showing the last-known state.'}
          {state === 'reconnecting' &&
            'Not answering right now — showing the last-known state and retrying every few seconds.'}
          {state === 'unreachable' &&
            (error
              ? `The service is configured but not answering: ${error}`
              : 'The service is configured but not answering.')}
          {state === 'loading' && 'Checking the listener…'}
          {state === 'disabled' && (
            <>
              Enable it in{' '}
              <Link
                href="/admin/settings?tab=nwc-services"
                className="font-medium text-tone-light underline-offset-4 hover:underline"
              >
                Settings → NWC services
              </Link>{' '}
              to keep relay connections open. The platform works without it.
            </>
          )}
        </p>
      </div>
    </section>
  )
}

export default function ListenerPage() {
  return (
    <Suspense>
      <ListenerContent />
    </Suspense>
  )
}

function ListenerContent() {
  const searchParams = useSearchParams()
  const router = useRouter()
  const activeTab = searchParams.get('tab') || 'connections'
  const { data, loading, refetch } = useApi<ListenerStatusProxyResponse>(
    '/api/admin/listener/status'
  )

  // Keep the dashboard live. useApi only auto-refetches on webhook SSE events,
  // so between payments the view goes stale and a single slow/timed-out fetch
  // would blank the whole feed — the cause of "events sometimes vanish". Poll
  // to stay current and recover from transient blips.
  // Paused while the tab is hidden; refetches once on return.
  useVisibleInterval(() => void refetch(), POLL_MS)

  const current = data?.state === 'ok' ? data.status : null

  // Sticky last-good snapshot so a transient `unreachable` (or a degraded
  // events feed) doesn't flicker the tables empty. Uses React's "adjust state
  // during render" pattern to record the last HEALTHY status; the live
  // indicator still reflects the REAL current state.
  const [lastGood, setLastGood] = useState<ListenerStatusResponse | null>(null)
  if (
    current &&
    !current.degraded?.includes('recentEvents') &&
    current !== lastGood
  ) {
    setLastGood(current)
  }

  const snapshot = current ?? lastGood
  const events =
    current && !current.degraded?.includes('recentEvents')
      ? current.recentEvents
      : (lastGood?.recentEvents ?? snapshot?.recentEvents ?? [])
  const view: ListenerStatusResponse | null = snapshot
    ? { ...snapshot, recentEvents: events }
    : null

  const connState = getConnState(data, loading, lastGood)
  // Skeletons only on the very first load (no data yet); polls never flash.
  const firstLoad = loading && !view
  const offline = !loading && !view
  const activeConnections =
    view?.connections.filter(c => c.state === 'ready').length ?? undefined
  const liveRelays = view
    ? view.relays.filter(r => r.connected).length
    : undefined

  return (
    <div className="flex flex-col">
      <AdminTopbar
        title="NWC listener"
        subtitle="Live relay pool — connections, events and webhook deliveries"
        tabs={[
          {
            label: 'NWC connections',
            active: activeTab === 'connections',
            onClick: () => router.push('/admin/listener?tab=connections')
          },
          {
            label: 'Realtime events',
            active: activeTab === 'events',
            onClick: () => router.push('/admin/listener?tab=events')
          },
          {
            label: 'Relay connections',
            active: activeTab === 'relays',
            onClick: () => router.push('/admin/listener?tab=relays'),
            badge: liveRelays
          }
        ]}
      />

      <div className="flex flex-col gap-6 px-4 py-6 sm:px-6">
        {/* Realtime listener-connection status — visible across all tabs */}
        <ConnectionStatusBanner
          state={connState}
          status={view}
          error={data?.state === 'unreachable' ? data.error : undefined}
        />

        {/* Stats — always visible across tabs */}
        <div className="grid grid-cols-3 gap-2 sm:gap-4">
          <StatCard
            title="Active connections"
            titleMobile="Connections"
            value={activeConnections}
            description="NWC wallets with a live relay subscription"
            loading={firstLoad}
          />
          <StatCard
            title="Relays"
            value={view?.relays.length}
            description="Distinct relay endpoints held open"
            loading={firstLoad}
          />
          <StatCard
            title="Events processed"
            titleMobile="Events"
            value={view?.counters.eventsReceived}
            description="NWC notifications since last restart"
            loading={firstLoad}
          />
        </div>

        {activeTab === 'connections' && (
          <ConnectionsTable
            status={view}
            loading={firstLoad}
            offline={offline}
          />
        )}
        {activeTab === 'events' && (
          <EventsTable status={view} loading={firstLoad} offline={offline} />
        )}
        {activeTab === 'relays' && (
          <RelaysTable status={view} loading={firstLoad} offline={offline} />
        )}
      </div>
    </div>
  )
}

interface TabProps {
  status: ListenerStatusResponse | null
  loading: boolean
  offline: boolean
}

function EmptyState({
  offline,
  message
}: {
  offline: boolean
  message: string
}) {
  const Icon = offline ? CloudOff : Inbox
  return (
    <div className="flex flex-col items-center gap-3 rounded-2xl px-6 py-12 text-center inset-ring inset-ring-border">
      <span className="grid size-11 place-items-center rounded-full bg-white/8 text-muted-foreground">
        <Icon aria-hidden className="size-5" />
      </span>
      <p className="max-w-md text-sm leading-relaxed text-muted-foreground">
        {offline ? 'Data unavailable while the listener is offline.' : message}
      </p>
    </div>
  )
}

function ConnectionsTable({ status, loading, offline }: TabProps) {
  // Most recent activity first (event / error / catch-up), then paginate.
  const sorted = useMemo(
    () =>
      status
        ? [...status.connections].sort(
            (a, b) => connLastActivity(b) - connLastActivity(a)
          )
        : [],
    [status]
  )
  const { pageRows, page, totalPages, setPage } = usePaginatedRows(sorted)

  if (loading) return <TableSkeleton rows={4} columns={6} />
  if (!status || status.connections.length === 0) {
    return (
      <EmptyState
        offline={offline || !status}
        message="No active NWC remote wallets to track yet — connections appear here the moment one is added."
      />
    )
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="lw-card overflow-x-auto rounded-2xl">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Wallet</TableHead>
              <TableHead>Relay</TableHead>
              <TableHead>State</TableHead>
              <TableHead>Last event</TableHead>
              <TableHead>Last catch-up</TableHead>
              <TableHead>Last error</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {pageRows.map(conn => (
              <TableRow key={conn.walletId}>
                <TableCell>
                  <Link
                    href={walletHref(conn.walletId)}
                    className="group flex flex-col"
                  >
                    <span className="font-medium underline-offset-4 group-hover:underline">
                      {conn.walletName || 'Unnamed wallet'}
                    </span>
                    <span className="font-mono text-xs text-subtle">
                      {truncateHex(conn.walletId)}
                    </span>
                  </Link>
                </TableCell>
                <TableCell className="text-sm">
                  {conn.relayUrls.map(relayHost).join(', ') || '—'}
                </TableCell>
                <TableCell>
                  <Badge variant={STATE_BADGE[conn.state].variant}>
                    {STATE_BADGE[conn.state].label}
                  </Badge>
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  {conn.lastEventAt
                    ? formatRelativeTime(conn.lastEventAt)
                    : '—'}
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  {conn.lastCatchupAt
                    ? formatRelativeTime(conn.lastCatchupAt)
                    : '—'}
                </TableCell>
                <TableCell className="max-w-[240px] truncate text-sm text-muted-foreground">
                  {conn.lastError
                    ? `${formatRelativeTime(conn.lastErrorAt)} · ${conn.lastError}`
                    : '—'}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <DataTablePagination
        page={page}
        totalPages={totalPages}
        onPageChange={setPage}
      />
    </div>
  )
}

function EventsTable({ status, loading, offline }: TabProps) {
  // Newest received first (the backend already returns this order), paginated.
  const sorted = useMemo(
    () =>
      status
        ? [...status.recentEvents].sort(
            (a, b) => tsMs(b.receivedAt) - tsMs(a.receivedAt)
          )
        : [],
    [status]
  )
  const { pageRows, page, totalPages, setPage } = usePaginatedRows(sorted)
  const [selected, setSelected] = useState<ListenerRecentEvent | null>(null)

  if (loading) return <TableSkeleton rows={4} columns={5} />
  if (!status || status.recentEvents.length === 0) {
    return (
      <EmptyState
        offline={offline || !status}
        message="No NWC events recorded yet — payments received and sent stream in here in realtime."
      />
    )
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="lw-card overflow-x-auto rounded-2xl">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Type</TableHead>
              <TableHead>NWC connection</TableHead>
              <TableHead>Amount</TableHead>
              <TableHead>Webhook</TableHead>
              <TableHead>Received</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {pageRows.map(event => (
              <TableRow
                key={event.eventKey}
                onClick={() => setSelected(event)}
                className="cursor-pointer -outline-offset-2"
                tabIndex={0}
                role="button"
                aria-label={`View details for ${event.type} event`}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setSelected(event)
                  }
                }}
              >
                <TableCell>
                  <span className="inline-flex items-center gap-1.5">
                    <Badge variant="outline">{event.type}</Badge>
                    {event.recovered && <Badge variant="tone">Recovered</Badge>}
                  </span>
                </TableCell>
                <TableCell className="text-sm">
                  {/* stopPropagation so the wallet link doesn't also open the modal */}
                  <Link
                    href={walletHref(event.walletId)}
                    onClick={e => e.stopPropagation()}
                    className="underline-offset-4 hover:underline"
                  >
                    {event.walletName || (
                      <span className="font-mono">
                        {truncateHex(event.walletId)}
                      </span>
                    )}
                  </Link>
                </TableCell>
                <TableCell className="text-sm font-medium">
                  {event.amountMsats !== null ? (
                    <Sats>{`${Math.floor(event.amountMsats / 1000)} sats`}</Sats>
                  ) : (
                    '—'
                  )}
                </TableCell>
                <TableCell>
                  <Badge variant={WEBHOOK_BADGE[event.webhookStatus].variant}>
                    {WEBHOOK_BADGE[event.webhookStatus].label}
                  </Badge>
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  {formatRelativeTime(event.receivedAt)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <DataTablePagination
        page={page}
        totalPages={totalPages}
        onPageChange={setPage}
      />
      <EventDetailDialog event={selected} onClose={() => setSelected(null)} />
    </div>
  )
}

/** A Lightning amount: the bolt names the network, the figures stay white. */
function Sats({ children }: { children: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 tabular-nums">
      <BrandSymbol name="lightning" className="text-lw-lightning-light" />
      {children}
    </span>
  )
}

/** Absolute UTC timestamp for the detail modal (feed uses relative time). */
function formatAbsolute(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d
    .toISOString()
    .replace('T', ' ')
    .replace(/\.\d+Z$/, ' UTC')
}

/** One label/value row in the detail modal; long values wrap and can be copied. */
function DetailRow({
  label,
  children,
  mono
}: {
  label: string
  children: React.ReactNode
  mono?: boolean
}) {
  return (
    <div className="flex flex-col gap-1 border-b border-white/7 py-3 last:border-0 sm:grid sm:grid-cols-[130px_1fr] sm:gap-3">
      <div className="text-sm text-muted-foreground">{label}</div>
      <div
        className={cn(
          'break-all text-sm tabular-nums',
          mono && 'font-mono text-xs leading-relaxed'
        )}
      >
        {children}
      </div>
    </div>
  )
}

function EventDetailDialog({
  event,
  onClose
}: {
  event: ListenerRecentEvent | null
  onClose: () => void
}) {
  return (
    <Dialog open={!!event} onOpenChange={open => !open && onClose()}>
      <DialogContent className="max-w-lg">
        {event && (
          <>
            <DialogHeader>
              <DialogTitle className="flex flex-wrap items-center gap-2">
                <Badge variant="outline">{event.type}</Badge>
                {event.recovered && <Badge variant="tone">Recovered</Badge>}
              </DialogTitle>
              <DialogDescription>
                NWC event received by the listener and forwarded to this app.
              </DialogDescription>
            </DialogHeader>
            <div className="max-h-[60vh] overflow-y-auto rounded-xl bg-white/5 px-4">
              <DetailRow label="NWC connection">
                <Link
                  href={walletHref(event.walletId)}
                  className="font-medium text-tone-light underline-offset-4 hover:underline"
                >
                  {event.walletName || (
                    <span className="font-mono">
                      {truncateHex(event.walletId)}
                    </span>
                  )}
                </Link>
              </DetailRow>
              <DetailRow label="Wallet ID" mono>
                {event.walletId}
              </DetailRow>
              <DetailRow label="Amount">
                {event.amountMsats !== null ? (
                  <Sats>{`${Math.floor(event.amountMsats / 1000).toLocaleString()} sats (${event.amountMsats.toLocaleString()} msats)`}</Sats>
                ) : (
                  '—'
                )}
              </DetailRow>
              {event.feesPaidMsats != null && (
                <DetailRow label="Fees">
                  {`${Math.floor(event.feesPaidMsats / 1000).toLocaleString()} sats (${event.feesPaidMsats.toLocaleString()} msats)`}
                </DetailRow>
              )}
              <DetailRow label="Payment hash" mono>
                {event.paymentHash || '—'}
              </DetailRow>
              {event.preimage && (
                <DetailRow label="Preimage" mono>
                  {event.preimage}
                </DetailRow>
              )}
              {event.invoice && (
                <DetailRow label="Invoice" mono>
                  {event.invoice}
                </DetailRow>
              )}
              <DetailRow label="Event key" mono>
                {event.eventKey}
              </DetailRow>
              <DetailRow label="Received">
                {formatAbsolute(event.receivedAt)}
              </DetailRow>
              {event.settledAt != null && (
                <DetailRow label="Settled">
                  {formatAbsolute(
                    new Date(event.settledAt * 1000).toISOString()
                  )}
                </DetailRow>
              )}
              <DetailRow label="Webhook">
                <span className="inline-flex flex-wrap items-center gap-1.5">
                  <Badge variant={WEBHOOK_BADGE[event.webhookStatus].variant}>
                    {WEBHOOK_BADGE[event.webhookStatus].label}
                  </Badge>
                  {event.webhookAttempts != null && (
                    <span className="text-muted-foreground">
                      {event.webhookAttempts} attempt
                      {event.webhookAttempts === 1 ? '' : 's'}
                    </span>
                  )}
                </span>
              </DetailRow>
              {event.webhookLastError && (
                <DetailRow label="Last error">
                  <span className="inline-flex items-start gap-1.5 text-danger">
                    <AlertCircle
                      aria-hidden
                      className="mt-0.5 size-3.5 shrink-0"
                    />
                    {event.webhookLastError}
                  </span>
                </DetailRow>
              )}
              {event.webhookStatus === 'failed' &&
                event.webhookNextAttemptAt && (
                  <DetailRow label="Next retry">
                    {formatRelativeTime(event.webhookNextAttemptAt)} (
                    {formatAbsolute(event.webhookNextAttemptAt)})
                  </DetailRow>
                )}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

function RelaysTable({ status, loading, offline }: TabProps) {
  // No per-relay timestamp, so "most active" = live (connected) first, then
  // the busiest by NWC subscription count. Paginated like the other tabs.
  const sorted = useMemo(
    () =>
      status
        ? [...status.relays].sort(
            (a, b) =>
              Number(b.connected) - Number(a.connected) ||
              b.walletCount - a.walletCount
          )
        : [],
    [status]
  )
  const { pageRows, page, totalPages, setPage } = usePaginatedRows(sorted)

  if (loading) return <TableSkeleton rows={3} columns={3} />
  if (!status || status.relays.length === 0) {
    return (
      <EmptyState
        offline={offline || !status}
        message="No relay connections yet — relays appear as soon as an NWC wallet subscribes."
      />
    )
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="lw-card overflow-x-auto rounded-2xl">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Relay</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>NWC subscriptions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {pageRows.map(relay => (
              <TableRow key={relay.url}>
                <TableCell className="font-mono text-sm">{relay.url}</TableCell>
                <TableCell>
                  <Badge variant={relay.connected ? 'success' : 'destructive'}>
                    {relay.connected ? 'Connected' : 'Disconnected'}
                  </Badge>
                </TableCell>
                <TableCell className="text-sm">{relay.walletCount}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <DataTablePagination
        page={page}
        totalPages={totalPages}
        onPageChange={setPage}
      />
    </div>
  )
}
