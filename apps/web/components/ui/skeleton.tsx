import { cn } from '@/lib/utils'

// The app's one loading placeholder: a white 7% bone that breathes. A group
// of bones pulses as one: put `animate-pulse` on the wrapper and
// `animate-none` on each Skeleton inside it, so a viewport runs one loop.
function Skeleton({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      // A stable hook for tests and parents: the look may change, this won't.
      data-slot="skeleton"
      className={cn('animate-pulse rounded-md bg-white/7', className)}
      {...props}
    />
  )
}

export { Skeleton }
