import {
  NWCClient,
  Nip47Error,
  Nip47TimeoutError,
  Nip47WalletError
} from '@getalby/sdk'
import type { Nip47Notification, Nip47NotificationType } from '@getalby/sdk'
import type { Logger } from 'pino'
import type {
  ListenerConnection,
  NwcProxyErrorCode,
  NwcProxyMethod
} from '@lawallet-nwc/shared'
import type { DesiredWallet } from '../db'
import { diffWallets, type CurrentWallet } from './reconcile'
import { RelayRefusedError } from './private-relay'
import { SharedRelayHub, type RelaySocket } from './shared-relays'

const SUBSCRIBED_TYPES: Nip47NotificationType[] = [
  'payment_received',
  'payment_sent'
]

/** Transport/wallet failure surfaced by {@link NwcPool.request}. */
export class NwcPoolError extends Error {
  code: NwcProxyErrorCode
  walletErrorCode?: string

  constructor(
    code: NwcProxyErrorCode,
    message: string,
    walletErrorCode?: string
  ) {
    super(message)
    this.name = 'NwcPoolError'
    this.code = code
    this.walletErrorCode = walletErrorCode
  }
}

type WalletState =
  'connecting' | 'negotiating' | 'ready' | 'disconnected' | 'error' | 'closed'

interface WalletConnection {
  wallet: DesiredWallet
  /** Relay hosts from the connection string — the cooldown key. */
  hosts: string[]
  client: NWCClient | null
  unsub: (() => void) | null
  state: WalletState
  lastEventAt: Date | null
  lastErrorAt: Date | null
  lastError: string | null
  lastCatchupAt: Date | null
  /**
   * Last time the wallet demonstrably answered: a received notification, a
   * successful proxied request, a successful liveness probe, or the initial
   * subscribe. Anchors dead-wallet detection — a wallet silent past the
   * threshold WHILE its relays stay up is a destroyed LNCurl wallet.
   */
  lastResponsiveAt: Date | null
  /** True once warmup completed at least once. False = warmup-stuck wallet. */
  everReady: boolean
  /**
   * Set after web has been told this wallet is dead. Reconnects back off from
   * the 60s ceiling to `retryAfterMs` (the archive retry interval) instead of
   * hammering relays forever — the pool never removes the wallet itself, the
   * `remote_wallet_changed` trigger does that once web archives the row.
   */
  parked: boolean
  retryTimer: NodeJS.Timeout | null
  retryAttempt: number
  /** The last connect attempt passed the relay check and failed all the same. */
  connectFailed: boolean
  errorNotified: boolean
  /** Relay-connectivity snapshot the reconnect watcher diffs against. */
  wasConnected: boolean
  /** Bumped on remove/rotate so stale async connects abort themselves. */
  generation: number
  /** Foreground card payments suppress maintenance probes/catch-up work. */
  foregroundPayments: number
}

/** Per-wallet view the auto-archive rule reads (includes never-ready wallets). */
export interface WalletLivenessSnapshot {
  wallet: DesiredWallet
  state: WalletState
  everReady: boolean
  lastResponsiveAt: Date | null
  parked: boolean
  /**
   * Consecutive failed connect attempts. Non-zero means this wallet is in a
   * retry cycle, which matters because a warmup-stuck wallet spends part of
   * every cycle back in `connecting` — indistinguishable from a fresh startup
   * handshake by state alone.
   */
  retryAttempt: number
}

// The SDK methods take typed NIP-47 request objects; proxied params arrive as
// a plain record built by web's driver, so each entry casts at the boundary.
/* eslint-disable @typescript-eslint/no-explicit-any */
const METHOD_MAP: Record<
  NwcProxyMethod,
  (client: NWCClient, params: Record<string, unknown>) => Promise<unknown>
> = {
  get_info: client => client.getInfo(),
  get_balance: client => client.getBalance(),
  pay_invoice: (client, params) => client.payInvoice(params as any),
  make_invoice: (client, params) => client.makeInvoice(params as any),
  lookup_invoice: (client, params) => client.lookupInvoice(params as any),
  list_transactions: (client, params) => client.listTransactions(params as any)
}
/* eslint-enable @typescript-eslint/no-explicit-any */

export interface NwcPoolDeps {
  log: Logger
  /** Per-relay-host cooldown (env RELAY_COOLDOWN_BASE_MS / _MAX_MS). */
  relayCooldownBaseMs?: number
  relayCooldownMaxMs?: number
  /** Min gap between connect starts (env CONNECT_STAGGER_MS). */
  connectStaggerMs?: number
  /** REQs per shared relay socket before spilling to another (env RELAY_MAX_SUBS_PER_SOCKET). */
  relayMaxSubsPerSocket?: number
  /**
   * Keeps wallets off relays on a private network; omitted when env
   * NWC_ALLOW_PRIVATE_RELAYS is set. `check` runs before every connect and
   * throws to refuse the wallet, `webSocket` is what every relay socket is
   * opened with, reconnects included.
   */
  relayGuard?: {
    check: (wallet: DesiredWallet) => Promise<void>
    webSocket: RelaySocket
  }
  onNotification: (
    wallet: DesiredWallet,
    notification: Nip47Notification
  ) => void
  /** Fired once per error streak (reset on successful subscribe). */
  onWalletError?: (wallet: DesiredWallet, error: Error) => void
  /**
   * True when warmup errors for this wallet must stay out of Sentry: web has
   * already been told it is dead, so its failures are expected noise. Backed by
   * a persisted flag, so it holds across restarts (LAWALLET-LISTENER-1/2).
   */
  isArchiveReported?: (walletId: string) => boolean
  /**
   * Proof of life worth persisting: a completed warmup (`ready: true`), a
   * received notification, or a successful proxied call/probe. The pool keeps
   * its own in-memory clock regardless; this is the durable mirror.
   */
  onLiveness?: (walletId: string, at: Date, ready: boolean) => void
  /**
   * Fired by a TARGETED reconcile (one `remote_wallet_changed` NOTIFY), never by
   * the bulk startup/periodic reconcile — resetting the whole pool at boot is
   * exactly what must not happen to the idle clock.
   *
   * `readded: true` means the wallet entered the pool or had its credential
   * rotated (a DEAD → ACTIVE restore, an un-archived proxy, a new NWC URI):
   * whatever idleness it accrued while it was gone is not its own, so it earns a
   * fresh archive window. `readded: false` is a plain metadata refresh of a
   * wallet that never left — the clock only resets there if web had already been
   * told the wallet was dead, i.e. web un-archived it.
   */
  onWalletRestored?: (walletId: string, opts: { readded: boolean }) => void
  /** Fired after a wallet's live subscription is established (startup, add, rotation). */
  onSubscribed?: (wallet: DesiredWallet, client: NWCClient) => void
  /**
   * Fired when the 30s watcher sees a wallet's relay connectivity flip back
   * from disconnected to connected — the SDK resubscribed on its own, but
   * events published during the gap were missed (catch-up trigger).
   */
  onReconnected?: (wallet: DesiredWallet, client: NWCClient) => void
}

/** How often the reconnect watcher samples relay connectivity. */
const WATCHER_INTERVAL_MS = 30000
/** Avoid a startup relay storm while keeping enough parallel warm-ups. */
const MAX_CONCURRENT_NEGOTIATIONS = 8
const WARMUP_TIMEOUT_MS = 15000
/**
 * Number of retry attempts before reporting retryable warmup errors to
 * onWalletError (Sentry). Transient failures like missing kind 13194 or SDK
 * timeouts during connect() often resolve on retry — reporting them on every
 * first failure drowns real payment errors. Only persistent failures (3+
 * consecutive attempts) are worth alerting on.
 */
const WARMUP_RETRY_SENTRY_THRESHOLD = 3
/** A cooldown probe that never reports back (wallet removed mid-connect) frees the slot after this. */
const PROBE_STALE_MS = 60000

/**
 * Shared backoff for one relay host. Every wallet on the host waits it out;
 * once it expires exactly one connect (the probe) may try. Probe success
 * clears it, probe failure doubles it.
 */
interface HostCooldown {
  until: number
  attempt: number
  prober: string | null
  probeAt: number
}

/**
 * Holds one live NWCClient per ACTIVE NWC RemoteWallet for the process
 * lifetime. The SDK owns resubscribes after the first successful subscribe;
 * this pool owns initial-connect backoff, rotation, and state tracking.
 */
export class NwcPool {
  private readonly deps: NwcPoolDeps
  private readonly connections = new Map<string, WalletConnection>()
  private readonly byConnectionString = new Map<string, string>()
  /** Serializes reconciles so two never interleave. */
  private queue: Promise<void> = Promise.resolve()
  private closed = false
  private watcherTimer: NodeJS.Timeout | null = null
  private readonly readyWaiters = new Map<
    string,
    Set<(ready: boolean) => void>
  >()
  private connectQueue: WalletConnection[] = []
  private activeConnects = 0
  /**
   * relay.getalby.com 429s a single IP opening ~94 sockets (2026-11-25). The
   * per-wallet backoff can't help there — N wallets on one host keep dialing
   * it — so failures to connect are tracked per HOST and every wallet on it
   * pauses together.
   */
  private readonly hostCooldowns = new Map<string, HostCooldown>()
  private readonly cooldownBaseMs: number
  private readonly cooldownMaxMs: number
  private readonly connectStaggerMs: number
  private nextConnectAt = 0
  private drainTimer: NodeJS.Timeout | null = null
  /** One WebSocket per relay for every pooled client, not one per client. */
  private readonly relayHub: SharedRelayHub

  constructor(deps: NwcPoolDeps) {
    this.deps = deps
    this.cooldownBaseMs = deps.relayCooldownBaseMs ?? 5000
    this.cooldownMaxMs = deps.relayCooldownMaxMs ?? 300000
    this.connectStaggerMs = deps.connectStaggerMs ?? 0
    this.relayHub = new SharedRelayHub(
      deps.relayMaxSubsPerSocket ?? 100,
      deps.relayGuard?.webSocket
    )
    // State accuracy matters to the payment fast path even when missed-event
    // catch-up is disabled, so the relay watcher always runs. onReconnected
    // remains optional.
    this.watcherTimer = setInterval(
      () => this.checkReconnects(),
      WATCHER_INTERVAL_MS
    )
    this.watcherTimer.unref()
  }

  private checkReconnects(): void {
    for (const conn of this.connections.values()) {
      if (
        (conn.state !== 'ready' && conn.state !== 'disconnected') ||
        !conn.client
      ) {
        continue
      }
      const connected = isConnectedSafe(conn.client)
      if (!connected && this.isHostCooling(conn)) {
        this.suspend(conn, 'relay host cooling down')
        continue
      }
      if (!connected) {
        conn.state = 'disconnected'
      } else if (!conn.wasConnected || conn.state === 'disconnected') {
        // The SDK completed a fresh handshake on its own: the host is back.
        this.clearHostCooldowns(connectedHosts(conn.client))
        conn.state = 'ready'
        this.resolveReadyWaiters(conn.wallet.id, true)
        this.deps.onReconnected?.(conn.wallet, conn.client)
      }
      conn.wasConnected = connected
    }
  }

  /** Records when a catch-up run completed, surfaced in /status snapshots. */
  noteCatchup(walletId: string, at: Date): void {
    const conn = this.connections.get(walletId)
    if (conn) conn.lastCatchupAt = at
  }

  /**
   * Whether a silent wallet could have been heard:
   *
   *  - `refused`: this service does not connect to its relays right now. It
   *    refuses them, or none of their names resolves;
   *  - `untried`: its relays can be used, but no connection has failed since. A
   *    client that waits out its own reconnect delay is redialled now;
   *  - `failed`: its relays can be used, and the last connection failed.
   */
  async relayVerdict(
    wallet: DesiredWallet
  ): Promise<'refused' | 'untried' | 'failed'> {
    try {
      await this.deps.relayGuard?.check(wallet)
    } catch (err) {
      if (err instanceof RelayRefusedError) return 'refused'
    }
    const conn = this.connections.get(wallet.id)
    if (!conn) return 'untried'
    // A host cools down because connecting to it failed.
    if (conn.connectFailed || this.isHostCooling(conn)) return 'failed'
    if (conn.state === 'disconnected') {
      this.suspend(conn, 'redialled after a long silence')
    }
    return 'untried'
  }

  /** Bump the liveness clock — called by the prober on a successful probe. */
  markResponsive(walletId: string): void {
    const conn = this.connections.get(walletId)
    if (!conn) return
    conn.lastResponsiveAt = new Date()
    this.deps.onLiveness?.(walletId, conn.lastResponsiveAt, false)
  }

  /**
   * Everything the auto-archive rule needs about the pooled wallets. Includes
   * wallets that never reached `ready` — the whole point of issue #279 is that
   * warmup-stuck wallets must be reachable by the archive path, and
   * {@link deadCandidates} deliberately only sees `ready` ones.
   */
  livenessSnapshot(): WalletLivenessSnapshot[] {
    return [...this.connections.values()].map(conn => ({
      wallet: conn.wallet,
      state: conn.state,
      everReady: conn.everReady,
      lastResponsiveAt: conn.lastResponsiveAt,
      parked: conn.parked,
      retryAttempt: conn.retryAttempt
    }))
  }

  /**
   * Stops the reconnect storm for a wallet web has been told is dead: cancels
   * the pending retry, drops the client, and schedules a single retry
   * `retryAfterMs` out instead of the 60s backoff ceiling. The wallet stays in
   * the pool — removal is web's job (archive → `remote_wallet_changed`) — so a
   * wallet web declines to archive still recovers, just calmly.
   */
  parkWallet(walletId: string, retryAfterMs: number): void {
    const conn = this.connections.get(walletId)
    if (!conn || conn.state === 'closed' || conn.parked) return
    conn.parked = true
    conn.errorNotified = true
    if (conn.retryTimer) {
      clearTimeout(conn.retryTimer)
      conn.retryTimer = null
    }
    if (conn.state !== 'ready') this.teardownClient(conn)
    this.resolveReadyWaiters(walletId, false)
    // `retryAttempt` is deliberately NOT reset: if the un-park attempt fails
    // too, the normal backoff resumes at its 60s ceiling instead of restarting
    // from 1s, so the pre-park storm can't come back for the window between
    // this attempt and the next archive sweep.
    conn.retryTimer = setTimeout(() => {
      conn.retryTimer = null
      conn.parked = false
      this.enqueueConnect(conn, false)
    }, retryAfterMs)
    conn.retryTimer.unref()
    this.deps.log.warn({ walletId, retryAfterMs }, 'pool.wallet_parked')
  }

  /**
   * Wallets that look dead: subscribed, relays currently CONNECTED (so this is
   * the wallet going silent, not a network outage), and no proof of life for
   * at least `thresholdMs`. The prober confirms with an active probe before
   * declaring death — this is only the candidate filter.
   */
  deadCandidates(thresholdMs: number): Array<{
    wallet: DesiredWallet
    client: NWCClient
    unresponsiveMs: number
  }> {
    const now = Date.now()
    const out: Array<{
      wallet: DesiredWallet
      client: NWCClient
      unresponsiveMs: number
    }> = []
    for (const conn of this.connections.values()) {
      if (
        conn.state !== 'ready' ||
        !conn.client ||
        conn.foregroundPayments > 0
      ) {
        continue
      }
      // Relays down → unreachable is a transport fault, NOT wallet death.
      if (!isConnectedSafe(conn.client)) continue
      // A probe's reply subscription would reconnect into the cooling host.
      if (this.isHostCooling(conn)) continue
      if (!conn.lastResponsiveAt) continue
      const unresponsiveMs = now - conn.lastResponsiveAt.getTime()
      if (unresponsiveMs >= thresholdMs) {
        out.push({ wallet: conn.wallet, client: conn.client, unresponsiveMs })
      }
    }
    return out
  }

  /** True iff the wallet's relays are currently connected (guarded read). */
  relaysConnected(walletId: string): boolean {
    const conn = this.connections.get(walletId)
    return !!conn?.client && isConnectedSafe(conn.client)
  }

  /**
   * True iff the pool STILL holds this exact client for the wallet. The prober
   * captures a client, then awaits a probe — a rotation/removal can swap in a
   * fresh client meanwhile, and a timeout against the old (closed) client must
   * not be read as death of the new one.
   */
  holdsClient(walletId: string, client: NWCClient): boolean {
    return this.connections.get(walletId)?.client === client
  }

  /** Live subscriptions — the periodic catch-up sweep iterates these. */
  subscribedClients(): Array<{ wallet: DesiredWallet; client: NWCClient }> {
    const out: Array<{ wallet: DesiredWallet; client: NWCClient }> = []
    for (const conn of this.connections.values()) {
      if (
        conn.state === 'ready' &&
        conn.client &&
        conn.foregroundPayments === 0
      ) {
        out.push({ wallet: conn.wallet, client: conn.client })
      }
    }
    return out
  }

  /** Seeds per-wallet lastEventAt from the persistent store at startup. */
  seedLastEventAt(byWallet: Map<string, Date>): void {
    for (const [walletId, at] of byWallet) {
      const conn = this.connections.get(walletId)
      if (conn && !conn.lastEventAt) conn.lastEventAt = at
    }
  }

  reconcile(desired: DesiredWallet[]): Promise<void> {
    return this.enqueue(() => this.applyFull(desired))
  }

  reconcileOne(walletId: string, row: DesiredWallet | null): Promise<void> {
    return this.enqueue(async () => this.applyOne(walletId, row))
  }

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const run = this.queue.then(fn, fn)
    this.queue = run.catch(() => {})
    return run
  }

  private async applyFull(desired: DesiredWallet[]): Promise<void> {
    if (this.closed) return
    const current: CurrentWallet[] = [...this.connections.values()].map(c => ({
      id: c.wallet.id,
      connectionString: c.wallet.connectionString
    }))
    const diff = diffWallets(current, desired)

    for (const id of diff.remove) this.removeWallet(id)
    for (const wallet of diff.update) {
      this.removeWallet(wallet.id)
      this.addWallet(wallet)
    }
    for (const wallet of diff.add) this.addWallet(wallet)

    // Refresh display metadata in place — no reconnect needed.
    for (const wallet of desired) {
      const conn = this.connections.get(wallet.id)
      if (conn) conn.wallet = { ...wallet }
    }
  }

  private applyOne(walletId: string, row: DesiredWallet | null): void {
    if (this.closed) return
    const existing = this.connections.get(walletId)

    if (!row) {
      if (existing) this.removeWallet(walletId)
      return
    }
    if (!existing) {
      this.addWallet(row, true)
      this.deps.onWalletRestored?.(walletId, { readded: true })
      return
    }
    if (existing.wallet.connectionString !== row.connectionString) {
      this.removeWallet(walletId)
      this.addWallet(row, true)
      this.deps.onWalletRestored?.(walletId, { readded: true })
      return
    }
    existing.wallet = { ...row }
    // Still pooled: only interesting if web had already been told this wallet is
    // dead and has since un-archived it (an LUD-16 proxy with settlements in
    // flight never leaves the pool, so a re-enable arrives as a plain refresh).
    this.deps.onWalletRestored?.(walletId, { readded: false })
  }

  private addWallet(wallet: DesiredWallet, priority = false): void {
    const conn: WalletConnection = {
      wallet: { ...wallet },
      hosts: relayHosts(wallet.connectionString),
      client: null,
      unsub: null,
      state: 'connecting',
      lastEventAt: null,
      lastErrorAt: null,
      lastError: null,
      lastCatchupAt: null,
      lastResponsiveAt: null,
      everReady: false,
      parked: false,
      retryTimer: null,
      retryAttempt: 0,
      connectFailed: false,
      errorNotified: false,
      wasConnected: false,
      generation: 0,
      foregroundPayments: 0
    }
    this.connections.set(wallet.id, conn)
    this.byConnectionString.set(wallet.connectionString, wallet.id)
    this.enqueueConnect(conn, priority)
  }

  private enqueueConnect(conn: WalletConnection, priority: boolean): void {
    if (this.closed || this.connections.get(conn.wallet.id) !== conn) return
    if (priority) this.connectQueue.unshift(conn)
    else this.connectQueue.push(conn)
    this.drainConnectQueue()
  }

  private drainConnectQueue(): void {
    while (
      !this.closed &&
      this.activeConnects < MAX_CONCURRENT_NEGOTIATIONS &&
      this.connectQueue.length > 0
    ) {
      const staggerWait = this.nextConnectAt - Date.now()
      if (staggerWait > 0) {
        this.scheduleDrain(staggerWait)
        return
      }
      const conn = this.connectQueue.shift()!
      if (this.connections.get(conn.wallet.id) !== conn) continue
      const hostWait = this.hostWaitMs(conn)
      if (hostWait > 0) {
        this.deferConnect(conn, hostWait)
        continue
      }
      this.nextConnectAt = Date.now() + this.connectStaggerMs
      this.activeConnects++
      void this.connect(conn).finally(() => {
        this.activeConnects--
        this.drainConnectQueue()
      })
    }
  }

  private scheduleDrain(ms: number): void {
    if (this.drainTimer) return
    this.drainTimer = setTimeout(() => {
      this.drainTimer = null
      this.drainConnectQueue()
    }, ms)
    this.drainTimer.unref()
  }

  /** Re-queue after the host cooldown, spread by up to 25% so the herd thins. */
  private deferConnect(conn: WalletConnection, ms: number): void {
    if (conn.retryTimer) clearTimeout(conn.retryTimer)
    conn.retryTimer = setTimeout(
      () => {
        conn.retryTimer = null
        this.enqueueConnect(conn, false)
      },
      // nosemgrep: node_insecure_random_generator -- retry/cooldown jitter, not security-sensitive
      Math.round(ms * (1 + Math.random() * 0.25))
    )
    conn.retryTimer.unref()
  }

  /** True while EVERY relay host of the wallet is inside an active cooldown. */
  isRelayCoolingDown(walletId: string): boolean {
    const conn = this.connections.get(walletId)
    return !!conn && this.isHostCooling(conn)
  }

  private isHostCooling(conn: WalletConnection): boolean {
    const now = Date.now()
    return (
      conn.hosts.length > 0 &&
      conn.hosts.every(host => (this.hostCooldowns.get(host)?.until ?? 0) > now)
    )
  }

  /**
   * 0 = this connect may dial now (some host is open, or this connect is the
   * probe for an expired cooldown). Otherwise how long to wait.
   */
  private hostWaitMs(conn: WalletConnection): number {
    if (conn.hosts.length === 0) return 0
    const now = Date.now()
    let wait = Infinity
    for (const host of conn.hosts) {
      const cd = this.hostCooldowns.get(host)
      if (!cd) return 0
      if (cd.until > now) {
        wait = Math.min(wait, cd.until - now)
      } else if (!cd.prober || now - cd.probeAt > PROBE_STALE_MS) {
        cd.prober = conn.wallet.id
        cd.probeAt = now
        return 0
      } else {
        // Another wallet is probing — check back once it has had time to land.
        wait = Math.min(wait, this.cooldownBaseMs)
      }
    }
    return wait
  }

  /**
   * A 429 / failed handshake: open (or extend) the cooldown on each of the
   * wallet's hosts. Failures that land while a cooldown is already active
   * are the same outage seen by concurrent connects — they don't escalate.
   */
  private noteHostFailure(conn: WalletConnection, error: Error): void {
    const now = Date.now()
    let opened = false
    for (const host of conn.hosts) {
      const cd = this.hostCooldowns.get(host)
      if (cd && cd.until > now) continue
      const attempt = cd ? cd.attempt + 1 : 0
      const base = Math.min(
        this.cooldownBaseMs * 2 ** attempt,
        this.cooldownMaxMs
      )
      // nosemgrep: node_insecure_random_generator -- retry/cooldown jitter, not security-sensitive
      const cooldownMs = Math.round(base * (1 + Math.random() * 0.25))
      this.hostCooldowns.set(host, {
        until: now + cooldownMs,
        attempt,
        prober: null,
        probeAt: 0
      })
      opened = true
      this.deps.log.warn(
        { host, cooldownMs, attempt, error: error.message },
        'pool.relay_host_cooldown'
      )
    }
    if (!opened) return
    for (const other of this.connections.values()) {
      if (
        (other.state === 'ready' || other.state === 'disconnected') &&
        other.client &&
        !isConnectedSafe(other.client) &&
        this.isHostCooling(other)
      ) {
        this.suspend(other, 'relay host cooling down')
      }
    }
  }

  private clearHostCooldowns(hosts: string[]): void {
    for (const host of hosts) {
      if (this.hostCooldowns.delete(host)) {
        this.deps.log.info({ host }, 'pool.relay_host_recovered')
      }
    }
  }

  /** A probe that ended without a verdict lets the next wallet probe. */
  private releaseProbe(conn: WalletConnection): void {
    for (const host of conn.hosts) {
      const cd = this.hostCooldowns.get(host)
      if (cd?.prober === conn.wallet.id) cd.prober = null
    }
  }

  /**
   * A disconnected client's SDK subscription runs its own reconnect loop
   * (1s → 5min, per wallet), which is exactly the storm the cooldown exists
   * to stop. Drop the client and let the gated connect queue bring it back.
   */
  private suspend(conn: WalletConnection, reason: string): void {
    this.teardownClient(conn)
    conn.state = 'error'
    conn.wasConnected = false
    conn.lastErrorAt = new Date()
    conn.lastError = reason
    this.enqueueConnect(conn, false)
  }

  private removeWallet(walletId: string): void {
    const conn = this.connections.get(walletId)
    if (!conn) return
    conn.generation++
    conn.state = 'closed'
    this.resolveReadyWaiters(walletId, false)
    if (conn.retryTimer) clearTimeout(conn.retryTimer)
    this.teardownClient(conn)
    // Two rows can carry the same connection string; only the row that owns
    // the routing entry may drop it.
    if (
      this.byConnectionString.get(conn.wallet.connectionString) === walletId
    ) {
      this.byConnectionString.delete(conn.wallet.connectionString)
    }
    this.connections.delete(walletId)
    this.deps.log.info({ walletId }, 'pool.wallet_removed')
  }

  private teardownClient(conn: WalletConnection): void {
    // unsub()/close() are best-effort AND may return a promise (the SDK's
    // SimplePool close awaits socket teardown). Swallow both sync throws and
    // async rejections — a teardown hiccup on a dying wallet must never float
    // up as an unhandledRejection and crash the daemon.
    try {
      const r = conn.unsub?.() as unknown
      if (isThenable(r)) r.catch(() => {})
    } catch {
      // best-effort
    }
    try {
      const r = conn.client?.close() as unknown
      if (isThenable(r)) r.catch(() => {})
    } catch {
      // best-effort
    }
    conn.unsub = null
    conn.client = null
  }

  private async connect(conn: WalletConnection): Promise<void> {
    const generation = conn.generation
    const { log } = this.deps
    conn.state = 'connecting'
    let client: NWCClient | null = null

    try {
      await this.deps.relayGuard?.check(conn.wallet)
      if (conn.generation !== generation) return
      client = new NWCClient({
        nostrWalletConnectUrl: conn.wallet.connectionString
      })
      this.relayHub.adopt(client as unknown as { pool: unknown })
      const unsub = await client.subscribeNotifications(notification => {
        // A synchronous throw here would escape into the SDK's relay event
        // dispatch (unhandled). Isolate it. A received notification is also
        // proof of life for dead-wallet detection.
        try {
          const now = new Date()
          conn.lastEventAt = now
          this.noteResponsive(conn)
          this.deps.onNotification(conn.wallet, notification)
        } catch (err) {
          this.deps.log.error(
            { err, walletId: conn.wallet.id },
            'pool.on_notification_threw'
          )
        }
      }, SUBSCRIBED_TYPES)

      if (conn.generation !== generation) {
        // Removed or rotated while we were connecting — undo quietly.
        try {
          unsub()
        } catch {
          // best-effort
        }
        client.close()
        return
      }

      conn.client = client
      conn.unsub = unsub
      conn.state = 'negotiating'

      // subscribeNotifications starts the relay work but may resolve before
      // the NIP-47 request/response channel is actually usable. A get_info
      // round-trip proves relay connectivity, encryption and wallet response
      // handling before the low-latency payment endpoint advertises readiness.
      // A wallet-level rejection still proves the transport is operational.
      try {
        await withTimeout(
          client.getInfo(),
          WARMUP_TIMEOUT_MS,
          'NWC get_info warm-up timed out'
        )
      } catch (err) {
        if (!(err instanceof Nip47WalletError)) throw err
        log.debug(
          { walletId: conn.wallet.id, code: err.code },
          'pool.wallet_warmup_rejected'
        )
      }

      if (conn.generation !== generation) {
        this.teardownClient(conn)
        return
      }

      this.clearHostCooldowns(connectedHosts(client))
      conn.state = 'ready'
      conn.retryAttempt = 0
      conn.connectFailed = false
      conn.errorNotified = false
      conn.everReady = true
      conn.parked = false
      // Seed the liveness clock so a freshly (re)subscribed wallet isn't
      // instantly a dead-wallet candidate.
      conn.lastResponsiveAt = new Date()
      this.deps.onLiveness?.(conn.wallet.id, conn.lastResponsiveAt, true)
      // Assume connected at subscribe time — the watcher corrects the flag on
      // its next sample and fires onReconnected on the false → true edge.
      conn.wasConnected = true
      log.info(
        { walletId: conn.wallet.id, relays: client.relayUrls },
        'pool.wallet_ready'
      )
      this.resolveReadyWaiters(conn.wallet.id, true)
      this.deps.onSubscribed?.(conn.wallet, client)
    } catch (err) {
      // Until the subscription resolves the client lives only in this frame,
      // so `teardownClient` below cannot reach it. Close it here or every
      // failed attempt leaves its relay subscriptions behind.
      if (client && conn.client !== client) {
        try {
          client.close()
        } catch {
          // best-effort
        }
      }
      if (conn.generation !== generation) return
      const error = err instanceof Error ? err : new Error(String(err))
      conn.state = 'error'
      conn.connectFailed = !(error instanceof RelayRefusedError)
      conn.lastErrorAt = new Date()
      conn.lastError = error.message
      // Read before teardown: a relay that took the handshake isn't throttling.
      const reachedHosts = client ? connectedHosts(client) : []
      this.teardownClient(conn)
      if (isRelayThrottleError(error)) {
        this.noteHostFailure(conn, error)
      } else {
        this.clearHostCooldowns(reachedHosts)
        this.releaseProbe(conn)
      }

      const isRetryable = isRetryableWarmupError(error)
      if (conn.retryAttempt === 0) {
        // First failure: full stack for non-retryable, lighter log for transient
        if (isRetryable) {
          log.info(
            { error: error.message, walletId: conn.wallet.id },
            'pool.wallet_warmup_transient'
          )
        } else {
          log.warn(
            {
              err: error,
              walletId: conn.wallet.id,
              attempt: conn.retryAttempt
            },
            'pool.wallet_connect_failed'
          )
        }
      } else if (isPowerOfTwo(conn.retryAttempt)) {
        // Keep long-running outages observable without formatting the same
        // source-mapped stack every minute for every disconnected wallet.
        log.warn(
          {
            error: error.message,
            walletId: conn.wallet.id,
            attempt: conn.retryAttempt
          },
          'pool.wallet_connect_retrying'
        )
      }

      // Report to Sentry only for non-retryable errors OR after multiple
      // consecutive failures. Transient warmup issues (missing 13194, SDK
      // timeout) often resolve on retry — reporting them on every first
      // failure drowns real payment errors (LAWALLET-LISTENER-1/2). A wallet
      // web has already been told is dead never reports at all, in this process
      // lifetime or any later one — that persisted mute is what stops a restart
      // from re-storming Sentry with the same warmup failure.
      const shouldReport =
        (!isRetryable || conn.retryAttempt >= WARMUP_RETRY_SENTRY_THRESHOLD) &&
        !this.deps.isArchiveReported?.(conn.wallet.id)
      if (!conn.errorNotified && shouldReport) {
        conn.errorNotified = true
        this.deps.onWalletError?.(conn.wallet, error)
      }
      this.scheduleRetry(conn)
    }
  }

  private scheduleRetry(conn: WalletConnection): void {
    if (this.closed || conn.state === 'closed') return
    // Parked: the single archive-interval retry is already scheduled.
    if (conn.parked) return
    const base = Math.min(1000 * 2 ** conn.retryAttempt, 60000)
    // nosemgrep: node_insecure_random_generator -- retry/cooldown jitter, not security-sensitive
    const jitter = base * 0.25 * (Math.random() * 2 - 1)
    conn.retryAttempt++
    conn.retryTimer = setTimeout(
      () => {
        conn.retryTimer = null
        this.enqueueConnect(conn, true)
      },
      Math.round(base + jitter)
    )
    conn.retryTimer.unref()
  }

  /**
   * Proxies an NWC request through the already-open client for this
   * connection string. Throws {@link NwcPoolError} — `wallet_not_found` /
   * `wallet_not_connected` / `timeout` / `relay_error` are transport-level
   * (caller may fall back to a direct connection); `wallet_error` is the
   * wallet's own NIP-47 rejection and must be treated as final.
   */
  async request(
    connectionString: string,
    method: NwcProxyMethod,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<unknown> {
    const walletId = this.byConnectionString.get(connectionString)
    if (!walletId) {
      throw new NwcPoolError(
        'wallet_not_found',
        'No pooled connection for this wallet'
      )
    }
    return this.requestByWalletId(walletId, method, params, timeoutMs)
  }

  /** Legacy proxy request routed by wallet id after connection-string lookup. */
  async requestByWalletId(
    walletId: string,
    method: NwcProxyMethod,
    params: Record<string, unknown>,
    timeoutMs: number
  ): Promise<unknown> {
    const conn = this.requireReady(walletId)
    const client = conn.client as NWCClient

    let timer: NodeJS.Timeout | null = null
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new NwcPoolError(
              'timeout',
              `NWC ${method} timed out after ${timeoutMs}ms`
            )
          ),
        timeoutMs
      )
    })

    try {
      const result = await Promise.race([
        METHOD_MAP[method](client, params),
        timeout
      ])
      // A wallet that answered a proxied call is demonstrably alive.
      this.noteResponsive(conn)
      this.clearHostCooldowns(connectedHosts(client))
      return result
    } catch (err) {
      if (err instanceof NwcPoolError) throw err
      throw this.mapSdkError(conn, err)
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /** True when the wallet exists in the pool, regardless of readiness. */
  hasWallet(walletId: string): boolean {
    return this.connections.has(walletId)
  }

  /** True only after subscription + get_info negotiation completed. */
  isReady(walletId: string): boolean {
    const conn = this.connections.get(walletId)
    if (!conn?.client) return false
    const connected = isConnectedSafe(conn.client)
    if (!connected) {
      if (conn.state === 'ready') conn.state = 'disconnected'
      conn.wasConnected = false
      return false
    }
    // The SDK may reconnect between 30-second watcher samples. Promote only a
    // previously-negotiated disconnected client; never skip get_info while a
    // fresh connection is still in `negotiating`.
    if (conn.state === 'disconnected') {
      conn.state = 'ready'
      conn.wasConnected = true
      this.resolveReadyWaiters(walletId, true)
      this.deps.onReconnected?.(conn.wallet, conn.client)
    }
    return conn.state === 'ready'
  }

  /** Move a queued/error wallet ahead of background startup negotiations. */
  prioritizeWallet(walletId: string): void {
    const conn = this.connections.get(walletId)
    if (!conn || conn.state === 'ready' || conn.state === 'closed') return
    // A foreground demand for this wallet outranks the archive backoff.
    if (conn.parked) {
      conn.parked = false
      if (conn.retryTimer) {
        clearTimeout(conn.retryTimer)
        conn.retryTimer = null
      }
      this.enqueueConnect(conn, true)
      return
    }
    const queued = this.connectQueue.indexOf(conn)
    if (queued >= 0) {
      this.connectQueue.splice(queued, 1)
      this.connectQueue.unshift(conn)
      this.drainConnectQueue()
      return
    }
    if (conn.state === 'error' && conn.retryTimer) {
      clearTimeout(conn.retryTimer)
      conn.retryTimer = null
      this.enqueueConnect(conn, true)
    }
  }

  /** Waits briefly for an in-progress targeted reconcile/warm-up. */
  waitUntilReady(walletId: string, timeoutMs: number): Promise<boolean> {
    if (this.isReady(walletId)) return Promise.resolve(true)
    if (this.closed) return Promise.resolve(false)

    return new Promise(resolve => {
      const waiters = this.readyWaiters.get(walletId) ?? new Set()
      let settled = false
      const finish = (ready: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        waiters.delete(finish)
        if (waiters.size === 0) this.readyWaiters.delete(walletId)
        resolve(ready)
      }
      waiters.add(finish)
      this.readyWaiters.set(walletId, waiters)
      const timer = setTimeout(() => finish(this.isReady(walletId)), timeoutMs)
      timer.unref()
    })
  }

  /**
   * Starts one foreground payment on the already-warmed client. No outer
   * timeout is applied: callers may stop waiting, but the SDK operation keeps
   * running and can journal a late result.
   */
  async payInvoiceByWalletId(
    walletId: string,
    invoice: string
  ): Promise<unknown> {
    const conn = this.requireReady(walletId, 'wallet_not_connected')
    const client = conn.client as NWCClient
    conn.foregroundPayments++
    try {
      const result = await client.payInvoice({ invoice })
      this.noteResponsive(conn)
      return result
    } catch (err) {
      throw this.mapSdkError(conn, err)
    } finally {
      conn.foregroundPayments = Math.max(0, conn.foregroundPayments - 1)
    }
  }

  /** Read-only recovery for a payment whose dispatch outcome is ambiguous. */
  async lookupInvoiceByWalletId(
    walletId: string,
    paymentHash: string
  ): Promise<unknown> {
    const conn = this.requireReady(walletId, 'wallet_not_connected')
    try {
      const result = await conn.client!.lookupInvoice({
        payment_hash: paymentHash
      })
      this.noteResponsive(conn)
      return result
    } catch (err) {
      throw this.mapSdkError(conn, err)
    }
  }

  hasForegroundPayment(walletId: string): boolean {
    return (this.connections.get(walletId)?.foregroundPayments ?? 0) > 0
  }

  readinessSummary(): { total: number; ready: number; notReady: number } {
    const total = this.connections.size
    let ready = 0
    for (const conn of this.connections.values()) {
      if (this.isReady(conn.wallet.id)) ready++
    }
    return { total, ready, notReady: total - ready }
  }

  snapshot(): ListenerConnection[] {
    return [...this.connections.values()].map(conn => ({
      walletId: conn.wallet.id,
      walletName: conn.wallet.name,
      userId: conn.wallet.userId,
      state: conn.state,
      connected: conn.client ? isConnectedSafe(conn.client) : false,
      relayUrls: conn.client?.relayUrls ?? [],
      lastEventAt: conn.lastEventAt?.toISOString() ?? null,
      lastErrorAt: conn.lastErrorAt?.toISOString() ?? null,
      lastError: conn.lastError,
      lastCatchupAt: conn.lastCatchupAt?.toISOString() ?? null,
      parked: conn.parked
    }))
  }

  relaySummary(): { url: string; connected: boolean; walletCount: number }[] {
    const relays = new Map<
      string,
      { connected: boolean; walletCount: number }
    >()
    for (const conn of this.connections.values()) {
      if (!conn.client) continue
      // listConnectionStatus() is empty until the pool has dialed at least
      // once — those relays report as not-connected, matching 'connecting'.
      // Its keys are NORMALIZED by nostr-tools (bare domains gain a trailing
      // slash: wss://relay.x → wss://relay.x/), while relayUrls keeps the raw
      // URI from the connection string — normalize BOTH sides or every
      // bare-domain relay reads as disconnected forever.
      const status = new Map<string, boolean>()
      for (const [url, connected] of conn.client.pool.listConnectionStatus()) {
        status.set(normalizeRelayUrl(url), connected)
      }
      for (const rawUrl of conn.client.relayUrls) {
        const url = normalizeRelayUrl(rawUrl)
        const entry = relays.get(url) ?? { connected: false, walletCount: 0 }
        entry.walletCount++
        entry.connected = entry.connected || (status.get(url) ?? false)
        relays.set(url, entry)
      }
    }
    return [...relays.entries()].map(([url, entry]) => ({ url, ...entry }))
  }

  async closeAll(): Promise<void> {
    this.closed = true
    if (this.watcherTimer) {
      clearInterval(this.watcherTimer)
      this.watcherTimer = null
    }
    if (this.drainTimer) {
      clearTimeout(this.drainTimer)
      this.drainTimer = null
    }
    for (const conn of this.connections.values()) {
      conn.generation++
      conn.state = 'closed'
      this.resolveReadyWaiters(conn.wallet.id, false)
      if (conn.retryTimer) clearTimeout(conn.retryTimer)
      this.teardownClient(conn)
    }
    this.connections.clear()
    this.byConnectionString.clear()
    this.connectQueue = []
  }

  /** In-memory liveness clock plus its durable mirror (one write per proof). */
  private noteResponsive(conn: WalletConnection): void {
    conn.lastResponsiveAt = new Date()
    this.deps.onLiveness?.(conn.wallet.id, conn.lastResponsiveAt, false)
  }

  /**
   * `coolingCode`: payments pass `wallet_not_connected` because payments.ts
   * reads only that (and `wallet_not_found`) as "never dispatched, safe to
   * fall back"; a `relay_error` there would mark the payment ambiguous.
   */
  private requireReady(
    walletId: string,
    coolingCode: NwcProxyErrorCode = 'relay_error'
  ): WalletConnection {
    const conn = this.connections.get(walletId)
    if (!conn) {
      throw new NwcPoolError(
        'wallet_not_found',
        'No pooled connection for this wallet'
      )
    }
    // ponytail: the SDK's reply subscription can't be cancelled from outside
    // (it reconnects until its own replyTimeout, publish failure or not), so
    // the only way to keep requests out of a relay storm is not to start them.
    if (this.isHostCooling(conn)) {
      throw new NwcPoolError(coolingCode, 'Relay host is cooling down')
    }
    if (
      conn.state !== 'ready' ||
      !conn.client ||
      !isConnectedSafe(conn.client)
    ) {
      if (conn.client && conn.state === 'ready') {
        conn.state = 'disconnected'
        conn.wasConnected = false
      }
      throw new NwcPoolError(
        'wallet_not_connected',
        `Wallet connection is ${conn.state}`
      )
    }
    return conn
  }

  private mapSdkError(conn: WalletConnection, err: unknown): NwcPoolError {
    conn.lastErrorAt = new Date()
    conn.lastError = err instanceof Error ? err.message : String(err)
    if (err instanceof Error && isRelayThrottleError(err)) {
      this.noteHostFailure(conn, err)
    }
    if (err instanceof Nip47WalletError) {
      return new NwcPoolError('wallet_error', err.message, err.code)
    }
    if (err instanceof Nip47TimeoutError) {
      return new NwcPoolError('timeout', err.message)
    }
    if (err instanceof Nip47Error) {
      return new NwcPoolError('relay_error', err.message)
    }
    return new NwcPoolError(
      'relay_error',
      err instanceof Error ? err.message : 'Unknown NWC transport error'
    )
  }

  private resolveReadyWaiters(walletId: string, ready: boolean): void {
    const waiters = this.readyWaiters.get(walletId)
    if (!waiters) return
    for (const resolve of [...waiters]) resolve(ready)
  }
}

/** Relay hosts a wallet dials, read from its connection string. */
export function relayHosts(connectionString: string): string[] {
  try {
    const relays = new URL(connectionString).searchParams.getAll('relay')
    return [...new Set(relays.map(r => new URL(r).host.toLowerCase()))]
  } catch {
    return []
  }
}

/** Hosts whose socket the client currently holds open. */
function connectedHosts(client: NWCClient): string[] {
  try {
    const hosts: string[] = []
    for (const [url, up] of client.pool.listConnectionStatus()) {
      if (up) hosts.push(new URL(url).host.toLowerCase())
    }
    return hosts
  } catch {
    return []
  }
}

/**
 * The relay refused or never completed the handshake. The SDK hides the 429
 * itself behind `Failed to connect to <relays>` (`_checkConnected`) or
 * `connection failure: …` (publish); relays that do answer say `rate-limited`.
 */
export function isRelayThrottleError(err: Error): boolean {
  return /\b429\b|failed to connect|connection failure|rate.?limit/i.test(
    err.message
  )
}

/**
 * Matches nostr-tools' URL normalization (its `listConnectionStatus` keys):
 * `new URL()` lowercases scheme/host and gives bare domains a trailing slash.
 */
function normalizeRelayUrl(url: string): string {
  try {
    return new URL(url).href
  } catch {
    return url
  }
}

function isPowerOfTwo(value: number): boolean {
  return value > 0 && (value & (value - 1)) === 0
}

function isThenable(v: unknown): v is Promise<unknown> {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { then?: unknown }).then === 'function'
  )
}

function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  message: string
): Promise<T> {
  let timer: NodeJS.Timeout | null = null
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs)
    timer.unref()
  })
  return Promise.race([operation, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/**
 * `NWCClient.connected` reads `pool.listConnectionStatus()` — non-throwing in
 * practice, but this is on the dead-wallet decision path so guard it: an
 * unexpected throw reads as "not connected" (conservative — we won't archive a
 * wallet whose relay state we can't determine).
 */
function isConnectedSafe(client: NWCClient): boolean {
  try {
    return client.connected
  } catch {
    return false
  }
}

/**
 * Detects transient warmup failures that commonly resolve on retry:
 * - SDK timeout during negotiation (Nip47TimeoutError)
 * - Missing NIP-47 info event (relay hadn't propagated kind 13194 yet)
 * - Our own warmup timeout wrapper
 *
 * These should NOT be reported to Sentry on every first failure — only after
 * multiple consecutive retries to avoid drowning real payment errors.
 */
export function isRetryableWarmupError(err: unknown): boolean {
  if (err instanceof Nip47TimeoutError) return true
  if (err instanceof Error) {
    const msg = err.message.toLowerCase()
    if (msg.includes('no info event')) return true
    if (msg.includes('kind 13194')) return true
    if (msg.includes('warm-up timed out')) return true
    if (msg.includes('reply timeout')) return true
  }
  return false
}
