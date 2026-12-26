export const cashOut = {
  title: 'Cash out',
  homeCta: 'Cash out to a bank account (ARS)',
  amountLabel: 'Amount in pesos',
  amountPlaceholder: '10000',
  amountUnclear: 'That amount is not clear. Write it like 20000 or 20.000,50.',
  destinationLabel: 'CBU, CVU or alias',
  destinationPlaceholder: 'mi.alias.mp or 22 digits',
  destinationInvalid: 'Enter a 22-digit CBU/CVU or a 6–20 character alias',
  holderLabel: 'Account holder name',
  lookingUp: 'Looking up account…',
  notFound: 'Account not found',
  bank: (bank: string) => `Bank: ${bank}`,
  providerLabel: 'Provider',
  quoting: 'Getting quotes…',
  noProviders: 'No cash-out provider is available right now.',
  quoteSats: (sats: string) => `${sats} sats`,
  minimum: (ars: string) => `Minimum ${ars}`,
  needsCbu: 'Needs a CBU/CVU',
  unavailable: 'Unavailable',
  continue: 'Continue',
  creating: 'Preparing order…',
  youPay: 'You pay',
  theyReceive: 'They receive',
  to: 'To',
  via: 'Via',
  pay: (sats: string) => `Pay ${sats} sats`,
  paying: 'Paying…',
  noWallet: 'Connect a wallet to cash out.',
  paymentFailed: 'Payment failed',
  proofPending:
    'You already paid this order, but it does not show the payment yet. Check the payment to send its proof from your wallet.',
  proofMissing: 'Your wallet did not answer with the proof of the payment',
  proofFailed: 'Could not send the proof of the payment',
  createFailed: 'Could not create the order',
  status: {
    PENDING: 'Transfer in progress',
    COMPLETED: 'Pesos sent',
    FAILED: 'Transfer failed',
    EXPIRED: 'Order expired',
    CANCELED: 'Order canceled'
  },
  pendingBody:
    'Your sats were sent. The bank transfer usually lands within minutes.',
  completedBody: 'The bank transfer was completed.',
  failedBody:
    'The provider reported a failure. Contact the community admin with the order id below.',
  expiredBody:
    'The order was closed and we saw no payment for it. If you did pay it, contact the community admin with the order id below.',
  closedBody:
    'We saw your payment, but the provider has not confirmed the transfer. Contact the community admin with the order id below.',
  uncheckedBody:
    'We could not check whether this order was paid. If you did pay it, contact the community admin with the order id below.',
  depositBody:
    'This order is closed, but we saw a deposit for it. Contact the community admin with the order id below.',
  orderExpired:
    'This order has expired. Get a new one to pay at the current rate.',
  newOrder: 'New order',
  reviewTitle: 'Transfer needs review',
  orderId: 'Order id',
  onchain: {
    payWith: 'Pay with',
    lightning: 'Lightning',
    onchain: 'Onchain',
    payjoin: 'Use payjoin',
    payjoinHint:
      'Bull Bitcoin adds its own input to your transaction, which breaks common chain-analysis assumptions. Wallets without payjoin just send normally.',
    sendExactly: 'Send exactly this amount to the address below.',
    address: 'Address',
    amount: 'Amount',
    scanHint:
      'Scan with any Bitcoin wallet. This screen updates once Bull Bitcoin sees the transaction.',
    payjoinOn: 'Payjoin enabled',
    usdt: 'USDT',
    usdtNetwork: 'Network',
    usdtWarning: (network: string) =>
      `Send only USDT on ${network} — other tokens or networks are lost. Wapu wires the pesos as soon as it lands.`,
    usdtWatching: (network: string) => `Watching ${network} for your deposit…`,
    usdtDetected: (amount: string, confirmations: number) =>
      `${amount} USDT received · ${confirmations} confirmation${confirmations === 1 ? '' : 's'}`,
    usdtShort: (missing: string) =>
      `${missing} USDT short — send the rest to the same address.`,
    usdtConfirming: 'Waiting for Wapu to confirm it…',
    viewTx: 'View transaction'
  },
  bullOnly: 'Lightning only',
  wapuOnly: 'No USDT',
  quoteUsdt: (usdt: string) => `${usdt} USDT`,
  pendingBodyUsdt:
    'Wapu received your USDT. The bank transfer usually lands within minutes.',
  sendBefore: (when: string) => `Send before ${when}`,
  waitingTx: 'Waiting for your transaction…',
  receipt: 'View receipt',
  done: 'Done'
}
