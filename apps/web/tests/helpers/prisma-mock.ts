import { vi } from 'vitest'
import type { PrismaClient } from '@/lib/generated/prisma'
import { accountLookupFrom, lud16AddressFrom, meFrom } from './account-lookup'

// Deep mock of PrismaClient for unit tests
// Each model gets its own set of mock methods
function createModelMock() {
  return {
    findUnique: vi.fn(),
    findUniqueOrThrow: vi.fn(),
    findFirst: vi.fn(),
    findMany: vi.fn(),
    create: vi.fn(),
    createMany: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    updateManyAndReturn: vi.fn(async (): Promise<unknown[]> => []),
    delete: vi.fn(),
    deleteMany: vi.fn(),
    upsert: vi.fn(),
    count: vi.fn(),
    aggregate: vi.fn(),
    groupBy: vi.fn()
  }
}

/**
 * The raw statements the fake database answers from the per-model stubs: the
 * account lookup behind every sign-in, `loadMe` and `loadLud16Address` (see
 * `tests/helpers/account-lookup.ts`). Any other raw query answers `undefined`.
 * A test that stubs `$queryRaw` itself replaces this: use `mockRawQueryRows`
 * to keep signing in.
 */
export async function answerRawQuery(
  query: unknown,
  ...values: unknown[]
): Promise<unknown> {
  return (
    (await accountLookupFrom(prismaMock)(query, ...values)) ??
    (await meFrom(prismaMock)(query, ...values)) ??
    (await lud16AddressFrom(prismaMock)(query, ...values))
  )
}

/** Answer every raw query with `rows`, except the ones above. */
export function mockRawQueryRows(rows: unknown) {
  ;(prismaMock.$queryRaw as ReturnType<typeof vi.fn>).mockImplementation(
    async (query: unknown, ...values: unknown[]) =>
      (await answerRawQuery(query, ...values)) ?? rows
  )
}

function createPrismaMock(): PrismaClient {
  return {
    user: createModelMock(),
    card: createModelMock(),
    cardDesign: createModelMock(),
    lightningAddress: createModelMock(),
    ntag424: createModelMock(),
    settings: createModelMock(),
    remoteConnection: createModelMock(),
    remoteWallet: createModelMock(),
    invoice: createModelMock(),
    nWCConnection: createModelMock(),
    cardActivationToken: createModelMock(),
    cardActivationBonus: createModelMock(),
    cardPaymentAttempt: createModelMock(),
    pluginRecord: createModelMock(),
    nostrProfileCache: createModelMock(),
    nostrProfileImageCache: createModelMock(),
    passkeyCredential: createModelMock(),
    managedNostrKey: createModelMock(),
    webAuthnChallenge: createModelMock(),
    emailLoginToken: createModelMock(),
    emailIdentity: createModelMock(),
    nostrIdentity: createModelMock(),
    activityLog: createModelMock(),
    proxyServiceConfig: createModelMock(),
    proxyInvoiceIntent: createModelMock(),
    proxyPayment: createModelMock(),
    proxyForwardAttempt: createModelMock(),
    forwardingHop: createModelMock(),
    remoteWalletReceiveAction: createModelMock(),
    remoteWalletReceiveActionRevision: createModelMock(),
    remoteWalletForwardDestination: createModelMock(),
    remoteWalletForwardReceipt: createModelMock(),
    remoteWalletForwardLeg: createModelMock(),
    remoteWalletForwardAttempt: createModelMock(),
    remoteWalletNotification: createModelMock(),
    remoteWalletNotificationDelivery: createModelMock(),
    remoteWalletNotificationAttempt: createModelMock(),
    voucher: createModelMock(),
    voucherTransfer: createModelMock(),
    oAuthClient: createModelMock(),
    oAuthGrant: createModelMock(),
    mcpPayment: createModelMock(),
    withdrawLink: createModelMock(),
    withdrawLinkAttempt: createModelMock(),
    swap: createModelMock(),
    poll: createModelMock(),
    pollResponse: createModelMock(),
    accountRecovery: createModelMock(),
    revokedDeviceToken: createModelMock(),
    $transaction: vi.fn(fn => {
      if (typeof fn === 'function') {
        return fn(prismaMock)
      }
      return Promise.all(fn)
    }),
    $queryRaw: vi.fn(answerRawQuery),
    $executeRaw: vi.fn(),
    $connect: vi.fn(),
    $disconnect: vi.fn()
  } as unknown as PrismaClient
}

export const prismaMock = createPrismaMock()

// Mock the prisma import
vi.mock('@/lib/prisma', () => ({
  prisma: prismaMock
}))

// Helper to reset all mocks between tests
// Uses mockReset() on each model method to clear both calls and implementations,
// then re-applies the $transaction behavior and the raw-query answers
export function resetPrismaMock() {
  const models = [
    'user',
    'card',
    'cardDesign',
    'lightningAddress',
    'ntag424',
    'settings',
    'remoteConnection',
    'remoteWallet',
    'invoice',
    'nWCConnection',
    'cardActivationToken',
    'cardActivationBonus',
    'cardPaymentAttempt',
    'pluginRecord',
    'nostrProfileCache',
    'nostrProfileImageCache',
    'passkeyCredential',
    'managedNostrKey',
    'webAuthnChallenge',
    'nostrIdentity',
    'activityLog',
    'proxyServiceConfig',
    'proxyInvoiceIntent',
    'proxyPayment',
    'proxyForwardAttempt',
    'forwardingHop',
    'remoteWalletReceiveAction',
    'remoteWalletReceiveActionRevision',
    'remoteWalletForwardDestination',
    'remoteWalletForwardReceipt',
    'remoteWalletForwardLeg',
    'remoteWalletForwardAttempt',
    'remoteWalletNotification',
    'remoteWalletNotificationDelivery',
    'remoteWalletNotificationAttempt',
    'voucher',
    'voucherTransfer',
    'oAuthClient',
    'oAuthGrant',
    'mcpPayment',
    'swap',
    'poll',
    'pollResponse',
    'accountRecovery',
    'withdrawLink',
    'withdrawLinkAttempt'
  ] as const
  for (const model of models) {
    const m = (prismaMock as any)[model] as Record<
      string,
      ReturnType<typeof vi.fn>
    >
    for (const method of Object.values(m)) {
      if (typeof method?.mockReset === 'function') {
        method.mockReset()
      }
    }
  }
  ;(prismaMock.$transaction as ReturnType<typeof vi.fn>).mockReset()
  ;(prismaMock.$queryRaw as ReturnType<typeof vi.fn>).mockReset()
  ;(prismaMock.$executeRaw as ReturnType<typeof vi.fn>).mockReset()
  ;(prismaMock.$transaction as ReturnType<typeof vi.fn>).mockImplementation(
    (fn: any) => {
      if (typeof fn === 'function') {
        return fn(prismaMock)
      }
      return Promise.all(fn)
    }
  )
  ;(prismaMock.$queryRaw as ReturnType<typeof vi.fn>).mockImplementation(
    answerRawQuery
  )
}

/** No wallet has a payment without a final result, as its removal checks. */
export function noOpenPayments() {
  for (const model of [
    prismaMock.cardPaymentAttempt,
    prismaMock.withdrawLink,
    prismaMock.mcpPayment,
    prismaMock.remoteWalletForwardReceipt
  ]) {
    ;(model.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([])
    ;(model.count as ReturnType<typeof vi.fn>).mockResolvedValue(0)
  }
}
