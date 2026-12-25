'use client'

import { useEffect, useRef, useState } from 'react'
import { CircleAlert } from 'lucide-react'
import en from '@/lib/client/i18n/en'
import {
  unresolvedPayments,
  type UnresolvedPayment
} from '@/lib/client/nwc/unresolved-payments'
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

const sats = (payment: UnresolvedPayment) =>
  payment.amountSats?.toLocaleString() ?? '?'

/**
 * A payment without an outcome. It offers to check it, and only after a warning
 * to pay again or to take the user's word that it was not paid.
 */
export function UnresolvedPaymentNotice({
  payment,
  labels = en.shared.unresolvedPayment,
  onCheck,
  onPayAgain,
  payAgainDisabled,
  onDismiss
}: {
  payment: UnresolvedPayment
  /** English by default (admin). */
  labels?: typeof en.shared.unresolvedPayment
  /** Handles its own errors. */
  onCheck: () => Promise<void>
  /** Gets the attempts the user was warned of. */
  onPayAgain?: (warned: string[]) => void
  payAgainDisabled?: boolean
  /** Gets the payment the user was asked about. */
  onDismiss: (payment: UnresolvedPayment) => void
}) {
  const [checking, setChecking] = useState(false)
  // What the open dialog is about: another tab may pay before the user answers.
  const [asked, setAsked] = useState({ payment, attempts: [] as string[] })
  const ask = () =>
    setAsked({
      payment,
      attempts: unresolvedPayments(payment.account).flatMap(p => p.attempts)
    })
  const notice = useRef<HTMLDivElement>(null)

  useEffect(() => {
    // It takes the place of the button that was pressed: keep the place.
    if (document.activeElement === document.body) {
      notice.current?.focus({ preventScroll: true })
    }
  }, [])

  async function check() {
    setChecking(true)
    await onCheck()
    setChecking(false)
  }

  return (
    <div
      ref={notice}
      tabIndex={-1}
      className="flex animate-fade flex-col gap-3 outline-none"
    >
      <Alert variant="warning">
        <CircleAlert className="size-4" aria-hidden />
        <AlertTitle>{labels.title(sats(payment))}</AlertTitle>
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
        <Confirm
          label={labels.payAgain}
          title={labels.confirmTitle}
          body={labels.confirmBody(sats(asked.payment))}
          cancel={labels.cancel}
          disabled={checking || payAgainDisabled}
          onOpen={ask}
          onConfirm={() => onPayAgain(asked.attempts)}
        />
      )}
      <Confirm
        label={labels.dismiss}
        title={labels.dismissTitle}
        body={labels.dismissBody(sats(asked.payment))}
        cancel={labels.cancel}
        disabled={checking}
        onOpen={ask}
        onConfirm={() => onDismiss(asked.payment)}
      />
    </div>
  )
}

function Confirm({
  label,
  title,
  body,
  cancel,
  disabled,
  onOpen,
  onConfirm
}: {
  label: string
  title: string
  body: string
  cancel: string
  disabled?: boolean
  onOpen: () => void
  onConfirm: () => void
}) {
  return (
    <AlertDialog onOpenChange={open => open && onOpen()}>
      <AlertDialogTrigger asChild>
        <Button type="button" variant="ghost" disabled={disabled}>
          {label}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{body}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{cancel}</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>{label}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
