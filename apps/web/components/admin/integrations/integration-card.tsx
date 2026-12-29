'use client'

import React, { useState } from 'react'
import { CheckCircle2, ExternalLink, XCircle } from 'lucide-react'
import { toast } from 'sonner'
import { Badge, type BadgeProps } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Alert } from '@/components/ui/alert'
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
import { Spinner } from '@/components/ui/spinner'
import { useMutation } from '@/lib/client/hooks/use-api'
import type { IntegrationMeta } from '@/lib/integrations/catalog'
import { IntegrationIcon } from './brand-icons'

export interface IntegrationState extends IntegrationMeta {
  enabled: boolean
  configured: boolean
  values: Record<string, string>
  secretsConfigured: Record<string, boolean>
}

interface Props {
  integration: IntegrationState
  onSaved: () => void
}

export const KIND_LABEL: Record<IntegrationMeta['kind'], string> = {
  swap: 'Cash-out',
  convert: 'Swap',
  lookup: 'Lookup',
  dns: 'DNS'
}

type TestResult = { ok: boolean; detail: string }

type Status = 'not_set_up' | 'configured' | 'enabled' | 'incomplete' | 'error'

const STATUS: Record<
  Status,
  { label: string; variant: BadgeProps['variant'] }
> = {
  not_set_up: { label: 'Not set up', variant: 'secondary' },
  configured: { label: 'Configured', variant: 'tone' },
  enabled: { label: 'Enabled', variant: 'success' },
  // Enabled but a required field went missing: users can't use it.
  incomplete: { label: 'Incomplete', variant: 'warning' },
  // The last connection test in this session failed.
  error: { label: 'Connection failed', variant: 'destructive' }
}

export function integrationStatus(
  it: Pick<IntegrationState, 'enabled' | 'configured'>,
  test: TestResult | null = null
): Status {
  if (test && !test.ok) return 'error'
  if (it.enabled && !it.configured) return 'incomplete'
  if (!it.configured) return 'not_set_up'
  return it.enabled ? 'enabled' : 'configured'
}

function StatusBadge({ status }: { status: Status }) {
  const { label, variant } = STATUS[status]
  return (
    <Badge variant={variant} className="shrink-0">
      <span aria-hidden className="size-1.5 rounded-full bg-current" />
      {label}
    </Badge>
  )
}

export function IntegrationCard({ integration: it, onSaved }: Props) {
  const [open, setOpen] = useState(false)
  // Lives on the card so a failed test still shows after the dialog closes.
  const [test, setTest] = useState<TestResult | null>(null)
  const status = integrationStatus(it, test)
  const titleId = `integration-${it.id}-title`

  return (
    <article
      aria-labelledby={titleId}
      className="lw-card flex flex-col gap-5 rounded-3xl p-6"
    >
      <div className="flex items-start justify-between gap-3">
        <IntegrationIcon id={it.id} />
        <StatusBadge status={status} />
      </div>

      <div className="flex flex-1 flex-col gap-2">
        <div>
          <p className="lw-label mb-2 text-[11px]">{KIND_LABEL[it.kind]}</p>
          <h3
            id={titleId}
            className="text-lg font-semibold leading-snug tracking-tight"
          >
            {it.name}
          </h3>
        </div>
        <p className="line-clamp-3 text-sm leading-relaxed text-muted-foreground">
          {it.description}
        </p>
      </div>

      <div className="flex items-center justify-between gap-2 border-t border-white/7 pt-4">
        <a
          href={it.website}
          target="_blank"
          rel="noreferrer"
          className="inline-flex min-h-11 items-center gap-1.5 rounded-sm text-[13px] font-medium text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline"
        >
          Website <ExternalLink aria-hidden className="size-3.5" />
          <span className="sr-only">(opens in a new tab)</span>
        </a>
        {/* A catalogue repeats this button on every tile, so it is never the
            primary: the one tone fill is Save, inside the dialog. */}
        <Button
          size="sm"
          variant={it.configured ? 'outline' : 'secondary'}
          onClick={() => setOpen(true)}
          aria-label={`${it.configured ? 'Configure' : 'Set up'} ${it.name}`}
        >
          {it.configured ? 'Configure' : 'Set up'}
        </Button>
      </div>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-lg">
          {/* Mounted only while open: drafts start fresh from the server each time. */}
          {open && (
            <IntegrationConfig
              integration={it}
              status={status}
              test={test}
              setTest={setTest}
              onSaved={onSaved}
            />
          )}
        </DialogContent>
      </Dialog>
    </article>
  )
}

function IntegrationConfig({
  integration: it,
  status,
  test,
  setTest,
  onSaved
}: Props & {
  status: Status
  test: TestResult | null
  setTest: (t: TestResult | null) => void
}) {
  // Secrets start blank (write-only); plain fields start from the server.
  const [draft, setDraft] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      it.fields.map(f => [f.key, f.secret ? '' : (it.values[f.key] ?? '')])
    )
  )
  const save = useMutation<
    { enabled?: boolean; config?: Record<string, string> },
    { ok: boolean }
  >(['/api/integrations', '/api/settings'])
  const runTest = useMutation<void, TestResult>()

  const dirty = it.fields.some(f =>
    f.secret ? draft[f.key] !== '' : draft[f.key] !== (it.values[f.key] ?? '')
  )

  async function put(body: {
    enabled?: boolean
    config?: Record<string, string>
  }) {
    try {
      await save.mutate('put', `/api/integrations/${it.id}`, body)
      onSaved()
      return true
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Failed to save')
      return false
    }
  }

  async function saveConfig(e: React.FormEvent) {
    e.preventDefault()
    if (!dirty || save.loading) return
    if (await put({ config: draft })) {
      setDraft(d =>
        Object.fromEntries(
          it.fields.map(f => [f.key, f.secret ? '' : (d[f.key] ?? '')])
        )
      )
      setTest(null)
      toast.success(`${it.name} saved`)
    }
  }

  async function toggle(enabled: boolean) {
    if (await put({ enabled })) {
      toast.success(`${it.name} ${enabled ? 'enabled' : 'disabled'}`)
    }
  }

  async function check() {
    try {
      setTest(await runTest.mutate('post', `/api/integrations/${it.id}/test`))
    } catch (err) {
      setTest({
        ok: false,
        detail: err instanceof Error ? err.message : 'Test failed'
      })
    }
  }

  const switchId = `${it.id}-enabled`
  const canToggle = it.configured || it.enabled

  return (
    <form onSubmit={saveConfig} className="flex flex-col gap-5">
      <DialogHeader className="flex-row items-start gap-3.5 space-y-0">
        <IntegrationIcon id={it.id} className="size-12 p-2" />
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle>{it.name}</DialogTitle>
            <StatusBadge status={status} />
          </div>
          <DialogDescription>{it.description}</DialogDescription>
          <a
            href={it.website}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 rounded-sm text-[13px] font-medium text-tone-light underline-offset-4 hover:underline"
          >
            {new URL(it.website).hostname.replace(/^www\./, '')}
            <ExternalLink aria-hidden className="size-3.5" />
            <span className="sr-only">(opens in a new tab)</span>
          </a>
        </div>
      </DialogHeader>

      <div className="lw-inset flex items-center justify-between gap-4 rounded-xl p-4">
        <div className="space-y-1">
          <Label htmlFor={switchId}>Enabled</Label>
          <p
            id={`${switchId}-hint`}
            className="text-[13px] text-muted-foreground"
          >
            {canToggle
              ? 'Members can use it while it is on.'
              : 'Save the required fields to turn it on.'}
          </p>
        </div>
        <Switch
          id={switchId}
          aria-describedby={`${switchId}-hint`}
          checked={it.enabled}
          disabled={save.loading || !canToggle}
          onCheckedChange={toggle}
        />
      </div>

      <div className="flex flex-col gap-4">
        {it.fields.map(f => {
          const secretSet = f.secret && it.secretsConfigured[f.key]
          const id = `${it.id}-${f.key}`
          const helpId = `${id}-help`
          return (
            <div key={f.key} className="space-y-2">
              <Label htmlFor={id}>
                {f.label}
                {f.required ? (
                  <span aria-hidden className="text-danger">
                    {' '}
                    *
                  </span>
                ) : (
                  <span className="font-normal text-muted-foreground">
                    {' '}
                    (optional)
                  </span>
                )}
              </Label>
              <Input
                id={id}
                type={f.secret ? 'password' : 'text'}
                autoComplete={f.secret ? 'new-password' : 'off'}
                spellCheck={false}
                aria-required={f.required || undefined}
                aria-describedby={f.help ? helpId : undefined}
                placeholder={
                  secretSet
                    ? '•••••••• (saved — type to replace)'
                    : f.placeholder
                }
                value={draft[f.key] ?? ''}
                onChange={e =>
                  setDraft(d => ({ ...d, [f.key]: e.target.value }))
                }
              />
              {f.help && (
                <p
                  id={helpId}
                  className="break-words text-[13px] leading-relaxed text-subtle"
                >
                  {f.help}
                </p>
              )}
            </div>
          )
        })}
      </div>

      {test && (
        <Alert
          variant={test.ok ? 'success' : 'destructive'}
          role="status"
          className="animate-fade text-sm"
        >
          {test.ok ? (
            <CheckCircle2 aria-hidden className="size-4" />
          ) : (
            <XCircle aria-hidden className="size-4" />
          )}
          <p className="break-words">{test.detail}</p>
        </Alert>
      )}

      <DialogFooter>
        <Button
          type="button"
          variant="secondary"
          disabled={!it.configured || runTest.loading || dirty}
          title={dirty ? 'Save your changes first' : undefined}
          onClick={check}
        >
          {runTest.loading && <Spinner size={12} />} Test connection
        </Button>
        <Button type="submit" disabled={!dirty || save.loading}>
          {save.loading && <Spinner size={12} />} Save
        </Button>
      </DialogFooter>
    </form>
  )
}
