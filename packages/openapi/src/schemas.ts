import {
  accountDeleteRequestSchema,
  accountDeleteResponseSchema,
  accountLinkBeginRequestSchema,
  accountLinkBeginResponseSchema,
  accountLinkVerifyRequestSchema,
  accountLinkVerifyResponseSchema,
  accountMergePreviewRequestSchema,
  accountMergePreviewResponseSchema,
  accountMergeRequestSchema,
  accountMergeResponseSchema,
  accountSummaryResponseSchema,
  cardScanCallbackQuerySchema,
  cardListQuerySchema,
  listPageQuerySchema,
  cardRecoverySettingSchema,
  cardBalanceSharingSettingSchema,
  claimActivationTokenSchema,
  claimInvoiceSchema,
  createActivationTokenSchema,
  createRecoveryTokenSchema,
  createCardDesignSchema,
  createCardSchema,
  depositVoucherSchema,
  createWithdrawLinkSchema,
  claimWithdrawLinkSchema,
  sendVoucherSchema,
  updateVoucherSettingsSchema,
  updateCardSchema,
  createInvoiceSchema,
  createLncurlWalletSchema,
  createRemoteCardSchema,
  createRemoteWalletSchema,
  createWalletAddressSchema,
  provisionLightningAddressSchema,
  externalDeviceKeyParam,
  idParam,
  jwtRequestSchema,
  qrJwtGenerateSchema,
  qrJwtRevokeSchema,
  lightningAddressModeSchema,
  lud16CallbackQuerySchema,
  lud16UsernameParam,
  nostrIdentitySummarySchema,
  otcParam,
  passkeyCredentialListResponseSchema,
  passkeyCredentialSummarySchema,
  passkeyRegistrationOptionsRequestSchema,
  passkeyRegistrationVerifyRequestSchema,
  payActionQuerySchema,
  proxyForwardingCommandParams,
  proxyForwardingCommandSchema,
  probeAliasAddressSchema,
  verifyAddressProtocolsSchema,
  remoteWalletForwardActivityListQuerySchema,
  remoteWalletForwardReceiptListQuerySchema,
  remoteWalletForwardReceiptParamsSchema,
  remoteWalletForwardRetrySchema,
  remoteWalletListQuerySchema,
  createRemoteWalletNotificationSchema,
  remoteWalletNotificationDeliveryParamsSchema,
  remoteWalletNotificationListQuerySchema,
  remoteWalletNotificationParamsSchema,
  remoteWalletNotificationToggleSchema,
  remoteWalletReceiveActionConfigSchema,
  remoteWalletReceiveActionToggleSchema,
  scanCardQuerySchema,
  settingsBodySchema,
  updateCardDesignSchema,
  updateIdentityRequestSchema,
  updateLightningAddressSchema,
  updatePasskeyCredentialSchema,
  updateRemoteWalletSchema,
  updateRoleSchema,
  currencyPrefsSchema,
  updateUserCurrencyPrefsSchema,
  updateWalletCardSchema,
  updateWalletAddressSchema,
  setSilentPaymentSchema,
  setUsdtPolygonSchema,
  setBolt12OfferSchema,
  userIdParam,
  walletAddressUsernameParam,
  createSwapSchema,
  createOnchainSwapSchema,
  createUsdtSwapSchema,
  updateIntegrationSchema,
  fixedFloatPriceSchema,
  fixedFloatCreateSchema,
  fixedFloatOrderSchema,
  fixedFloatEmergencySchema
} from '@lawallet-nwc/shared'
import { z } from 'zod'
import { registry } from './registry'

// Each schema is registered once as a reusable component. Path files
// reference these by name through `request.body` / `responses[…]` `$ref`
// fragments. If you add a Zod schema in @lawallet-nwc/shared, add it here so
// it shows up under `components/schemas` in the spec.

export const schemas = {
  // ── Common ─────────────────────────────────────────────────────────────
  IdParam: registry.register('IdParam', idParam),
  UserIdParam: registry.register('UserIdParam', userIdParam),

  // ── Cards ──────────────────────────────────────────────────────────────
  CardCreateRequest: registry.register(
    'CardCreateRequest',
    createCardSchema.openapi({
      description:
        'Create-card payload. `id` is the card UID (4- or 7-byte hex, colons ' +
        'optional); it is normalized to uppercase hex and used as the unique ' +
        'NTAG424 key, so re-using a UID returns 409 Conflict. `designId` must ' +
        'reference an existing design; `kind` defaults to `SIMPLE`.'
    })
  ),
  CardUpdateRequest: registry.register(
    'CardUpdateRequest',
    updateCardSchema.openapi({
      description:
        'Admin card update. At least one field is required. `remoteWalletId` ' +
        'rebinds the card to that wallet (or unbinds it when null); `kind` ' +
        'promotes the card to its holder’s MASTER (account-recovery) card, or ' +
        'demotes it back to SIMPLE. A card must be paired and unblocked to be ' +
        'made MASTER, and promoting demotes whichever of the holder’s cards ' +
        'previously held the designation — at most one MASTER per holder.'
    })
  ),
  CardListQuery: registry.register('CardListQuery', cardListQuerySchema),
  ListPageQuery: registry.register('ListPageQuery', listPageQuerySchema),
  ScanCardQuery: registry.register('ScanCardQuery', scanCardQuerySchema),
  PayActionQuery: registry.register('PayActionQuery', payActionQuerySchema),
  CardScanCallbackQuery: registry.register(
    'CardScanCallbackQuery',
    cardScanCallbackQuerySchema
  ),
  OtcParam: registry.register('OtcParam', otcParam),
  ActivationTokenCreateRequest: registry.register(
    'ActivationTokenCreateRequest',
    createActivationTokenSchema
  ),
  ActivationTokenClaimRequest: registry.register(
    'ActivationTokenClaimRequest',
    claimActivationTokenSchema
  ),
  RecoveryTokenCreateRequest: registry.register(
    'RecoveryTokenCreateRequest',
    createRecoveryTokenSchema.openapi({
      description:
        'SUN params (`p`, `c`) from a fresh physical tap of the card; verified and burned server-side.'
    })
  ),
  CardRecoverySettingRequest: registry.register(
    'CardRecoverySettingRequest',
    cardRecoverySettingSchema
  ),
  CardBalanceSharingSettingRequest: registry.register(
    'CardBalanceSharingSettingRequest',
    cardBalanceSharingSettingSchema
  ),

  // ── Card Designs ───────────────────────────────────────────────────────
  CardDesignCreateRequest: registry.register(
    'CardDesignCreateRequest',
    createCardDesignSchema
  ),
  CardDesignUpdateRequest: registry.register(
    'CardDesignUpdateRequest',
    // The .refine() on updateCardDesignSchema rejects no-op payloads. The
    // generator can't express that in JSON Schema, so we ship the body shape
    // and document the constraint in the description.
    updateCardDesignSchema.openapi({
      description:
        'Partial update for a card design. At least one field must be present, otherwise the route returns 400.'
    })
  ),

  // ── Lightning Addresses ───────────────────────────────────────────────
  Lud16UsernameParam: registry.register(
    'Lud16UsernameParam',
    lud16UsernameParam
  ),
  Lud16CallbackQuery: registry.register(
    'Lud16CallbackQuery',
    lud16CallbackQuerySchema
  ),
  LightningAddressUpdateRequest: registry.register(
    'LightningAddressUpdateRequest',
    updateLightningAddressSchema
  ),

  // ── Wallet ────────────────────────────────────────────────────────────
  WalletAddressUsernameParam: registry.register(
    'WalletAddressUsernameParam',
    walletAddressUsernameParam
  ),
  LightningAddressMode: registry.register(
    'LightningAddressMode',
    lightningAddressModeSchema
  ),
  WalletAddressCreateRequest: registry.register(
    'WalletAddressCreateRequest',
    createWalletAddressSchema
  ),
  LightningAddressProvisionRequest: registry.register(
    'LightningAddressProvisionRequest',
    provisionLightningAddressSchema
  ),
  WalletAddressUpdateRequest: registry.register(
    'WalletAddressUpdateRequest',
    updateWalletAddressSchema
  ),
  WalletSilentPaymentRequest: registry.register(
    'WalletSilentPaymentRequest',
    setSilentPaymentSchema
  ),
  WalletUsdtPolygonRequest: registry.register(
    'WalletUsdtPolygonRequest',
    setUsdtPolygonSchema
  ),
  WalletBolt12OfferRequest: registry.register(
    'WalletBolt12OfferRequest',
    setBolt12OfferSchema
  ),
  WalletAliasProbeRequest: registry.register(
    'WalletAliasProbeRequest',
    probeAliasAddressSchema
  ),
  VerifyAddressProtocolsRequest: registry.register(
    'VerifyAddressProtocolsRequest',
    verifyAddressProtocolsSchema
  ),
  ProxyForwardingCommandParams: registry.register(
    'ProxyForwardingCommandParams',
    proxyForwardingCommandParams
  ),
  ProxyForwardingCommandRequest: registry.register(
    'ProxyForwardingCommandRequest',
    proxyForwardingCommandSchema
  ),
  WalletCardUpdateRequest: registry.register(
    'WalletCardUpdateRequest',
    updateWalletCardSchema.openapi({
      description:
        'Owner-scoped card update. Provide exactly one action: set `enabled` to enable or disable the card, set `linkDefaultWallet` to true to bind it to the caller’s primary remote wallet, set `remoteWalletId` to bind a specific wallet the caller owns (or null to unbind), or set `kind` to designate this card as the caller’s MASTER (account-recovery) card — which demotes whichever card previously held that designation.'
    })
  ),

  // ── Users ─────────────────────────────────────────────────────────────
  UserRoleUpdateRequest: registry.register(
    'UserRoleUpdateRequest',
    updateRoleSchema
  ),
  CurrencyPrefs: registry.register('CurrencyPrefs', currencyPrefsSchema),
  UserCurrencyPrefsUpdateRequest: registry.register(
    'UserCurrencyPrefsUpdateRequest',
    updateUserCurrencyPrefsSchema
  ),

  // ── Settings ──────────────────────────────────────────────────────────
  SettingsBody: registry.register(
    'SettingsBody',
    // z.record() generates `additionalProperties` correctly but the generator
    // sometimes loses the key constraint, so we add an explicit description.
    settingsBodySchema.openapi({
      description:
        'Setting key/value pairs. Keys: lowercase letters, digits, hyphens, underscores; max 32 chars. Values: strings.'
    })
  ),

  // ── Remote Connections ────────────────────────────────────────────────
  ExternalDeviceKeyParam: registry.register(
    'ExternalDeviceKeyParam',
    externalDeviceKeyParam
  ),
  RemoteCardCreateRequest: registry.register(
    'RemoteCardCreateRequest',
    createRemoteCardSchema
  ),

  // ── Remote Wallets ────────────────────────────────────────────────────
  RemoteWalletCreateRequest: registry.register(
    'RemoteWalletCreateRequest',
    createRemoteWalletSchema
  ),
  RemoteWalletLncurlCreateRequest: registry.register(
    'RemoteWalletLncurlCreateRequest',
    createLncurlWalletSchema.openapi({
      description:
        'Provision a disposable LNCurl wallet. The server mints the NWC connection string; the new wallet becomes the default and inherits the previous wallet’s bindings.'
    })
  ),
  RemoteWalletUpdateRequest: registry.register(
    'RemoteWalletUpdateRequest',
    // Same .refine() situation as updateCardDesignSchema: at-least-one-field
    // can't be expressed in JSON Schema, so we document it instead.
    updateRemoteWalletSchema.openapi({
      description:
        'Partial update for a remote wallet. At least one field must be present, otherwise the route returns 400.'
    })
  ),
  RemoteWalletListQuery: registry.register(
    'RemoteWalletListQuery',
    remoteWalletListQuerySchema
  ),
  RemoteWalletReceiveActionConfigRequest: registry.register(
    'RemoteWalletReceiveActionConfigRequest',
    remoteWalletReceiveActionConfigSchema
  ),
  RemoteWalletReceiveActionToggleRequest: registry.register(
    'RemoteWalletReceiveActionToggleRequest',
    remoteWalletReceiveActionToggleSchema
  ),
  RemoteWalletForwardReceiptListQuery: registry.register(
    'RemoteWalletForwardReceiptListQuery',
    remoteWalletForwardReceiptListQuerySchema
  ),
  RemoteWalletForwardActivityListQuery: registry.register(
    'RemoteWalletForwardActivityListQuery',
    remoteWalletForwardActivityListQuerySchema
  ),
  RemoteWalletForwardReceiptParams: registry.register(
    'RemoteWalletForwardReceiptParams',
    remoteWalletForwardReceiptParamsSchema
  ),
  RemoteWalletForwardRetryRequest: registry.register(
    'RemoteWalletForwardRetryRequest',
    remoteWalletForwardRetrySchema
  ),
  RemoteWalletNotificationCreateRequest: registry.register(
    'RemoteWalletNotificationCreateRequest',
    createRemoteWalletNotificationSchema
  ),
  RemoteWalletNotificationListQuery: registry.register(
    'RemoteWalletNotificationListQuery',
    remoteWalletNotificationListQuerySchema
  ),
  RemoteWalletNotificationParams: registry.register(
    'RemoteWalletNotificationParams',
    remoteWalletNotificationParamsSchema
  ),
  RemoteWalletNotificationToggleRequest: registry.register(
    'RemoteWalletNotificationToggleRequest',
    remoteWalletNotificationToggleSchema
  ),
  RemoteWalletNotificationDeliveryParams: registry.register(
    'RemoteWalletNotificationDeliveryParams',
    remoteWalletNotificationDeliveryParamsSchema
  ),
  RemoteWalletPaymentParams: registry.register(
    'RemoteWalletPaymentParams',
    z.object({
      id: z.string().min(1),
      paymentHash: z.string().regex(/^[0-9a-f]{64}$/i)
    })
  ),

  // ── Invoices ──────────────────────────────────────────────────────────
  InvoiceCreateRequest: registry.register(
    'InvoiceCreateRequest',
    createInvoiceSchema
  ),
  InvoiceClaimRequest: registry.register(
    'InvoiceClaimRequest',
    // The same extension as in apps/web/lib/validation/schemas.ts.
    claimInvoiceSchema.extend({
      username: createInvoiceSchema.shape.metadata.unwrap().shape.username
    })
  ),

  // ── JWT ───────────────────────────────────────────────────────────────
  JwtRequest: registry.register('JwtRequest', jwtRequestSchema),
  QrJwtGenerateRequest: registry.register(
    'QrJwtGenerateRequest',
    qrJwtGenerateSchema
  ),
  QrJwtRevokeRequest: registry.register(
    'QrJwtRevokeRequest',
    qrJwtRevokeSchema
  ),

  // ── Passkeys ──────────────────────────────────────────────────────────
  PasskeyRegistrationOptionsRequest: registry.register(
    'PasskeyRegistrationOptionsRequest',
    passkeyRegistrationOptionsRequestSchema.openapi({
      description:
        'Optional label for the passkey being created. The body may be omitted ' +
        'entirely — the label is only applied at verify time.'
    })
  ),
  PasskeyRegistrationVerifyRequest: registry.register(
    'PasskeyRegistrationVerifyRequest',
    passkeyRegistrationVerifyRequestSchema.openapi({
      description:
        'Attestation result of a WebAuthn registration ceremony under the PRF ' +
        'model: the `challenge` echoed from the options step, the browser ' +
        '`RegistrationResponseJSON` produced by @simplewebauthn/browser ' +
        '`startRegistration()`, the PRF-derived Nostr `pubkey` this credential ' +
        'IS, and `proof` — a NIP-42 (kind 22242) event signed by the derived ' +
        'key with the WebAuthn challenge in a `challenge` tag and content ' +
        '`lawallet:register-passkey` (no `relay` tag), proving the client ' +
        'actually controls the pubkey it claims.'
    })
  ),
  PasskeyCredentialUpdateRequest: registry.register(
    'PasskeyCredentialUpdateRequest',
    updatePasskeyCredentialSchema.openapi({
      description:
        'Rename payload. Only the label is mutable — key material, counter, and ' +
        'device metadata are fixed at registration.'
    })
  ),

  // ── Account ───────────────────────────────────────────────────────────
  AccountLinkBeginRequest: registry.register(
    'AccountLinkBeginRequest',
    accountLinkBeginRequestSchema.openapi({
      description:
        'Link-proof bootstrap request. `method` is always `nostr` — control of ' +
        'the other key is proven with a NIP-42-style signed event. Passkey-held ' +
        'accounts use the same proof: the client derives the passkey’s key via ' +
        'the WebAuthn PRF extension and signs the event client-side, so there ' +
        'is no server-side passkey arm.'
    })
  ),
  AccountLinkVerifyRequest: registry.register(
    'AccountLinkVerifyRequest',
    accountLinkVerifyRequestSchema.openapi({
      description:
        'Proof of control of another Nostr key: the challenge from link/begin ' +
        'plus a kind-22242 event signed by the key being linked (nonce echoed ' +
        'in a `challenge` tag, content `lawallet:link-identity`, no `relay` ' +
        'tag — a plain relay AUTH event is refused). For a passkey-held key ' +
        'the client derives the ' +
        'signing key via the WebAuthn PRF extension and produces this same ' +
        'proof client-side.'
    })
  ),
  AccountMergePreviewRequest: registry.register(
    'AccountMergePreviewRequest',
    accountMergePreviewRequestSchema.openapi({
      description:
        'The short-lived merge ticket returned by link/verify. Possession of ' +
        'the ticket IS the proof that the caller controls both accounts.'
    })
  ),
  AccountDeleteRequest: registry.register(
    'AccountDeleteRequest',
    accountDeleteRequestSchema.openapi({
      description:
        'Optional confirmation body. `confirm` may only be the literal ' +
        '`"DELETE"`; the whole body may be omitted.'
    })
  ),
  AccountMergeRequest: registry.register(
    'AccountMergeRequest',
    accountMergeRequestSchema.openapi({
      description:
        'Merge commit payload: the merge ticket from link/verify plus ' +
        '`mainPubkey`, which selects which of the combined identities becomes ' +
        'the surviving account’s primary.'
    })
  ),
  UpdateIdentityRequest: registry.register(
    'UpdateIdentityRequest',
    // The .refine() (at least one of isPrimary/label) can't be expressed in
    // JSON Schema, so we ship the shape and document the constraint.
    updateIdentityRequestSchema.openapi({
      description:
        'Identity update. Provide at least one field, otherwise the route ' +
        'returns 400: `label` renames (null clears it), `isPrimary: true` ' +
        'promotes the identity to primary.'
    })
  )
}

// ── Inline response component schemas ─────────────────────────────────────
// Shapes the route handlers produce that aren't validated by Zod elsewhere.
// Kept inline so we don't pollute @lawallet-nwc/shared with response-only
// types — those schemas exist to validate inbound traffic.

export const SuccessEnvelope = registry.register(
  'SuccessEnvelope',
  z.object({ success: z.literal(true) }).openapi({
    description: 'Generic success envelope used by no-content-style endpoints.'
  })
)

export const JwtResponse = registry.register(
  'JwtResponse',
  z
    .object({
      token: z.string(),
      expiresAt: z.string().datetime().optional(),
      pubkey: z.string().optional(),
      role: z.enum(['ADMIN', 'OPERATOR', 'VIEWER', 'USER']).optional()
    })
    .openapi({
      description:
        'JWT issued in exchange for a NIP-98 request, plus context for the client.'
    })
)

export const CountResponse = registry.register(
  'CountResponse',
  z.object({ count: z.number().int().nonnegative() }).openapi({
    description: 'Generic single-count response shape.'
  })
)

export const Lud16PayRequest = registry.register(
  'Lud16PayRequest',
  z
    .object({
      callback: z.string().url(),
      maxSendable: z.number().int(),
      minSendable: z.number().int(),
      metadata: z.string(),
      tag: z.literal('payRequest'),
      commentAllowed: z.number().int().optional(),
      allowsNostr: z.boolean().optional(),
      nostrPubkey: z.string().optional()
    })
    .openapi({
      description: 'LUD-16 pay request as defined by the LUD-06 spec.'
    })
)

export const Lud16Callback = registry.register(
  'Lud16Callback',
  z
    .object({
      pr: z.string(),
      routes: z.array(z.unknown()).optional(),
      verify: z.string().url().optional(),
      successAction: z.unknown().optional()
    })
    .openapi({
      description: 'LUD-16 callback response containing the BOLT11 invoice.'
    })
)

export const PasskeyOptionsResponse = registry.register(
  'PasskeyOptionsResponse',
  z
    .object({
      options: z.record(z.string(), z.unknown()).openapi({
        description:
          'WebAuthn PublicKeyCredential options JSON — pass to ' +
          '@simplewebauthn/browser (`startRegistration` / `startAuthentication`) unchanged.'
      })
    })
    .openapi({
      description:
        'Envelope for WebAuthn ceremony options. The `options` object follows the ' +
        'WebAuthn spec and is not modeled field-by-field here. Its challenge is ' +
        'stored server-side, is single-use, and expires after the ceremony timeout.'
    })
)

export const PasskeyCredentialSummary = registry.register(
  'PasskeyCredentialSummary',
  passkeyCredentialSummarySchema.openapi({
    description:
      'Non-sensitive passkey credential summary — never exposes the stored public ' +
      'key or signature counter. `pubkey` is the Nostr identity this passkey ' +
      'derives via the WebAuthn PRF extension; null for pre-PRF rows.'
  })
)

export const PasskeyCredentialListResponse = registry.register(
  'PasskeyCredentialListResponse',
  passkeyCredentialListResponseSchema.openapi({
    description:
      'The caller’s passkeys plus the pre-PRF custody state: `hasManagedKey` is ' +
      'true while the server still custodies this account’s Nostr key, and ' +
      '`managedKeyExported` is true once that key has been exported (always ' +
      'false without a managed key).'
  })
)

// ── Account ───────────────────────────────────────────────────────────────

export const NostrIdentitySummary = registry.register(
  'NostrIdentitySummary',
  nostrIdentitySummarySchema.openapi({
    description:
      'One Nostr identity linked to an account. Exactly one identity per ' +
      'account is primary — it mirrors `User.pubkey` and is the account’s ' +
      'public identity.'
  })
)

export const AccountSummaryResponse = registry.register(
  'AccountSummaryResponse',
  accountSummaryResponseSchema.openapi({
    description:
      'The caller’s own account: every linked Nostr identity (one primary), ' +
      'every passkey credential, and the managed-key custody state.'
  })
)

export const AccountLinkBeginResponse = registry.register(
  'AccountLinkBeginResponse',
  accountLinkBeginResponseSchema.openapi({
    description:
      'Link-proof bootstrap: `challenge` (opaque token to echo back at verify) ' +
      'plus `nonce` (to embed in the signed kind-22242 event). `expiresIn` is ' +
      'seconds.'
  })
)

export const AccountLinkVerifyResponse = registry.register(
  'AccountLinkVerifyResponse',
  accountLinkVerifyResponseSchema.openapi({
    description:
      'Outcome of a link proof. `linked: true` + `identity` when the pubkey was ' +
      'unowned and is now attached as a secondary identity. `linked: false` + ' +
      '`mergeTicket` + `otherAccount` when the key belongs to another account — ' +
      'nothing was written; the ticket gates the merge preview/commit flow.'
  })
)

export const AccountMergePreviewResponse = registry.register(
  'AccountMergePreviewResponse',
  accountMergePreviewResponseSchema.openapi({
    description:
      'Read-only merge dry run: both accounts’ resource summaries, the ' +
      'collisions the merge would reconcile, and `blocked` — true while the ' +
      'absorbed account custodies a never-exported key.'
  })
)

export const AccountDeleteResponse = registry.register(
  'AccountDeleteResponse',
  accountDeleteResponseSchema.openapi({
    description: 'The account and everything it owned are gone.'
  })
)

export const AccountMergeResponse = registry.register(
  'AccountMergeResponse',
  accountMergeResponseSchema.openapi({
    description:
      'Merge result: the surviving account id, the chosen primary pubkey, and ' +
      'counts of the resources re-parented from the absorbed account.'
  })
)

export const Lud21Verify = registry.register(
  'Lud21Verify',
  z
    .object({
      status: z.enum(['OK', 'ERROR']),
      settled: z.boolean().optional(),
      preimage: z.string().nullable().optional(),
      pr: z.string().optional(),
      reason: z.string().optional()
    })
    .openapi({ description: 'LUD-21 payment verification response.' })
)

export const DepositVoucher = registry.register(
  'DepositVoucher',
  depositVoucherSchema.openapi({
    description:
      'A coupon minted by an external coupon-manager service and assigned to ' +
      'a member’s npub. Compatible with the lacrypta/coupons protocol: when ' +
      '`voucherEvent` carries the service-signed kind-20402 event, its values ' +
      'take precedence over the plain fields.'
  })
)

export const UpdateVoucherSettings = registry.register(
  'UpdateVoucherSettings',
  updateVoucherSettingsSchema.openapi({
    description:
      'Who may deposit vouchers to the caller. Allowlist entries accept hex, ' +
      'npub, or NIP-05 and are resolved to hex on save.'
  })
)

export const SendVoucher = registry.register(
  'SendVoucher',
  sendVoucherSchema.openapi({
    description:
      'Recipient lightning address for a voucher transfer, plus an optional ' +
      'message. Irreversible once the recipient accepts.'
  })
)

export const CreateSwap = registry.register(
  'CreateSwap',
  createSwapSchema.openapi({
    description:
      'A Lightning → ARS cash-out. `destination` is a 22-digit CBU/CVU or a ' +
      'bank alias; Bull Bitcoin needs a CBU/CVU (an alias is resolved through ' +
      'the alias integration when it is enabled).'
  })
)

export const CreateOnchainSwap = registry.register(
  'CreateOnchainSwap',
  createOnchainSwapSchema.openapi({
    description:
      'An on-chain BTC → ARS cash-out through Bull Bitcoin. Same fields as ' +
      '`CreateSwap` minus `provider`, plus `payjoin` to request a BIP77 ' +
      'payjoin pay-in.'
  })
)

export const CreateUsdtSwap = registry.register(
  'CreateUsdtSwap',
  createUsdtSwapSchema.openapi({
    description:
      'A USDT → ARS cash-out through Wapu. Same fields as `CreateSwap` ' +
      'minus `provider`, plus the EVM `network` the USDT is sent on.'
  })
)

export const FixedFloatCall = registry.register(
  'FixedFloatCall',
  z
    .union([
      fixedFloatCreateSchema,
      fixedFloatPriceSchema,
      fixedFloatEmergencySchema,
      fixedFloatOrderSchema
    ])
    .openapi({
      description:
        'The body of one FixedFloat method. `price`: `type`, `fromCcy`, ' +
        '`toCcy`, `direction`, `amount`. `create`: the same plus ' +
        '`toAddress`. `order`: `id`, `token`. `emergency`: `id`, `token`, ' +
        '`choice`, and `address` for a `REFUND`. Any other field is refused.'
    })
)

export const UpdateIntegration = registry.register(
  'UpdateIntegration',
  updateIntegrationSchema.openapi({
    description:
      'Toggle an integration and/or set its fields. `config` keys are the ' +
      'integration’s field keys; a blank secret keeps the stored one.'
  })
)

export const CreateWithdrawLink = registry.register(
  'CreateWithdrawLink',
  createWithdrawLinkSchema.openapi({
    description:
      'A fixed-sats, single-use withdraw link funded by one of the caller’s ' +
      'wallets. Nothing is reserved: the wallet pays only when a claim wins. ' +
      '`expiresAt` is an ISO instant with offset, 5 minutes to 1 year ahead.'
  })
)

export const ClaimWithdrawLink = registry.register(
  'ClaimWithdrawLink',
  claimWithdrawLinkSchema.openapi({
    description:
      'Where the link’s sats go: an invoice for the exact amount, a Lightning ' +
      'Address, or (signed in) one of the caller’s own wallets.'
  })
)
