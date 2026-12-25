'use client'

import { useState, useMemo, useEffect, useRef } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
  Search,
  RefreshCw,
  Upload,
  Download,
  Archive,
  ArchiveRestore,
  Trash2,
  RotateCcw,
  Pencil,
  Check,
  Nfc,
  Smartphone,
  Ban,
  ChevronLeft,
  ChevronRight,
  CreditCard,
  ImageOff,
  X as XIcon
} from 'lucide-react'
import { toast } from 'sonner'
import { AdminTopbar } from '@/components/admin/admin-topbar'
import { CreateCardDialog } from '@/components/admin/create-card-dialog'
import { BulkCardGuideDialog } from '@/components/admin/bulk-card-guide-dialog'
import { DevRemoveAllCards } from '@/components/admin/dev-remove-all-cards'
import { EmptyState } from '@/components/admin/empty-state'
import { EndpointError } from '@/components/admin/endpoint-error'
import { UploadDesignDialog } from '@/components/admin/upload-design-dialog'
import { DesignImage } from '@/components/admin/design-image'
import { PermissionGuard } from '@/components/admin/permission-guard'
import { StatCard } from '@/components/admin/stat-card'
import { TableSkeleton } from '@/components/admin/skeletons/table-skeleton'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Label } from '@/components/ui/label'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Skeleton } from '@/components/ui/skeleton'
import { Spinner } from '@/components/ui/spinner'
import { Permission, Role } from '@/lib/auth/permissions'
import { useAuth } from '@/components/admin/auth-context'
import {
  useCardsPage,
  useMyCards,
  useCardCounts,
  useCardMutations,
  useMyCardMutations
} from '@/lib/client/hooks/use-cards'
import {
  CardRowActions,
  MasterCardIcon
} from '@/components/admin/master-card-toggle'
import {
  useDesigns,
  useDesignMutations,
  type DesignData
} from '@/lib/client/hooks/use-designs'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { useDebouncedValue } from '@/lib/client/hooks/use-debounced-value'
import {
  CursorPagination,
  useCursorPagination
} from '@/components/wallet/shared/cursor-pagination'
import {
  truncateNpub,
  formatRelativeTime,
  truncateHex
} from '@/lib/client/format'
import { trackEvent } from '@/lib/analytics/gtag'
import { AnalyticsEvent } from '@/lib/analytics/events'

const PAGE_SIZE = 10
const DESIGN_PAGE_SIZE = 6

export default function CardsPage() {
  const router = useRouter()
  const { role, isAuthorized } = useAuth()
  // Plain users (Role.USER) reach this page too — they see only the cards
  // paired to themselves (per-caller `/api/wallet/cards`), with no Create
  // action, no instance-wide stats, and no Designs section. The admin roles
  // (which hold CARDS_READ) keep the full instance-wide view.
  const canReadAll = isAuthorized(Permission.CARDS_READ)
  const canReadDesigns = isAuthorized(Permission.CARD_DESIGNS_READ)
  // Default to the caller's OWN cards (the ones paired to them). Admins
  // (CARDS_READ) get a toggle to switch to the full instance-wide view —
  // all cards, stats, and the Designs section. The toggle is hidden for
  // everyone else (a plain user only ever sees their own cards).
  const [showAll, setShowAll] = useState(false)
  const viewingAll = canReadAll && showAll
  const { data: settings } = useSettings()
  const [search, setSearch] = useState('')
  const [designFilter, setDesignFilter] = useState('all')
  const [page, setPage] = useState(1)
  // All-cards view: the server searches, filters and pages. Wait for a pause
  // in typing before asking it.
  const query = useDebouncedValue(search, 250)
  const pagination = useCursorPagination()
  const adminCards = useCardsPage(
    {
      limit: PAGE_SIZE,
      cursor: pagination.cursor,
      q: query,
      designId: designFilter === 'all' ? undefined : designFilter
    },
    { enabled: viewingAll }
  )
  // Own-cards view: one user's cards, held whole and filtered in the browser.
  const ownCards = useMyCards({ enabled: !viewingAll })
  const cards = ownCards.data
  const cardsLoading = viewingAll ? adminCards.loading : ownCards.loading
  const cardsError = viewingAll ? adminCards.error : ownCards.error
  const refetchCards = viewingAll ? adminCards.refetch : ownCards.refetch
  const {
    data: counts,
    loading: countsLoading,
    refetch: refetchCounts
  } = useCardCounts({ enabled: viewingAll })
  // Master-card designation. Admins go through the admin route (they may be
  // looking at someone else's card); everyone else uses the owner-scoped one,
  // which only ever accepts their own cards.
  const canWriteCards = isAuthorized(Permission.CARDS_WRITE)
  const { setCardKind: setCardKindAsAdmin } = useCardMutations()
  const { setCardKind: setOwnCardKind } = useMyCardMutations()
  const setCardKind = viewingAll ? setCardKindAsAdmin : setOwnCardKind
  const {
    data: designs,
    loading: designsLoading,
    refetch: refetchDesigns
  } = useDesigns({ enabled: canReadDesigns })
  const {
    importDesigns,
    importFromVeintiuno,
    removeFromVeintiuno,
    importing,
    importingVeintiuno,
    removingVeintiuno
  } = useDesignMutations()

  const [designTab, setDesignTab] = useState('active')
  const [designSearch, setDesignSearch] = useState('')
  const [designPage, setDesignPage] = useState(1)
  const [uploadDesignOpen, setUploadDesignOpen] = useState(false)
  const [bulkGuideOpen, setBulkGuideOpen] = useState(false)

  const filtered = useMemo(() => {
    if (!cards) return []
    let result = cards

    if (search.trim()) {
      const q = search.toLowerCase()
      result = result.filter(
        card =>
          card.id.toLowerCase().includes(q) ||
          card.lightningAddress?.pubkey?.toLowerCase().includes(q) ||
          card.lightningAddress?.username?.toLowerCase().includes(q)
      )
    }

    if (designFilter !== 'all') {
      result = result.filter(card => card.designId === designFilter)
    }

    return result
  }, [cards, search, designFilter])

  const rows = viewingAll
    ? (adminCards.data?.items ?? [])
    : filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)

  /** A cursor belongs to the search and filter it was issued for. */
  function resetPaging() {
    setPage(1)
    pagination.reset()
  }

  function handleSearchChange(value: string) {
    setSearch(value)
    resetPaging()
  }

  function handleDesignFilterChange(value: string) {
    setDesignFilter(value)
    resetPaging()
  }

  async function handleSyncDesigns() {
    try {
      await importDesigns()
      trackEvent(AnalyticsEvent.DESIGN_IMPORTED)
      toast.success('Designs synced successfully')
      refetchDesigns()
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : 'Failed to sync designs'
      )
    }
  }

  async function handleImportVeintiuno() {
    try {
      const result = await importFromVeintiuno()
      trackEvent(AnalyticsEvent.DESIGN_IMPORTED)
      toast.success(result?.message ?? 'Imported designs from veintiuno.lat')
      refetchDesigns()
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : 'Failed to import from veintiuno.lat'
      )
    }
  }

  async function handleRemoveVeintiuno() {
    try {
      const result = await removeFromVeintiuno()
      toast.success(result?.message ?? 'Removed imported designs')
      refetchDesigns()
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : 'Failed to remove imported designs'
      )
    }
  }

  // Domain setup is an admin concern (the alert links into admin settings), so
  // only surface it to callers with the full instance-wide cards view.
  const showDomainAlert =
    canReadAll &&
    settings &&
    (!settings.domain?.trim() || settings.domain_verified !== 'true')
  // The Sync button calls /api/card-designs/import, which pulls designs from
  // veintiuno.lat filtered by `community_id`. It rejects with a 400 when the
  // community isn't configured, so hide the button entirely until both
  // `is_community` and `community_id` are set.
  const hasCommunity =
    settings?.is_community === 'true' && !!settings?.community_id?.trim()
  // lawallet.io is the canonical instance that hosts the full veintiuno
  // catalog. In local development, expose the same import action so operators
  // can test the catalog flow without changing their dev domain.
  const canImportVeintiuno =
    settings?.domain === 'lawallet.io' || process.env.NODE_ENV === 'development'
  // Designs imported from veintiuno (either source) carry a `veintiuno-` id.
  // Offer a "Remove imported" action whenever any are present.
  const hasVeintiunoDesigns =
    designs?.some(d => d.id.startsWith('veintiuno-')) ?? false

  return (
    <div className="flex flex-col">
      <AdminTopbar
        title="Cards"
        alert={
          showDomainAlert
            ? {
                title: 'Configure your domain',
                message: 'Verify domain routing to use this function',
                action: 'Configure now',
                onAction: () =>
                  router.push(
                    '/admin/settings?tab=infrastructure&domainSetup=open'
                  )
              }
            : undefined
        }
        actions={
          <div className="flex items-center gap-2">
            {/* Dev-only: wipe all cards to re-test the flow. Tree-shaken out of
                production builds; the endpoint also 404s outside development.
                Also gated to the admin (all-cards) view — a plain user managing
                only their own cards shouldn't see an instance-wide wipe. */}
            {process.env.NODE_ENV === 'development' && canReadAll && (
              <DevRemoveAllCards
                onRemoved={() => {
                  refetchCards()
                  refetchCounts()
                }}
              />
            )}
            {canImportVeintiuno && !viewingAll && (
              <PermissionGuard permission={Permission.CARD_DESIGNS_WRITE}>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleImportVeintiuno}
                  disabled={importingVeintiuno}
                >
                  {importingVeintiuno ? <Spinner size={16} /> : <Download />}
                  Import from veintiuno.lat
                </Button>
              </PermissionGuard>
            )}
            {/* ADMIN-only shortcut to the card emulator (forges NTAG424 taps
                with raw keys), matching the sidebar's tighter gating. */}
            {role === Role.ADMIN && (
              <Button variant="outline" size="sm" asChild>
                <Link href="/admin/emulator">
                  <Nfc />
                  Emulator
                </Link>
              </Button>
            )}
            <PermissionGuard permission={Permission.CARDS_WRITE}>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setBulkGuideOpen(true)}
              >
                <Smartphone />
                Bulk initialize
              </Button>
            </PermissionGuard>
            <PermissionGuard permission={Permission.CARDS_WRITE}>
              <CreateCardDialog onSuccess={refetchCards} />
            </PermissionGuard>
          </div>
        }
      />

      <div className="flex flex-col gap-6 px-4 py-6 sm:px-6">
        {/* Search + filter + view toggle. The toggle is admins only: off = the
            caller's own cards; on = the full instance-wide view (all cards +
            stats + Designs). */}
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute left-4 top-1/2 size-4 -translate-y-1/2 text-subtle" />
            <Input
              placeholder="Search cards by ID, pubkey or address..."
              className="pl-11"
              maxLength={200}
              value={search}
              onChange={e => handleSearchChange(e.target.value)}
            />
          </div>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
            {canReadDesigns && (
              <Select
                value={designFilter}
                onValueChange={handleDesignFilterChange}
              >
                <SelectTrigger className="w-full sm:w-[200px]">
                  <SelectValue placeholder="All designs" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All designs</SelectItem>
                  {designs?.map(design => (
                    <SelectItem key={design.id} value={design.id}>
                      {design.description || design.id}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            {canReadAll && (
              <div className="lw-glass flex h-[46px] shrink-0 items-center justify-between gap-3 rounded-pill pl-5 pr-3">
                <Label
                  htmlFor="show-all-cards"
                  className="cursor-pointer text-sm font-medium text-foreground"
                >
                  Show all cards
                </Label>
                <Switch
                  id="show-all-cards"
                  checked={viewingAll}
                  onCheckedChange={next => {
                    setShowAll(next)
                    resetPaging()
                  }}
                />
              </div>
            )}
          </div>
        </div>

        {/* Stats — instance-wide aggregates, only in the all-cards view. */}
        {viewingAll && (
          <div className="grid animate-fade grid-cols-3 gap-2 sm:gap-4">
            <StatCard
              title="Total cards"
              value={counts?.total}
              description="Cards written and saved in database"
              loading={countsLoading}
            />
            <StatCard
              title="Paired cards"
              value={counts?.paired}
              description="Activated cards (by user)"
              loading={countsLoading}
            />
            <StatCard
              title="Blocked cards"
              value={counts?.blocked}
              description="Reset keys exposed — delete to remove"
              loading={countsLoading}
            />
          </div>
        )}

        {/* Cards Table */}
        {/* The error goes above whatever rows are still on screen, never instead
            of them: a failed page or search is not an empty one. */}
        <EndpointError
          error={cardsError}
          label={
            rows.length > 0
              ? 'Couldn’t load the cards. These are the last ones that loaded.'
              : 'Couldn’t load the cards'
          }
          onRetry={refetchCards}
        />
        {cardsLoading ? (
          <TableSkeleton rows={5} columns={5} />
        ) : cardsError && !rows.length ? null : !rows.length ? (
          <EmptyState icon={<CreditCard className="size-5" />}>
            {search || designFilter !== 'all'
              ? 'No cards match your filters'
              : 'No cards found'}
          </EmptyState>
        ) : (
          <>
            <div className="lw-card overflow-hidden rounded-3xl">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Card</TableHead>
                    <TableHead>Identity</TableHead>
                    <TableHead className="hidden sm:table-cell">
                      Last used
                    </TableHead>
                    <TableHead className="hidden w-[80px] sm:table-cell">
                      Master
                    </TableHead>
                    <TableHead className="w-[50px]" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map(card => {
                    const isPaired = !!card.lightningAddress

                    return (
                      <TableRow key={card.id}>
                        <TableCell>
                          <div className="flex items-center gap-3">
                            {card.design?.image ? (
                              <img
                                src={card.design.image}
                                loading="lazy"
                                decoding="async"
                                alt={card.design.description || 'Design'}
                                className="lw-card-art w-14 shrink-0 border border-border object-cover"
                              />
                            ) : (
                              <div className="lw-card-art flex w-14 shrink-0 items-center justify-center border border-border bg-white/5">
                                <CreditCard
                                  className="size-4 text-subtle"
                                  aria-hidden
                                />
                              </div>
                            )}
                            <div className="flex min-w-0 flex-col gap-1.5">
                              {/* The detail page reads the admin-scoped
                                  /api/cards/[id]; plain users (own-cards view)
                                  get the id as plain text, no broken link. */}
                              {canReadAll ? (
                                <Link
                                  href={`/admin/cards/${card.id}`}
                                  className="truncate font-mono text-sm font-medium underline-offset-4 hover:underline"
                                >
                                  {truncateHex(card.id)}
                                </Link>
                              ) : (
                                <span className="truncate font-mono text-sm font-medium">
                                  {truncateHex(card.id)}
                                </span>
                              )}
                              <div className="flex flex-wrap items-center gap-2">
                                <Badge
                                  variant={
                                    card.blocked
                                      ? 'destructive'
                                      : isPaired
                                        ? 'tone'
                                        : 'secondary'
                                  }
                                >
                                  {card.blocked && (
                                    <Ban className="size-3" aria-hidden />
                                  )}
                                  {card.blocked
                                    ? 'Blocked'
                                    : isPaired
                                      ? 'Paired'
                                      : 'Unpaired'}
                                </Badge>
                                {card.kind === 'MASTER' && (
                                  <span className="sm:hidden">
                                    <MasterCardIcon />
                                  </span>
                                )}
                                <span className="text-xs text-subtle">
                                  {formatRelativeTime(card.createdAt)}
                                </span>
                              </div>
                            </div>
                          </div>
                        </TableCell>
                        <TableCell className="max-w-[9rem] truncate font-mono text-sm sm:max-w-none">
                          {/* Prefer the owner's lightning address (resolved via
                              userId); fall back to the npub only when they
                              haven't claimed an address yet. */}
                          {card.lightningAddress?.username
                            ? card.lightningAddress.username
                            : card.lightningAddress?.pubkey
                              ? truncateNpub(card.lightningAddress.pubkey)
                              : '—'}
                        </TableCell>
                        <TableCell className="hidden text-sm tabular-nums text-muted-foreground sm:table-cell">
                          {formatRelativeTime(card.updatedAt)}
                        </TableCell>
                        <TableCell className="hidden sm:table-cell">
                          {/* Read-only marker — the account-recovery card,
                              one per user. Setting it lives in the row menu. */}
                          {card.kind === 'MASTER' && <MasterCardIcon />}
                        </TableCell>
                        <TableCell>
                          <CardRowActions
                            card={card}
                            canViewDetails={canReadAll}
                            // Own-cards mode goes through the owner-scoped
                            // route, which any authenticated user may call for
                            // their own cards — CARDS_WRITE is only required
                            // to change someone else's.
                            canSetMaster={!viewingAll || canWriteCards}
                            onSetKind={kind => setCardKind(card.id, kind)}
                          />
                        </TableCell>
                      </TableRow>
                    )
                  })}
                </TableBody>
              </Table>
            </div>

            {!viewingAll && (
              <Pagination
                page={page}
                total={filtered.length}
                pageSize={PAGE_SIZE}
                onPage={setPage}
              />
            )}
          </>
        )}

        {/* Outside the branches above so it stays mounted (and keeps keyboard
            focus) while a page loads, and under the empty state too: a page
            emptied by a delete must still offer the way back. */}
        {viewingAll && (
          <CursorPagination
            label="cards"
            page={pagination.page}
            hasNext={Boolean(adminCards.data?.nextCursor)}
            // The cursor on screen belongs to `query`: until the debounce
            // catches up, Next would pair it with a different search.
            loading={adminCards.loading || search !== query}
            onPrevious={pagination.previous}
            onNext={() => pagination.next(adminCards.data?.nextCursor)}
          />
        )}

        {/* Designs Section — instance-wide template management, shown only in
            the all-cards view and only to callers with CARD_DESIGNS_READ. */}
        {viewingAll && canReadDesigns && (
          <div className="mt-6 flex animate-fade flex-col gap-5 border-t pt-10 lw-hairline">
            <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
              <div className="flex flex-col gap-2">
                <span className="lw-label lw-label-slashes">Artwork</span>
                <h2 className="text-2xl font-extrabold tracking-tight">
                  Designs
                </h2>
                <p className="text-sm text-muted-foreground">
                  Manage your card design templates and artwork
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <PermissionGuard permission={Permission.CARD_DESIGNS_WRITE}>
                  {hasCommunity && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={handleSyncDesigns}
                      disabled={importing}
                    >
                      {importing ? <Spinner size={16} /> : <RefreshCw />}
                      Sync
                    </Button>
                  )}
                  {canImportVeintiuno && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={handleImportVeintiuno}
                      disabled={importingVeintiuno}
                    >
                      {importingVeintiuno ? (
                        <Spinner size={16} />
                      ) : (
                        <Download />
                      )}
                      Import from veintiuno.lat
                    </Button>
                  )}
                  {hasVeintiunoDesigns && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={handleRemoveVeintiuno}
                      disabled={removingVeintiuno}
                    >
                      {removingVeintiuno ? <Spinner size={16} /> : <Trash2 />}
                      Remove imported
                    </Button>
                  )}
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setUploadDesignOpen(true)}
                  >
                    <Upload />
                    Upload design
                  </Button>
                </PermissionGuard>
              </div>
            </div>

            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <Tabs
                value={designTab}
                onValueChange={value => {
                  setDesignTab(value)
                  setDesignPage(1)
                }}
              >
                <TabsList>
                  <TabsTrigger value="active">Active</TabsTrigger>
                  <TabsTrigger value="archived">Archived</TabsTrigger>
                </TabsList>
              </Tabs>
              <div className="relative sm:w-72">
                <Search className="pointer-events-none absolute left-4 top-1/2 size-4 -translate-y-1/2 text-subtle" />
                <Input
                  placeholder="Search designs..."
                  className="pl-11"
                  value={designSearch}
                  onChange={e => {
                    setDesignSearch(e.target.value)
                    setDesignPage(1)
                  }}
                />
              </div>
            </div>

            {(() => {
              // Filter by archive state (Active/Archived tab) and the search box,
              // then paginate client-side. The server returns every design; doing
              // it here keeps one fetch per page load and lets the SSE
              // `designs:updated` event refresh everything at once.
              const q = designSearch.trim().toLowerCase()
              const filteredDesigns = (designs ?? []).filter(d => {
                const matchesTab =
                  designTab === 'archived' ? !!d.archivedAt : !d.archivedAt
                if (!matchesTab) return false
                if (!q) return true
                return (
                  (d.description || '').toLowerCase().includes(q) ||
                  d.id.toLowerCase().includes(q)
                )
              })
              const pageDesigns = filteredDesigns.slice(
                (designPage - 1) * DESIGN_PAGE_SIZE,
                designPage * DESIGN_PAGE_SIZE
              )

              if (designsLoading) {
                return (
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
                    {Array.from({ length: 3 }).map((_, i) => (
                      <Skeleton key={i} className="h-64 w-full rounded-3xl" />
                    ))}
                  </div>
                )
              }
              if (filteredDesigns.length === 0) {
                return (
                  <EmptyState icon={<ImageOff className="size-5" />}>
                    {designSearch.trim()
                      ? 'No designs match your search'
                      : designTab === 'archived'
                        ? 'No archived designs'
                        : 'No designs found'}
                  </EmptyState>
                )
              }
              return (
                <>
                  <div className="stagger-in grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
                    {pageDesigns.map(design => (
                      <article
                        key={design.id}
                        className="lw-card flex flex-col gap-4 rounded-3xl p-4"
                      >
                        <Link
                          href={`/admin/card-designs/${design.id}`}
                          className="group lw-card-art block"
                          aria-label={`View cards using ${design.description || 'this design'}`}
                        >
                          <DesignImage
                            src={design.image}
                            alt={design.description || 'Card design'}
                            className="transition-transform duration-200 ease-out group-hover:scale-[1.02]"
                          />
                        </Link>
                        <DesignCardHeader
                          design={design}
                          onUpdated={refetchDesigns}
                        />
                      </article>
                    ))}
                  </div>
                  <Pagination
                    page={designPage}
                    total={filteredDesigns.length}
                    pageSize={DESIGN_PAGE_SIZE}
                    onPage={setDesignPage}
                  />
                </>
              )
            })()}
          </div>
        )}
      </div>

      <UploadDesignDialog
        open={uploadDesignOpen}
        onOpenChange={setUploadDesignOpen}
        onCreated={refetchDesigns}
      />

      <BulkCardGuideDialog
        open={bulkGuideOpen}
        onOpenChange={setBulkGuideOpen}
      />
    </div>
  )
}

/**
 * Shared pager for the cards table and the designs grid: a "showing X–Y of N"
 * summary plus numbered page buttons. Renders nothing for a single page.
 */
function Pagination({
  page,
  total,
  pageSize,
  onPage
}: {
  page: number
  total: number
  pageSize: number
  onPage: (page: number) => void
}) {
  const totalPages = Math.ceil(total / pageSize)
  if (totalPages <= 1) return null
  return (
    <div className="flex flex-col items-center justify-between gap-3 sm:flex-row">
      <p className="text-sm tabular-nums text-muted-foreground">
        Showing {(page - 1) * pageSize + 1}–{Math.min(page * pageSize, total)}{' '}
        of {total}
      </p>
      <div className="flex items-center gap-1">
        <Button
          variant="ghost"
          size="sm"
          disabled={page === 1}
          onClick={() => onPage(page - 1)}
        >
          <ChevronLeft />
          Previous
        </Button>
        {Array.from({ length: totalPages }, (_, i) => i + 1).map(p => (
          <Button
            key={p}
            variant="ghost"
            size="icon-sm"
            aria-current={p === page ? 'page' : undefined}
            className="tabular-nums text-muted-foreground aria-[current=page]:bg-primary/16 aria-[current=page]:text-tone-light"
            onClick={() => onPage(p)}
          >
            {p}
          </Button>
        ))}
        <Button
          variant="ghost"
          size="sm"
          disabled={page === totalPages}
          onClick={() => onPage(page + 1)}
        >
          Next
          <ChevronRight />
        </Button>
      </div>
    </div>
  )
}

/**
 * Caption under a single design's artwork. Shows the design's name + created
 * timestamp, an inline "Edit" affordance that swaps to an input on click,
 * and the existing Archive placeholder. Saves via PUT /api/card-designs/:id;
 * Enter commits, Escape cancels, and blur acts as Save so the user can
 * just click away.
 */
function DesignCardHeader({
  design,
  onUpdated
}: {
  design: DesignData
  onUpdated: () => void
}) {
  const { updateDesign, updating } = useDesignMutations()
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState(design.description ?? '')
  const inputRef = useRef<HTMLInputElement>(null)

  // Keep the local value in sync when the design refetches from the server.
  useEffect(() => {
    if (!editing) setValue(design.description ?? '')
  }, [design.description, editing])

  useEffect(() => {
    if (editing) inputRef.current?.focus()
  }, [editing])

  async function commit() {
    const next = value.trim()
    if (!next) {
      toast.error('Design name cannot be empty')
      return
    }
    if (next === (design.description ?? '').trim()) {
      setEditing(false)
      return
    }
    try {
      await updateDesign(design.id, { description: next })
      trackEvent(AnalyticsEvent.DESIGN_UPDATED, { field: 'description' })
      toast.success('Design updated')
      setEditing(false)
      onUpdated()
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Failed to update design'
      )
    }
  }

  function cancel() {
    setValue(design.description ?? '')
    setEditing(false)
  }

  const isArchived = !!design.archivedAt

  async function toggleArchive() {
    try {
      await updateDesign(design.id, { archived: !isArchived })
      trackEvent(AnalyticsEvent.DESIGN_UPDATED, {
        field: isArchived ? 'restored' : 'archived'
      })
      toast.success(isArchived ? 'Design restored' : 'Design archived')
      onUpdated()
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : 'Failed to update design'
      )
    }
  }

  return (
    <div className="flex items-start justify-between gap-2 px-1">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        {editing ? (
          <div className="flex items-center gap-1">
            <Input
              ref={inputRef}
              value={value}
              onChange={e => setValue(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  commit()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  cancel()
                }
              }}
              onBlur={commit}
              disabled={updating}
              className="h-[34px] rounded-md px-3 text-sm"
              maxLength={120}
              placeholder="Design name"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="shrink-0"
              onMouseDown={e => e.preventDefault()}
              onClick={commit}
              disabled={updating}
              aria-label="Save"
            >
              <Check />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="shrink-0"
              onMouseDown={e => e.preventDefault()}
              onClick={cancel}
              disabled={updating}
              aria-label="Cancel"
            >
              <XIcon />
            </Button>
          </div>
        ) : (
          <h3 className="flex min-h-[34px] items-center gap-1 text-base font-semibold tracking-tight text-foreground">
            <span className="truncate">{design.description || 'Untitled'}</span>
            <PermissionGuard permission={Permission.CARD_DESIGNS_WRITE}>
              <button
                type="button"
                onClick={() => setEditing(true)}
                aria-label="Edit design name"
                className="flex size-[34px] shrink-0 items-center justify-center rounded-full text-subtle transition-colors hover:bg-white/8 hover:text-foreground"
              >
                <Pencil className="size-3.5" />
              </button>
            </PermissionGuard>
          </h3>
        )}
        <div className="flex items-center gap-2 text-xs text-subtle">
          <span>{formatRelativeTime(design.createdAt)}</span>
          <span aria-hidden>·</span>
          <Link
            href={`/admin/card-designs/${design.id}`}
            className="font-medium text-tone-light underline-offset-4 hover:underline"
          >
            View instances
          </Link>
        </div>
      </div>
      <PermissionGuard permission={Permission.CARD_DESIGNS_WRITE}>
        <Button
          variant="ghost"
          size="sm"
          className="shrink-0 text-muted-foreground"
          disabled={editing || updating}
          onClick={toggleArchive}
        >
          {isArchived ? (
            <>
              <ArchiveRestore />
              Restore
            </>
          ) : (
            <>
              <Archive />
              Archive
            </>
          )}
        </Button>
      </PermissionGuard>
    </div>
  )
}
