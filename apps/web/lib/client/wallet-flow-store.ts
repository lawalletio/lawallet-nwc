'use client'

import { useSyncExternalStore } from 'react'
import type { ParsedDestination } from './nwc/parse-destination'
import type { PaymentQuote } from './nwc/pay'
import type { LnurlWithdrawParams } from './lnurl-scan'

/**
 * State for the multi-step send/receive flows. Kept in a module-level store
 * (not URL params) so the `amount` page can read `recipient` without hoisting
 * every field into a query string. A full page refresh wipes state on
 * purpose — replaying a stale bolt11 or recipient is a footgun.
 */

export interface ResolvedRecipient {
  /** Original input the user typed. */
  raw: string
  destination: ParsedDestination
  /** Resolved LUD-16 profile (avatar, handle) if the recipient is a lightning address. */
  profile?: {
    name?: string
    image?: string | null
    description?: string | null
  }
}

export interface SendFlowResult {
  preimage: string
  feesPaidSats: number
  amountSats: number
  recipient: string
  /** Invoice payment hash when the quote decoded; null if the wallet omitted it. */
  paymentHash: string | null
  /** Lightning address, invoice memo, or other destination label. */
  destination: string | null
  comment: string | null
  /** Unix millis when the payment settled on this device. */
  settledAt: number
}

export interface SendFlowState {
  recipient: ResolvedRecipient | null
  amountSats: number | null
  comment: string
  result: SendFlowResult | null
  error: string | null
  /** A payment the wallet never confirmed, and the preview (`key`) it is of. */
  unconfirmed: { key: string; quote: PaymentQuote } | null
}

export interface ReceiveFlowState {
  amountSats: number | null
  description: string
  invoice: {
    bolt11: string
    paymentHash: string
    amountSats: number
    description: string
    expiresAt: number | null
  } | null
  settledPreimage: string | null
  /** Unix millis when the inbound payment settled on this device. */
  settledAt: number | null
  error: string | null
}

export interface WithdrawFlowState {
  /** Resolved LNURL-withdraw voucher the confirm screen claims against. */
  params: LnurlWithdrawParams | null
  amountSats: number | null
  /** Set once the incoming payment is observed (or the request is accepted). */
  result: {
    amountSats: number
    /** False when we accepted the request but never saw settlement in time. */
    settled: boolean
  } | null
  error: string | null
}

interface WalletFlowState {
  send: SendFlowState
  receive: ReceiveFlowState
  withdraw: WithdrawFlowState
}

const INITIAL_STATE: WalletFlowState = {
  send: {
    recipient: null,
    amountSats: null,
    comment: '',
    result: null,
    error: null,
    unconfirmed: null
  },
  receive: {
    amountSats: null,
    description: '',
    invoice: null,
    settledPreimage: null,
    settledAt: null,
    error: null
  },
  withdraw: {
    params: null,
    amountSats: null,
    result: null,
    error: null
  }
}

let state: WalletFlowState = INITIAL_STATE
const listeners = new Set<() => void>()

function emit() {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function getSnapshot(): WalletFlowState {
  return state
}

/**
 * SSR note: the module-level `state` is the same on server and client, and
 * React tolerates a shared server snapshot provided the value is stable.
 * Pages that read flow state are all client components so this runs on the
 * client only in practice.
 */
function getServerSnapshot(): WalletFlowState {
  return INITIAL_STATE
}

export function useSendFlow(): SendFlowState {
  return useSyncExternalStore(
    subscribe,
    () => getSnapshot().send,
    () => getServerSnapshot().send
  )
}

export function useReceiveFlow(): ReceiveFlowState {
  return useSyncExternalStore(
    subscribe,
    () => getSnapshot().receive,
    () => getServerSnapshot().receive
  )
}

export function useWithdrawFlow(): WithdrawFlowState {
  return useSyncExternalStore(
    subscribe,
    () => getSnapshot().withdraw,
    () => getServerSnapshot().withdraw
  )
}

export const sendActions = {
  setRecipient(recipient: ResolvedRecipient | null) {
    state = {
      ...state,
      // A new destination starts a new payment. A note from the previous
      // payee must not ride along onto an invoice or another address.
      send: { ...state.send, recipient, comment: '', error: null }
    }
    emit()
  },
  setAmount(amountSats: number | null) {
    state = { ...state, send: { ...state.send, amountSats, error: null } }
    emit()
  },
  setComment(comment: string) {
    state = { ...state, send: { ...state.send, comment } }
    emit()
  },
  setResult(result: SendFlowState['result']) {
    state = {
      ...state,
      send: { ...state.send, result, error: null, unconfirmed: null }
    }
    emit()
  },
  setError(error: string | null) {
    state = { ...state, send: { ...state.send, error } }
    emit()
  },
  setUnconfirmed(unconfirmed: SendFlowState['unconfirmed']) {
    state = { ...state, send: { ...state.send, unconfirmed } }
    emit()
  },
  reset() {
    state = { ...state, send: INITIAL_STATE.send }
    emit()
  }
}

export const receiveActions = {
  setAmount(amountSats: number | null) {
    state = {
      ...state,
      receive: { ...state.receive, amountSats, error: null }
    }
    emit()
  },
  setDescription(description: string) {
    state = { ...state, receive: { ...state.receive, description } }
    emit()
  },
  setInvoice(invoice: ReceiveFlowState['invoice']) {
    state = { ...state, receive: { ...state.receive, invoice, error: null } }
    emit()
  },
  markSettled(preimage: string, settledAt: number = Date.now()) {
    state = {
      ...state,
      receive: { ...state.receive, settledPreimage: preimage, settledAt }
    }
    emit()
  },
  setError(error: string | null) {
    state = { ...state, receive: { ...state.receive, error } }
    emit()
  },
  reset() {
    state = { ...state, receive: INITIAL_STATE.receive }
    emit()
  }
}

export const withdrawActions = {
  setParams(params: LnurlWithdrawParams | null) {
    state = {
      ...state,
      withdraw: {
        ...INITIAL_STATE.withdraw,
        params,
        // Default the amount to the max for fixed-amount vouchers; the confirm
        // screen overrides this when a range lets the user choose.
        amountSats: params ? params.maxWithdrawableSats : null
      }
    }
    emit()
  },
  setAmount(amountSats: number | null) {
    state = {
      ...state,
      withdraw: { ...state.withdraw, amountSats, error: null }
    }
    emit()
  },
  setResult(result: WithdrawFlowState['result']) {
    state = { ...state, withdraw: { ...state.withdraw, result, error: null } }
    emit()
  },
  setError(error: string | null) {
    state = { ...state, withdraw: { ...state.withdraw, error } }
    emit()
  },
  reset() {
    state = { ...state, withdraw: INITIAL_STATE.withdraw }
    emit()
  }
}

export function resetAllFlows() {
  state = INITIAL_STATE
  emit()
}
