'use client'

import {
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode
} from 'react'
import { cn } from '@/lib/utils'

/** The kit's web container: 1152px, side padding 16 / 24 / 32. */
export const CONTAINER = 'mx-auto w-full max-w-[1152px] px-4 sm:px-6 lg:px-8'

/**
 * Rises in once, the first time it scrolls into view. `index` staggers
 * siblings 80ms apart, five at most; the rest arrive with the fifth.
 * Visible in the server HTML: only a block still below the fold is hidden,
 * and only once scripts run, so no JS (or slow hydration) never blanks it.
 */
export function Reveal({
  index = 0,
  className,
  style,
  ...props
}: ComponentProps<'div'> & { index?: number }) {
  const ref = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<'idle' | 'hidden' | 'shown'>('idle')

  useEffect(() => {
    const node = ref.current
    if (
      !node ||
      typeof IntersectionObserver === 'undefined' ||
      node.getBoundingClientRect().top < window.innerHeight
    ) {
      return
    }
    setState('hidden')
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return
        setState('shown')
        observer.disconnect()
      },
      { rootMargin: '0px 0px -10% 0px' }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  return (
    <div
      ref={ref}
      className={cn(
        state === 'hidden' && 'opacity-0',
        state === 'shown' && 'animate-rise',
        className
      )}
      style={{ animationDelay: `${Math.min(index, 4) * 80}ms`, ...style }}
      {...props}
    />
  )
}

/**
 * One landing section: a hairline, then eyebrow, headline, lead and ONE
 * content pattern. Left aligned: only the hero is centred.
 */
export function Section({
  eyebrow,
  title,
  lead,
  className,
  children,
  ...props
}: Omit<ComponentProps<'section'>, 'title'> & {
  eyebrow: string
  title: ReactNode
  lead: ReactNode
}) {
  return (
    <section className={cn('border-t lw-hairline', className)} {...props}>
      <div className={cn(CONTAINER, 'py-16 md:py-24 lg:py-32')}>
        <Reveal className="max-w-2xl">
          <p className="lw-label lw-label-slashes">{eyebrow}</p>
          <h2 className="lw-headline mt-5 text-balance">{title}</h2>
          <p className="mt-5 text-lg leading-normal text-muted-foreground md:text-xl">
            {lead}
          </p>
        </Reveal>
        <div className="mt-12 md:mt-16">{children}</div>
      </div>
    </section>
  )
}
