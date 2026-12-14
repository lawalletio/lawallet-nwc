'use client'

import { ShieldX } from 'lucide-react'
import { Role } from '@/lib/auth/permissions'
import { useAuth } from '@/components/admin/auth-context'
import { Spinner } from '@/components/ui/spinner'
import { CardEmulator } from '@/components/admin/emulator/card-emulator'

/**
 * `/admin/emulator` — a developer/test BoltCard emulator. ADMIN-only: it
 * exposes raw NTAG424 keys and lets you forge taps, so it's gated more tightly
 * than the rest of the dashboard (OPERATOR has card permissions but not this).
 */
export default function EmulatorPage() {
  const { status, role } = useAuth()

  if (status === 'loading') {
    return (
      <div className="flex min-h-[40vh] items-center justify-center">
        <Spinner size={24} className="text-muted-foreground" />
      </div>
    )
  }

  if (role !== Role.ADMIN) {
    return (
      <div className="flex min-h-[40vh] animate-fade flex-col items-center justify-center gap-4 px-6 text-center">
        <span className="flex size-14 items-center justify-center rounded-full bg-white/8 text-muted-foreground">
          <ShieldX className="size-6" aria-hidden />
        </span>
        <p className="text-sm text-muted-foreground">
          The card emulator is available to admins only.
        </p>
      </div>
    )
  }

  return <CardEmulator />
}
