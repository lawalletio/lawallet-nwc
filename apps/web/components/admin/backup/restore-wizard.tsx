'use client'

import { useMemo, useState } from 'react'
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  GitMerge,
  Lock,
  Replace
} from 'lucide-react'
import { toast } from 'sonner'
import { Button, buttonVariants } from '@/components/ui/button'
import { Alert } from '@/components/ui/alert'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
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
import { cn } from '@/lib/utils'
import { WizardShell } from '@/components/admin/backup/wizard-shell'
import { ProgressScreen } from '@/components/admin/backup/progress-screen'
import { FileDropzone } from '@/components/admin/backup/file-dropzone'
import { TableSummaryGrid } from '@/components/admin/backup/table-summary-grid'
import {
  ConflictList,
  type DefaultStrategy
} from '@/components/admin/backup/conflict-list'
import { ResultSummary } from '@/components/admin/backup/result-summary'
import { computeTally } from '@/lib/backup/tally'
import {
  BACKUP_PASSWORD_INVALID,
  BACKUP_PASSWORD_REQUIRED,
  type BackupAnalyzeResponse,
  type BackupConflict,
  type BackupImportMode,
  type BackupImportResult,
  type BackupResolutionStrategy
} from '@/lib/client/backup-types'
import { BackupRequestError, useBackup } from '@/lib/client/hooks/use-backup'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const STEPS = [
  { key: 'file', label: 'File' },
  { key: 'mode', label: 'Mode' },
  { key: 'review', label: 'Review' },
  { key: 'import', label: 'Restore' }
]

type Step =
  | 'select-file'
  | 'choose-mode'
  | 'analyzing'
  | 'review'
  | 'importing'
  | 'result'

function stepIndex(step: Step): number {
  switch (step) {
    case 'select-file':
      return 0
    case 'choose-mode':
      return 1
    case 'analyzing':
    case 'review':
      return 2
    case 'importing':
      return 3
    case 'result':
      return 4
  }
}

/** Restore flow: file → mode → analyze → review/confirm → import → result. */
export function RestoreWizard({ onClose }: { onClose: () => void }) {
  const { analyzeBackup, importBackup } = useBackup()
  const [step, setStep] = useState<Step>('select-file')
  const [file, setFile] = useState<File | null>(null)
  const [password, setPassword] = useState('')
  const [needsPassword, setNeedsPassword] = useState(false)
  const [passwordError, setPasswordError] = useState<string | null>(null)
  const [mode, setMode] = useState<BackupImportMode>('merge')
  const [analysis, setAnalysis] = useState<BackupAnalyzeResponse | null>(null)
  const [resolutions, setResolutions] = useState<
    Record<string, BackupResolutionStrategy>
  >({})
  const [defaultStrategy, setDefaultStrategy] =
    useState<DefaultStrategy>('skip')
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [uploadPct, setUploadPct] = useState(0)
  const [result, setResult] = useState<BackupImportResult | null>(null)

  const busy = step === 'analyzing' || step === 'importing'

  const allConflicts = useMemo<BackupConflict[]>(() => {
    if (!analysis) return []
    return Object.values(analysis.tables).flatMap(t => t?.conflicts ?? [])
  }, [analysis])

  // Invalid rows can't be resolved — surface them in the grid, not the list.
  const resolvableConflicts = useMemo(
    () => allConflicts.filter(c => c.kind !== 'invalid-row'),
    [allConflicts]
  )

  const tally = useMemo(
    () => computeTally(analysis, resolvableConflicts, resolutions),
    [analysis, resolvableConflicts, resolutions]
  )

  const isEmpty =
    analysis !== null &&
    Object.values(analysis.tables).every(t => !t?.counts.total)

  async function runAnalyze() {
    if (!file) return
    setStep('analyzing')
    try {
      const plan = await analyzeBackup(
        file,
        needsPassword ? password : undefined
      )
      setAnalysis(plan)
      const seeded: Record<string, BackupResolutionStrategy> = {}
      for (const conflict of Object.values(plan.tables).flatMap(
        t => t?.conflicts ?? []
      )) {
        if (conflict.kind !== 'invalid-row')
          seeded[conflict.id] = conflict.suggestedStrategy
      }
      setResolutions(seeded)
      setStep('review')
    } catch (error) {
      if (
        error instanceof BackupRequestError &&
        (error.code === BACKUP_PASSWORD_REQUIRED ||
          error.code === BACKUP_PASSWORD_INVALID)
      ) {
        setNeedsPassword(true)
        setPasswordError(
          error.code === BACKUP_PASSWORD_INVALID
            ? 'Incorrect password. Try again.'
            : 'This backup is password-protected.'
        )
        setStep('select-file')
      } else {
        toast.error(
          error instanceof Error ? error.message : 'Could not read this backup'
        )
        setStep('select-file')
      }
    }
  }

  async function runImport() {
    if (!file) return
    setConfirmOpen(false)
    setStep('importing')
    setUploadPct(0)
    try {
      const importResult = await importBackup(
        file,
        {
          mode,
          defaultStrategy,
          perConflict: resolvableConflicts.map(c => ({
            id: c.id,
            strategy: resolutions[c.id] ?? c.suggestedStrategy
          })),
          preferBackupPrimary: false,
          atomic: true
        },
        needsPassword ? password : undefined,
        pct => setUploadPct(pct)
      )
      setResult(importResult)
      setStep('result')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Restore failed')
      setStep('review')
    }
  }

  function finish() {
    clearApiCache()
    onClose()
  }

  return (
    <WizardShell
      steps={STEPS}
      currentIndex={stepIndex(step)}
      onClose={onClose}
      closeDisabled={busy}
    >
      {step === 'select-file' && (
        <div
          key="select-file"
          className="animate-in space-y-7 duration-300 ease-out fade-in slide-in-from-right-6"
        >
          <div className="space-y-2">
            <p className="lw-label lw-label-slashes">Restore</p>
            <h1 className="text-[28px] font-extrabold leading-tight tracking-[-0.03em]">
              Restore a backup.
            </h1>
            <p className="max-w-prose text-[15px] leading-relaxed text-muted-foreground">
              Upload a backup archive to review and restore it.
            </p>
          </div>

          <FileDropzone
            file={file}
            onFile={f => {
              setFile(f)
              setNeedsPassword(false)
              setPassword('')
              setPasswordError(null)
            }}
          />

          {needsPassword && (
            <div className="animate-field-in space-y-2">
              <Label
                htmlFor="restore-pw"
                className="flex items-center gap-2 text-sm"
              >
                <Lock aria-hidden className="size-4 text-tone-light" />
                Backup password
              </Label>
              <Input
                id="restore-pw"
                type="password"
                value={password}
                onChange={e => setPassword(e.target.value)}
                placeholder="Enter the password used to encrypt this backup"
              />
              {passwordError && (
                <p className="flex items-center gap-1.5 text-[13px] text-danger">
                  <AlertCircle aria-hidden className="size-3.5 shrink-0" />
                  {passwordError}
                </p>
              )}
            </div>
          )}

          <div className="flex justify-end gap-2.5">
            <Button variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button
              onClick={() => setStep('choose-mode')}
              disabled={!file || (needsPassword && password.length === 0)}
            >
              Continue
              <ArrowRight />
            </Button>
          </div>
        </div>
      )}

      {step === 'choose-mode' && (
        <div
          key="choose-mode"
          className="animate-in space-y-7 duration-300 ease-out fade-in slide-in-from-right-6"
        >
          <div className="space-y-2">
            <p className="lw-label lw-label-slashes">Restore</p>
            <h1 className="text-[28px] font-extrabold leading-tight tracking-[-0.03em]">
              How should we restore?
            </h1>
            <p className="max-w-prose text-[15px] leading-relaxed text-muted-foreground">
              Choose how the backup combines with your current data.
            </p>
          </div>

          <div className="grid gap-3">
            <ModeCard
              active={mode === 'merge'}
              onClick={() => setMode('merge')}
              icon={<GitMerge className="size-5" />}
              title="Merge into current data"
              description="Import the backup alongside what's here. You'll review and resolve any conflicts before anything is written."
            />
            <ModeCard
              active={mode === 'replace'}
              onClick={() => setMode('replace')}
              icon={<Replace className="size-5" />}
              title="Replace everything"
              description="Delete the current data in the backed-up tables, then restore the backup exactly. Destructive — best for an empty instance."
              destructive
            />
          </div>

          <div className="flex justify-between gap-2.5">
            <Button variant="ghost" onClick={() => setStep('select-file')}>
              Back
            </Button>
            <Button onClick={runAnalyze}>
              Analyze backup
              <ArrowRight />
            </Button>
          </div>
        </div>
      )}

      {step === 'analyzing' && (
        <ProgressScreen
          mode="indeterminate"
          title="Analyzing backup"
          statuses={[
            'Reading the archive…',
            'Checking for conflicts…',
            'Comparing with your data…',
            'Preparing the plan…'
          ]}
        />
      )}

      {step === 'review' && analysis && (
        <div
          key="review"
          className="animate-in space-y-7 duration-300 ease-out fade-in slide-in-from-right-6"
        >
          <div className="space-y-2">
            <p className="lw-label lw-label-slashes">Restore</p>
            <h1 className="text-[28px] font-extrabold leading-tight tracking-[-0.03em]">
              Review
            </h1>
            <p className="max-w-prose text-[15px] leading-relaxed text-muted-foreground">
              Here’s what’s in this backup and how it compares with your data.
            </p>
          </div>

          {analysis.warnings.length > 0 && (
            <Alert
              variant="warning"
              role="status"
              className="space-y-2 text-[13px] leading-relaxed"
            >
              {analysis.warnings.map((warning, index) => (
                <p key={index} className="flex items-start gap-2.5">
                  <AlertTriangle
                    aria-hidden
                    className="mt-0.5 size-3.5 shrink-0 text-warning"
                  />
                  {warning}
                </p>
              ))}
            </Alert>
          )}

          <TableSummaryGrid
            tables={analysis.tables}
            replace={mode === 'replace'}
          />

          {isEmpty ? null : mode === 'replace' ? (
            <Alert
              variant="destructive"
              role="status"
              className="space-y-2 p-4"
            >
              <p className="flex items-center gap-2.5 text-[15px] font-semibold">
                <AlertTriangle aria-hidden className="size-4 text-danger" />
                Replace mode
              </p>
              <p className="text-sm leading-relaxed text-muted-foreground">
                The current contents of these tables will be{' '}
                <strong className="font-semibold text-foreground">
                  permanently deleted
                </strong>{' '}
                and replaced with the backup. This cannot be undone.
              </p>
            </Alert>
          ) : (
            <ConflictList
              conflicts={resolvableConflicts}
              resolutions={resolutions}
              onResolutionChange={(id, strategy) =>
                setResolutions(prev => ({ ...prev, [id]: strategy }))
              }
              defaultStrategy={defaultStrategy}
              onDefaultStrategyChange={setDefaultStrategy}
              onApplyDefaultToAll={() =>
                setResolutions(() => {
                  const next: Record<string, BackupResolutionStrategy> = {}
                  for (const conflict of resolvableConflicts) {
                    next[conflict.id] = conflict.allowedStrategies.includes(
                      defaultStrategy
                    )
                      ? defaultStrategy
                      : conflict.suggestedStrategy
                  }
                  return next
                })
              }
            />
          )}

          {/* A small floating bar: the one surface here that casts a shadow. */}
          <div className="lw-float sticky bottom-4 flex flex-col gap-3 rounded-2xl p-3 pl-5 sm:flex-row sm:items-center sm:justify-between sm:rounded-pill">
            {mode === 'merge' ? (
              <p
                aria-live="polite"
                className="text-[13px] tabular-nums text-muted-foreground"
              >
                <span className="font-semibold text-foreground">
                  {tally.willImport}
                </span>{' '}
                to import ·{' '}
                <span className="font-semibold text-foreground">
                  {tally.willSkip}
                </span>{' '}
                skipped · {tally.unchanged} unchanged
              </p>
            ) : (
              <p className="text-[13px] text-muted-foreground">
                {isEmpty
                  ? 'Nothing to restore.'
                  : 'Ready to replace and restore.'}
              </p>
            )}
            <div className="flex justify-end gap-2.5">
              <Button variant="ghost" onClick={() => setStep('choose-mode')}>
                Back
              </Button>
              <Button
                variant={mode === 'replace' ? 'destructive' : 'default'}
                disabled={isEmpty}
                onClick={() => setConfirmOpen(true)}
              >
                {mode === 'replace' ? 'Replace & restore' : 'Restore'}
              </Button>
            </div>
          </div>
        </div>
      )}

      {step === 'importing' && (
        <ProgressScreen
          mode="determinate"
          value={Math.min(uploadPct, 96)}
          title="Restoring your backup"
          statuses={[
            'Uploading…',
            'Restoring users…',
            'Restoring wallets & cards…',
            'Finalizing…'
          ]}
        />
      )}

      {step === 'result' && result && (
        <ResultSummary result={result} onDone={finish} />
      )}

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {mode === 'replace'
                ? 'Replace all data?'
                : 'Restore this backup?'}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {mode === 'replace'
                ? 'This permanently deletes the current data in the backed-up tables and replaces it with the backup. This cannot be undone.'
                : 'This writes to the live database and may overwrite existing records based on your choices.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={runImport}
              className={cn(
                mode === 'replace' && buttonVariants({ variant: 'destructive' })
              )}
            >
              {mode === 'replace' ? 'Delete & restore' : 'Restore'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </WizardShell>
  )
}

function ModeCard({
  active,
  onClick,
  icon,
  title,
  description,
  destructive = false
}: {
  active: boolean
  onClick: () => void
  icon: React.ReactNode
  title: string
  description: string
  destructive?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        'flex items-start gap-4 rounded-2xl p-5 text-left transition-[scale,background-color] active:scale-[0.985] active:duration-80',
        // The destructive choice lights in danger, not in the page's tone.
        active
          ? destructive
            ? 'lw-tint lw-tint-danger'
            : 'lw-tint'
          : 'bg-white/5 inset-ring inset-ring-white/8 hover:bg-white/8'
      )}
    >
      <span
        className={cn(
          'grid size-11 shrink-0 place-items-center rounded-lg',
          destructive
            ? 'bg-danger/16 text-danger'
            : 'bg-primary/16 text-tone-light'
        )}
      >
        {icon}
      </span>
      <div className="min-w-0 flex-1 space-y-1.5">
        <p className="text-base font-semibold leading-snug">{title}</p>
        <p className="text-sm leading-relaxed text-muted-foreground">
          {description}
        </p>
      </div>
      {/* The kit's radio mark: a ring that fills when chosen. */}
      <span
        aria-hidden
        className={cn(
          'mt-0.5 grid size-5 shrink-0 place-items-center rounded-full',
          active
            ? destructive
              ? 'bg-danger'
              : 'bg-tone-light'
            : 'inset-ring-[1.5px] inset-ring-white/30'
        )}
      >
        {active && (
          <span className="size-2 animate-pop rounded-full bg-lw-night" />
        )}
      </span>
    </button>
  )
}
