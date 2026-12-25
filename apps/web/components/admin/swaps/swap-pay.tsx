'use client'

import { useMemo, useState, useSyncExternalStore } from 'react'
import Link from 'next/link'
import { Puzzle, QrCode, Wallet } from 'lucide-react'
import { QRCodeSVG } from '@/components/ui/qr-code'
import { useAuth } from '@/components/admin/auth-context'
import { Badge } from '@/components/ui/badge'
import { CopyButton } from '@/components/ui/copy-button'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { invalidateApiPath } from '@/lib/client/hooks/use-api'
import {
  useRemoteWalletBalance,
  useRemoteWallets
} from '@/lib/client/hooks/use-remote-wallets'
import { payInvoice } from '@/lib/client/nwc'
import { PaymentUnconfirmedError } from '@/lib/client/nwc/errors'
import { lookupPayment, payWithWebLn } from '@/lib/client/nwc/pay'
import { useUnresolvedPayments } from '@/lib/client/hooks/use-unresolved-payment'
import {
  unresolvedPayments,
  wasInvoicePaid,
  type UnresolvedPayment
} from '@/lib/client/nwc/unresolved-payments'
import { cn } from '@/lib/utils'
import { formatSats, type Swap } from './swap-shared'

const noop = () => () => {}
/** Re-read on every render, so a late-injecting extension still shows up. */
const useHasWebLn = () =>
  useSyncExternalStore(
    noop,
    () => !!window.webln,
    () => false
  )

/** An NWC wallet id, the browser extension, or "show me the invoice". */
export const WEBLN = 'webln'
export const INVOICE = 'invoice'

/**
 * Pays a swap's invoice from one of the user's NWC wallets (primary by
 * default) or a WebLN extension, then proves it to the server with the
 * preimage. The INVOICE method pays nothing here — the user scans the QR.
 */
export function useSwapPayment(swap: Swap | null) {
  const amountSats = swap?.amountSats ?? null
  const { apiClient } = useAuth()
  const { data: wallets, loading: walletsLoading } = useRemoteWallets({
    status: 'ACTIVE'
  })
  const payable = useMemo(
    () => (wallets ?? []).filter(w => w.type === 'NWC'),
    [wallets]
  )
  const hasWebLn = useHasWebLn()
  const { account, to, check, dismiss } = useUnresolvedPayments()
  const [choice, setMethod] = useState<string | null>(null)
  const valid = (m: string | null) =>
    m === INVOICE || (m === WEBLN && hasWebLn) || payable.some(w => w.id === m)
  const fallback =
    payable.find(w => w.isDefault)?.id ??
    payable[0]?.id ??
    (walletsLoading && !wallets ? null : hasWebLn ? WEBLN : INVOICE)
  const method = valid(choice) ? choice : fallback
  const selectedWallet = payable.find(w => w.id === method) ?? null
  const { data: balance } = useRemoteWalletBalance(selectedWallet?.id ?? null)
  const insufficient =
    !!selectedWallet &&
    amountSats != null &&
    balance?.reachable !== false &&
    balance?.balanceSats != null &&
    balance.balanceSats < amountSats

  const connectionOf = async (walletId: string) =>
    (
      await apiClient.get<{ connectionString: string }>(
        `/api/remote-wallets/${walletId}/connection-string`
      )
    ).connectionString

  /** `onStep`: 1 connecting, 2 paying, 3 confirming. */
  async function pay(
    swap: Pick<Swap, 'id' | 'bolt11' | 'destination'>,
    onStep: (step: number) => void,
    again: string[]
  ) {
    const bolt11 = swap.bolt11
    if (!bolt11) throw new Error('This order is paid on-chain')
    let preimage = ''
    const options = {
      account,
      destination: swap.destination,
      orderId: swap.id,
      again
    }
    onStep(1)
    if (method === WEBLN) {
      const webln = window.webln
      if (!webln) throw new Error('No browser extension found')
      await webln.enable()
      onStep(2)
      ;({ preimage } = await payWithWebLn(webln, bolt11, options).catch(
        async err => {
          // An extension cannot be asked again; the order's provider can.
          const record = unresolvedPayments(account).findLast(
            p => p.orderId === swap.id
          )
          const paid =
            err instanceof PaymentUnconfirmedError && record
              ? await check(record).catch(() => null)
              : null
          if (!paid) throw err
          return paid
        }
      ))
    } else if (selectedWallet) {
      const connectionString = await connectionOf(selectedWallet.id)
      onStep(2)
      ;({ preimage } = await payInvoice(connectionString, bolt11, undefined, {
        ...options,
        walletId: selectedWallet.id
      }))
    } else {
      throw new Error('Choose a wallet first')
    }
    onStep(3)
    // Paid either way; the tracker offers to send a proof that fails here.
    // Without a preimage it was the provider who said so.
    if (preimage) {
      await apiClient
        .post(`/api/wallet/swaps/${swap.id}/paid`, { preimage })
        .catch(() => {})
    }
    invalidateApiPath('/api/wallet/swaps')
  }

  /**
   * Looks for the proof of an invoice already paid in every wallet, and sends it
   * to the order. False when none of them has it; it never pays.
   */
  async function sendProof(orderId: string, paymentHash: string) {
    const proofs = await Promise.all(
      payable.map(async w => {
        try {
          const answer = await lookupPayment(
            await connectionOf(w.id),
            paymentHash
          )
          return answer.state === 'paid' ? answer.result.preimage : null
        } catch {
          return null
        }
      })
    )
    const preimage = proofs.find(Boolean)
    if (!preimage) return false
    await apiClient.post(`/api/wallet/swaps/${orderId}/paid`, { preimage })
    invalidateApiPath('/api/wallet/swaps')
    return true
  }

  /** Whether the payment without an outcome to this destination was made. */
  async function checkUnresolved(payment: UnresolvedPayment) {
    const paid = await check(payment)
    invalidateApiPath('/api/wallet/swaps')
    return paid !== null
  }

  return {
    wallets,
    walletsLoading,
    payable,
    hasWebLn,
    method,
    setMethod,
    selectedWallet,
    /** Human name of what pays, for progress copy. */
    payerName:
      method === WEBLN ? 'your extension' : (selectedWallet?.name ?? 'wallet'),
    balance,
    insufficient,
    /** A payment without an outcome to where this swap goes. */
    unresolved: to(swap?.destination, swap?.id),
    checkUnresolved,
    dismiss,
    /** The hash of an invoice that this browser paid, whatever the order says. */
    paidHash:
      swap?.paymentHash && wasInvoicePaid(swap.paymentHash)
        ? swap.paymentHash
        : null,
    sendProof,
    /** A pay button can fire (INVOICE never does — the user scans). */
    canPay: method === WEBLN || (!!selectedWallet && !insufficient),
    pay
  }
}

export type SwapPayment = ReturnType<typeof useSwapPayment>

/**
 * "Pay from" dropdown: NWC wallets, the browser extension when one is
 * present, or the raw invoice as a QR for any other wallet.
 */
export function WalletPicker({
  payment,
  bolt11
}: {
  payment: SwapPayment
  /** Shown as a QR when the user picks "Show invoice". */
  bolt11?: string | null
}) {
  const {
    wallets,
    walletsLoading,
    payable,
    hasWebLn,
    method,
    setMethod,
    selectedWallet,
    balance,
    insufficient
  } = payment
  return (
    <div className="flex flex-col gap-2">
      <Label>Pay from</Label>
      {walletsLoading && !wallets ? (
        <Skeleton className="h-[50px] w-full rounded-xl" />
      ) : (
        <Select value={method ?? undefined} onValueChange={setMethod}>
          <SelectTrigger>
            <SelectValue placeholder="Choose how to pay" />
          </SelectTrigger>
          <SelectContent>
            {payable.length > 0 && (
              <>
                <SelectGroup>
                  <SelectLabel>Remote wallets</SelectLabel>
                  {payable.map(w => (
                    <SelectItem
                      key={w.id}
                      value={w.id}
                      className="[&>span:last-child]:flex-1"
                    >
                      <span className="flex items-center gap-2">
                        <Wallet
                          className="size-4 text-muted-foreground"
                          aria-hidden
                        />
                        {w.name}
                        {w.isDefault && <Badge variant="tone">Primary</Badge>}
                        <WalletBalance id={w.id} />
                      </span>
                    </SelectItem>
                  ))}
                </SelectGroup>
                <SelectSeparator />
              </>
            )}
            <SelectGroup>
              <SelectLabel>Pay from this device</SelectLabel>
              {hasWebLn && (
                <SelectItem value={WEBLN}>
                  <span className="flex items-center gap-2">
                    <Puzzle
                      className="size-4 text-muted-foreground"
                      aria-hidden
                    />
                    Browser extension
                  </span>
                </SelectItem>
              )}
              <SelectItem value={INVOICE}>
                <span className="flex items-center gap-2">
                  <QrCode
                    className="size-4 text-muted-foreground"
                    aria-hidden
                  />
                  Show invoice
                </span>
              </SelectItem>
            </SelectGroup>
          </SelectContent>
        </Select>
      )}
      {selectedWallet && (
        <p
          className={cn(
            'text-xs tabular-nums',
            insufficient ? 'text-danger' : 'text-subtle'
          )}
        >
          {balance?.balanceSats != null && balance.reachable !== false
            ? `Balance: ${formatSats(balance.balanceSats)}${insufficient ? ' — not enough for this swap' : ''}`
            : 'Checking balance…'}
        </p>
      )}
      {!walletsLoading && payable.length === 0 && method !== INVOICE && (
        <p className="text-xs text-muted-foreground">
          No NWC wallet connected.{' '}
          <Link
            href="/admin/remote-wallets"
            className="font-medium text-tone-light underline-offset-4 hover:underline"
          >
            Connect one
          </Link>
        </p>
      )}
      {method === INVOICE && bolt11 && <InvoiceQr bolt11={bolt11} />}
    </div>
  )
}

/**
 * Right-aligned balance inside a dropdown row. Hidden in the trigger (which
 * clones the item text) — the selected wallet's balance already shows below.
 */
function WalletBalance({ id }: { id: string }) {
  const { data } = useRemoteWalletBalance(id)
  return (
    <span className="ml-auto hidden pl-4 text-xs font-normal tabular-nums text-muted-foreground in-[[role=option]]:inline">
      {data == null
        ? '…'
        : data.reachable === false
          ? 'Unreachable'
          : formatSats(data.balanceSats)}
    </span>
  )
}

/** The order invoice as a QR, for paying from any Lightning wallet. */
function InvoiceQr({ bolt11 }: { bolt11: string }) {
  return (
    <div className="flex animate-pop flex-col gap-4 pt-3">
      {/* White tile keeps it scannable on the dark theme; uppercase packs
          bolt11 into denser modules. */}
      <a
        href={`lightning:${bolt11}`}
        className="mx-auto block w-fit rounded-3xl bg-white p-4"
        aria-label="Open invoice in a Lightning wallet"
      >
        <QRCodeSVG value={bolt11.toUpperCase()} size={208} level="M" />
      </a>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded-xl bg-white/5 px-4 py-3 font-mono text-xs inset-ring inset-ring-input">
          {bolt11}
        </code>
        <CopyButton value={bolt11} label="Invoice" variant="secondary" />
      </div>
      <p className="text-center text-xs leading-relaxed text-subtle">
        Scan with any Lightning wallet. This page updates once the provider sees
        the payment.
      </p>
    </div>
  )
}
