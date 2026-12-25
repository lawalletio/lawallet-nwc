'use client'

import React, { useEffect, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import {
  BarChart3,
  ListOrdered,
  Lock,
  MoreHorizontal,
  Pencil,
  Play,
  Plus,
  Square,
  Trash2,
  Vote
} from 'lucide-react'
import { toast } from 'sonner'
import { AdminTopbar } from '@/components/admin/admin-topbar'
import { EndpointError } from '@/components/admin/endpoint-error'
import { useAuth } from '@/components/admin/auth-context'
import {
  POLL_TYPE_LABEL,
  PollFormDialog,
  type AdminPoll
} from '@/components/admin/polls/poll-form-dialog'
import { PollStatusBadge } from '@/components/admin/polls/poll-status-badge'
import { TopVotersCard } from '@/components/admin/polls/top-voters-card'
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
import { Button, buttonVariants } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Skeleton } from '@/components/ui/skeleton'
import { Role } from '@/lib/auth/permissions'
import { useApi, useMutation } from '@/lib/client/hooks/use-api'
import { formatRelativeTime } from '@/lib/client/format'

export default function PollsPage() {
  const router = useRouter()
  const { status, role } = useAuth()
  const allowed = status === 'authenticated' && role === Role.ADMIN

  useEffect(() => {
    if (status === 'authenticated' && !allowed) {
      toast.error('Only administrators can manage polls.', {
        id: 'polls-admin-only'
      })
      router.replace('/admin/tools')
    }
  }, [status, allowed, router])

  const { data, loading, error, refetch } = useApi<AdminPoll[]>(
    allowed ? '/api/admin/polls' : null
  )
  const { mutate } = useMutation<unknown, AdminPoll>(['/api/admin/polls'])
  const [editing, setEditing] = useState<AdminPoll | null>(null)
  const [formOpen, setFormOpen] = useState(false)
  const [deleting, setDeleting] = useState<AdminPoll | null>(null)

  function openForm(poll: AdminPoll | null) {
    setEditing(poll)
    setFormOpen(true)
  }

  async function setStatus(poll: AdminPoll, next: AdminPoll['status']) {
    try {
      await mutate('patch', `/api/admin/polls/${poll.id}`, { status: next })
      toast.success(next === 'OPEN' ? 'Poll is open' : 'Poll closed')
      await refetch()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Update failed')
    }
  }

  async function confirmDelete() {
    if (!deleting) return
    try {
      await mutate('del', `/api/admin/polls/${deleting.id}`)
      toast.success('Poll deleted')
      await refetch()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Delete failed')
    } finally {
      setDeleting(null)
    }
  }

  return (
    <div className="flex flex-col">
      <AdminTopbar
        title="Polls"
        subtitle="Ask your community what to build next."
        actions={
          allowed && (
            <Button size="sm" onClick={() => openForm(null)}>
              <Plus className="size-4" /> New poll
            </Button>
          )
        }
      />

      <div className="flex max-w-4xl flex-col gap-3 px-4 py-6 sm:gap-4 sm:px-6">
        {/* One sweep for the whole placeholder, not one per row. */}
        {(!allowed || (loading && !data)) && (
          <Skeleton className="h-28 rounded-3xl" />
        )}

        {error && !data && (
          <EndpointError
            error={error}
            label="Could not load the polls"
            onRetry={() => void refetch()}
          />
        )}

        {data?.length === 0 && (
          <div className="flex animate-fade flex-col items-center gap-4 rounded-3xl border border-dashed border-white/20 px-6 py-16 text-center">
            <span className="grid size-12 place-items-center rounded-full bg-primary/16 text-tone-light">
              <Vote aria-hidden className="size-5" />
            </span>
            <div className="space-y-1.5">
              <p className="text-lg font-semibold tracking-tight">
                No polls yet.
              </p>
              <p className="max-w-sm text-sm leading-relaxed text-muted-foreground">
                Create one and users answer it from the wallet.
              </p>
            </div>
            {/* Secondary: the topbar already holds this page's primary. */}
            <Button
              variant="secondary"
              size="sm"
              onClick={() => openForm(null)}
            >
              <Plus className="size-4" /> New poll
            </Button>
          </div>
        )}

        {data?.map(poll => (
          <Card key={poll.id}>
            <CardContent className="flex flex-col gap-5 p-5 sm:flex-row sm:items-center sm:p-6">
              <Link
                href={`/admin/tools/polls/${poll.id}`}
                className="group flex min-w-0 flex-1 flex-col gap-2.5 rounded-lg"
              >
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
                  <h3 className="truncate text-lg font-semibold leading-snug tracking-tight underline-offset-4 group-hover:underline">
                    {poll.title}
                  </h3>
                  <PollStatusBadge status={poll.status} />
                  {!poll.updatable && (
                    <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                      <Lock aria-hidden className="size-3" /> One-time
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted-foreground">
                  <code className="font-mono text-xs text-subtle">
                    {poll.slug}
                  </code>
                  <span className="inline-flex items-center gap-1.5">
                    <ListOrdered aria-hidden className="size-3.5" />
                    {POLL_TYPE_LABEL[poll.type]}
                    {poll.type !== 'TEXT' &&
                      ` · ${poll.options.length} options${poll.allowCustom ? ' + custom' : ''}`}
                  </span>
                </div>
              </Link>

              <div className="flex items-center gap-3 border-t border-white/7 pt-4 sm:gap-5 sm:border-0 sm:pt-0">
                <div className="mr-auto flex flex-col gap-1 sm:mr-0 sm:items-end">
                  <span className="lw-balance text-3xl">
                    {poll.responseCount}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {poll.lastResponseAt
                      ? `last ${formatRelativeTime(poll.lastResponseAt)}`
                      : 'responses'}
                  </span>
                </div>
                <Button variant="secondary" size="sm" asChild>
                  <Link href={`/admin/tools/polls/${poll.id}`}>
                    <BarChart3 className="size-4" /> Results
                  </Link>
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="icon" aria-label="Actions">
                      <MoreHorizontal className="size-4" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem onClick={() => openForm(poll)}>
                      <Pencil className="size-4" /> Edit
                    </DropdownMenuItem>
                    {poll.status === 'OPEN' ? (
                      <DropdownMenuItem
                        onClick={() => setStatus(poll, 'CLOSED')}
                      >
                        <Square className="size-4" /> Close
                      </DropdownMenuItem>
                    ) : (
                      <DropdownMenuItem onClick={() => setStatus(poll, 'OPEN')}>
                        <Play className="size-4" />
                        {poll.status === 'DRAFT' ? 'Publish' : 'Reopen'}
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      className="text-danger focus:text-danger"
                      onClick={() => setDeleting(poll)}
                    >
                      <Trash2 className="size-4" /> Delete
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </CardContent>
          </Card>
        ))}

        {allowed && !!data?.length && (
          <div className="mt-5">
            <TopVotersCard
              pollCount={data.length}
              onChange={() => void refetch()}
            />
          </div>
        )}
      </div>

      <PollFormDialog
        open={formOpen}
        onOpenChange={setFormOpen}
        poll={editing}
        onSaved={() => void refetch()}
      />

      <AlertDialog
        open={!!deleting}
        onOpenChange={open => !open && setDeleting(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{deleting?.title}”?</AlertDialogTitle>
            <AlertDialogDescription>
              This removes the poll and its {deleting?.responseCount ?? 0}{' '}
              responses. It cannot be undone — close the poll instead to keep
              the results.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmDelete}
              className={buttonVariants({ variant: 'destructive' })}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
