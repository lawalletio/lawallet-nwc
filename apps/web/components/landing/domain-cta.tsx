'use client'

import { ArrowUpRight } from 'lucide-react'
import { CONTAINER } from '@/components/landing/section'
import { cn } from '@/lib/utils'

/**
 * Slim closing line that points operators to lawallet.io to spin up their own
 * Lightning domain / community instance. Opens in a new tab.
 */
export function DomainCta() {
  return (
    <section className={cn(CONTAINER, 'pb-16 md:pb-24 lg:pb-32')}>
      <a
        href="https://lawallet.io"
        target="_blank"
        rel="noopener noreferrer"
        className="group inline-flex min-h-11 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground transition-colors hover:text-foreground"
      >
        <span>Create your own Lightning domain with</span>
        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
          <span className="font-mono text-tone-light">lawallet.io</span>
          <ArrowUpRight className="size-4 shrink-0 transition-transform group-hover:-translate-y-0.5 group-hover:translate-x-0.5" />
        </span>
      </a>
    </section>
  )
}
