export const settings = {
  title: 'Settings',
  account: 'Account',
  preferences: 'Preferences',
  support: 'Support',
  dangerZone: 'Danger zone',
  myCards: 'My cards',
  profile: 'Profile',
  profileScreen: {
    welcomeTitle: 'Set up your profile',
    welcomeBody: 'Pick a name and a photo so people recognize you.',
    changePhoto: 'Change photo',
    name: 'Name',
    namePlaceholder: 'e.g. Satoshi',
    about: 'About',
    aboutPlaceholder: 'A few words about you',
    save: 'Save profile',
    saving: 'Saving…',
    saved: 'Profile saved',
    saveFailed: 'Could not save your profile',
    unreadable:
      'We could not read your current profile, so nothing was changed. Try saving again.',
    otherKey:
      'This profile belongs to another key. Sign in with that key to edit it.',
    uploading: (pct: number) => `Uploading… ${pct}%`,
    uploadFailed: 'Upload failed',
    notImage: 'Please pick an image file',
    skip: 'Skip for now'
  },
  security: 'Security',
  remoteWallets: 'Remote wallets',
  language: 'Language',
  currencies: 'Currencies',
  paymentSound: 'Payment sound',
  helpCenter: 'Help center',
  reportBug: 'Report a bug',
  removeWallet: 'Remove wallet',
  removeWalletConfirm:
    'Remove this wallet from the device? You can sign back in with your private key.',
  communityBy: 'Community by LaWallet',
  version: (v: string) => `Version ${v}`,
  languageScreen: {
    automatic: 'Automatic',
    automaticHint: (name: string) => `Device language · ${name}`
  },
  cardsScreen: {
    enabledToast: (name: string) => `${name} enabled`,
    disabledToast: (name: string) => `${name} disabled`,
    updateFailed: 'Could not update this card',
    linkedToast: (name: string) => `${name} linked to this wallet`,
    linkFailed: 'Could not link this card',
    available: 'Available cards',
    linkToWallet: 'Link to this wallet',
    tapPayments: 'Tap payments',
    enable: (name: string) => `Enable ${name}`,
    disable: (name: string) => `Disable ${name}`,
    status: { Active: 'Active', Disabled: 'Disabled', Blocked: 'Blocked' },
    statusLabel: (status: string) => `Card status: ${status}`,
    loading: 'Loading cards',
    emptyTitle: 'No cards yet',
    emptyBody: 'Cards paired to your wallet will appear here.',
    manage: 'Manage cards',
    errorTitle: 'Cards unavailable',
    tryAgain: 'Try again in a moment.',
    fallbackName: 'Card',
    balanceSharing: {
      toggle: 'Show balance at checkout',
      hint: 'After a card tap, the point of sale can show your wallet balance. Turn it off to keep your balance private.',
      enabled: 'Balance shown at checkout',
      disabled: 'Balance hidden at checkout',
      failed: 'Could not update balance sharing'
    }
  },
  currenciesScreen: {
    title: 'Currency',
    activeAssets: 'Active assets',
    hint: 'Satoshi are your core assets. Add a reference currency to visualize the fiat value of your balance.',
    searchPlaceholder: 'Search currency...',
    available: 'Available references',
    noMatch: 'No matching currency.',
    alwaysActive: 'Always active',
    remove: (name: string) => `Remove ${name}`,
    reorder: (name: string) => `Reorder ${name}`,
    add: (name: string) => `Add ${name}`
  },
  passkeysScreen: {
    added: 'Passkey added',
    addFailed: 'Could not add passkey',
    renamed: 'Passkey renamed',
    renameFailed: 'Rename failed',
    deleted: 'Passkey deleted',
    deleteFailed: 'Delete failed',
    empty:
      'No passkeys yet. Add one to sign in with Face ID, Touch ID, or your device screen lock — no keys to paste.',
    lastUsed: (when: string) => `Last used ${when}`,
    addedAgo: (when: string) => `Added ${when}`,
    synced: 'Synced',
    waiting: 'Waiting for your device…',
    add: 'Add a passkey',
    manage: 'Manage passkey',
    name: 'Name',
    namePlaceholder: 'e.g. MacBook Touch ID',
    saveName: 'Save name',
    delete: 'Delete passkey',
    deleteOnlyTitle: 'Delete your only passkey?',
    deleteTitle: 'Delete this passkey?',
    deleteOnlyBody:
      'This is your only passkey. Its key stays derivable from the passkey itself, but make sure you can still sign in another way before removing it here.',
    deleteBody:
      'You can no longer sign in with this passkey after deleting it. The identity it derives stays linked to your account.',
    deleteConfirm: 'Delete',
    untitled: (date: string) => `Passkey · ${date}`
  },
  paymentSoundScreen: {
    successful: 'Successful payment',
    radioLabel: 'Successful payment sound',
    sounds: {
      chime: { label: 'Chime', description: 'Short tone' },
      bananero: { label: 'Sapeee', description: 'El Bananero' },
      off: { label: 'Off', description: 'No sound' }
    }
  },
  securityScreen: {
    npubCopied: 'npub copied',
    copyFailed: 'Could not copy npub',
    signerReady: 'Signer ready',
    signerUnavailable: 'Signer unavailable',
    removeConfirm: 'Remove this wallet from this device?',
    noSecret: 'No secret key is stored on this device',
    otherPasskey: 'That passkey opens a different account',
    publicKey: 'Public key',
    notSignedIn: 'Not signed in',
    role: 'Role',
    roles: {
      USER: 'User',
      VIEWER: 'Viewer',
      OPERATOR: 'Operator',
      ADMIN: 'Admin'
    } as Record<string, string>,
    unknown: 'Unknown',
    loginMethod: 'Login method',
    methods: {
      bunker: 'Bunker',
      extension: 'Extension',
      nsec: 'Private key',
      passkey: 'Passkey'
    },
    session: 'Session',
    signer: 'Signer',
    active: 'Active',
    sessionLocked: 'Locked',
    signerLocked: 'Locked',
    unlocked: 'Unlocked',
    verifySigner: 'Verify signer',
    passkeys: 'Passkeys',
    connectedApps: 'Connected apps',
    secretKey: 'Secret key',
    revealSecret: 'Reveal secret key',
    passkeyKeyHint:
      'Your key comes from your passkey and never reaches this community. Back it up to use this identity in other Nostr apps.',
    emailKeyHint:
      'Your key is held securely by this community and unlocked by your email link. Back it up to use this identity in other Nostr apps.',
    nsecKeyHint:
      'Your key is stored only on this device. Back it up to keep access if this device is lost.',
    device: 'Device',
    removeDevice: 'Remove wallet from device',
    copyLabel: (label: string) => `Copy ${label}`,
    cardRecovery: {
      title: 'Card recovery',
      toggle: 'Recover with my cards',
      hint: 'Anyone holding one of your cards can move this whole account to a new key at a LaWallet point of sale. Turn it off so a lost card can’t be used to take your account.',
      enabled: 'Card recovery turned on',
      disabled: 'Card recovery turned off',
      failed: 'Could not update card recovery'
    }
  },
  /** Shown to the old owner after a card recovery moved their account away. */
  accountTransfer: {
    title: 'Your account was transferred',
    body: (date: string, card: string) =>
      `On ${date}, your card ${card} was used at a LaWallet point of sale to move this account to another key.`,
    unnamedCard: '(untitled)',
    moved: 'What moved',
    cards: (n: number) => (n === 1 ? '1 card' : `${n} cards`),
    wallets: (n: number) => (n === 1 ? '1 wallet' : `${n} wallets`),
    notYou:
      'If this wasn’t you, contact your community operator right away. You can turn off Card recovery in Security so a card can’t do this again.',
    dismiss: 'Got it'
  }
}
