'use client'

import { PageTone } from '@/components/ui/page-tone'
import Link from 'next/link'
import { useParams, useRouter } from 'next/navigation'
import { ArrowLeft } from 'lucide-react'
import { AdminTopbar } from '@/components/admin/admin-topbar'
import { SwapTracker } from '@/components/admin/swaps/swap-tracker'

export default function SwapDetailPage() {
  const router = useRouter()
  const { id } = useParams<{ id: string }>()

  return (
    <div className="flex flex-col">
      <PageTone tone="usdt" />
      <AdminTopbar
        type="subpage"
        title="Swap"
        subtitle="Live status of this transfer."
        onBack={() => router.push('/admin/swaps')}
      />
      <div className="px-4 py-6 sm:px-6">
        {/* Shown whatever the provider settings say: they only decide whether a
            new swap can be started, and this one may be on its way. */}
        <div className="mx-auto flex w-full max-w-5xl flex-col gap-4">
          <Link
            href="/admin/swaps"
            // The phone top bar already carries Back.
            className="-my-2 hidden min-h-11 w-fit items-center gap-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground md:inline-flex"
          >
            <ArrowLeft className="size-4" />
            Swaps
          </Link>
          <SwapTracker
            key={id}
            swapId={id}
            onNew={() => router.push('/admin/swaps?new=1')}
          />
        </div>
      </div>
    </div>
  )
}
