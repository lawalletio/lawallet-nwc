'use client'

import React, { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import {
  Activity,
  AlertTriangle,
  AtSign,
  CreditCard,
  Info,
  Plug,
  Receipt,
  Search,
  Server,
  User,
  XCircle
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import { AdminTopbar } from '@/components/admin/admin-topbar'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import {
  useActivity,
  type ActivityCategory,
  type ActivityLevel,
  type ActivityLogView
} from '@/lib/client/hooks/use-activity'

// A category is a kind of thing, not a state: it gets an icon and a name,
// never a colour. Colour is kept for the level, where it means something.
const CATEGORY_META: Record<
  ActivityCategory,
  { label: string; icon: LucideIcon }
> = {
  USER: { label: 'User', icon: User },
  ADDRESS: { label: 'Address', icon: AtSign },
  NWC: { label: 'NWC', icon: Plug },
  INVOICE: { label: 'Invoice', icon: Receipt },
  CARD: { label: 'Card', icon: CreditCard },
  SERVER: { label: 'Server', icon: Server }
}

const LEVEL_META: Record<
  ActivityLevel,
  {
    label: string
    icon: LucideIcon
    variant: 'secondary' | 'warning' | 'destructive'
  }
> = {
  INFO: { label: 'Info', icon: Info, variant: 'secondary' },
  WARN: { label: 'Warn', icon: AlertTriangle, variant: 'warning' },
  ERROR: { label: 'Error', icon: XCircle, variant: 'destructive' }
}

const FILTER_TRIGGER = 'lw-field h-[50px] rounded-xl border-0 px-4 sm:w-40'

function CategoryBadge({ category }: { category: ActivityCategory }) {
  const { label, icon: Icon } = CATEGORY_META[category]
  return (
    <Badge variant="outline">
      <Icon className="size-3 text-muted-foreground" aria-hidden />
      {label}
    </Badge>
  )
}

function LevelBadge({ level }: { level: ActivityLevel }) {
  const { label, icon: Icon, variant } = LEVEL_META[level]
  return (
    <Badge variant={variant}>
      <Icon className="size-3" aria-hidden />
      {label}
    </Badge>
  )
}

const ALL = 'all' as const

function formatTimestamp(ts: string) {
  const d = new Date(ts)
  return d.toLocaleString()
}

export default function ActivityPage() {
  const [categoryFilter, setCategoryFilter] = useState<
    ActivityCategory | typeof ALL
  >(ALL)
  const [levelFilter, setLevelFilter] = useState<ActivityLevel | typeof ALL>(
    ALL
  )
  const [searchInput, setSearchInput] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [selected, setSelected] = useState<ActivityLogView | null>(null)

  // Debounce the search input so we don't hammer the API on every keystroke.
  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchInput.trim()), 300)
    return () => clearTimeout(t)
  }, [searchInput])

  const filters = useMemo(
    () => ({
      category: categoryFilter === ALL ? undefined : categoryFilter,
      level: levelFilter === ALL ? undefined : levelFilter,
      q: debouncedSearch || undefined
    }),
    [categoryFilter, levelFilter, debouncedSearch]
  )

  const { data: logs, loading, error, hasMore, loadMore } = useActivity(filters)

  const filtersActive =
    categoryFilter !== ALL || levelFilter !== ALL || searchInput !== ''
  function clearFilters() {
    setCategoryFilter(ALL)
    setLevelFilter(ALL)
    setSearchInput('')
  }

  return (
    <div className="flex flex-col">
      <AdminTopbar
        title="Activity"
        subtitle="System activity and event logs."
      />

      <div className="flex min-w-0 flex-col gap-4 px-4 py-6 sm:px-6">
        <div className="grid grid-cols-2 gap-3 sm:flex sm:items-center">
          <div className="relative col-span-2 sm:max-w-sm sm:flex-1">
            <Search
              className="pointer-events-none absolute left-4 top-1/2 size-4 -translate-y-1/2 text-subtle"
              aria-hidden
            />
            <Input
              placeholder="Search logs..."
              aria-label="Search logs"
              value={searchInput}
              onChange={e => setSearchInput(e.target.value)}
              className="pl-11"
            />
          </div>
          <Select
            value={categoryFilter}
            onValueChange={v =>
              setCategoryFilter(v as ActivityCategory | typeof ALL)
            }
          >
            <SelectTrigger className={FILTER_TRIGGER} aria-label="Category">
              <SelectValue placeholder="All category" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All category</SelectItem>
              <SelectItem value="USER">User</SelectItem>
              <SelectItem value="ADDRESS">Address</SelectItem>
              <SelectItem value="NWC">NWC</SelectItem>
              <SelectItem value="INVOICE">Invoice</SelectItem>
              <SelectItem value="CARD">Card</SelectItem>
              <SelectItem value="SERVER">Server</SelectItem>
            </SelectContent>
          </Select>
          <Select
            value={levelFilter}
            onValueChange={v => setLevelFilter(v as ActivityLevel | typeof ALL)}
          >
            <SelectTrigger className={FILTER_TRIGGER} aria-label="Level">
              <SelectValue placeholder="All status" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All status</SelectItem>
              <SelectItem value="INFO">Info</SelectItem>
              <SelectItem value="WARN">Warn</SelectItem>
              <SelectItem value="ERROR">Error</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {error && (
          <Alert variant="destructive">
            <XCircle className="size-4" aria-hidden />
            <AlertDescription>
              Failed to load activity: {error.message}
            </AlertDescription>
          </Alert>
        )}

        <div className="lw-card overflow-hidden rounded-3xl">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="whitespace-nowrap">Time</TableHead>
                <TableHead className="whitespace-nowrap">Category</TableHead>
                <TableHead className="whitespace-nowrap">Level</TableHead>
                <TableHead className="whitespace-nowrap">Message</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {logs.length === 0 ? (
                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={4} className="px-6 py-16 text-center">
                    {loading ? (
                      <>
                        <Spinner size={24} className="mx-auto" />
                        <span className="sr-only">Loading...</span>
                      </>
                    ) : (
                      <div className="mx-auto flex max-w-sm flex-col items-center gap-4">
                        <span className="flex size-12 items-center justify-center rounded-full bg-white/8 text-muted-foreground">
                          <Activity className="size-5" aria-hidden />
                        </span>
                        <p className="text-sm text-muted-foreground">
                          No activity logs available
                        </p>
                        {filtersActive && (
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            onClick={clearFilters}
                          >
                            Clear filters
                          </Button>
                        )}
                      </div>
                    )}
                  </TableCell>
                </TableRow>
              ) : (
                logs.map(log => (
                  <TableRow
                    key={log.id}
                    className="cursor-pointer hover:bg-white/5"
                    onClick={() => setSelected(log)}
                  >
                    <TableCell className="whitespace-nowrap font-mono text-xs tabular-nums text-muted-foreground">
                      {formatTimestamp(log.timestamp)}
                    </TableCell>
                    <TableCell>
                      <CategoryBadge category={log.category} />
                    </TableCell>
                    <TableCell>
                      <LevelBadge level={log.level} />
                    </TableCell>
                    <TableCell className="max-w-md">
                      {/* For the keyboard: its click bubbles up to the row. */}
                      <button
                        type="button"
                        className="block max-w-full truncate rounded-md text-left"
                      >
                        {log.message}
                      </button>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>

        {/* Nothing to page through on an empty log: the button would only
            repeat the empty state. */}
        {logs.length > 0 && (
          <div className="flex items-center justify-center">
            <Button
              variant="outline"
              size="sm"
              disabled={!hasMore || loading}
              onClick={() => loadMore()}
            >
              {loading && <Spinner size={16} />}
              {loading
                ? 'Loading...'
                : hasMore
                  ? 'Load older'
                  : 'No more entries'}
            </Button>
          </div>
        )}
      </div>

      <ActivityDetailsDialog
        log={selected}
        onOpenChange={open => !open && setSelected(null)}
      />
    </div>
  )
}

/** One hairline row of the details list: label left, value right. */
function DetailRow({
  label,
  children
}: {
  label: string
  children: React.ReactNode
}) {
  return (
    <div className="grid gap-1 border-b py-3 lw-hairline last:border-b-0 sm:grid-cols-[120px_1fr] sm:gap-4">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  )
}

function ActivityDetailsDialog({
  log,
  onOpenChange
}: {
  log: ActivityLogView | null
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Dialog open={!!log} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[90vh] max-w-2xl flex-col gap-4 p-5 sm:p-7">
        {log && (
          <>
            <DialogHeader className="shrink-0">
              <DialogTitle className="flex flex-wrap items-center gap-2 pr-8">
                <CategoryBadge category={log.category} />
                <LevelBadge level={log.level} />
                <span className="break-all font-mono text-xs font-normal tracking-normal text-muted-foreground">
                  {log.event}
                </span>
              </DialogTitle>
              <DialogDescription className="pt-2 text-left text-base text-foreground">
                {log.message}
              </DialogDescription>
            </DialogHeader>

            <div className="-mx-5 flex-1 space-y-5 overflow-y-auto px-5 sm:-mx-7 sm:px-7">
              <dl className="text-sm">
                <DetailRow label="Time">
                  <span className="tabular-nums">
                    {new Date(log.timestamp).toLocaleString()}
                  </span>
                </DetailRow>

                {log.category === 'INVOICE' &&
                  typeof (log.metadata as { amountSats?: unknown })
                    ?.amountSats === 'number' && (
                    <DetailRow label="Amount">
                      <span className="tabular-nums">
                        {(
                          log.metadata as { amountSats: number }
                        ).amountSats.toLocaleString()}{' '}
                        sats
                      </span>
                    </DetailRow>
                  )}

                <DetailRow label="Log ID">
                  <span className="break-all font-mono text-xs">{log.id}</span>
                </DetailRow>

                {log.reqId && (
                  <DetailRow label="Request ID">
                    <span
                      className="break-all font-mono text-xs"
                      title="Matches reqId in Pino logs"
                    >
                      {log.reqId}
                    </span>
                  </DetailRow>
                )}

                {log.userId && (
                  <DetailRow label="User ID">
                    <Link
                      href={`/admin/users/${log.userId}`}
                      className="break-all rounded-md font-mono text-xs text-tone-light underline-offset-4 hover:underline"
                      onClick={() => onOpenChange(false)}
                    >
                      {log.userId}
                    </Link>
                  </DetailRow>
                )}
              </dl>

              {log.metadata && Object.keys(log.metadata).length > 0 && (
                <div className="space-y-2">
                  <div className="lw-label">Metadata</div>
                  <pre className="whitespace-pre-wrap break-all lw-inset rounded-xl p-4 font-mono text-xs text-muted-foreground">
                    {JSON.stringify(log.metadata, null, 2)}
                  </pre>
                </div>
              )}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
