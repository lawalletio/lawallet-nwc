import * as React from 'react'
import Link from 'next/link'
import { cva, type VariantProps } from 'class-variance-authority'
import { ChevronRight, ExternalLink } from 'lucide-react'

import { cn } from '@/lib/utils'

// A row that goes somewhere. Hover lifts the rim to white 14% by fading a
// brighter rim in over the resting one (opacity, not box-shadow), and nudges
// the chevron along.
const linkCardVariants = cva(
  'group relative flex min-h-16 items-center justify-between gap-4 rounded-2xl p-4 transition-[scale,background-color] after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:opacity-0 after:inset-ring after:inset-ring-input after:transition-opacity hover:after:opacity-100 active:scale-[0.985] active:duration-80',
  {
    variants: {
      type: {
        default: 'lw-card',
        outline: 'inset-ring inset-ring-border hover:bg-white/5'
      }
    },
    defaultVariants: {
      type: 'default'
    }
  }
)

export interface LinkCardProps
  extends
    Omit<React.AnchorHTMLAttributes<HTMLAnchorElement>, 'type' | 'title'>,
    VariantProps<typeof linkCardVariants> {
  href: string
  title?: React.ReactNode
  description?: React.ReactNode
}

const LinkCard = React.forwardRef<HTMLAnchorElement, LinkCardProps>(
  ({ className, href, type, title, description, children, ...props }, ref) => {
    const Icon = type === 'outline' ? ExternalLink : ChevronRight

    return (
      <Link
        ref={ref}
        href={href}
        className={cn(linkCardVariants({ type }), className)}
        {...props}
      >
        <div className="flex flex-col gap-1 min-w-0">
          {children ?? (
            <>
              {title && <LinkCardTitle>{title}</LinkCardTitle>}
              {description && (
                <LinkCardDescription>{description}</LinkCardDescription>
              )}
            </>
          )}
        </div>
        <Icon className="size-4 shrink-0 text-subtle transition-[translate,color] group-hover:translate-x-0.5 group-hover:text-foreground" />
      </Link>
    )
  }
)
LinkCard.displayName = 'LinkCard'

function LinkCardTitle({
  className,
  ...props
}: React.HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      className={cn(
        'text-[15px] font-semibold leading-snug text-foreground',
        className
      )}
      {...props}
    />
  )
}
LinkCardTitle.displayName = 'LinkCardTitle'

function LinkCardDescription({
  className,
  ...props
}: React.HTMLAttributes<HTMLSpanElement>) {
  return (
    <span
      className={cn(
        'text-[13px] leading-snug text-muted-foreground',
        className
      )}
      {...props}
    />
  )
}
LinkCardDescription.displayName = 'LinkCardDescription'

export { LinkCard, LinkCardTitle, LinkCardDescription, linkCardVariants }
