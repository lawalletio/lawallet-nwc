'use client'

import React from 'react'

/**
 * Wrapper around content whose height changes as it swaps (the Wallet
 * detail dialog's receive / send sub-flows).
 *
 * It used to measure the content and transition the wrapper's `height`.
 * The brand kit animates opacity and transform only (never layout), so the
 * box now takes its new size at once and each sub-flow fades in on its own
 * (`animate-fade` on the step). Kept as a component so the call site and
 * the seam stay: a transform-only size transition, if one is ever wanted,
 * goes here.
 */
export function AutoHeight({
  children,
  className
}: {
  children: React.ReactNode
  className?: string
}) {
  return <div className={className}>{children}</div>
}
