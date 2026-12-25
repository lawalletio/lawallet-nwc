'use client'

import React, { useEffect, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  CircleDot,
  ListOrdered,
  Lock,
  MessageSquareText,
  Plus,
  X
} from 'lucide-react'
import { toast } from 'sonner'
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
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { useMutation } from '@/lib/client/hooks/use-api'

export interface AdminPoll {
  id: string
  slug: string
  title: string
  description?: string
  type: 'RANKING' | 'SINGLE_CHOICE' | 'TEXT'
  options: { id: string; label: string }[]
  allowCustom: boolean
  updatable: boolean
  status: 'DRAFT' | 'OPEN' | 'CLOSED'
  createdAt: string
  updatedAt: string
  responseCount: number
  lastResponseAt?: string | null
}

export const POLL_TYPE_LABEL: Record<AdminPoll['type'], string> = {
  RANKING: 'Ranking',
  SINGLE_CHOICE: 'Multiple choice',
  TEXT: 'Free text'
}

const POLL_TYPES = [
  {
    value: 'RANKING',
    icon: ListOrdered,
    label: 'Ranking',
    hint: 'Order the options'
  },
  {
    value: 'SINGLE_CHOICE',
    icon: CircleDot,
    label: 'Multiple choice',
    hint: 'Pick one'
  },
  {
    value: 'TEXT',
    icon: MessageSquareText,
    label: 'Free text',
    hint: 'Answer a question'
  }
] as const

/** A slug while it is being typed: a dash at the end may get a word after it. */
const slugInput = (text: string) =>
  text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, 40)

const slugify = (text: string) => slugInput(text).replace(/-+$/, '')

type OptionRow = { key: number; id: string; label: string; idTouched: boolean }

let rowKey = 0
const toRows = (options: AdminPoll['options']): OptionRow[] =>
  options.map(o => ({ key: rowKey++, ...o, idTouched: true }))
const blankRow = (): OptionRow => ({
  key: rowKey++,
  id: '',
  label: '',
  idTouched: false
})

export function PollFormDialog({
  open,
  onOpenChange,
  poll,
  onSaved
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Edit this poll; create a new one when absent. */
  poll?: AdminPoll | null
  onSaved: () => void
}) {
  const { mutate, loading } = useMutation<unknown, AdminPoll>([
    '/api/admin/polls'
  ])
  const [title, setTitle] = useState('')
  const [slug, setSlug] = useState('')
  const [slugTouched, setSlugTouched] = useState(false)
  const [description, setDescription] = useState('')
  const [type, setType] = useState<AdminPoll['type']>('RANKING')
  const [rows, setRows] = useState<OptionRow[]>([])
  const [allowCustom, setAllowCustom] = useState(false)
  const [updatable, setUpdatable] = useState(true)

  // Type and option ids are frozen server-side once anyone answered.
  const frozen = !!poll && poll.responseCount > 0
  const isText = type === 'TEXT'

  // Seed the form when the dialog opens — not on every new `poll` object,
  // since the dashboard refetches it every 10 s and would wipe live edits.
  const wasOpen = useRef(false)
  useEffect(() => {
    const opened = open && !wasOpen.current
    wasOpen.current = open
    if (!opened) return
    setTitle(poll?.title ?? '')
    setSlug(poll?.slug ?? '')
    setSlugTouched(!!poll)
    setDescription(poll?.description ?? '')
    setType(poll?.type ?? 'RANKING')
    setRows(poll ? toRows(poll.options) : [blankRow(), blankRow()])
    setAllowCustom(poll?.allowCustom ?? false)
    setUpdatable(poll?.updatable ?? true)
  }, [open, poll])

  function updateRow(key: number, patch: Partial<OptionRow>) {
    setRows(current =>
      current.map(row => {
        if (row.key !== key) return row
        const next = { ...row, ...patch }
        if (patch.label !== undefined && !row.idTouched) {
          next.id = slugify(patch.label)
        }
        return next
      })
    )
  }

  function move(index: number, delta: number) {
    setRows(current => {
      const next = [...current]
      const [row] = next.splice(index, 1)
      next.splice(index + delta, 0, row)
      return next
    })
  }

  async function save(status?: AdminPoll['status']) {
    const body = {
      title,
      slug,
      description: description.trim() || null,
      type,
      options: isText ? [] : rows.map(({ id, label }) => ({ id, label })),
      allowCustom: isText ? false : allowCustom,
      updatable,
      ...(status ? { status } : {})
    }
    try {
      if (poll) {
        await mutate('patch', `/api/admin/polls/${poll.id}`, body)
        toast.success('Poll saved')
      } else {
        await mutate('post', '/api/admin/polls', body)
        toast.success(status === 'OPEN' ? 'Poll published' : 'Draft created')
      }
      onSaved()
      onOpenChange(false)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not save')
    }
  }

  const valid =
    title.trim() &&
    slug &&
    (isText ||
      (rows.length >= 2 &&
        rows.every(r => r.id && r.label.trim()) &&
        new Set(rows.map(r => r.id)).size === rows.length))

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{poll ? 'Edit poll' : 'New poll'}</DialogTitle>
          <DialogDescription>
            Users answer from their wallet at{' '}
            <code className="font-mono text-xs text-tone-light">
              /api/polls/{slug || '…'}
            </code>
            .
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-5">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-2">
              <Label htmlFor="poll-title">Title</Label>
              <Input
                id="poll-title"
                value={title}
                maxLength={120}
                placeholder="USDT tech"
                onChange={e => {
                  setTitle(e.target.value)
                  if (!slugTouched) setSlug(slugify(e.target.value))
                }}
              />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="poll-slug">Slug</Label>
              <Input
                id="poll-slug"
                value={slug}
                className="font-mono text-sm"
                placeholder="usdt-tech"
                onChange={e => {
                  setSlugTouched(true)
                  setSlug(slugInput(e.target.value))
                }}
                onBlur={() => setSlug(slugify(slug))}
              />
            </div>
          </div>

          <div className="flex flex-col gap-2">
            <Label htmlFor="poll-description">Description</Label>
            <Textarea
              id="poll-description"
              value={description}
              maxLength={500}
              rows={2}
              placeholder={
                isText
                  ? 'The question, if the title is not enough.'
                  : 'Optional context shown above the options.'
              }
              onChange={e => setDescription(e.target.value)}
            />
          </div>

          <div className="flex flex-col gap-2">
            <Label id="poll-type-label">Type</Label>
            <ToggleGroup
              id="poll-type"
              type="single"
              variant="outline"
              value={type}
              disabled={frozen}
              aria-labelledby="poll-type-label"
              onValueChange={value => {
                if (value) setType(value as AdminPoll['type'])
              }}
              className="grid grid-cols-3 items-stretch gap-2"
            >
              {POLL_TYPES.map(({ value, icon: Icon, label, hint }) => (
                <ToggleGroupItem
                  key={value}
                  value={value}
                  className="flex aspect-[4/3] h-auto w-full min-w-0 flex-col items-center justify-center gap-1.5 whitespace-normal rounded-xl px-2 py-3 text-center data-[state=on]:[&_svg]:text-tone-light [&_svg]:size-5"
                >
                  <Icon aria-hidden />
                  <span className="text-sm font-semibold">{label}</span>
                  <span className="text-xs font-normal leading-tight text-muted-foreground">
                    {hint}
                  </span>
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </div>

          {!isText && (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <Label>Options</Label>
                {frozen && (
                  <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Lock aria-hidden className="size-3" /> Ids locked — poll
                    has responses
                  </span>
                )}
              </div>
              <ol className="flex flex-col gap-2">
                {rows.map((row, index) => (
                  <li
                    key={row.key}
                    className="lw-inset flex items-center gap-2.5 rounded-xl p-2.5"
                  >
                    <span className="w-5 text-center text-xs font-medium tabular-nums text-subtle">
                      {index + 1}
                    </span>
                    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                      <Input
                        value={row.label}
                        maxLength={80}
                        placeholder="Label"
                        aria-label={`Option ${index + 1} label`}
                        className="h-10 rounded-lg px-3 text-sm"
                        onChange={e =>
                          updateRow(row.key, { label: e.target.value })
                        }
                      />
                      <Input
                        value={row.id}
                        placeholder="option-id"
                        aria-label={`Option ${index + 1} id`}
                        disabled={frozen}
                        className="h-8 rounded-md px-3 font-mono text-xs text-muted-foreground"
                        onChange={e =>
                          updateRow(row.key, {
                            id: slugInput(e.target.value),
                            idTouched: true
                          })
                        }
                        onBlur={() =>
                          updateRow(row.key, { id: slugify(row.id) })
                        }
                      />
                    </div>
                    {/* 34px to the eye, 44px to the finger: 10px apart so the
                        widened hit areas meet without overlapping. */}
                    <div className="flex flex-col gap-2.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="relative after:absolute after:-inset-[5px]"
                        aria-label="Move up"
                        disabled={index === 0}
                        onClick={() => move(index, -1)}
                      >
                        <ArrowUp className="size-3.5" />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="relative after:absolute after:-inset-[5px]"
                        aria-label="Move down"
                        disabled={index === rows.length - 1}
                        onClick={() => move(index, 1)}
                      >
                        <ArrowDown className="size-3.5" />
                      </Button>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      className="relative after:absolute after:-inset-[5px]"
                      aria-label="Remove option"
                      disabled={frozen || rows.length <= 2}
                      onClick={() =>
                        setRows(current =>
                          current.filter(r => r.key !== row.key)
                        )
                      }
                    >
                      <X className="size-4" />
                    </Button>
                  </li>
                ))}
              </ol>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="self-start"
                disabled={frozen || rows.length >= 20}
                onClick={() => setRows(current => [...current, blankRow()])}
              >
                <Plus className="size-4" /> Add option
              </Button>
            </div>
          )}

          <div className="lw-inset flex flex-col divide-y divide-white/7 rounded-xl px-4">
            {!isText && (
              <div className="flex items-center justify-between gap-4 py-3.5">
                <span className="flex flex-col gap-1.5">
                  <Label htmlFor="poll-allow-custom">
                    Allow a custom answer
                  </Label>
                  <span className="text-[13px] leading-snug text-muted-foreground">
                    Users may add one free-text entry (up to 40 characters).
                  </span>
                </span>
                <Switch
                  id="poll-allow-custom"
                  checked={allowCustom}
                  onCheckedChange={setAllowCustom}
                />
              </div>
            )}
            <div className="flex items-center justify-between gap-4 py-3.5">
              <span className="flex flex-col gap-1.5">
                <Label htmlFor="poll-updatable">Updatable</Label>
                <span className="text-[13px] leading-snug text-muted-foreground">
                  Off = one-time: the answer locks once submitted.
                </span>
              </span>
              <Switch
                id="poll-updatable"
                checked={updatable}
                onCheckedChange={setUpdatable}
              />
            </div>
          </div>
        </div>

        <DialogFooter>
          {poll ? (
            <Button disabled={!valid || loading} onClick={() => save()}>
              Save
            </Button>
          ) : (
            <>
              <Button
                variant="secondary"
                disabled={!valid || loading}
                onClick={() => save('DRAFT')}
              >
                Save draft
              </Button>
              <Button disabled={!valid || loading} onClick={() => save('OPEN')}>
                Publish
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
