import { NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { createNewUser } from '@/lib/user'
import { withErrorHandling } from '@/types/server/error-handler'
import { authenticate } from '@/lib/auth/unified-auth'
import { resolveAccountByPubkey } from '@/lib/auth/account'
import { resolveAddressDomain } from '@/lib/public-url'
import { resolveWalletRoute } from '@/lib/wallet/resolve-payment-route'
import {
  derivePrimaryWallet,
  getAddresslessNwcWalletForUser
} from '@/lib/wallet/primary-wallet'
import { decryptRemoteWalletConfig } from '@/lib/wallet/remote-wallet-vault'
import { reviveDeadCourtesyWallet } from '@/lib/wallet/lncurl-wallet'
import { currencyPrefsSchema } from '@/lib/validation/schemas'
import { getAccountTransferNotice } from '@/lib/account/recover'
import { revealableConnectionString } from '@/lib/remote-wallets/custody'

export const dynamic = 'force-dynamic'

function publishedCurrencyPrefs(value: unknown) {
  const parsed = currencyPrefsSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

export const GET = withErrorHandling(async (request: Request) => {
  const { pubkey: authenticatedPubkey } = await authenticate(request)

  // Any linked pubkey (primary or secondary identity) resolves to the same
  // account; a truly unknown pubkey materialises a fresh one below.
  const account = await resolveAccountByPubkey(authenticatedPubkey)
  // The transfer notice only needs the account id, so it shares the user
  // read's round-trip instead of waiting behind its nested include.
  const [existingUser, accountTransferNotice] = account
    ? await Promise.all([
        prisma.user.findUnique({
          where: { id: account.id },
          include: {
            // The user's "primary" address (at most one). Pull its bound
            // RemoteWallet so we can run `resolveWalletRoute` on it below — the
            // dashboard needs the same resolution an address-detail page does,
            // since balance is only meaningful when the primary address is
            // actually routable (CUSTOM_NWC / DEFAULT_NWC with a wallet).
            lightningAddresses: {
              where: { isPrimary: true },
              take: 1,
              include: { remoteWallet: true }
            }
          }
        }),
        getAccountTransferNotice(account.id)
      ])
    : [null, null]

  const user = existingUser || (await createNewUser(authenticatedPubkey))

  // Lightning addresses resolve as `username@<domain>`. The `endpoint`
  // setting (where the instance is publicly reachable) may differ from
  // the address domain — e.g. `endpoint=https://beta.lacrypta.ar` while
  // `domain=lacrypta.ar` — so `resolveAddressDomain` reads the address
  // domain directly rather than `resolvePublicEndpoint`, which mixes the
  // two concerns.
  //
  // A courtesy LNCurl wallet the provider already destroyed must be replaced
  // before send or receive read this connection string. Non-LNCurl wallets
  // are left alone. `reviveDeadCourtesyWallet` re-points the primary address
  // at the replacement, so mirror that onto the row already in hand.
  //
  // The transfer notice is set when a card recovery moved this account's
  // resources to another account; the wallet shows it until dismissed. It was
  // read above unless the account was only just created.
  const [addressDomain, revived, transferNotice] = await Promise.all([
    resolveAddressDomain(request),
    reviveDeadCourtesyWallet(user.id, user.lightningAddresses[0] ?? null),
    existingUser ? accountTransferNotice : getAccountTransferNotice(user.id)
  ])
  let primaryAddress = user.lightningAddresses[0]
  if (revived && primaryAddress) {
    primaryAddress = {
      ...primaryAddress,
      mode: 'CUSTOM_NWC',
      redirect: null,
      remoteWalletId: revived.id,
      remoteWallet: revived
    }
  }

  // A paid claim that ran when the account had no address used to insert a
  // non-primary row. The account then has names and no primary. Promote the
  // oldest one.
  if (!primaryAddress) {
    const stray = await prisma.lightningAddress.findFirst({
      where: { userId: user.id },
      orderBy: { createdAt: 'asc' },
      include: { remoteWallet: true }
    })
    if (stray) {
      await prisma.lightningAddress.update({
        where: { username: stray.username },
        data: { isPrimary: true }
      })
      primaryAddress = { ...stray, isPrimary: true }
    }
  }

  const lightningAddress = primaryAddress?.username
    ? `${primaryAddress.username}@${addressDomain}`
    : null

  // The account primary wallet is derived from the primary address's
  // CUSTOM_NWC binding. The legacy/display isDefault flag is synchronized from
  // that link, but is no longer the source of truth. An account with no
  // address yet uses its ACTIVE NWC wallet (the courtesy LNCurl one), so it
  // can receive before claiming a name and the wallet UI stops minting more.
  // `primaryAddress` already carries its wallet (same `isPrimary` row the
  // include loaded, or the stray just promoted), so no second lookup.
  const primaryWallet =
    revived ??
    (primaryAddress
      ? derivePrimaryWallet(primaryAddress)
      : await getAddresslessNwcWalletForUser(user.id))
  const primaryWalletConfig = primaryWallet
    ? decryptRemoteWalletConfig(
        primaryWallet.id,
        primaryWallet.type,
        primaryWallet.config
      )
    : null
  // A `backend`-custody wallet's connection string never leaves the server.
  const primaryWalletConn = revealableConnectionString(
    primaryWallet,
    typeof primaryWalletConfig?.connectionString === 'string'
      ? primaryWalletConfig.connectionString
      : null
  )
  const nwcString = primaryWalletConn ?? ''
  const nwcUpdatedAt = primaryWallet?.updatedAt.toISOString() ?? null

  // Run the same resolver the LUD-16 endpoint uses, but against the
  // *primary* lightning address. This is the wallet the address routes to:
  //   - CUSTOM_NWC → the address's bound RemoteWallet
  //   - DEFAULT_NWC → the wallet linked to the primary address (legacy rows)
  //   - IDLE / ALIAS / unconfigured → null
  // `primaryAddressMode` is returned alongside so the UI can phrase the
  // empty-state reason accurately.
  const effectiveNwcString = primaryAddress
    ? (() => {
        const route = resolveWalletRoute({
          mode: primaryAddress.mode,
          redirect: primaryAddress.redirect,
          remoteWallet: primaryAddress.remoteWallet
        })
        return route.kind === 'wallet'
          ? revealableConnectionString(
              primaryAddress.remoteWallet,
              (route.config as { connectionString?: string } | null)
                ?.connectionString
            )
          : null
      })()
    : null

  const accountTransfer = transferNotice
    ? {
        ...transferNotice,
        lightningAddresses: transferNotice.lightningAddresses.map(
          u => `${u}@${addressDomain}`
        )
      }
    : null

  return NextResponse.json({
    userId: user.id,
    lightningAddress,
    nwcString,
    nwcUpdatedAt,
    effectiveNwcString,
    primaryAddressMode: primaryAddress?.mode ?? null,
    // Raw fields the dashboard needs to render the non-NWC (IDLE/ALIAS)
    // card without splitting `lightningAddress` on `@` or re-fetching
    // the address detail endpoint.
    primaryUsername: primaryAddress?.username ?? null,
    primaryRedirect: primaryAddress?.redirect ?? null,
    currencyPrefs: publishedCurrencyPrefs(user.currencyPrefs),
    cardRecoveryEnabled: user.cardRecoveryEnabled,
    cardBalanceShared: user.cardBalanceShared,
    accountTransfer
  })
})
