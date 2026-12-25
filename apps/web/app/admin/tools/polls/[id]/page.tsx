'use client'

import React, { use, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
  ArrowLeft,
  Lock,
  MessageSquareText,
  Pencil,
  Play,
  Square,
  Undo2,
  UserX
} from 'lucide-react'
import { toast } from 'sonner'
import { AdminTopbar } from '@/components/admin/admin-topbar'
import { EndpointError } from '@/components/admin/endpoint-error'
import { useAuth } from '@/components/admin/auth-context'
import { StatCard } from '@/components/admin/stat-card'
import {
  POLL_TYPE_LABEL,
  PollFormDialog,
  type AdminPoll
} from '@/components/admin/polls/poll-form-dialog'
import { PollStatusBadge } from '@/components/admin/polls/poll-status-badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle
} from '@/components/ui/card'
import { DataTablePagination } from '@/components/admin/data-table-pagination'
import { Input } from '@/components/ui/input'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow
} from '@/components/ui/table'
import { Role } from '@/lib/auth/permissions'
import { useApi, useMutation } from '@/lib/client/hooks/use-api'
import {
  formatDateTime,
  formatRelativeTime,
  truncateNpub
} from '@/lib/client/format'
import type { PollResults } from '@/lib/polls'
import { cn } from '@/lib/utils'
import { useVisibleInterval } from '@/lib/client/hooks/use-visible-interval'

const REFRESH_MS = 10_000

const CUSTOM_PREFIX = 'custom:'

export default function PollDashboardPage({
  params
}: {
  params: Promise<{ id: string }>
}) {
  const { id } = use(params)
  const router = useRouter()
  const { status, role } = useAuth()
  const allowed = status === 'authenticated' && role === Role.ADMIN

  useEffect(() => {
    if (status === 'authenticated' && !allowed) {
      router.replace('/admin/tools')
    }
  }, [status, allowed, router])

  const poll = useApi<AdminPoll>(allowed ? `/api/admin/polls/${id}` : null)
  const results = useApi<PollResults>(
    allowed ? `/api/admin/polls/${id}/results` : null
  )
  const { mutate } = useMutation<unknown, AdminPoll>(['/api/admin/polls'])
  const [editOpen, setEditOpen] = useState(false)

  // Live view: re-pull results (and the poll header) every 10 s while the
  // tab is visible.
  const { refetch: refetchResults } = results
  const { refetch: refetchPoll } = poll
  useVisibleInterval(
    () => {
      void refetchResults()
      void refetchPoll()
    },
    REFRESH_MS,
    allowed
  )

  const p = poll.data
  const r = results.data

  const labelOf = useMemo(
    () => new Map(p?.options.map(o => [o.id, o.label]) ?? []),
    [p]
  )

  async function setStatus(next: AdminPoll['status']) {
    try {
      await mutate('patch', `/api/admin/polls/${id}`, { status: next })
      toast.success(next === 'OPEN' ? 'Poll is open' : 'Poll closed')
      await refetchPoll()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Update failed')
    }
  }

  async function toggleDismiss(voter: { userId: string; dismissed?: boolean }) {
    const dismissed = !voter.dismissed
    try {
      await mutate('patch', `/api/admin/polls/voters/${voter.userId}`, {
        dismissed
      })
      toast.success(
        dismissed ? 'Voter dismissed from all polls' : 'Voter restored'
      )
      await refetchResults()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Update failed')
    }
  }

  async function renameCustom(from: string, to: string) {
    try {
      await mutate('put', `/api/admin/polls/${id}/custom-answers`, {
        from,
        to
      })
      const merged = r?.custom.some(
        c => c.label !== from && c.label.toLowerCase() === to.toLowerCase()
      )
      toast.success(merged ? `Merged into “${to}”` : `Renamed to “${to}”`)
      await refetchResults()
      return true
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Rename failed')
      return false
    }
  }

  const firstLoad = !p || !r
  // A failed refresh keeps what is on screen; only a first load has nothing.
  const loadError = (!p && poll.error) || (!r && results.error) || null
  const isText = p?.type === 'TEXT'
  const topPick =
    r && r.total > 0
      ? p?.type === 'RANKING'
        ? r.scores[0]?.label
        : isText
          ? r.custom[0]?.label
          : r.firstChoice[0]?.label
      : undefined

  return (
    <div className="flex flex-col">
      <AdminTopbar
        title={p?.title ?? 'Poll'}
        subtitle={p?.description}
        actions={
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" asChild>
              <Link href="/admin/tools/polls">
                <ArrowLeft className="size-4" /> Polls
              </Link>
            </Button>
            {p && (
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setEditOpen(true)}
                >
                  <Pencil className="size-4" /> Edit
                </Button>
                {p.status === 'OPEN' ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setStatus('CLOSED')}
                  >
                    <Square className="size-4" /> Close
                  </Button>
                ) : (
                  <Button size="sm" onClick={() => setStatus('OPEN')}>
                    <Play className="size-4" />
                    {p.status === 'DRAFT' ? 'Publish' : 'Reopen'}
                  </Button>
                )}
              </>
            )}
          </div>
        }
      />

      <div className="flex flex-col gap-6 px-4 py-6 sm:px-6">
        <div className="flex min-h-6 flex-wrap items-center gap-x-4 gap-y-2 text-[13px] text-muted-foreground">
          {p ? (
            <>
              <PollStatusBadge status={p.status} />
              <code className="font-mono text-xs text-tone-light">
                /api/polls/{p.slug}
              </code>
              <span>
                {POLL_TYPE_LABEL[p.type]}
                {!isText &&
                  ` · ${p.options.length} options${p.allowCustom ? ' + custom' : ''}`}
              </span>
              {!p.updatable && (
                <span className="inline-flex items-center gap-1.5">
                  <Lock aria-hidden className="size-3.5" /> One-time
                </span>
              )}
              {/* The page's one loop: the dot of a view that refreshes. */}
              <span className="inline-flex items-center gap-2 sm:ml-auto">
                <span className="relative flex size-2">
                  <span className="absolute inline-flex size-full animate-ring-expand rounded-full bg-success" />
                  <span className="relative inline-flex size-2 rounded-full bg-success" />
                </span>
                Live · refreshes every 10 s
              </span>
            </>
          ) : (
            !loadError && <Skeleton className="h-5 w-64" />
          )}
        </div>

        {loadError ? (
          <EndpointError
            error={loadError}
            label="Could not load the results"
            onRetry={() => {
              void refetchPoll()
              void refetchResults()
            }}
          />
        ) : (
          <>
            <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
              <StatCard
                title="Responses"
                value={r?.total}
                description="One per user"
                loading={firstLoad}
              />
              <StatCard
                title="Last vote"
                value={r?.updatedAt ? formatRelativeTime(r.updatedAt) : '—'}
                description={
                  r?.updatedAt ? formatDateTime(r.updatedAt) : 'No votes yet'
                }
                loading={firstLoad}
              />
              <StatCard
                title={isText ? 'Top answer' : 'Top pick'}
                value={topPick ?? '—'}
                description={
                  p?.type === 'RANKING'
                    ? 'Highest Borda score'
                    : isText
                      ? 'Most common answer'
                      : 'Most first choices'
                }
                loading={firstLoad}
              />
              <StatCard
                title={isText ? 'Distinct answers' : 'Custom answers'}
                titleMobile={isText ? 'Distinct' : 'Custom'}
                value={
                  isText
                    ? r?.custom.length
                    : r?.custom.reduce((sum, c) => sum + c.count, 0)
                }
                description={
                  r
                    ? isText
                      ? 'After grouping and merges'
                      : `${r.custom.length} distinct`
                    : undefined
                }
                loading={firstLoad}
              />
            </div>

            <div
              className={cn(
                'grid gap-4',
                p?.type === 'RANKING' &&
                  'lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]'
              )}
            >
              {!isText && <FirstChoiceCard results={r} />}
              {p?.type === 'RANKING' && <ScoresCard results={r} />}
            </div>

            {(p?.allowCustom || isText) && (
              <CustomCard
                results={r}
                onRename={renameCustom}
                freeText={isText}
              />
            )}

            <VotersCard
              results={r}
              labelOf={labelOf}
              onToggleDismiss={toggleDismiss}
              freeText={isText}
            />
          </>
        )}
      </div>

      <PollFormDialog
        open={editOpen}
        onOpenChange={setEditOpen}
        poll={p}
        onSaved={() => void refetchPoll()}
      />
    </div>
  )
}

function EmptyChart({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex h-40 items-center justify-center rounded-2xl border border-dashed border-white/20 text-sm text-muted-foreground">
      {children}
    </div>
  )
}

/**
 * One result bar: the page's tone on a white 10% track. The fill is full
 * width and slides by transform, so a live refresh glides to the new value
 * without touching layout. The leader is lit; the rest step back.
 */
function ResultBar({ ratio, lead }: { ratio: number; lead?: boolean }) {
  const shown = Math.min(1, Math.max(0, ratio))
  return (
    <div
      aria-hidden
      className="h-2 w-full overflow-hidden rounded-pill bg-white/10"
    >
      <div
        className={cn(
          'h-full w-full rounded-pill bg-[linear-gradient(90deg,color-mix(in_srgb,var(--lw-tone)_65%,black),var(--lw-tone)_60%,var(--lw-tone-light))] transition-[transform,translate,scale,rotate,opacity] duration-300 ease-out',
          !lead && 'opacity-55'
        )}
        style={{ transform: `translateX(-${(1 - shown) * 100}%)` }}
      />
    </div>
  )
}

function ResultsHeader({
  eyebrow,
  title,
  children
}: {
  eyebrow: string
  title: string
  children: React.ReactNode
}) {
  return (
    <CardHeader className="gap-2 space-y-0 p-6 sm:p-7">
      <p className="lw-label lw-label-slashes">{eyebrow}</p>
      <CardTitle className="text-xl">{title}</CardTitle>
      <CardDescription className="max-w-prose text-sm font-normal leading-relaxed tracking-normal">
        {children}
      </CardDescription>
    </CardHeader>
  )
}

function FirstChoiceCard({ results }: { results: PollResults | null }) {
  const slices = results?.firstChoice.filter(s => s.count > 0) ?? []
  const top = Math.max(0, ...slices.map(s => s.count))

  return (
    <Card>
      <ResultsHeader eyebrow="Votes" title="First choice">
        What each voter put at the top.
      </ResultsHeader>
      <CardContent className="px-6 pb-6 sm:px-7 sm:pb-7">
        {!results ? (
          <Skeleton className="h-40 animate-none" />
        ) : slices.length === 0 ? (
          <EmptyChart>No votes yet.</EmptyChart>
        ) : (
          <div className="flex flex-col gap-6">
            <p className="flex items-baseline gap-2">
              <span className="lw-balance text-5xl">{results.total}</span>
              <span className="text-sm text-muted-foreground">votes</span>
            </p>
            <ul className="flex flex-col gap-4 text-sm">
              {results.firstChoice.map(s => (
                <li key={s.choice} className="flex flex-col gap-2">
                  <div className="flex items-baseline gap-3">
                    <span className="min-w-0 flex-1 truncate font-medium">
                      {s.label}
                    </span>
                    <span className="tabular-nums text-muted-foreground">
                      {s.count}
                    </span>
                    <span className="w-11 text-right font-semibold tabular-nums">
                      {Math.round((s.count / Math.max(results.total, 1)) * 100)}
                      %
                    </span>
                  </div>
                  <ResultBar
                    ratio={s.count / Math.max(results.total, 1)}
                    lead={s.count === top}
                  />
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

function ScoresCard({ results }: { results: PollResults | null }) {
  const top = Math.max(1, ...(results?.scores.map(s => s.points) ?? []))
  return (
    <Card>
      <ResultsHeader eyebrow="Borda count" title="Ranking score">
        Borda count — with n entries, first place earns n points, last earns 1;
        skipped options earn 0. Avg position (1 is best) counts only the
        responses that ranked it.
      </ResultsHeader>
      <CardContent className="px-6 pb-6 sm:px-7 sm:pb-7">
        {!results ? (
          <Skeleton className="h-40 animate-none" />
        ) : results.total === 0 ? (
          <EmptyChart>No rankings yet.</EmptyChart>
        ) : (
          <ol className="flex flex-col gap-4 text-sm">
            {results.scores.map((s, index) => (
              <li key={s.choice} className="flex items-start gap-3.5">
                <span className="grid size-7 shrink-0 place-items-center rounded-full bg-white/8 text-xs font-semibold tabular-nums">
                  {index + 1}
                </span>
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <div className="flex items-baseline gap-3">
                    <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
                      <span className="truncate font-medium">{s.label}</span>
                      {s.skipped > 0 && (
                        <span className="text-xs text-subtle">
                          skipped by {s.skipped}
                        </span>
                      )}
                    </span>
                    <span className="whitespace-nowrap text-xs tabular-nums text-muted-foreground">
                      avg #{s.avgPosition ?? '—'}
                    </span>
                    <span className="w-16 whitespace-nowrap text-right font-semibold tabular-nums">
                      {s.points}
                      <span className="font-normal text-muted-foreground">
                        {' '}
                        pts
                      </span>
                    </span>
                  </div>
                  <ResultBar ratio={s.points / top} lead={index === 0} />
                </div>
              </li>
            ))}
          </ol>
        )}
      </CardContent>
    </Card>
  )
}

function CustomCard({
  results,
  onRename,
  freeText
}: {
  results: PollResults | null
  onRename: (from: string, to: string) => Promise<boolean>
  /** TEXT poll: these are the answers themselves — longer, one per row. */
  freeText?: boolean
}) {
  const max = Math.max(1, ...(results?.custom.map(c => c.count) ?? []))
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)

  async function commit() {
    const from = editing
    const to = draft.trim()
    if (!from || saving) return
    if (!to || to === from) return setEditing(null)
    setSaving(true)
    if (await onRename(from, to)) setEditing(null)
    setSaving(false)
  }

  return (
    <Card>
      <CardHeader className="gap-2 space-y-0 p-6 sm:p-7">
        <CardTitle className="flex items-center gap-2.5 text-xl">
          <MessageSquareText aria-hidden className="size-5 text-tone-light" />{' '}
          {freeText ? 'Answers' : 'Custom answers'}
        </CardTitle>
        <CardDescription className="max-w-prose text-sm font-normal leading-relaxed tracking-normal">
          Grouped case-insensitively. Click an answer to rename it — rename it
          to another answer to merge the two.
        </CardDescription>
      </CardHeader>
      <CardContent className="px-6 pb-6 sm:px-7 sm:pb-7">
        {!results ? (
          <Skeleton className="h-16 animate-none" />
        ) : results.custom.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {freeText
              ? 'No answers yet.'
              : 'Nobody wrote in their own answer yet.'}
          </p>
        ) : (
          <ul className={cn('grid gap-2', !freeText && 'sm:grid-cols-2')}>
            {results.custom.map(c =>
              editing === c.label ? (
                <li key={c.label} className="flex flex-col gap-1.5">
                  <Input
                    autoFocus
                    onFocus={e => e.currentTarget.select()}
                    value={draft}
                    maxLength={freeText ? 280 : 40}
                    disabled={saving}
                    aria-label={`Rename “${c.label}”`}
                    list="poll-custom-answers"
                    onChange={e => setDraft(e.target.value)}
                    onBlur={() => void commit()}
                    onKeyDown={e => {
                      if (e.key === 'Enter') void commit()
                      if (e.key === 'Escape') setEditing(null)
                    }}
                  />
                  <span className="px-1 text-xs text-subtle">
                    Enter to save · Esc to cancel
                  </span>
                </li>
              ) : (
                <li key={c.label}>
                  <button
                    type="button"
                    title="Rename or merge"
                    className="group relative flex min-h-[50px] w-full items-center justify-between gap-3 overflow-hidden rounded-xl px-4 py-2.5 text-left text-sm inset-ring inset-ring-input transition-[scale,background-color] -outline-offset-2 hover:bg-white/5 active:scale-[0.985] active:duration-80"
                    onClick={() => {
                      setDraft(c.label)
                      setEditing(c.label)
                    }}
                  >
                    {/* Share of the most common answer, as light in the tone. */}
                    <span
                      aria-hidden
                      className="absolute inset-0 origin-left bg-primary/14 transition-transform duration-300 ease-out"
                      style={{ transform: `scaleX(${c.count / max})` }}
                    />
                    <span className="relative flex min-w-0 flex-col">
                      <span
                        className={cn(
                          freeText ? 'line-clamp-3 break-words' : 'truncate'
                        )}
                      >
                        {c.label}
                      </span>
                      {c.merged && (
                        <span className="truncate text-xs text-muted-foreground">
                          Merged: {c.merged.join(', ')}
                        </span>
                      )}
                    </span>
                    <span className="relative flex items-center gap-2.5">
                      <Pencil
                        aria-hidden
                        className="size-3.5 text-subtle transition-colors group-hover:text-foreground"
                      />
                      <span className="font-semibold tabular-nums">
                        {c.count}
                      </span>
                    </span>
                  </button>
                </li>
              )
            )}
          </ul>
        )}
        <datalist id="poll-custom-answers">
          {results?.custom.map(c => (
            <option key={c.label} value={c.label} />
          ))}
        </datalist>
      </CardContent>
    </Card>
  )
}

type Voter = PollResults['voters'][number]

const VOTERS_PAGE_SIZE = 20

function VotersCard({
  results,
  labelOf,
  onToggleDismiss,
  freeText
}: {
  results: PollResults | null
  labelOf: Map<string, string>
  onToggleDismiss: (voter: Voter) => Promise<void>
  freeText?: boolean
}) {
  const [busy, setBusy] = useState<string | null>(null)
  const [page, setPage] = useState(1)
  const voters = results?.voters ?? []
  const totalPages = Math.max(1, Math.ceil(voters.length / VOTERS_PAGE_SIZE))
  // Clamp: a refetch can shrink the list under the current page.
  const current = Math.min(page, totalPages)
  const pageVoters = voters.slice(
    (current - 1) * VOTERS_PAGE_SIZE,
    current * VOTERS_PAGE_SIZE
  )
  async function toggle(voter: Voter) {
    setBusy(voter.userId)
    try {
      await onToggleDismiss(voter)
    } finally {
      setBusy(null)
    }
  }
  return (
    <Card>
      <CardHeader className="gap-2 space-y-0 p-6 sm:p-7">
        <CardTitle className="text-xl">Voters</CardTitle>
        <CardDescription className="min-h-5 text-sm font-normal tracking-normal">
          {results
            ? `${results.total} counted${results.dismissed ? `, ${results.dismissed} dismissed` : ''} — newest first${results.dismissed ? ', dismissed last' : ''}.`
            : ' '}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4 px-0 pb-6 sm:px-7 sm:pb-7">
        {!results ? (
          <Skeleton className="mx-6 h-24 animate-none sm:mx-0" />
        ) : results.voters.length === 0 ? (
          <p className="px-6 text-sm text-muted-foreground sm:px-0">
            No responses yet.
          </p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Voter</TableHead>
                <TableHead>{freeText ? 'Answer' : 'Choices'}</TableHead>
                <TableHead className="text-right">Updated</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {pageVoters.map(v => (
                <TableRow
                  key={v.userId}
                  className={cn(v.dismissed && 'text-muted-foreground')}
                >
                  <TableCell className="min-w-[180px] max-w-[260px]">
                    <div className="flex items-start gap-1">
                      <Link
                        href={`/admin/users/${v.userId}`}
                        className="flex min-w-0 flex-col underline-offset-4 hover:underline"
                      >
                        <span className="truncate font-medium">
                          {v.lightningAddress ?? truncateNpub(v.npub)}
                        </span>
                        {v.lightningAddress && (
                          <span className="truncate font-mono text-xs text-subtle">
                            {truncateNpub(v.npub)}
                          </span>
                        )}
                        {v.dismissed && (
                          <span className="text-xs font-medium text-subtle">
                            Dismissed · not counted in any poll
                          </span>
                        )}
                      </Link>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        className="relative shrink-0 after:absolute after:-inset-[5px]"
                        disabled={busy === v.userId}
                        aria-label={
                          v.dismissed ? 'Restore voter' : 'Dismiss voter'
                        }
                        title={
                          v.dismissed
                            ? 'Restore — count this voter in every poll again'
                            : 'Dismiss — stop counting this voter in every poll'
                        }
                        onClick={() => void toggle(v)}
                      >
                        {v.dismissed ? (
                          <Undo2 className="size-4" />
                        ) : (
                          <UserX className="size-4" />
                        )}
                      </Button>
                    </div>
                  </TableCell>
                  <TableCell>
                    {freeText ? (
                      <p
                        className={cn(
                          'min-w-[240px] max-w-prose whitespace-pre-wrap break-words text-sm',
                          v.dismissed && 'text-subtle line-through'
                        )}
                      >
                        {v.choices[0]?.slice(CUSTOM_PREFIX.length)}
                      </p>
                    ) : (
                      <ol
                        className={cn(
                          'flex min-w-[240px] flex-wrap gap-1.5',
                          v.dismissed && 'text-subtle line-through'
                        )}
                      >
                        {v.choices.map((choice, index) => {
                          const custom = choice.startsWith(CUSTOM_PREFIX)
                          return (
                            <li
                              key={choice}
                              className="inline-flex h-6 items-center gap-1.5 whitespace-nowrap rounded-pill bg-white/8 pl-1 pr-2.5 text-xs font-medium inset-ring inset-ring-white/12"
                            >
                              {/* The first pick carries the tone; the order
                                  is the number, never the colour alone. */}
                              <span
                                className={cn(
                                  'grid size-4 place-items-center rounded-full text-[10px] font-semibold tabular-nums',
                                  index === 0
                                    ? 'bg-primary text-primary-foreground'
                                    : 'bg-white/14'
                                )}
                              >
                                {index + 1}
                              </span>
                              <span className={cn(custom && 'italic')}>
                                {custom
                                  ? choice.slice(CUSTOM_PREFIX.length)
                                  : (labelOf.get(choice) ?? choice)}
                              </span>
                            </li>
                          )
                        })}
                      </ol>
                    )}
                  </TableCell>
                  <TableCell
                    className="whitespace-nowrap text-right text-xs text-muted-foreground"
                    title={formatDateTime(v.updatedAt)}
                  >
                    {formatRelativeTime(v.updatedAt)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        <DataTablePagination
          page={current}
          totalPages={totalPages}
          onPageChange={setPage}
        />
      </CardContent>
    </Card>
  )
}
