'use client'

import { useEffect, useMemo, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  ArrowDownLeft,
  ArrowRight,
  CheckCircle2,
  CircleDollarSign,
  Clock3,
  FastForward,
  FileJson,
  GitBranch,
  Pause,
  Play,
  Plus,
  Radio,
  RotateCcw,
  Settings2,
  Trash2,
  WalletCards
} from 'lucide-react'
import { toast } from 'sonner'
import {
  WalletTransactionDetail,
  ZapEventJson
} from '@/components/admin/remote-wallet/transactions-list'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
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
import { LightningAddressInput } from '@/components/wallet/shared/lightning-address-input'
import { Label } from '@/components/ui/label'
import { AmountHint } from '@/components/shared/amount-hint'
import { parseSats } from '@/lib/client/parse-amount'
import { Spinner } from '@/components/ui/spinner'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  CursorPagination,
  useCursorPagination
} from '@/components/wallet/shared/cursor-pagination'
import {
  ForwardingStatusBadge,
  ForwardingStatusIcon
} from '@/components/wallet/shared/forwarding-status'
import {
  formatDateTime,
  formatMsats,
  humanizeStatus
} from '@/lib/client/format'
import {
  useRemoteWalletForwardingMutations,
  useRemoteWalletForwardActivity,
  useRemoteWalletForwardReceipts,
  useRemoteWalletPayment,
  useRemoteWalletReceiveAction,
  type ForwardActivityData,
  type ForwardReceiptData,
  type ReceiveActionDestination,
  type RemoteWalletReceiveActionData,
  type RemoteWalletZapData
} from '@/lib/client/hooks/use-remote-wallet-forwarding'
import type { NwcTransaction } from '@/lib/client/nwc'
import {
  mergeReceivedPayments,
  type ReceivedPaymentRow
} from '@/lib/client/received-payments'
import { useT } from '@/lib/client/i18n'
import { cn } from '@/lib/utils'

const FORWARDING_PAGE_SIZE = 5
// A 34px inline button keeps its look and still offers a 44px touch target.
const TOUCH_44 = 'relative after:absolute after:inset-x-0 after:-inset-y-[5px]'
const RECEIPT_LOOKUP_LIMIT = 100

export function RemoteWalletForwardingPanel({
  walletId,
  transactions = [],
  transactionsLoading = false,
  transactionsError = null,
  walletActive = true,
  readOnly = false
}: {
  walletId: string
  transactions?: NwcTransaction[]
  transactionsLoading?: boolean
  transactionsError?: Error | null
  /** Inactive wallets are never polled, so "no payments" would be a lie. */
  walletActive?: boolean
  /**
   * Admin viewing somebody else's wallet. The plan and its history stay
   * visible; every control that moves funds or rewrites where they go is not
   * rendered. The server refuses these calls regardless — this only keeps the
   * UI from offering a button that would 404.
   */
  readOnly?: boolean
}) {
  const t = useT()
  const rw = t.remoteWallets
  const f = rw.forwarding
  const action = useRemoteWalletReceiveAction(walletId)
  const activityPagination = useCursorPagination()
  const receipts = useRemoteWalletForwardReceipts(walletId, {
    limit: RECEIPT_LOOKUP_LIMIT
  })
  const activity = useRemoteWalletForwardActivity(walletId, {
    cursor: activityPagination.cursor,
    limit: FORWARDING_PAGE_SIZE
  })
  const mutations = useRemoteWalletForwardingMutations(walletId)
  const [activeTab, setActiveTab] = useState('overview')
  const [configOpen, setConfigOpen] = useState(false)
  const [queuedForwarding, setQueuedForwarding] = useState<{
    startedAt: number
    amountMsats: number
    destinations: string[]
  } | null>(null)
  const [paymentsPage, setPaymentsPage] = useState(0)
  const [selectedReceiptId, setSelectedReceiptId] = useState<string | null>(
    null
  )
  const [selectedTransaction, setSelectedTransaction] =
    useState<NwcTransaction | null>(null)
  const selectedReceipt =
    receipts.data?.receipts.find(receipt => receipt.id === selectedReceiptId) ??
    null
  const receivedPayments = useMemo(
    () =>
      mergeReceivedPayments(
        transactions,
        receipts.data?.receipts ?? [],
        action.data
          ? {
              enabled: action.data.enabled,
              enabledAt: action.data.enabledAt
            }
          : null
      ),
    [transactions, receipts.data?.receipts, action.data]
  )
  const paymentsPageCount = Math.max(
    1,
    Math.ceil(receivedPayments.length / FORWARDING_PAGE_SIZE)
  )
  const currentPaymentsPage = Math.min(paymentsPage, paymentsPageCount - 1)
  const visiblePayments = receivedPayments.slice(
    currentPaymentsPage * FORWARDING_PAGE_SIZE,
    (currentPaymentsPage + 1) * FORWARDING_PAGE_SIZE
  )
  const forwardActivity = useMemo(
    () => activity.data?.activity ?? [],
    [activity.data?.activity]
  )
  // The server flag covers every attempt, not only the ones on the activity
  // page currently rendered.
  const attemptInProgress =
    action.data?.attemptInProgress === true || queuedForwarding != null

  // The forced run is acknowledged before the background reconciler has
  // fetched a destination invoice and persisted its first attempt. Keep a
  // clearly-labelled local progress row until the durable attempt arrives via
  // SSE, so the user never lands on an empty Forwarding tab after clicking.
  useEffect(() => {
    if (!queuedForwarding) return
    if (
      forwardActivity.some(
        entry =>
          Date.parse(entry.createdAt) >= queuedForwarding.startedAt - 1_000
      )
    ) {
      setQueuedForwarding(null)
    }
  }, [forwardActivity, queuedForwarding])

  async function refetchForwarding() {
    await Promise.all([receipts.refetch(), activity.refetch()])
  }

  async function toggle(enabled: boolean) {
    try {
      await mutations.setEnabled(enabled)
      toast.success(enabled ? f.resumedToast : f.pausedToast)
      await Promise.all([action.refetch(), refetchForwarding()])
    } catch (error) {
      toast.error(error instanceof Error ? error.message : f.updateFailed)
    }
  }

  async function forceForward() {
    const startedAt = Date.now()
    activityPagination.reset()
    setActiveTab('activity')
    setQueuedForwarding({
      startedAt,
      amountMsats: action.data?.pendingAmountMsats ?? 0,
      destinations:
        action.data?.revision?.destinations.map(
          destination => destination.address
        ) ?? []
    })
    try {
      const result = await mutations.forceForward()
      toast.success(f.startedToast(result.forwardingReceipts))
      await Promise.all([action.refetch(), refetchForwarding()])
    } catch (error) {
      setQueuedForwarding(null)
      toast.error(error instanceof Error ? error.message : f.startFailed)
    }
  }

  if (action.loading && !action.data) {
    return (
      <div className="lw-card flex justify-center rounded-3xl py-16">
        <Spinner />
      </div>
    )
  }
  // A later read that fails keeps the last plan, and the edit open over it.
  if (!action.data) {
    return (
      <div className="lw-card flex items-start gap-3 rounded-3xl p-5 text-sm sm:p-6">
        <AlertTriangle
          className="mt-0.5 size-4 shrink-0 text-danger"
          aria-hidden
        />
        {f.unavailable}
      </div>
    )
  }

  const data = action.data
  const busy = mutations.forcing || attemptInProgress
  // One spinner at a time: on the Forwarding tab the attempt's own row turns,
  // so the button only swaps its label there.
  const busySpinner = busy && activeTab !== 'activity'
  return (
    <section className="lw-card overflow-hidden rounded-3xl">
      <div className="flex flex-col gap-5 p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
        <div className="flex items-start gap-4">
          <span className="grid size-11 shrink-0 place-items-center rounded-lg bg-primary/14 text-tone-light">
            <GitBranch className="size-5" aria-hidden />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
              <h2 className="text-lg font-semibold leading-tight tracking-tight">
                {f.title}
              </h2>
              <StateBadge action={data} />
            </div>
            <p className="mt-1.5 text-sm text-muted-foreground">{f.subtitle}</p>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2 max-sm:*:flex-1">
          {!readOnly && data.configured && data.pendingReceipts > 0 && (
            <Button
              variant="secondary"
              onClick={() => void forceForward()}
              disabled={!data.enabled || mutations.forcing || attemptInProgress}
              title={
                !data.enabled
                  ? f.resumeFirst
                  : attemptInProgress
                    ? f.attemptRunning
                    : f.forwardNow
              }
            >
              {busySpinner ? (
                <Spinner
                  data-icon="inline-start"
                  size={16}
                  aria-hidden="true"
                />
              ) : (
                <FastForward data-icon="inline-start" />
              )}
              {busy ? f.forwardingBusy : f.forceForward}
            </Button>
          )}
          {!readOnly && data.configured && (
            <Button
              variant="outline"
              onClick={() => void toggle(!data.enabled)}
              disabled={mutations.loading}
            >
              {data.enabled ? (
                <Pause data-icon="inline-start" />
              ) : (
                <Play data-icon="inline-start" />
              )}
              {data.enabled ? rw.pause : rw.resume}
            </Button>
          )}
          {/* Glass until there is a plan, a quiet rim after: this panel is
              embedded in pages that already own the one primary action. */}
          {!readOnly && (
            <Button
              variant={data.configured ? 'outline' : 'secondary'}
              onClick={() => setConfigOpen(true)}
              disabled={!data.eligible}
              title={data.reason ?? undefined}
            >
              <Settings2 data-icon="inline-start" />
              {data.configured ? f.editPlan : f.configure}
            </Button>
          )}
        </div>
      </div>

      {!data.eligible && (
        <Alert
          variant="warning"
          role="status"
          className="mx-5 mb-5 w-auto sm:mx-6 sm:mb-6"
        >
          <AlertTriangle className="size-4" aria-hidden />
          <AlertDescription className="wrap-break-word text-foreground">
            {data.reason}
          </AlertDescription>
        </Alert>
      )}

      <Tabs value={activeTab} onValueChange={setActiveTab} className="w-full">
        {/* The row scrolls sideways on a narrow phone; the edge fade says so. */}
        <div className="overflow-x-auto [mask-image:linear-gradient(to_right,black_calc(100%_-_1.5rem),transparent)] [scrollbar-width:none]">
          <TabsList className="flex w-full min-w-max justify-start px-2 sm:px-3">
            <TabsTrigger value="overview" className="max-sm:px-2.5">
              <WalletCards className="hidden size-4 sm:block" />
              {f.tabOverview}
            </TabsTrigger>
            <TabsTrigger value="payments" className="max-sm:px-2.5">
              <CircleDollarSign className="hidden size-4 sm:block" />
              {f.tabPayments}
            </TabsTrigger>
            <TabsTrigger value="activity" className="max-sm:px-2.5">
              <Activity className="hidden size-4 sm:block" />
              {f.tabActivity}
            </TabsTrigger>
          </TabsList>
        </div>
        <TabsContent value="overview" className="m-0 p-5 sm:p-6">
          <Overview action={data} />
        </TabsContent>
        <TabsContent value="payments" className="m-0">
          <ReceivedPaymentsList
            rows={visiblePayments}
            loading={receipts.loading || transactionsLoading}
            error={transactionsError}
            walletActive={walletActive}
            onOpenReceipt={receipt => setSelectedReceiptId(receipt.id)}
            onOpenTransaction={setSelectedTransaction}
          />
          <CursorPagination
            label="payments"
            page={currentPaymentsPage + 1}
            hasNext={currentPaymentsPage < paymentsPageCount - 1}
            loading={receipts.loading || transactionsLoading}
            onPrevious={() =>
              setPaymentsPage(Math.max(0, currentPaymentsPage - 1))
            }
            onNext={() =>
              setPaymentsPage(
                Math.min(paymentsPageCount - 1, currentPaymentsPage + 1)
              )
            }
          />
        </TabsContent>
        <TabsContent value="activity" className="m-0">
          <ForwardingActivity
            activity={forwardActivity}
            loading={activity.loading}
            queuedForwarding={queuedForwarding}
          />
          <CursorPagination
            label="forwarding"
            page={activityPagination.page}
            hasNext={Boolean(activity.data?.nextCursor)}
            loading={activity.loading}
            onPrevious={activityPagination.previous}
            onNext={() => activityPagination.next(activity.data?.nextCursor)}
          />
        </TabsContent>
      </Tabs>

      {configOpen && (
        <ForwardingConfigDialog
          open
          onOpenChange={setConfigOpen}
          action={data}
          onSave={async input => {
            await mutations.configure(input)
            await Promise.all([action.refetch(), refetchForwarding()])
          }}
          loading={mutations.loading}
        />
      )}
      <ForwardReceiptDialog
        receipt={selectedReceipt}
        open={Boolean(selectedReceipt)}
        onOpenChange={open => !open && setSelectedReceiptId(null)}
        retrying={mutations.loading}
        readOnly={readOnly}
        onRetry={async receipt => {
          try {
            await mutations.retryReceipt(receipt.id)
            toast.success(f.retryQueued)
            await refetchForwarding()
          } catch (error) {
            toast.error(error instanceof Error ? error.message : f.retryFailed)
          }
        }}
      />
      <RemoteWalletPaymentDialog
        walletId={walletId}
        transaction={selectedTransaction}
        onOpenChange={open => !open && setSelectedTransaction(null)}
      />
    </section>
  )
}

function RemoteWalletPaymentDialog({
  walletId,
  transaction,
  onOpenChange
}: {
  walletId: string
  transaction: NwcTransaction | null
  onOpenChange: (open: boolean) => void
}) {
  const payment = useRemoteWalletPayment(
    walletId,
    transaction?.paymentHash ?? null
  )
  return (
    <Dialog open={transaction != null} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        {transaction && (
          <WalletTransactionDetail
            tx={transaction}
            zap={payment.data?.zap ?? null}
            zapLoading={payment.loading && Boolean(transaction.paymentHash)}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function Overview({ action }: { action: RemoteWalletReceiveActionData }) {
  const f = useT().remoteWallets.forwarding
  if (!action.revision) {
    return (
      <div className="flex flex-col items-center px-2 py-8 text-center">
        <span className="grid size-12 place-items-center rounded-full bg-white/8 text-muted-foreground">
          <GitBranch className="size-5" aria-hidden />
        </span>
        <p className="mt-4 text-[15px] font-semibold">{f.noPlan}</p>
        <p className="mt-1 max-w-sm text-sm text-muted-foreground">
          {f.noPlanBody}
        </p>
      </div>
    )
  }
  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Metric
          label={f.pendingBalance}
          value={formatMsats(String(action.pendingAmountMsats))}
          accent
        />
        <Metric label={f.openReceipts} value={String(action.pendingReceipts)} />
        <Metric
          label={f.entryFee}
          value={`${(action.revision.feeBps / 100).toFixed(2)}% + ${action.revision.baseFeeSats} sat`}
        />
        <Metric
          label={f.routingReserve}
          value={`${(action.routingReserveBps / 100).toFixed(2)}% + ${action.routingReserveBaseSats} sat`}
        />
      </div>
      <div>
        <div className="lw-label mb-3">{f.destinations}</div>
        <div className="lw-inset divide-y divide-white/6 rounded-2xl">
          {action.revision.destinations.map(destination => (
            <div
              key={destination.address}
              className="flex items-center justify-between gap-4 px-4 py-3"
            >
              <span className="min-w-0 truncate font-mono text-sm">
                {destination.address}
              </span>
              <Badge variant="secondary" className="tabular-nums">
                {(destination.allocationBps / 100).toFixed(2)}%
              </Badge>
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}

/** A figure on a glass tile. `accent` lights the one that matters in the tone. */
function Metric({
  label,
  value,
  accent
}: {
  label: string
  value: string
  accent?: boolean
}) {
  return (
    <div
      className={cn('min-w-0 rounded-2xl p-4', accent ? 'lw-tint' : 'lw-inset')}
    >
      <div className="lw-label text-[10px] leading-snug text-subtle">
        {label}
      </div>
      <div className="lw-balance mt-3 wrap-break-word text-lg sm:text-xl">
        {value}
      </div>
    </div>
  )
}

function ReceivedPaymentsList({
  rows,
  loading,
  error,
  walletActive,
  onOpenReceipt,
  onOpenTransaction
}: {
  rows: ReceivedPaymentRow[]
  loading: boolean
  error: Error | null
  walletActive: boolean
  onOpenReceipt: (receipt: ForwardReceiptData) => void
  onOpenTransaction: (transaction: NwcTransaction) => void
}) {
  const f = useT().remoteWallets.forwarding
  if (loading && rows.length === 0)
    return (
      <div className="flex justify-center py-14">
        <Spinner />
      </div>
    )
  if (rows.length === 0)
    return (
      <EmptyActivity
        text={
          error
            ? f.paymentsError
            : !walletActive
              ? f.paymentsInactive
              : f.paymentsEmpty
        }
      />
    )
  return (
    <div>
      {error && (
        <Alert
          variant="warning"
          role="status"
          className="mx-5 mb-1 mt-4 w-auto sm:mx-6"
        >
          <AlertTriangle className="size-4" aria-hidden />
          <AlertDescription className="text-foreground">
            {f.historyUnavailable}
          </AlertDescription>
        </Alert>
      )}
      <div className="stagger-in divide-y divide-white/6">
        {rows.map(row => {
          const receipt = row.receipt
          const transaction = row.transaction
          const amountSats = receipt
            ? receipt.grossAmountMsats / 1000
            : (transaction?.amountSats ?? 0)
          return (
            <button
              key={row.key}
              type="button"
              onClick={() => {
                if (receipt) onOpenReceipt(receipt)
                else if (transaction) onOpenTransaction(transaction)
              }}
              className="group flex w-full items-start gap-3 px-5 py-4 text-left transition-colors hover:bg-white/5 focus-visible:-outline-offset-2 active:bg-white/8 sm:items-center sm:px-6"
            >
              {receipt ? (
                <ForwardingStatusIcon status={receipt.status} />
              ) : row.awaitingForwarding ? (
                <ForwardingStatusIcon
                  status="AWAITING_FORWARDING"
                  busyLabel={f.waitingForward}
                />
              ) : (
                <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-success/14 text-success">
                  <ArrowDownLeft className="size-5" />
                </span>
              )}
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                  <span className="truncate text-[15px] font-medium">
                    {transaction?.description || f.paymentReceived}
                  </span>
                  {receipt ? (
                    <ForwardingStatusBadge status={receipt.status} />
                  ) : row.awaitingForwarding ? (
                    <ForwardingStatusBadge status="AWAITING_FORWARDING" />
                  ) : (
                    <Badge variant="outline">{f.regular}</Badge>
                  )}
                </div>
                {receipt?.comment && (
                  <p className="mt-1.5 line-clamp-2 border-l-2 border-white/14 pl-2.5 text-[13px] italic text-muted-foreground">
                    “{receipt.comment}”
                  </p>
                )}
                <div className="mt-1 text-[13px] text-muted-foreground">
                  {formatDateTime(row.timestamp)}
                  {receipt
                    ? ` · ${f.destinationCount(receipt.legs.length)}`
                    : transaction?.settledAt == null
                      ? ` · ${f.pendingTag}`
                      : ''}
                </div>
                {receipt?.lastError && (
                  <div className="mt-1 line-clamp-2 text-[13px] text-danger">
                    {receipt.lastError}
                  </div>
                )}
              </div>
              <div className="shrink-0 text-right">
                <div className="text-[15px] font-semibold tabular-nums text-success">
                  +
                  {amountSats.toLocaleString(undefined, {
                    maximumFractionDigits: 3
                  })}{' '}
                  sats
                </div>
                <div className="mt-0.5 text-xs tabular-nums text-muted-foreground">
                  {receipt
                    ? f.sentAmount(
                        formatMsats(String(receipt.forwardedAmountMsats))
                      )
                    : row.awaitingForwarding
                      ? f.notForwardedYet
                      : f.keptInWallet}
                </div>
              </div>
              <ArrowRight className="hidden size-4 shrink-0 text-subtle transition-transform group-hover:translate-x-0.5 sm:block" />
            </button>
          )
        })}
      </div>
    </div>
  )
}

function ForwardingActivity({
  activity,
  loading,
  queuedForwarding
}: {
  activity: ForwardActivityData[]
  loading: boolean
  queuedForwarding: {
    startedAt: number
    amountMsats: number
    destinations: string[]
  } | null
}) {
  const rw = useT().remoteWallets
  const f = rw.forwarding
  if (loading && activity.length === 0)
    return (
      <div className="flex justify-center py-14">
        <Spinner />
      </div>
    )
  if (activity.length === 0 && !queuedForwarding)
    return <EmptyActivity text={f.activityEmpty} />
  return (
    <div className="divide-y divide-white/6">
      {queuedForwarding && (
        <div className="flex animate-fade gap-3 px-5 py-4 sm:px-6">
          <span
            role="status"
            aria-label={f.attemptInProgress}
            className="mt-0.5 flex size-[38px] shrink-0 items-center justify-center rounded-full bg-warning/14 text-warning"
          >
            <Spinner
              size={16}
              className="motion-reduce:animate-none"
              aria-hidden="true"
            />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[15px] font-medium">
                {f.attemptProcessing}
              </span>
              <ForwardingStatusBadge status="PENDING" />
            </div>
            <div className="mt-1 truncate font-mono text-xs text-muted-foreground">
              {queuedForwarding.destinations.length === 0
                ? f.preparingPayment
                : f.preparingDestinations(queuedForwarding.destinations.length)}
            </div>
          </div>
          <div className="shrink-0 text-right text-xs text-subtle">
            {formatDateTime(new Date(queuedForwarding.startedAt).toISOString())}
            <div className="mt-1 text-[13px] font-medium tabular-nums text-foreground">
              {f.amountPending(
                formatMsats(String(queuedForwarding.amountMsats))
              )}
            </div>
          </div>
        </div>
      )}
      {activity.map(entry => {
        const inProgress =
          entry.status === 'PENDING' || entry.status === 'UNKNOWN'
        return (
          <div key={entry.id} className="flex gap-3 px-5 py-4 sm:px-6">
            <span
              role={inProgress ? 'status' : undefined}
              aria-label={inProgress ? f.attemptInProgress : undefined}
              className={cn(
                'mt-0.5 flex size-[38px] shrink-0 items-center justify-center rounded-full',
                entry.status === 'SUCCEEDED'
                  ? 'bg-success/14 text-success'
                  : entry.status === 'PENDING' || entry.status === 'UNKNOWN'
                    ? 'bg-warning/14 text-warning'
                    : 'bg-danger/14 text-danger'
              )}
            >
              {entry.status === 'SUCCEEDED' ? (
                <CheckCircle2 className="size-4" />
              ) : inProgress ? (
                <Spinner
                  size={16}
                  className="motion-reduce:animate-none"
                  aria-hidden="true"
                />
              ) : (
                <RotateCcw className="size-4" />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[15px] font-medium">
                  {rw.attempt(entry.attemptNo)}
                </span>
                <ForwardingStatusBadge status={entry.status} />
              </div>
              <div className="mt-1 truncate font-mono text-xs text-muted-foreground">
                {entry.destination}
              </div>
              {entry.errorMessage && (
                <div className="mt-2 wrap-break-word text-[13px] text-danger">
                  {entry.errorMessage}
                </div>
              )}
            </div>
            <div className="shrink-0 text-right text-xs text-subtle">
              {formatDateTime(entry.createdAt)}
              <div className="mt-1 text-[13px] font-medium tabular-nums text-foreground">
                {formatMsats(String(entry.amountMsats))}
              </div>
            </div>
          </div>
        )
      })}
    </div>
  )
}

function ForwardingConfigDialog({
  open,
  onOpenChange,
  action,
  onSave,
  loading
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  action: RemoteWalletReceiveActionData
  onSave: (input: {
    feeBps: number
    baseFeeSats: number
    enabled?: boolean
    destinations: ReceiveActionDestination[]
  }) => Promise<void>
  loading: boolean
}) {
  const t = useT()
  const f = t.remoteWallets.forwarding
  const revision = action.revision
  const [feePercent, setFeePercent] = useState(() =>
    ((revision?.feeBps ?? 50) / 100).toFixed(2)
  )
  const [baseFee, setBaseFee] = useState(() =>
    String(revision?.baseFeeSats ?? 1)
  )
  const baseFeeSats = parseSats(baseFee)
  const [destinations, setDestinations] = useState<
    Array<{ id: number; address: string; percent: string }>
  >(
    () =>
      revision?.destinations.map((destination, index) => ({
        id: index,
        address: destination.address,
        percent: String(destination.allocationBps / 100)
      })) ?? [{ id: 0, address: '', percent: '100' }]
  )
  const total = destinations.reduce(
    (sum, destination) => sum + (Number(destination.percent) || 0),
    0
  )
  const addresses = destinations.map(destination =>
    destination.address.trim().toLowerCase()
  )
  const duplicated = addresses.some(
    (address, index) => address && addresses.indexOf(address) !== index
  )
  const valid =
    Math.abs(total - 100) < 0.001 &&
    !duplicated &&
    destinations.every(
      destination =>
        destination.address.trim() && Number(destination.percent) > 0
    )
  async function submit() {
    if (!valid || baseFeeSats === null) return
    try {
      await onSave({
        feeBps: Math.round(Number(feePercent) * 100),
        baseFeeSats,
        enabled: true,
        destinations: destinations.map(destination => ({
          address: destination.address.trim(),
          allocationBps: Math.round(Number(destination.percent) * 100)
        }))
      })
      toast.success(f.planSaved)
      onOpenChange(false)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : f.saveFailed)
    }
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{f.configTitle}</DialogTitle>
          <DialogDescription>{f.configBody}</DialogDescription>
        </DialogHeader>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label htmlFor="forward-fee">{f.percentageFee}</Label>
            <div className="relative">
              <Input
                id="forward-fee"
                type="number"
                min="0"
                max="10"
                step="0.01"
                value={feePercent}
                onChange={event => setFeePercent(event.target.value)}
                className="pr-10 tabular-nums"
              />
              <span className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 text-sm text-subtle">
                %
              </span>
            </div>
          </div>
          <div className="space-y-2">
            <Label htmlFor="forward-base-fee">{f.baseFee}</Label>
            <div className="relative">
              <Input
                id="forward-base-fee"
                inputMode="numeric"
                aria-invalid={baseFeeSats === null}
                aria-describedby="forward-base-fee-hint"
                value={baseFee}
                onChange={event => setBaseFee(event.target.value)}
                className="pr-14 tabular-nums"
              />
              <span className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 text-sm text-subtle">
                sats
              </span>
            </div>
            <AmountHint
              id="forward-base-fee-hint"
              text={baseFee}
              required
              understood={
                baseFeeSats === null
                  ? null
                  : t.common.sats(baseFeeSats.toLocaleString())
              }
              error={t.common.satsUnclear}
            />
          </div>
        </div>
        <div className="space-y-3 border-t lw-hairline pt-5">
          <div className="flex items-center justify-between">
            <Label>{f.destinations}</Label>
            {/* The total must reach 100%: the badge says so with an icon, not
                with its colour alone. */}
            <Badge
              variant={valid ? 'secondary' : 'destructive'}
              className="tabular-nums"
            >
              {!valid && <AlertTriangle className="size-3" aria-hidden />}
              {total.toFixed(2)}%
            </Badge>
          </div>
          {destinations.map((destination, index) => (
            <div
              key={destination.id}
              className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 sm:grid-cols-[minmax(0,1fr)_6.5rem_auto]"
            >
              {/* A phone gives the address its own line; the share and the
                  remove button follow underneath. */}
              <div className="col-span-2 min-w-0 sm:col-span-1">
                <LightningAddressInput
                  aria-label={f.destinationN(index + 1)}
                  placeholder="name@example.com"
                  value={destination.address}
                  onChange={next =>
                    setDestinations(rows =>
                      rows.map((row, rowIndex) =>
                        rowIndex === index ? { ...row, address: next } : row
                      )
                    )
                  }
                />
              </div>
              <div className="relative">
                <Input
                  aria-label={f.allocationN(index + 1)}
                  type="number"
                  min="0.01"
                  max="100"
                  step="0.01"
                  value={destination.percent}
                  onChange={event =>
                    setDestinations(rows =>
                      rows.map((row, rowIndex) =>
                        rowIndex === index
                          ? { ...row, percent: event.target.value }
                          : row
                      )
                    )
                  }
                  className="pr-9 tabular-nums"
                />
                <span className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 text-sm text-subtle">
                  %
                </span>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="mt-0.5 text-muted-foreground hover:text-foreground"
                disabled={destinations.length === 1}
                onClick={() =>
                  setDestinations(rows =>
                    rows.filter((_, rowIndex) => rowIndex !== index)
                  )
                }
              >
                <Trash2 />
                <span className="sr-only">{f.removeDestination}</span>
              </Button>
            </div>
          ))}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={TOUCH_44}
            onClick={() =>
              setDestinations(rows => [
                ...rows,
                {
                  id: rows.reduce((max, row) => Math.max(max, row.id), -1) + 1,
                  address: '',
                  percent: '0'
                }
              ])
            }
          >
            <Plus data-icon="inline-start" />
            {f.addDestination}
          </Button>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t.common.cancel}
          </Button>
          <Button
            onClick={() => void submit()}
            disabled={!valid || baseFeeSats === null || loading}
          >
            {loading && <Spinner data-icon="inline-start" size={16} />}
            {action.enabled ? f.saveChanges : f.saveAndEnable}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function ForwardReceiptDialog({
  receipt,
  open,
  onOpenChange,
  onRetry,
  retrying,
  readOnly = false
}: {
  receipt: ForwardReceiptData | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onRetry: (receipt: ForwardReceiptData) => Promise<void>
  retrying: boolean
  readOnly?: boolean
}) {
  const f = useT().remoteWallets.forwarding
  const payment = useRemoteWalletPayment(
    receipt?.walletId ?? null,
    receipt?.sourcePaymentHash ?? null
  )
  if (!receipt) return null
  const retryable =
    !readOnly &&
    receipt.legs.some(leg =>
      ['READY', 'REJECTED', 'EXPIRED'].includes(leg.status)
    )
  const zap = payment.data?.zap ?? null
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="gap-0 p-0 sm:max-w-4xl">
        {/* `pr-14` keeps the title clear of the dialog's close button. */}
        <DialogHeader className="pb-3 pl-6 pr-14! pt-6">
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle>{f.receiptTitle}</DialogTitle>
            <ForwardingStatusBadge status={receipt.status} />
          </div>
          <DialogDescription>
            {formatDateTime(receipt.sourceSettledAt)} ·{' '}
            {f.revision(receipt.configRevision)}
          </DialogDescription>
        </DialogHeader>
        <Tabs defaultValue="overview" className="min-h-0">
          <div className="overflow-x-auto [mask-image:linear-gradient(to_right,black_calc(100%_-_1.5rem),transparent)] [scrollbar-width:none]">
            <TabsList className="flex w-full min-w-max justify-start px-2.5">
              <TabsTrigger value="overview" className="shrink-0">
                <WalletCards className="hidden size-4 sm:block" />
                {f.tabOverview}
              </TabsTrigger>
              <TabsTrigger value="destinations" className="shrink-0">
                <GitBranch className="hidden size-4 sm:block" />
                {f.destinations}
              </TabsTrigger>
              <TabsTrigger value="zap-request" className="shrink-0">
                <FileJson className="hidden size-4 sm:block" />
                {f.zapRequest}
              </TabsTrigger>
              <TabsTrigger value="zap-receipt" className="shrink-0">
                <Radio className="hidden size-4 sm:block" />
                {f.zapReceipt}
              </TabsTrigger>
            </TabsList>
          </div>
          <TabsContent value="overview" className="m-0 space-y-4 p-6">
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
              <Metric
                label={f.received}
                value={formatMsats(String(receipt.grossAmountMsats))}
              />
              <Metric
                label={f.feeRetained}
                value={formatMsats(String(receipt.retainedFeeMsats))}
              />
              <Metric
                label={f.forwarded}
                value={formatMsats(String(receipt.forwardedAmountMsats))}
                accent
              />
              <Metric
                label={f.routingReserve}
                value={formatMsats(String(receipt.routingReserveMsats))}
              />
              <Metric
                label={f.actualRoutingFee}
                value={formatMsats(String(receipt.routingFeeMsats))}
              />
              <Metric
                label={f.unusedReserve}
                value={formatMsats(String(receipt.unusedRoutingReserveMsats))}
              />
              <Metric
                label={f.destinationShortfall}
                value={formatMsats(String(receipt.shortfallMsats))}
              />
            </div>
            {receipt.lastError && (
              <Alert variant="destructive" role="status">
                <AlertTriangle className="size-4" aria-hidden />
                <AlertDescription className="wrap-break-word text-foreground">
                  {receipt.lastError}
                </AlertDescription>
              </Alert>
            )}
            {receipt.comment && (
              <div className="lw-inset rounded-2xl p-4">
                <p className="lw-label text-[10px] text-subtle">
                  {f.payerComment}
                </p>
                <p className="mt-2.5 whitespace-pre-wrap wrap-break-word text-sm italic">
                  “{receipt.comment}”
                </p>
              </div>
            )}
            <div className="lw-inset grid gap-4 rounded-2xl p-4 sm:grid-cols-2">
              <AuditValue
                label={f.sourcePaymentHash}
                value={receipt.sourcePaymentHash}
              />
              <AuditValue label={f.listenerEvent} value={receipt.eventKey} />
              <AuditValue
                label={f.recoveredEvent}
                value={receipt.recovered ? f.yes : f.no}
              />
              <AuditValue
                label={f.appliedRevision(receipt.configRevision)}
                value={
                  receipt.revision
                    ? `${(receipt.revision.feeBps / 100).toFixed(2)}% + ${receipt.revision.baseFeeSats} sat`
                    : f.snapshotUnavailable
                }
              />
              <AuditValue
                label={f.sourceInvoice}
                value={receipt.sourceInvoice ?? f.notReported}
              />
            </div>
          </TabsContent>
          <TabsContent value="destinations" className="m-0 space-y-3 p-6">
            <ForwardReceiptLegs receipt={receipt} />
          </TabsContent>
          <TabsContent value="zap-request" className="m-0 p-6">
            <ZapAuditDocument
              loading={payment.loading}
              label={f.kind9734}
              value={zap?.requestJson ?? null}
              empty={f.noZapRequest}
            />
          </TabsContent>
          <TabsContent value="zap-receipt" className="m-0 p-6">
            <ZapReceiptDocument loading={payment.loading} zap={zap} />
          </TabsContent>
        </Tabs>
        {retryable && (
          <DialogFooter className="border-t lw-hairline px-6 py-4">
            <Button onClick={() => void onRetry(receipt)} disabled={retrying}>
              {retrying ? (
                <Spinner data-icon="inline-start" size={16} />
              ) : (
                <RotateCcw data-icon="inline-start" />
              )}
              {f.retryFailedLegs}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  )
}

function ForwardReceiptLegs({ receipt }: { receipt: ForwardReceiptData }) {
  const t = useT()
  const rw = t.remoteWallets
  const f = rw.forwarding
  const statuses: Record<string, string | undefined> =
    t.shared.forwarding.statuses
  return receipt.legs.map(leg => (
    <div key={leg.id} className="lw-inset rounded-2xl p-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate font-mono text-sm">{leg.destination}</div>
          <div className="mt-1.5 text-[13px] leading-relaxed tabular-nums text-muted-foreground">
            {f.legSummary({
              pct: (leg.allocationBps / 100).toFixed(2),
              requested: formatMsats(String(leg.requestedAmountMsats)),
              forwarded: formatMsats(String(leg.forwardedAmountMsats ?? 0)),
              reserved: formatMsats(String(leg.routingReserveMsats)),
              fee: formatMsats(String(leg.routingFeeMsats ?? 0)),
              unused: formatMsats(String(leg.unusedRoutingReserveMsats)),
              shortfall: formatMsats(String(leg.destinationShortfallMsats))
            })}
          </div>
        </div>
        <ForwardingStatusBadge status={leg.status} />
      </div>
      {(leg.attempts ?? []).length > 0 && (
        <div className="mt-4 space-y-2 border-t lw-hairline pt-4">
          {leg.attempts?.map(attempt => (
            <details
              key={attempt.id}
              className="rounded-xl bg-black/30 px-4 py-3 text-[13px] text-muted-foreground"
            >
              <summary className="cursor-pointer rounded-md font-medium tabular-nums text-foreground">
                {leg.batchAnchorId
                  ? f.batchAttempt(attempt.attemptNo)
                  : rw.attempt(attempt.attemptNo)}{' '}
                ·{' '}
                {statuses[attempt.status.toUpperCase()] ??
                  humanizeStatus(attempt.status)}{' '}
                · {formatMsats(String(attempt.amountMsats))}
              </summary>
              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                <AuditValue label={f.requestId} value={attempt.requestId} />
                <AuditValue label={f.paymentHash} value={attempt.paymentHash} />
                <AuditValue label="BOLT11" value={attempt.bolt11} />
                <AuditValue
                  label={f.preimage}
                  value={attempt.preimage ?? f.notAvailable}
                />
                <AuditValue
                  label={f.routingReserve}
                  value={formatMsats(String(attempt.routingReserveMsats))}
                />
                <AuditValue
                  label={f.routingFee}
                  value={formatMsats(String(attempt.routingFeeMsats ?? 0))}
                />
                {leg.routingFeeOverageMsats > 0 && (
                  <AuditValue
                    label={f.feeOverReserve}
                    value={formatMsats(String(leg.routingFeeOverageMsats))}
                    destructive
                  />
                )}
                <AuditValue
                  label={f.expires}
                  value={formatDateTime(attempt.expiresAt)}
                />
                {(attempt.errorCode || attempt.errorMessage) && (
                  <div className="sm:col-span-2">
                    <AuditValue
                      label={attempt.errorCode ?? f.error}
                      value={attempt.errorMessage ?? f.rejected}
                      destructive
                    />
                  </div>
                )}
              </div>
            </details>
          ))}
        </div>
      )}
    </div>
  ))
}

function ZapAuditDocument({
  loading,
  label,
  value,
  empty
}: {
  loading: boolean
  label: string
  value: string | null
  empty: string
}) {
  const f = useT().remoteWallets.forwarding
  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 py-14 text-sm text-muted-foreground">
        <Spinner size={16} />
        {f.loadingZapAudit}
      </div>
    )
  }
  if (!value) return <EmptyActivity text={empty} />
  return <ZapEventJson label={label} value={value} />
}

function ZapReceiptDocument({
  loading,
  zap
}: {
  loading: boolean
  zap: RemoteWalletZapData | null
}) {
  const f = useT().remoteWallets.forwarding
  if (loading) {
    return (
      <div className="flex items-center justify-center gap-2 py-14 text-sm text-muted-foreground">
        <Spinner size={16} />
        {f.loadingZapReceipt}
      </div>
    )
  }
  if (!zap) {
    return <EmptyActivity text={f.noZap} />
  }
  if (!zap.receiptJson) {
    return (
      <Alert variant="warning" role="status">
        <Clock3 className="size-4" aria-hidden />
        <AlertTitle>{f.zapPending}</AlertTitle>
        <AlertDescription className="space-y-1">
          <p>{zap.error ?? f.awaitingSettlement}</p>
          {zap.nextRetryAt && (
            <p className="text-[13px]">
              {f.nextRetry(formatDateTime(zap.nextRetryAt))}
            </p>
          )}
        </AlertDescription>
      </Alert>
    )
  }
  return (
    <div className="space-y-4">
      <div className="lw-inset grid gap-4 rounded-2xl p-4 sm:grid-cols-2">
        <AuditValue
          label={f.receiptEventId}
          value={zap.receiptEventId ?? f.notPublished}
        />
        <AuditValue
          label={f.published}
          value={
            zap.receiptPublishedAt
              ? formatDateTime(zap.receiptPublishedAt)
              : f.notPublished
          }
        />
      </div>
      <ZapEventJson label={f.kind9735} value={zap.receiptJson} />
    </div>
  )
}

/** A labelled identifier. `destructive` is always a named error or overage. */
function AuditValue({
  label,
  value,
  destructive
}: {
  label: string
  value: string
  destructive?: boolean
}) {
  return (
    <div className="min-w-0">
      <div className="lw-label text-[10px] leading-snug text-subtle">
        {label}
      </div>
      <div
        className={cn(
          'mt-1.5 break-all font-mono text-xs leading-relaxed text-foreground',
          destructive && 'text-danger'
        )}
      >
        {value}
      </div>
    </div>
  )
}

function StateBadge({ action }: { action: RemoteWalletReceiveActionData }) {
  const rw = useT().remoteWallets
  if (!action.configured)
    return <Badge variant="outline">{rw.forwarding.notConfigured}</Badge>
  return action.enabled ? (
    <Badge variant="success">
      <span className="size-1.5 rounded-full bg-current" aria-hidden />
      {rw.live}
    </Badge>
  ) : (
    <Badge variant="secondary">{rw.paused}</Badge>
  )
}
function EmptyActivity({ text }: { text: string }) {
  return (
    <div className="flex flex-col items-center gap-4 px-6 py-12 text-center text-sm text-muted-foreground">
      <span className="grid size-12 place-items-center rounded-full bg-white/8">
        <Activity className="size-5" aria-hidden />
      </span>
      <p className="max-w-sm">{text}</p>
    </div>
  )
}
