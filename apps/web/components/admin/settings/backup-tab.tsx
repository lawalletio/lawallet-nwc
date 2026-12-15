'use client'

import { type ReactNode, useState } from 'react'
import { Download, HardDriveDownload, Upload } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { SettingsPage } from '@/components/admin/settings/settings-layout'
import { BackupWizard } from '@/components/admin/backup/backup-wizard'
import { RestoreWizard } from '@/components/admin/backup/restore-wizard'

type ActiveWizard = null | 'export' | 'restore'

/** Settings ▸ Backup & restore tab: entry points for both wizards. */
export function BackupTab() {
  const [wizard, setWizard] = useState<ActiveWizard>(null)

  return (
    <SettingsPage>
      <header className="flex items-start gap-3.5 px-1 pb-2 pt-1">
        <span className="grid size-11 shrink-0 place-items-center rounded-lg bg-primary/16 text-tone-light">
          <HardDriveDownload className="size-5" />
        </span>
        <div className="min-w-0">
          <h2 className="text-xl font-semibold leading-snug tracking-tight">
            Backup &amp; restore
          </h2>
          <p className="mt-1 max-w-prose text-sm leading-relaxed text-muted-foreground">
            Export a complete, relationship-aware snapshot of this instance, or
            restore one into it.
          </p>
        </div>
      </header>

      <div className="grid gap-4 sm:grid-cols-2">
        <ActionCard
          icon={<Download className="size-5" />}
          title="Create backup"
          description="Download users, addresses, wallets, cards, settings and more as a single archive, optionally password-encrypted."
          actionLabel="Create backup"
          primary
          onClick={() => setWizard('export')}
        />
        <ActionCard
          icon={<Upload className="size-5" />}
          title="Restore backup"
          description="Upload an archive, review conflicts, and restore it, merging into your data or replacing it entirely."
          actionLabel="Restore backup"
          onClick={() => setWizard('restore')}
        />
      </div>

      {wizard === 'export' && <BackupWizard onClose={() => setWizard(null)} />}
      {wizard === 'restore' && (
        <RestoreWizard onClose={() => setWizard(null)} />
      )}
    </SettingsPage>
  )
}

function ActionCard({
  icon,
  title,
  description,
  actionLabel,
  primary,
  onClick
}: {
  icon: ReactNode
  title: string
  description: string
  actionLabel: string
  /** The tab's one primary action; the other card stays glass. */
  primary?: boolean
  onClick: () => void
}) {
  return (
    <Card>
      <CardContent className="flex h-full flex-col gap-5 p-6 sm:p-7">
        <span className="grid size-11 place-items-center rounded-lg bg-white/8 text-foreground">
          {icon}
        </span>
        <div className="flex-1 space-y-1.5">
          <h3 className="text-[17px] font-semibold leading-snug tracking-tight">
            {title}
          </h3>
          <p className="text-sm leading-relaxed text-muted-foreground">
            {description}
          </p>
        </div>
        <Button
          className="w-full"
          variant={primary ? 'default' : 'secondary'}
          onClick={onClick}
        >
          {actionLabel}
        </Button>
      </CardContent>
    </Card>
  )
}
