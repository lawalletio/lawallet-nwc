import { ArrowLeftRight } from 'lucide-react'

export function SwapsUnavailable() {
  return (
    <div className="mx-auto flex max-w-md animate-fade flex-col items-center gap-4 rounded-3xl border border-dashed border-input px-6 py-14 text-center">
      <span className="flex size-14 items-center justify-center rounded-full bg-white/8 text-muted-foreground">
        <ArrowLeftRight className="size-6" aria-hidden />
      </span>
      <p className="text-2xl font-extrabold tracking-tight">
        Swaps are not available.
      </p>
      <p className="text-sm text-muted-foreground">
        An administrator needs to enable Bull Bitcoin or Wapu in Integrations.
      </p>
    </div>
  )
}
