export const withdrawLink = {
  pageTitle: 'Claim your sats',
  eyebrow: 'Someone sent you sats',
  sats: 'sats',
  expiresIn: 'Expires in',
  loadFailed: 'We couldn’t load this link.',
  retry: 'Try again',
  methods: {
    wallet: 'LaWallet',
    paste: 'Address or invoice',
    nfc: 'Tap NFC',
    external: 'Other wallet'
  },
  wallet: {
    intro: 'Sign in or create a free wallet to receive these sats.',
    introNoPasskey:
      'This browser cannot create a passkey. Continue with a Nostr key, or open this page in Safari or Chrome.',
    working: 'Signing in…',
    create: 'Create & claim',
    receiveInto: 'Receive into',
    primary: 'Primary',
    noWallet: 'We’ll set up a wallet for you when you claim.',
    claim: (sats: string) => `Claim ${sats} sats`,
    loadingWallets: 'Loading your wallets…',
    newKeyBody:
      'Save it somewhere safe. It is the only way back into your wallet and these sats.'
  },
  paste: {
    label: 'Lightning address or invoice',
    placeholder: 'you@wallet.com or lnbc…',
    hint: (sats: string) =>
      `An invoice must be for exactly ${sats} sats. Addresses get one automatically.`,
    claim: 'Claim',
    scan: 'Scan a QR code',
    unsupported:
      'Paste a Lightning address (name@domain) or a Lightning invoice.',
    payingLink:
      'That’s a link that pays out. Paste a Lightning address or invoice that receives.'
  },
  nfc: {
    intro:
      'Tap an NFC tag or sticker that holds your Lightning address or invoice.',
    start: 'Start scanning',
    scanning: 'Hold the tag to the back of your phone…',
    cancel: 'Cancel',
    cardPays:
      'That card pays out and can’t receive. Tap a tag with your Lightning address.',
    nothing: 'No Lightning address or invoice on that tag.',
    denied:
      'NFC permission is blocked. Allow it in your browser settings or paste an address instead.',
    unsupported: 'NFC isn’t available on this device.',
    failed: 'Couldn’t read the tag. Try again or paste an address.',
    found: (value: string) => `Found ${value}`
  },
  external: {
    intro:
      'Scan with any Lightning wallet that supports LNURL-withdraw. This page updates when the sats are sent.',
    open: 'Open in wallet'
  },
  claiming: 'Sending your sats…',
  pending: {
    title: 'Payment not confirmed yet',
    body: 'It usually takes seconds, but it can take a day or more. You don’t need to do anything: this page updates by itself, and you can close it.'
  },
  paid: {
    title: 'Sats received.',
    body: (sats: string) => `${sats} sats are on their way to your wallet.`,
    openWallet: 'Open wallet'
  },
  claimed: {
    title: 'Already claimed',
    body: 'These sats were already claimed. Each link works only once.'
  },
  justClaimed: {
    title: 'Already claimed',
    body: 'These sats were just claimed. If it was you, they are in the wallet you chose.'
  },
  expired: {
    title: 'This link expired',
    body: 'It wasn’t claimed in time. Ask the sender for a new one.'
  },
  revoked: {
    title: 'Link cancelled',
    body: 'The sender took these sats back before anyone claimed them.'
  },
  notFound: {
    title: 'Link not found',
    body: 'Check the link, or ask the sender for a new one.'
  },
  errors: {
    INVALID_INVOICE: 'That invoice isn’t valid.',
    WRONG_AMOUNT: (sats: string) =>
      `The invoice must be for exactly ${sats} sats.`,
    WRONG_NETWORK: 'That invoice is for a different Bitcoin network.',
    INVOICE_EXPIRED: 'That invoice has expired. Create a new one.',
    INVOICE_ALREADY_USED: 'That invoice was already used. Create a new one.',
    SAME_WALLET: 'Pick a different wallet: this one is paying the link.',
    DESTINATION_FAILED:
      'We couldn’t get an invoice from that address. Check it and try again.',
    UNAVAILABLE:
      'This link can’t be paid right now. Nothing was sent. Try again later.',
    RATE_LIMITED: 'Too many attempts. Wait a minute and try again.',
    generic: 'Something went wrong. Nothing was sent. Try again.',
    unknownOutcome:
      'We lost the answer to your claim, so we don’t know yet if it went through. This page keeps checking.',
    notClaimed: 'Your claim didn’t go through. Nothing was sent. Try again.'
  }
}
