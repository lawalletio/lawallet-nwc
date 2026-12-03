import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'

/**
 * shadcn/ui's class-name helper: combines `clsx` (conditional class lists) with
 * `tailwind-merge` (resolves conflicting Tailwind utilities, last one wins).
 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/**
 * Coerces any date-like input to a display string. Strings pass through
 * unchanged so already-formatted server values aren't reformatted client-side.
 */
export function formatDate(value: string | number | Date | undefined): string {
  if (!value) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number') return value.toString()
  if (value instanceof Date) return value.toLocaleDateString()
  return String(value)
}
