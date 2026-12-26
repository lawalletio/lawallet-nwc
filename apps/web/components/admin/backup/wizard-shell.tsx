'use client'

import { type ReactNode, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { BrandLogotype } from '@/components/ui/brand-logotype'
import {
  WizardStepper,
  type StepperStep
} from '@/components/admin/backup/wizard-stepper'

/**
 * Full-screen overlay chrome shared by both wizards: brand + close button, the
 * step indicator, and a scrollable content column. Moves focus to the content
 * on each step change and wires Escape-to-close (guarded while busy).
 *
 * Portalled to <body>: the admin shell's content column is its own stacking
 * context, so a `fixed` overlay rendered inside it sits under the sidebar and
 * the mobile nav bar. The wizards only mount after a click, so `document` is
 * always there.
 */
export function WizardShell({
  steps,
  currentIndex,
  onClose,
  closeDisabled = false,
  children
}: {
  steps: StepperStep[]
  currentIndex: number
  onClose: () => void
  closeDisabled?: boolean
  children: ReactNode
}) {
  const contentRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    contentRef.current?.focus()
  }, [currentIndex])

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      // A dialog or menu open over the wizard has already used this Escape.
      if (event.key === 'Escape' && !event.defaultPrevented && !closeDisabled)
        onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [closeDisabled, onClose])

  return createPortal(
    // lw-backdrop-soft: the page's light, one static glow from above the top
    // edge. The root is fixed with a z-index, so the light's -1 layer paints
    // above its Night background.
    <div
      className="lw-backdrop-soft fixed inset-0 z-50 flex animate-fade flex-col bg-background"
      role="dialog"
      aria-modal="true"
    >
      <header className="relative flex h-16 shrink-0 items-center justify-between pl-4 pr-2 sm:pl-6 sm:pr-4">
        <BrandLogotype width={100} height={24} className="h-6 w-auto" />
        <Button
          variant="ghost"
          size="icon"
          onClick={onClose}
          disabled={closeDisabled}
          aria-label="Close"
        >
          <X className="size-5" />
        </Button>
      </header>

      <div className="relative shrink-0 border-b border-white/6">
        <div className="mx-auto w-full max-w-2xl px-4 py-5 sm:px-6 sm:py-6">
          <WizardStepper steps={steps} currentIndex={currentIndex} />
        </div>
      </div>

      <div className="relative flex-1 overflow-y-auto">
        {/* Focus lands here on each step so a screen reader starts at the
            new step; it is not a control, so it shows no focus ring. */}
        <div
          ref={contentRef}
          tabIndex={-1}
          className="mx-auto w-full max-w-2xl px-4 pb-28 pt-8 outline-hidden sm:px-6 sm:pb-32 sm:pt-10"
        >
          {children}
        </div>
      </div>
    </div>,
    document.body
  )
}
