'use client'

import { use, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import {
  Ban,
  Check,
  Copy,
  CreditCard,
  Eye,
  KeyRound,
  QrCode,
  Receipt,
  Settings,
  Ticket,
  Trash2,
  TriangleAlert,
  X as XIcon
} from 'lucide-react'
import { AdminTopbar } from '@/components/admin/admin-topbar'
import { DesignImage } from '@/components/admin/design-image'
import { EndpointError } from '@/components/admin/endpoint-error'
import { BoltcardQrDialog } from '@/components/admin/boltcard-qr-dialog'
import { CardActivationDialog } from '@/components/admin/card-activation-dialog'
import { CardWipeDialog } from '@/components/admin/card-wipe-dialog'
import { PermissionGuard } from '@/components/admin/permission-guard'
import { Badge } from '@/components/ui/badge'
import { Button, buttonVariants } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog'
import { Permission } from '@/lib/auth/permissions'
import {
  useCard,
  useCardMutations,
  useCardTransactions,
  type CardTransaction
} from '@/lib/client/hooks/use-cards'
import { isNotFound } from '@/lib/client/api-client'
import { invalidateApiPath } from '@/lib/client/hooks/use-api'
import { truncateNpub, formatRelativeTime } from '@/lib/client/format'
import { cn } from '@/lib/utils'
import { trackEvent } from '@/lib/analytics/gtag'
import { AnalyticsEvent } from '@/lib/analytics/events'
import { MasterCardToggle } from '@/components/admin/master-card-toggle'
import { copyText } from '@/components/ui/copy-text'
import { useTimeout } from '@/lib/client/hooks/use-timeout'

export default function CardDetailPage({
  params
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = use(params)
  const router = useRouter()
  const { data: card, error, refetch } = useCard(id)
  const { deleteCard, setCardKind, loading: deleteLoading } = useCardMutations()
  const [qrOpen, setQrOpen] = useState(false)
  const [activationOpen, setActivationOpen] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)

  async function handleDelete() {
    try {
      await deleteCard(id)
      trackEvent(AnalyticsEvent.CARD_DELETED)
      toast.success('Card deleted')
      // Drop the cached list/counts so /admin/cards mounts on fresh data
      // instead of painting the just-deleted card for a frame. The SSE
      // `cards:updated` event refetches any *already-open* list tab; this
      // covers the navigate-back-after-delete path the redirect takes.
      invalidateApiPath('/api/cards')
      invalidateApiPath('/api/cards/counts')
      router.push('/admin/cards')
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : 'Failed to delete card'
      )
    }
  }

  const isPaired = !!card?.lightningAddress
  const isUsed = card?.ntag424 ? card.ntag424.ctr > 0 : false

  return (
    <div className="flex flex-col">
      <AdminTopbar
        title={card?.design?.description || 'Single card'}
        type="subpage"
        onBack={() => router.push('/admin/cards')}
      />

      <BoltcardQrDialog cardId={id} open={qrOpen} onOpenChange={setQrOpen} />

      <CardActivationDialog
        cardId={id}
        open={activationOpen}
        onOpenChange={setActivationOpen}
      />

      {/* Delete flow. When the card has an NTAG424, surface the BoltCard reset
          QR first so the operator can wipe (and thereby unpair) the physical
          card before the record is gone. Keys are fetched from /wipe on demand,
          not carried in the card data. */}
      {card?.ntag424 ? (
        <CardWipeDialog
          cardId={id}
          uid={card.ntag424.cid}
          open={deleteOpen}
          onOpenChange={setDeleteOpen}
          onConfirmDelete={handleDelete}
          deleting={deleteLoading}
        />
      ) : (
        <AlertDialog open={deleteOpen} onOpenChange={setDeleteOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Delete this card?</AlertDialogTitle>
              <AlertDialogDescription>
                This action cannot be undone. The card will be permanently
                removed.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancel</AlertDialogCancel>
              <AlertDialogAction
                onClick={handleDelete}
                className={buttonVariants({ variant: 'destructive' })}
              >
                Delete
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}

      <div className="flex flex-col gap-6 px-4 py-6 sm:px-6">
        {!card && !error ? (
          <div className="flex flex-col gap-4">
            <Skeleton className="h-64 w-full rounded-3xl" />
            <Skeleton className="h-40 w-full rounded-3xl" />
          </div>
        ) : !card && !isNotFound(error) ? (
          <EndpointError
            error={error}
            label="Could not load the card"
            onRetry={() => void refetch()}
          />
        ) : !card ? (
          <div className="flex animate-fade flex-col items-center gap-3 rounded-3xl border border-dashed border-input px-6 py-14 text-center">
            <span className="flex size-12 items-center justify-center rounded-full bg-white/8 text-muted-foreground">
              <CreditCard className="size-5" aria-hidden />
            </span>
            <p className="text-sm text-muted-foreground">Card not found</p>
          </div>
        ) : (
          <>
            {/* Card information — hero (always visible above the tabs). The
                artwork is the physical card, flat: its own ratio and corner, a
                rim, no glow. Rendered only when the card has a design so
                unassigned cards don't show an empty stage. */}
            <section className="lw-card flex animate-fade flex-col gap-6 rounded-3xl p-5 sm:p-7 lg:flex-row lg:items-center lg:gap-10">
              {card.design && (
                <DesignImage
                  src={card.design.image}
                  alt={card.design.description || 'Card design'}
                  className="mx-auto w-full max-w-[340px] shrink-0 lg:mx-0"
                />
              )}
              <div className="flex min-w-0 flex-1 flex-col gap-5">
                <div className="flex flex-col gap-3">
                  <span className="lw-label lw-label-slashes">
                    Card information
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    <Badge
                      variant={
                        card?.blocked
                          ? 'destructive'
                          : isPaired
                            ? 'tone'
                            : 'secondary'
                      }
                    >
                      {card?.blocked && <Ban className="size-3" aria-hidden />}
                      {card?.blocked
                        ? 'Blocked'
                        : isPaired
                          ? 'Paired'
                          : 'Unpaired'}
                    </Badge>
                    {isUsed && <Badge variant="outline">Used</Badge>}
                    {card.kind === 'MASTER' && (
                      <Badge variant="outline">
                        <KeyRound className="size-3" aria-hidden />
                        Master
                      </Badge>
                    )}
                  </div>
                </div>
                <div className="grid grid-cols-1 gap-x-8 gap-y-4 sm:grid-cols-2">
                  <InfoField label="Card ID" value={card.id} mono />
                  <InfoField
                    label="Design"
                    value={
                      card.design ? (
                        <Link
                          href={`/admin/card-designs/${card.design.id}`}
                          className="text-tone-light underline-offset-4 hover:underline"
                        >
                          {card.design.description || 'Untitled'}
                        </Link>
                      ) : (
                        'None'
                      )
                    }
                  />
                  <InfoField
                    label="User"
                    value={
                      card.lightningAddress
                        ? card.lightningAddress.username ||
                          truncateNpub(card.lightningAddress.pubkey)
                        : 'Not paired'
                    }
                  />
                  <InfoField
                    label="Created"
                    value={new Date(card.createdAt).toLocaleString()}
                  />
                  <InfoField
                    label="Updated"
                    value={new Date(card.updatedAt).toLocaleString()}
                  />
                </div>
              </div>
            </section>

            <Tabs defaultValue="settings">
              <TabsList>
                <TabsTrigger value="settings">
                  <Settings className="mr-1.5 size-4" /> Settings
                </TabsTrigger>
                <TabsTrigger value="transactions">
                  <Receipt className="mr-1.5 size-4" /> Transactions
                </TabsTrigger>
              </TabsList>

              {/* ── Settings ─────────────────────────────────────────────── */}
              <TabsContent value="settings" className="space-y-4">
                {/* Activation. Mints a one-time activation link/QR the
                    cardholder scans to claim the card. Operator-only;
                    unavailable once the card is blocked (the mint route 409s). */}
                <PermissionGuard permission={Permission.CARDS_WRITE}>
                  <SettingPanel
                    title="Activation"
                    action={
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={card.blocked}
                        onClick={() => setActivationOpen(true)}
                      >
                        <Ticket />
                        Activation URL
                      </Button>
                    }
                  >
                    {card.blocked
                      ? 'This card is blocked and can no longer be activated.'
                      : 'Generate a one-time link or QR. The cardholder scans it with their wallet to claim this card and link it to their account.'}
                  </SettingPanel>
                </PermissionGuard>

                {/* Master card. The holder's account-recovery card — exactly
                    one per user, so promoting this card demotes whichever
                    sibling held the designation (confirmed in the toggle). */}
                <PermissionGuard permission={Permission.CARDS_WRITE}>
                  <SettingPanel
                    title="Master card"
                    action={
                      <MasterCardToggle
                        card={card}
                        onSetKind={kind => setCardKind(card.id, kind)}
                      />
                    }
                  >
                    {card.blocked
                      ? 'This card is blocked and cannot be the master card.'
                      : !isPaired
                        ? 'Pair this card to a user before making it their master card.'
                        : 'The master card is the one that can recover this user’s whole account. Each user has at most one — turning this on takes the designation away from any other card they hold.'}
                  </SettingPanel>
                </PermissionGuard>

                {/* Card chip (NTAG424). Keys are never shown here — they only
                    ever leave the server when the card is (re)programmed or
                    reset, via the BoltCard QR (`/write`) or Delete → Reset
                    (`/wipe`), both of which unpair the card. */}
                {card.ntag424 && (
                  <SettingPanel
                    title="Card chip (NTAG424)"
                    footer={
                      <div className="grid grid-cols-1 gap-x-8 gap-y-4 sm:grid-cols-3">
                        <InfoField label="UID" value={card.ntag424.cid} mono />
                        <InfoField
                          label="Counter"
                          value={String(card.ntag424.ctr)}
                          mono
                        />
                        {card.ntag424.otc && (
                          <InfoField
                            label="OTC"
                            value={card.ntag424.otc}
                            mono
                          />
                        )}
                      </div>
                    }
                    action={
                      <PermissionGuard permission={Permission.CARDS_WRITE}>
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => setQrOpen(true)}
                        >
                          <QrCode />
                          BoltCard QR
                        </Button>
                      </PermissionGuard>
                    }
                  >
                    Keys are never displayed. Programming the card (BoltCard QR)
                    or resetting it (Delete → Reset) exports the keys and
                    unpairs the card from its user.
                  </SettingPanel>
                )}

                {/* Danger zone — destructive, irreversible actions, isolated
                    behind a danger-tinted panel and a confirm dialog. */}
                <PermissionGuard permission={Permission.CARDS_WRITE}>
                  <section className="flex flex-col gap-4 lw-tint lw-tint-danger rounded-3xl p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
                    <div className="flex flex-col gap-1.5">
                      <h3 className="flex items-center gap-2 text-base font-semibold text-danger">
                        <TriangleAlert className="size-4" aria-hidden />
                        Danger zone
                      </h3>
                      <p className="max-w-xl text-sm text-muted-foreground">
                        Permanently delete this card. This action cannot be
                        undone.
                        {card.ntag424 &&
                          ' Reset the physical card first to export its keys and unpair it from its user.'}
                      </p>
                    </div>
                    <Button
                      variant="destructive"
                      size="sm"
                      disabled={deleteLoading}
                      onClick={() => setDeleteOpen(true)}
                      className="shrink-0"
                    >
                      <Trash2 />
                      Delete card
                    </Button>
                  </section>
                </PermissionGuard>
              </TabsContent>

              {/* ── Transactions ─────────────────────────────────────────── */}
              <TabsContent value="transactions">
                <CardTransactions id={id} />
              </TabsContent>
            </Tabs>
          </>
        )}
      </div>
    </div>
  )
}

/**
 * One setting: a title and its explanation on the left, the control on the
 * right, and optionally its facts under a hairline.
 */
function SettingPanel({
  title,
  action,
  footer,
  children
}: {
  title: string
  action?: React.ReactNode
  footer?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <section className="lw-card rounded-3xl p-5 sm:p-6">
      <div className="flex items-center justify-between gap-4">
        <h3 className="text-base font-semibold tracking-tight">{title}</h3>
        {action}
      </div>
      <p className="mt-2 max-w-2xl text-sm text-muted-foreground">{children}</p>
      {footer && <div className="mt-5 border-t pt-5 lw-hairline">{footer}</div>}
    </section>
  )
}

/**
 * The card's spend history (LNURL-withdraw payments), newest first. Only
 * payments made after this feature shipped are recorded, so older cards start
 * with an empty list.
 */
function CardTransactions({ id }: { id: string }) {
  const { data, loading, error, refetch } = useCardTransactions(id)
  const items = data?.items ?? []
  const [detail, setDetail] = useState<CardTransaction | null>(null)

  if (loading) {
    return (
      <div className="lw-card space-y-2 rounded-3xl p-4">
        {Array.from({ length: 3 }).map((_, i) => (
          <Skeleton key={i} className="h-11 w-full rounded-md" />
        ))}
      </div>
    )
  }

  if (error && !data) {
    return (
      <EndpointError
        error={error}
        label="Could not load the transactions"
        onRetry={() => void refetch()}
      />
    )
  }

  if (items.length === 0) {
    return (
      <div className="flex animate-fade flex-col items-center gap-3 rounded-3xl border border-dashed border-input px-6 py-14 text-center">
        <span className="flex size-12 items-center justify-center rounded-full bg-white/8 text-muted-foreground">
          <Receipt className="size-5" aria-hidden />
        </span>
        <div>
          <p className="text-sm font-medium">No transactions yet.</p>
          <p className="mt-1 text-sm text-muted-foreground">
            Payments made by tapping this card will appear here.
          </p>
        </div>
      </div>
    )
  }

  return (
    <>
      <div className="lw-card overflow-hidden rounded-3xl">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>When</TableHead>
              <TableHead>Amount</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="w-[1%]" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {items.map(tx => (
              <TableRow key={tx.id}>
                <TableCell
                  className="text-sm text-muted-foreground"
                  title={new Date(tx.createdAt).toLocaleString()}
                >
                  {formatRelativeTime(tx.createdAt)}
                </TableCell>
                <TableCell className="text-sm font-semibold tabular-nums">
                  <Sats amount={tx.amountSats} />
                </TableCell>
                <TableCell>
                  <TransactionBadge
                    transaction={tx}
                    title={tx.error ?? undefined}
                  />
                </TableCell>
                <TableCell className="text-right">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setDetail(tx)}
                  >
                    <Eye />
                    Details
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <Dialog open={!!detail} onOpenChange={open => !open && setDetail(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Transaction details</DialogTitle>
            <DialogDescription>
              The invoice this card paid when tapped.
            </DialogDescription>
          </DialogHeader>
          {detail && (
            <div className="space-y-5">
              <div className="flex items-center justify-between gap-3">
                <span className="lw-balance text-4xl">
                  <Sats amount={detail.amountSats} />
                </span>
                <TransactionBadge transaction={detail} />
              </div>

              <dl className="space-y-4 border-t pt-5 lw-hairline">
                <DetailRow
                  label="When"
                  value={new Date(detail.createdAt).toLocaleString()}
                />
                {detail.walletType && (
                  <DetailRow label="Wallet" value={detail.walletType} />
                )}
                {detail.description && (
                  <DetailRow label="Description" value={detail.description} />
                )}
                {detail.paymentHash && (
                  <DetailRow
                    label="Payment hash"
                    value={detail.paymentHash}
                    mono
                    copyable
                  />
                )}
                {detail.bolt11 && (
                  <DetailRow
                    label="Invoice (bolt11)"
                    value={detail.bolt11}
                    mono
                    copyable
                    multiline
                  />
                )}
                {detail.error && (
                  <DetailRow label="Error" value={detail.error} destructive />
                )}
              </dl>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}

function transactionStatusLabel(transaction: CardTransaction): string {
  switch (transaction.paymentStatus) {
    case 'PENDING':
      return 'Pending'
    case 'UNKNOWN':
      return 'Resolving'
    case 'REJECTED':
      return 'Rejected'
    case 'SUCCEEDED':
      return 'Paid'
    default:
      return transaction.status === 'failed' ? 'Failed' : 'Paid'
  }
}

function transactionBadgeVariant(
  transaction: CardTransaction
): 'success' | 'destructive' | 'outline' | 'secondary' {
  if (transaction.paymentStatus === 'PENDING') return 'secondary'
  if (transaction.paymentStatus === 'UNKNOWN') return 'outline'
  if (
    transaction.paymentStatus === 'REJECTED' ||
    (!transaction.paymentStatus && transaction.status === 'failed')
  ) {
    return 'destructive'
  }
  return 'success'
}

/** Status pill: the colour never stands alone, so paid and failed get a sign. */
function TransactionBadge({
  transaction,
  title
}: {
  transaction: CardTransaction
  title?: string
}) {
  const variant = transactionBadgeVariant(transaction)
  return (
    <Badge variant={variant} title={title}>
      {variant === 'success' && <Check className="size-3" aria-hidden />}
      {variant === 'destructive' && <XIcon className="size-3" aria-hidden />}
      {transactionStatusLabel(transaction)}
    </Badge>
  )
}

/** An amount in tabular figures with its unit set quieter beside it. */
function Sats({ amount }: { amount: number | null | undefined }) {
  if (amount == null) return <>—</>
  return (
    <>
      {amount.toLocaleString()}{' '}
      <span className="text-[0.6em] font-medium tracking-normal text-muted-foreground">
        sats
      </span>
    </>
  )
}

function DetailRow({
  label,
  value,
  mono,
  copyable,
  multiline,
  destructive
}: {
  label: string
  value: string
  mono?: boolean
  copyable?: boolean
  multiline?: boolean
  destructive?: boolean
}) {
  return (
    <div className="flex flex-col gap-1">
      <dt className="text-xs text-subtle">{label}</dt>
      <dd className="flex items-start gap-2">
        <span
          className={cn(
            'min-w-0 flex-1 text-sm',
            mono && 'font-mono text-xs text-muted-foreground',
            multiline ? 'break-all' : 'truncate',
            destructive && 'text-danger'
          )}
        >
          {value}
        </span>
        {copyable && <CopyBtn value={value} />}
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
      className="-my-3 -mr-3 flex size-11 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-white/8 hover:text-foreground"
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

function InfoField({
  label,
  value,
  mono
}: {
  label: string
  value: React.ReactNode
  mono?: boolean
}) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs text-subtle">{label}</span>
      <div
        className={cn(
          'text-sm font-medium text-foreground',
          mono && 'break-all font-mono font-normal'
        )}
      >
        {value}
      </div>
    </div>
  )
}
