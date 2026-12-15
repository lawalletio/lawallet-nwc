import * as React from 'react'

import { cn } from '@/lib/utils'

// The same glass field as Input, grown to a block of text.
const Textarea = React.forwardRef<
  HTMLTextAreaElement,
  React.ComponentProps<'textarea'>
>(({ className, ...props }, ref) => {
  return (
    <textarea
      className={cn(
        'lw-field flex min-h-24 w-full rounded-xl px-4 py-3 text-[15px] leading-normal text-foreground placeholder:text-subtle disabled:cursor-not-allowed disabled:opacity-40',
        className
      )}
      ref={ref}
      {...props}
    />
  )
})
Textarea.displayName = 'Textarea'

export { Textarea }
