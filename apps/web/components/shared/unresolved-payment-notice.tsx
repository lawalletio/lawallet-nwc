'use client'

import { useState } from 'react'
import { CircleAlert } from 'lucide-react'
import en from '@/lib/client/i18n/en'
import type { UnresolvedPayment } from '@/lib/client/nwc/unresolved-payments'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'

/**
 * A payment without an outcome. It offers to check it, and to pay again only
 * after a warning.
 */
export function UnresolvedPaymentNotice({
  payment,
  labels = en.shared.unresolvedPayment,
  onCheck,
  onPayAgain,
  payAgainDisabled
}: {
  payment: UnresolvedPayment
  /** English by default (admin). */
  labels?: typeof en.shared.unresolvedPayment
  /** Handles its own errors. */
  onCheck: () => Promise<void>
  onPayAgain?: () => void
  payAgainDisabled?: boolean
}) {
  const [checking, setChecking] = useState(false)
  const amount = payment.amountSats?.toLocaleString() ?? '?'

  async function check() {
    setChecking(true)
    await onCheck()
    setChecking(false)
  }

  return (
    <div className="flex animate-fade flex-col gap-3">
      <Alert variant="warning">
        <CircleAlert className="size-4" aria-hidden />
        <AlertTitle>{labels.title(amount)}</AlertTitle>
        <AlertDescription>{labels.body}</AlertDescription>
      </Alert>
      {/* Next to a form, the form keeps the screen's one primary button. */}
      <Button
        type="button"
        size="lg"
        variant={onPayAgain ? 'default' : 'secondary'}
        disabled={checking}
        onClick={check}
      >
        {checking && <Spinner size={16} className="text-current" />}
        {checking ? labels.checking : labels.check}
      </Button>
      {onPayAgain && (
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              disabled={checking || payAgainDisabled}
            >
              {labels.payAgain}
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{labels.confirmTitle}</AlertDialogTitle>
              <AlertDialogDescription>
                {labels.confirmBody(amount)}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{labels.cancel}</AlertDialogCancel>
              <AlertDialogAction onClick={onPayAgain}>
                {labels.payAgain}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  )
}
