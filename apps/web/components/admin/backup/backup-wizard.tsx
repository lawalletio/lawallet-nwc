'use client'

import { useState } from 'react'
import { AlertCircle, Check, Download, Lock, ShieldAlert } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Alert } from '@/components/ui/alert'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { WizardShell } from '@/components/admin/backup/wizard-shell'
import { ProgressScreen } from '@/components/admin/backup/progress-screen'
import { CategorySelector } from '@/components/admin/backup/category-selector'
import {
  BACKUP_CATEGORIES,
  type BackupCategory
} from '@/lib/client/backup-types'
import {
  type ExportedBackup,
  downloadBlob,
  useBackup
} from '@/lib/client/hooks/use-backup'

const STEPS = [
  { key: 'select', label: 'Select data' },
  { key: 'generating', label: 'Generating' },
  { key: 'done', label: 'Done' }
]

type Step = 'select' | 'generating' | 'done'

const MIN_PASSWORD = 8

/** Export flow: pick categories → (optionally encrypt) → download the archive. */
export function BackupWizard({ onClose }: { onClose: () => void }) {
  const { exportBackup } = useBackup()
  const [step, setStep] = useState<Step>('select')
  const [selected, setSelected] = useState<Set<BackupCategory>>(
    () => new Set(BACKUP_CATEGORIES.filter(c => c.defaultOn).map(c => c.key))
  )
  const [encrypt, setEncrypt] = useState(false)
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [exported, setExported] = useState<ExportedBackup | null>(null)

  const currentIndex = step === 'select' ? 0 : step === 'generating' ? 1 : 2

  function toggle(key: BackupCategory, on: boolean) {
    setSelected(prev => {
      const next = new Set(prev)
      if (on) next.add(key)
      else next.delete(key)
      return next
    })
  }

  const passwordValid =
    !encrypt ||
    (password.length >= MIN_PASSWORD && password === confirmPassword)
  const canGenerate = selected.size > 0 && passwordValid

  async function handleGenerate() {
    setStep('generating')
    try {
      const result = await exportBackup(
        [...selected],
        encrypt ? password : undefined
      )
      setExported(result)
      downloadBlob(result.blob, result.filename)
      setStep('done')
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Export failed')
      setStep('select')
    }
  }

  return (
    <WizardShell
      steps={STEPS}
      currentIndex={currentIndex}
      onClose={onClose}
      closeDisabled={step === 'generating'}
    >
      {step === 'select' && (
        <div
          key="select"
          className="animate-in space-y-7 duration-300 ease-out fade-in slide-in-from-right-6"
        >
          <div className="space-y-2">
            <p className="lw-label lw-label-slashes">Backup</p>
            <h1 className="text-[28px] font-extrabold leading-tight tracking-[-0.03em]">
              Create a backup.
            </h1>
            <p className="max-w-prose text-[15px] leading-relaxed text-muted-foreground">
              Choose what to include. Everything is exported with its
              relationships intact.
            </p>
          </div>

          <Alert
            variant="warning"
            role="status"
            className="text-sm leading-relaxed"
          >
            <ShieldAlert aria-hidden className="size-4" />
            <p>
              This archive contains sensitive secrets (wallet connections, card
              keys, tokens). Store it securely — or encrypt it below.
            </p>
          </Alert>

          <CategorySelector selected={selected} onToggle={toggle} />

          <div className="lw-inset space-y-4 rounded-xl p-4">
            <div className="flex items-center justify-between gap-4">
              <Label
                htmlFor="encrypt"
                className="flex items-center gap-2.5 text-[15px] font-semibold"
              >
                <Lock aria-hidden className="size-4 text-tone-light" />
                Encrypt with a password
              </Label>
              <Switch
                id="encrypt"
                checked={encrypt}
                onCheckedChange={setEncrypt}
              />
            </div>
            {encrypt && (
              <div className="grid animate-field-in gap-3 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label
                    htmlFor="pw"
                    className="text-[13px] text-muted-foreground"
                  >
                    Password
                  </Label>
                  <Input
                    id="pw"
                    type="password"
                    value={password}
                    onChange={e => setPassword(e.target.value)}
                    placeholder="At least 8 characters"
                  />
                </div>
                <div className="space-y-2">
                  <Label
                    htmlFor="pw2"
                    className="text-[13px] text-muted-foreground"
                  >
                    Confirm
                  </Label>
                  <Input
                    id="pw2"
                    type="password"
                    value={confirmPassword}
                    onChange={e => setConfirmPassword(e.target.value)}
                    placeholder="Re-enter password"
                  />
                </div>
                {password.length > 0 && password.length < MIN_PASSWORD && (
                  <p className="flex items-center gap-1.5 text-[13px] text-danger sm:col-span-2">
                    <AlertCircle aria-hidden className="size-3.5 shrink-0" />
                    Password must be at least {MIN_PASSWORD} characters.
                  </p>
                )}
                {confirmPassword.length > 0 && password !== confirmPassword && (
                  <p className="flex items-center gap-1.5 text-[13px] text-danger sm:col-span-2">
                    <AlertCircle aria-hidden className="size-3.5 shrink-0" />
                    Passwords don’t match.
                  </p>
                )}
              </div>
            )}
          </div>

          <div className="flex justify-end gap-2.5">
            <Button variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button onClick={handleGenerate} disabled={!canGenerate}>
              <Download />
              Create backup
            </Button>
          </div>
        </div>
      )}

      {step === 'generating' && (
        <ProgressScreen
          mode="indeterminate"
          title="Creating your backup"
          statuses={[
            'Reading users…',
            'Collecting cards & designs…',
            'Packing settings…',
            'Compressing archive…',
            encrypt ? 'Encrypting…' : 'Finalizing…'
          ]}
        />
      )}

      {step === 'done' && exported && (
        <div
          key="done"
          className="flex animate-fade-in flex-col items-center gap-6 py-10 text-center"
        >
          <span className="grid size-16 animate-pop place-items-center rounded-full bg-success/14 text-success">
            <Check aria-hidden className="size-8" strokeWidth={2.5} />
          </span>
          <div className="space-y-2">
            <h1 className="text-[28px] font-extrabold leading-tight tracking-[-0.03em]">
              Backup ready.
            </h1>
            <p className="text-[15px] leading-relaxed text-muted-foreground">
              Your download should have started. Keep this file somewhere safe.
            </p>
            <p className="break-all font-mono text-xs text-subtle">
              {exported.filename}
            </p>
          </div>
          <div className="flex flex-wrap justify-center gap-2.5">
            <Button
              variant="secondary"
              onClick={() => downloadBlob(exported.blob, exported.filename)}
            >
              <Download />
              Download again
            </Button>
            <Button onClick={onClose}>Done</Button>
          </div>
        </div>
      )}
    </WizardShell>
  )
}
