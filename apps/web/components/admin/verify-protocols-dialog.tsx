'use client'

import { useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronRight,
  RadioTower,
  ScanSearch,
  Square,
  XCircle
} from 'lucide-react'
import { toast } from 'sonner'
import { useAuth } from '@/components/admin/auth-context'
import { ProtocolChip } from '@/components/wallet/shared/protocol-chip'
import { ProtocolChips } from '@/components/wallet/shared/protocol-chips'
import { Alert, AlertDescription } from '@/components/ui/alert'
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
import { Progress } from '@/components/ui/progress'
import { ScrollArea } from '@/components/ui/scroll-area'
import type {
  AddressData,
  VerifyAddressProtocolsResult
} from '@/lib/client/hooks/use-addresses'
import {
  summarizeProtocolScan,
  type ProtocolChange
} from '@/lib/protocols/diff'
import { PROTOCOL_REFERENCE, type ProtocolKey } from '@/lib/protocols/reference'
import { cn } from '@/lib/utils'

type Phase = 'idle' | 'loading' | 'running' | 'done' | 'empty' | 'failed'

// One address of the report: a native <details>, so what changed folds away.
const OUTCOME_SUMMARY =
  'flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md px-4 py-2 transition-colors hover:bg-white/5 focus-visible:-outline-offset-2 [&::-webkit-details-marker]:hidden'
const OUTCOME_CHEVRON =
  'size-3.5 shrink-0 text-subtle transition-transform group-open:rotate-90'

/** Matches the address-detail chip order so the scan reads the same way. */
const SCAN_ORDER: ProtocolKey[] = ['lud16', 'nip05', 'lud12', 'lud21', 'nip57']

const EMPTY_PROTOCOLS: VerifyAddressProtocolsResult['protocols']['protocols'] =
  {
    lud16: null,
    nip05: null,
    lud21: null,
    nip57: null,
    lud12: null
  }

function unknownEnvelope(
  reason: string | null
): VerifyAddressProtocolsResult['protocols'] {
  return {
    protocols: EMPTY_PROTOCOLS,
    source: 'unavailable',
    reason,
    provider: null
  }
}

function failedResult(
  username: string,
  message: string
): VerifyAddressProtocolsResult {
  const envelope = unknownEnvelope(message)
  return {
    username,
    mode: 'IDLE',
    redirect: null,
    probed: false,
    persisted: false,
    error: message,
    previous: envelope,
    protocols: envelope
  }
}

export function VerifyProtocolsDialog({
  open,
  onOpenChange,
  domain,
  onComplete
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  domain: string
  onComplete?: () => void
}) {
  const { apiClient } = useAuth()
  const apiClientRef = useRef(apiClient)
  apiClientRef.current = apiClient
  // The scan on screen. Each opening gets its own, so stopping or replacing
  // one never revives another.
  const scanRef = useRef({ cancelled: false })
  const onCompleteRef = useRef(onComplete)
  onCompleteRef.current = onComplete

  const [phase, setPhase] = useState<Phase>('idle')
  const [queue, setQueue] = useState<string[]>([])
  const [current, setCurrent] = useState<string | null>(null)
  const [currentProtocols, setCurrentProtocols] =
    useState<VerifyAddressProtocolsResult['protocols']['protocols']>(
      EMPTY_PROTOCOLS
    )
  const [results, setResults] = useState<VerifyAddressProtocolsResult[]>([])
  const [startError, setStartError] = useState<string | null>(null)

  const total = queue.length
  const completed = results.length
  const remaining = Math.max(total - completed - (current ? 1 : 0), 0)
  const failed = results.filter(result => result.error).length
  const probed = results.filter(result => result.probed).length
  const progressValue = total === 0 ? 0 : Math.round((completed / total) * 100)
  const running = phase === 'loading' || phase === 'running'
  const summary = phase === 'done' ? summarizeProtocolScan(results) : null

  useEffect(() => {
    if (!open) return

    const scan = { cancelled: false }
    scanRef.current = scan
    setPhase('loading')
    setQueue([])
    setCurrent(null)
    setCurrentProtocols(EMPTY_PROTOCOLS)
    setResults([])
    setStartError(null)

    // A scan that was replaced leaves the screen to the new one.
    const showDone = () => {
      if (scanRef.current !== scan) return
      setCurrent(null)
      setPhase('done')
    }

    async function run() {
      try {
        const addresses = await apiClientRef.current.get<AddressData[]>(
          '/api/lightning-addresses'
        )
        if (scan.cancelled) {
          showDone()
          return
        }

        const usernames = addresses.map(address => address.username)
        setQueue(usernames)
        if (usernames.length === 0) {
          setPhase('empty')
          return
        }

        setPhase('running')
        const collected: VerifyAddressProtocolsResult[] = []

        for (const username of usernames) {
          if (scan.cancelled) break
          setCurrent(username)
          setCurrentProtocols(EMPTY_PROTOCOLS)

          let result: VerifyAddressProtocolsResult
          try {
            result =
              await apiClientRef.current.post<VerifyAddressProtocolsResult>(
                '/api/lightning-addresses/verify-protocols',
                { username }
              )
          } catch (err) {
            result = failedResult(
              username,
              err instanceof Error ? err.message : 'Verification failed'
            )
          }

          if (scan.cancelled) break
          setCurrentProtocols(result.protocols.protocols)
          collected.push(result)
          setResults([...collected])
        }

        showDone()
        onCompleteRef.current?.()
        if (scan.cancelled) {
          toast.message('Protocol verification stopped')
          return
        }
        const report = summarizeProtocolScan(collected)
        toast.success(
          report.fixed > 0
            ? `Verified ${collected.length} addresses · ${report.fixed} fixed`
            : report.failed > 0
              ? `Verified ${collected.length} addresses (${report.failed} with errors)`
              : `Verified ${collected.length} addresses`
        )
      } catch (err) {
        if (scan.cancelled) {
          showDone()
          return
        }
        const message =
          err instanceof Error ? err.message : 'Could not load addresses'
        setStartError(message)
        setPhase('failed')
        toast.error(message)
      }
    }

    void run()

    return () => {
      scan.cancelled = true
    }
  }, [open])

  function handleOpenChange(next: boolean) {
    if (!next && running) {
      scanRef.current.cancelled = true
    }
    onOpenChange(next)
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        className="overflow-hidden sm:max-w-xl"
        onPointerDownOutside={event => {
          if (running) event.preventDefault()
        }}
        onEscapeKeyDown={event => {
          if (running) event.preventDefault()
        }}
      >
        <DialogHeader>
          <div className="flex items-start gap-3">
            <span className="flex size-11 shrink-0 items-center justify-center rounded-full bg-primary/16 text-tone-light">
              {running ? (
                <RadioTower className="size-5" aria-hidden />
              ) : (
                <ScanSearch className="size-5" aria-hidden />
              )}
            </span>
            <div className="flex min-w-0 flex-col gap-1.5 pr-6 text-left">
              <DialogTitle>Verify protocols</DialogTitle>
              <DialogDescription>
                Re-check LUD-16, NIP-05, LUD-12, LUD-21 and NIP-57 for every
                lightning address. Alias targets are probed over the network.
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="flex flex-col gap-4">
          {summary ? (
            <div
              className="lw-inset rounded-2xl grid animate-fade grid-cols-4"
              aria-live="polite"
            >
              <StatCell label="Scanned" value={summary.scanned} />
              <StatCell
                label="Fixed"
                value={summary.fixed}
                emphasize={summary.fixed > 0}
              />
              <StatCell label="Changed" value={summary.changed} />
              <StatCell
                label="Failed"
                value={summary.failed}
                warn={summary.failed > 0}
              />
            </div>
          ) : (
            <div
              className="lw-inset rounded-2xl grid grid-cols-3"
              aria-live="polite"
            >
              <StatCell label="Scanned" value={completed} />
              <StatCell label="Probed" value={probed} />
              <StatCell label="Failed" value={failed} warn={failed > 0} />
            </div>
          )}

          <div className="flex flex-col gap-2">
            <div className="flex items-baseline justify-between gap-3 font-mono text-xs tabular-nums text-muted-foreground">
              <span>
                {phase === 'loading'
                  ? 'Loading addresses…'
                  : phase === 'empty'
                    ? 'No addresses to verify'
                    : `${completed} / ${total || '—'}`}
              </span>
              <span>
                {running
                  ? `${progressValue}%`
                  : phase === 'done'
                    ? 'Done'
                    : null}
              </span>
            </div>
            <div className="relative">
              <Progress
                value={phase === 'loading' ? 18 : progressValue}
                aria-label="Protocol verification progress"
                className="h-2 bg-white/8"
              />
              {/* The dialog's one moving thing while a scan runs. */}
              {running ? (
                <span
                  className="pointer-events-none absolute inset-0 overflow-hidden rounded-pill"
                  aria-hidden
                >
                  <span className="absolute inset-y-0 w-1/3 animate-shimmer bg-linear-to-r from-transparent via-white/40 to-transparent" />
                </span>
              ) : null}
            </div>
          </div>

          {summary ? (
            <ProtocolReport summary={summary} domain={domain} />
          ) : (
            <>
              <div
                className={cn(
                  'rounded-2xl p-4',
                  current ? 'lw-tint' : 'lw-inset'
                )}
              >
                <div className="flex flex-col gap-3">
                  <p className={cn('lw-label', !current && 'text-subtle')}>
                    {current ? 'Now scanning' : 'Waiting'}
                  </p>
                  <p className="truncate font-mono text-lg font-medium">
                    {current
                      ? `${current}@${domain}`
                      : phase === 'loading'
                        ? 'Fetching address list…'
                        : '—'}
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {SCAN_ORDER.map(key => (
                      <ProtocolChip
                        key={key}
                        protocolKey={key}
                        state={current ? currentProtocols[key] : null}
                      />
                    ))}
                  </div>
                </div>
              </div>

              {results.length > 0 ? (
                <ScrollArea className="lw-inset rounded-2xl h-40">
                  <ol className="flex flex-col">
                    {[...results].reverse().map(result => (
                      <li
                        key={result.username}
                        className="flex min-h-11 items-center gap-3 border-b px-4 py-2 lw-hairline last:border-b-0"
                      >
                        {result.error ? (
                          <XCircle
                            className="size-4 shrink-0 text-danger"
                            aria-label="Failed"
                          />
                        ) : (
                          <CheckCircle2
                            className="size-4 shrink-0 text-success"
                            aria-label="Verified"
                          />
                        )}
                        <span className="min-w-0 flex-1 truncate font-mono text-[13px]">
                          {result.username}@{domain}
                        </span>
                        <ProtocolChips
                          protocols={result.protocols.protocols}
                          className="hidden sm:flex"
                        />
                      </li>
                    ))}
                  </ol>
                </ScrollArea>
              ) : null}
            </>
          )}

          {phase === 'failed' && startError ? (
            <Alert variant="destructive">
              <AlertTriangle className="size-4" aria-hidden />
              <AlertDescription className="text-danger">
                {startError}
              </AlertDescription>
            </Alert>
          ) : null}

          {phase === 'running' && remaining > 0 ? (
            <p className="text-[13px] tabular-nums text-subtle">
              {remaining} remaining
              {current ? ` · probing ${current}` : ''}
            </p>
          ) : null}
        </div>

        <DialogFooter>
          {running ? (
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                scanRef.current.cancelled = true
              }}
            >
              <Square className="fill-current" aria-hidden />
              Stop
            </Button>
          ) : (
            <Button
              type="button"
              variant="secondary"
              onClick={() => onOpenChange(false)}
            >
              Close
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function ProtocolReport({
  summary,
  domain
}: {
  summary: ReturnType<typeof summarizeProtocolScan>
  domain: string
}) {
  const ledger = SCAN_ORDER.filter(key => {
    const tally = summary.byProtocol[key]
    return tally.newlyValid + tally.newlyKnown + tally.lost > 0
  })

  return (
    <div className="flex flex-col gap-3">
      <div className="lw-inset rounded-2xl animate-fade p-4">
        <div className="flex flex-col gap-3">
          <p className="lw-label">Protocol changes</p>
          {ledger.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No protocol values changed
            </p>
          ) : (
            <ul className="flex flex-col">
              {ledger.map(key => {
                const tally = summary.byProtocol[key]
                return (
                  <li
                    key={key}
                    className="flex items-baseline justify-between gap-3 border-b py-2 font-mono text-[13px] lw-hairline last:border-b-0 last:pb-0"
                  >
                    <span className="font-medium">
                      {PROTOCOL_REFERENCE[key].label}
                    </span>
                    <span className="flex flex-wrap justify-end gap-2 tabular-nums text-muted-foreground">
                      {tally.newlyValid > 0 ? (
                        <span className="text-success">
                          +{tally.newlyValid} valid
                        </span>
                      ) : null}
                      {tally.newlyKnown > 0 ? (
                        <span>+{tally.newlyKnown} checked</span>
                      ) : null}
                      {tally.lost > 0 ? (
                        <span className="text-danger">−{tally.lost} lost</span>
                      ) : null}
                    </span>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      </div>

      {summary.changedAddresses.length > 0 ||
      summary.failedAddresses.length > 0 ? (
        <ScrollArea className="lw-inset rounded-2xl h-48">
          <ol className="flex flex-col">
            {summary.fixedAddresses.map(outcome => (
              <li
                key={`fixed-${outcome.username}`}
                className="border-b lw-hairline last:border-b-0"
              >
                <details open className="group">
                  <summary className={OUTCOME_SUMMARY}>
                    <ChevronRight className={OUTCOME_CHEVRON} aria-hidden />
                    <span className="min-w-0 flex-1 truncate font-mono text-[13px]">
                      {outcome.username}@{domain}
                    </span>
                    <Badge variant="success">
                      <CheckCircle2 className="size-3" aria-hidden />
                      Fixed
                    </Badge>
                  </summary>
                  <ChangeList changes={outcome.changes} />
                </details>
              </li>
            ))}
            {summary.changedAddresses
              .filter(outcome => !outcome.fixed)
              .map(outcome => (
                <li
                  key={`changed-${outcome.username}`}
                  className="border-b lw-hairline last:border-b-0"
                >
                  <details open className="group">
                    <summary className={OUTCOME_SUMMARY}>
                      <ChevronRight className={OUTCOME_CHEVRON} aria-hidden />
                      <span className="min-w-0 flex-1 truncate font-mono text-[13px]">
                        {outcome.username}@{domain}
                      </span>
                      <Badge variant="warning">
                        <AlertTriangle className="size-3" aria-hidden />
                        Changed
                      </Badge>
                    </summary>
                    <ChangeList changes={outcome.changes} />
                  </details>
                </li>
              ))}
            {summary.failedAddresses.map(outcome => (
              <li
                key={`failed-${outcome.username}`}
                className="flex items-start gap-2 border-b px-4 py-3 lw-hairline last:border-b-0"
              >
                <div className="flex min-w-0 flex-1 flex-col gap-1 pl-[22px]">
                  <span className="truncate font-mono text-[13px]">
                    {outcome.username}@{domain}
                  </span>
                  {outcome.error ? (
                    <span className="text-[13px] text-danger">
                      {outcome.error}
                    </span>
                  ) : null}
                </div>
                <Badge variant="destructive">
                  <XCircle className="size-3" aria-hidden />
                  Failed
                </Badge>
              </li>
            ))}
          </ol>
        </ScrollArea>
      ) : null}
    </div>
  )
}

function ChangeList({ changes }: { changes: ProtocolChange[] }) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1.5 pb-3 pl-[38px] pr-4">
      {changes.map(change => (
        <span
          key={change.key}
          className="inline-flex items-center gap-1.5 font-mono text-xs text-muted-foreground"
        >
          <span className="font-medium text-foreground">
            {PROTOCOL_REFERENCE[change.key].label}
          </span>
          <StateMark value={change.from} />
          <ArrowRight className="size-3 text-subtle" aria-hidden />
          <StateMark value={change.to} />
        </span>
      ))}
    </div>
  )
}

function StateMark({ value }: { value: boolean | null }) {
  if (value === true) {
    return (
      <span className="text-success" aria-label="on">
        ✓
      </span>
    )
  }
  if (value === false) {
    return <span aria-label="off">−</span>
  }
  return <span aria-label="unknown">?</span>
}

function StatCell({
  label,
  value,
  warn = false,
  emphasize = false
}: {
  label: string
  value: number
  warn?: boolean
  emphasize?: boolean
}) {
  return (
    <div className="flex flex-col gap-2 border-l px-3 py-3.5 text-center lw-hairline first:border-l-0">
      <span className="lw-label text-[10px] text-subtle">{label}</span>
      <span
        className={cn(
          'lw-balance text-2xl',
          warn && 'text-danger',
          emphasize && 'text-success'
        )}
      >
        {value}
      </span>
    </div>
  )
}
