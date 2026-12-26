'use client'

import { ApiClientError } from '@/lib/client/api-client'
import { useVisibleInterval } from '@/lib/client/hooks/use-visible-interval'
import {
  invalidateApiPath,
  useApi,
  useMutation
} from '@/lib/client/hooks/use-api'

/**
 * Wire shape returned by `GET /api/remote-wallets` — kept in lock-step with
 * the `RemoteWalletDto` defined in the route handler. `config` is
 * intentionally **not** in this shape: connection secrets never travel in
 * generic reads, and the UI shouldn't reach for it.
 */
export interface RemoteWalletData {
  id: string
  name: string
  type: 'NWC' | 'LND' | 'CLN' | 'BTCPAY'
  status: 'ACTIVE' | 'DISABLED' | 'REVOKED' | 'DEAD'
  isDefault: boolean
  /**
   * Where the credentials are kept. `backend` wallets never hand out their
   * connection string. Absent on older responses (treat as `both`).
   */
  custody?: 'both' | 'backend' | 'local'
  createdAt: string
  updatedAt: string
  /** Always present; non-null only for archived (DEAD) wallets — when it was detected dead. */
  diedAt: string | null
  /**
   * Why it was archived: `unresponsive` (probe-confirmed silence with relays
   * up), `idle` (>48h with no sign of life) or `warmup_failed` (>48h and it
   * never completed NWC warm-up). Absent on older responses.
   */
  diedReason?: string | null
  /** `'lncurl'` for a disposable LNCurl wallet (drives the tag + countdown); null otherwise. */
  provider: 'lncurl' | null
  /** For LNCurl wallets, the server that minted it (the tag links here); null otherwise. */
  lncurlServerUrl: string | null
  /** Present on the wallet detail endpoint; no secrets are included. */
  receiveCapabilities?: {
    lud21: true
    nip57: boolean
    receiptPubkey: string | null
    reason: string | null
  }
  /**
   * Detail endpoint only. `false` when an admin is viewing somebody else's
   * wallet — the page must then render read-only. Absent on older responses,
   * so callers treat `undefined` as owned.
   */
  isOwner?: boolean
  /** Owner's pubkey, only sent when `isOwner` is false. */
  ownerPubkey?: string | null
}

/** Optional filters. Mirrors `remoteWalletListQuerySchema`. */
export interface RemoteWalletFilters {
  status?: RemoteWalletData['status']
  type?: RemoteWalletData['type']
}

/** Shape of `GET /api/remote-wallets/[id]/balance`. */
export interface RemoteWalletBalance {
  balanceSats: number
  /** False when the wallet did not answer (balance then reads 0). */
  reachable?: boolean
  /** This server refuses the wallet's relays; the wallet itself may be fine. */
  reason?: 'relay_refused' | 'relay_unresolved'
}

/** Why there is no balance to show, or null when the wallet answered. */
export function unreachableLabel(balance: RemoteWalletBalance): string | null {
  if (balance.reachable !== false) return null
  if (balance.reason === 'relay_refused') return 'Relay refused'
  if (balance.reason === 'relay_unresolved') return 'Relay not found'
  return 'Unreachable'
}

/** Shape of `GET /api/remote-wallets/[id]/connection-string`. */
export interface RemoteWalletConnectionString {
  connectionString: string
}

/**
 * Fetch the wallet's NWC connection URI on demand. Used by inline
 * receive / send flows that need to call the relay directly from the
 * client. Pass `null` to skip the fetch — useful when the wallet
 * type isn't NWC or is REVOKED.
 *
 * The endpoint is owner-scoped + `force-dynamic`, so the URI never
 * touches a CDN cache and only the owner ever sees it.
 */
export function useRemoteWalletConnectionString(id: string | null) {
  return useApi<RemoteWalletConnectionString>(
    id ? `/api/remote-wallets/${id}/connection-string` : null
  )
}

/**
 * Live spendable balance for a single wallet. Pass `null` to skip the
 * fetch entirely (e.g. for REVOKED wallets, which have no live balance) —
 * `useApi(null)` is a no-op that stays in the idle state.
 *
 * Each row calls this independently so balances stream in in parallel,
 * each with its own loading/error state, instead of blocking the whole
 * table on N sequential relay round-trips.
 */
export function useRemoteWalletBalance(id: string | null) {
  return useApi<RemoteWalletBalance>(
    id ? `/api/remote-wallets/${id}/balance` : null
  )
}

const WALLET_DID_NOT_ANSWER = new Error('The wallet did not answer')

/**
 * Same as `useRemoteWalletBalance` but polls on a fixed interval so the
 * displayed value stays current without a manual refresh. Used by the
 * Connection Map wallet nodes — combined with `useAnimatedNumber` on
 * the rendering side it gives the "odometer ticking" feel.
 *
 * The interval is paused when `id` is null (skipping balance for
 * REVOKED wallets etc.) so we don't fire pointless requests for
 * wallets that have no live balance.
 *
 * Polling pauses while the tab is hidden and catches up on return, so a
 * backgrounded Connection Map doesn't hit the relay every 15 s per node.
 *
 * A wallet that did not answer comes back as an error with no balance: the 0
 * the server sends with `reachable: false` is not what the wallet holds.
 */
export function useLiveRemoteWalletBalance(
  id: string | null,
  opts?: { pollMs?: number }
) {
  const pollMs = opts?.pollMs ?? 15_000
  const result = useRemoteWalletBalance(id)
  useVisibleInterval(() => void result.refetch(), pollMs, id != null)

  return result.data?.reachable === false
    ? { ...result, data: null, error: result.error ?? WALLET_DID_NOT_ANSWER }
    : result
}

/**
 * List the authenticated user's Remote Wallets. By default the API hides
 * REVOKED rows; pass `{ status: 'REVOKED' }` to get them. Filters become
 * query params so `useApi`'s URL-based SWR cache keys each combination
 * independently.
 */
export function useRemoteWallets(filters?: RemoteWalletFilters) {
  const params = new URLSearchParams()
  if (filters?.status) params.set('status', filters.status)
  if (filters?.type) params.set('type', filters.type)
  const qs = params.toString()
  const path = qs ? `/api/remote-wallets?${qs}` : '/api/remote-wallets'
  return useApi<RemoteWalletData[]>(path)
}

/**
 * Fetch a single Remote Wallet by id (the detail page). Pass `null` to skip.
 * Returns the same DTO shape as the list — `config` secrets never travel here.
 */
export function useRemoteWallet(id: string | null) {
  return useApi<RemoteWalletData>(id ? `/api/remote-wallets/${id}` : null)
}

/**
 * Body shape for `POST /api/remote-wallets`. The `config` is typed loosely
 * so different driver types can plug their own shapes — the server runs
 * each through the matching driver's Zod schema.
 */
export interface CreateRemoteWalletInput {
  name: string
  type: RemoteWalletData['type']
  config: unknown
  isDefault?: boolean
}

/**
 * Body shape for `PATCH /api/remote-wallets/[id]`. Server-side schema
 * requires at least one field — passing an empty object will 400 — so
 * the per-action helpers below always populate something.
 */
export interface UpdateRemoteWalletInput {
  name?: string
  isDefault?: boolean
  status?: RemoteWalletData['status']
}

/** What a wallet leaves unfinished; see `assertNoOpenPayments` on the server. */
export interface UnresolvedPayments {
  /** How many there are: the number to confirm. */
  unresolved: number
  /** Those that may have been paid, or not. */
  unknownResult: number
  /** Automatic forwards with money that was never sent. */
  notForwarded: number
  /** Cards that cannot pay until their payment has a result. */
  cards: number
}

/** What the owner accepted to leave behind when removing a wallet. */
export interface RemovalConfirmation {
  /** The sats it holds, or null when the wallet did not answer. */
  balance?: number | null
  /** Payments that never got a final result. */
  unresolved?: UnresolvedPayments
}

/**
 * What a refused removal asks the owner to confirm. Undefined for any other
 * error.
 */
export function confirmationNeeded(
  err: unknown
): RemovalConfirmation | undefined {
  if (!(err instanceof ApiClientError)) return undefined
  const details = err.details as
    | ({ reason?: string; balanceSats?: number | null } & UnresolvedPayments)
    | undefined
  switch (details?.reason) {
    case 'BALANCE_NOT_CONFIRMED':
      return { balance: details.balanceSats }
    case 'UNRESOLVED_PAYMENTS':
      return { unresolved: details }
  }
}

function confirmationHeaders({ balance, unresolved }: RemovalConfirmation) {
  return {
    ...(balance !== undefined && {
      'x-confirm-balance': String(balance ?? 'unknown')
    }),
    ...(unresolved !== undefined && {
      'x-confirm-unresolved': String(unresolved.unresolved)
    })
  }
}

/**
 * Mutations for Remote Wallets. Each helper hits the matching REST verb
 * and then invalidates the cached list path so any mounted
 * `useRemoteWallets` refetches on the next render. The invalidation
 * bridges the gap until a `remote-wallets:updated` SSE event is wired
 * into `getEventTypeForPath`.
 */
export function useRemoteWalletMutations() {
  const create = useMutation<CreateRemoteWalletInput, RemoteWalletData>()
  const createLncurl = useMutation<{ name?: string }, RemoteWalletData>()
  const update = useMutation<UpdateRemoteWalletInput, RemoteWalletData>()
  const remove = useMutation<void, void>()
  const removePermanent = useMutation<void, void>()

  return {
    createWallet: async (input: CreateRemoteWalletInput) => {
      const created = await create.mutate('post', '/api/remote-wallets', input)
      invalidateApiPath('/api/remote-wallets')
      return created
    },

    /**
     * Provision a disposable LNCurl wallet. The server mints the NWC string;
     * pass `isDefault=true` to bind the primary Lightning Address to it.
     * Available only when the operator has enabled LNCurl in Settings → Wallet.
     */
    createLncurlWallet: async (input?: {
      name?: string
      isDefault?: boolean
    }) => {
      const created = await createLncurl.mutate(
        'post',
        '/api/remote-wallets/lncurl',
        input ?? {}
      )
      invalidateApiPath('/api/remote-wallets')
      invalidateApiPath('/api/wallet/addresses')
      invalidateApiPath('/api/users/me')
      return created
    },

    /**
     * Compatibility shortcut: bind the user's primary Lightning Address to
     * this wallet. The server synchronizes the legacy/display isDefault flag
     * from that address link.
     */
    setPrimary: async (id: string) => {
      const updated = await update.mutate(
        'patch',
        `/api/remote-wallets/${id}`,
        { isDefault: true }
      )
      invalidateApiPath('/api/remote-wallets')
      invalidateApiPath('/api/wallet/addresses')
      invalidateApiPath('/api/users/me')
      return updated
    },

    /**
     * Bring an archived (DEAD) wallet back to ACTIVE, optionally rebinding the
     * primary Lightning Address to it in the same request.
     */
    restoreWallet: async (id: string, makePrimary: boolean) => {
      const updated = await update.mutate(
        'patch',
        `/api/remote-wallets/${id}`,
        makePrimary
          ? { status: 'ACTIVE', isDefault: true }
          : { status: 'ACTIVE' }
      )
      invalidateApiPath('/api/remote-wallets')
      invalidateApiPath('/api/wallet/addresses')
      invalidateApiPath('/api/users/me')
      return updated
    },

    /** Rename a wallet. Server enforces the `(userId, name)` unique index. */
    renameWallet: async (id: string, name: string) => {
      const updated = await update.mutate(
        'patch',
        `/api/remote-wallets/${id}`,
        { name }
      )
      invalidateApiPath('/api/remote-wallets')
      invalidateApiPath('/api/wallet/addresses')
      invalidateApiPath('/api/users/me')
      return updated
    },

    /**
     * Flip a wallet between ACTIVE and DISABLED. A disabled wallet stays
     * in the list (so it's re-enableable) but shouldn't be selected for
     * new payment routes. REVOKED is terminal and not reachable here —
     * callers gate the affordance on the current status.
     */
    setStatus: async (id: string, status: 'ACTIVE' | 'DISABLED') => {
      const updated = await update.mutate(
        'patch',
        `/api/remote-wallets/${id}`,
        { status }
      )
      invalidateApiPath('/api/remote-wallets')
      return updated
    },

    /**
     * Soft-delete. Server flips `status → REVOKED` and moves the cards and
     * addresses on it to the primary wallet; if this wallet backs the primary
     * address, that address becomes unconfigured. The wallet vanishes from the
     * default list (which excludes REVOKED) but the row stays for audit.
     * `confirmed` repeats what {@link confirmationNeeded} found in a refusal.
     */
    deleteWallet: async (id: string, confirmed: RemovalConfirmation = {}) => {
      await remove.mutate(
        'del',
        `/api/remote-wallets/${id}`,
        undefined,
        confirmationHeaders(confirmed)
      )
      invalidateApiPath('/api/remote-wallets')
      invalidateApiPath('/api/wallet/addresses')
      invalidateApiPath('/api/wallet/cards')
      invalidateApiPath('/api/cards')
      invalidateApiPath('/api/users/me')
    },

    /**
     * Hard-delete an already-retired wallet (DEAD / REVOKED / DISABLED) — the
     * row is physically removed. Used by the archived "graveyard" to clear a
     * dead disposable wallet for good. The server refuses this for ACTIVE
     * wallets.
     */
    permanentlyDeleteWallet: async (
      id: string,
      confirmed: RemovalConfirmation = {}
    ) => {
      await removePermanent.mutate(
        'del',
        `/api/remote-wallets/${id}?permanent=true`,
        undefined,
        confirmationHeaders(confirmed)
      )
      invalidateApiPath('/api/remote-wallets')
      invalidateApiPath('/api/wallet/addresses')
      invalidateApiPath('/api/wallet/cards')
      invalidateApiPath('/api/cards')
      invalidateApiPath('/api/users/me')
    },

    /** Aggregate spinner — true while ANY of the helpers is in flight. */
    loading:
      create.loading ||
      createLncurl.loading ||
      update.loading ||
      remove.loading ||
      removePermanent.loading,
    error:
      create.error ||
      createLncurl.error ||
      update.error ||
      remove.error ||
      removePermanent.error
  }
}
