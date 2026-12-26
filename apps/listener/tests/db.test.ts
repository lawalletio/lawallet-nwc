import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type pg from 'pg'
import type { Logger } from 'pino'
import {
  isValidConnectionString,
  loadActiveNwcWallets,
  loadActiveWalletById,
  waitForDb,
  waitForSchema
} from '../src/db'
import type { ListenerEnv } from '../src/env'
import {
  encryptNwcVaultEnvelope,
  encryptRemoteWalletEnvelope
} from '../../web/lib/wallet/remote-wallet-vault-core'

const NWC_VAULT_SECRET =
  'listener-remote-wallet-secret-0123456789abcdef0123456789abcd'
const NWC_URI =
  'nostr+walletconnect://' +
  'a'.repeat(64) +
  '?relay=wss%3A%2F%2Frelay.example&secret=' +
  'b'.repeat(64)

const logMock = () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
  return log as unknown as Logger & typeof log
}

describe('waitForDb', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('waits out a Postgres that starts after the listener', async () => {
    const query = vi
      .fn()
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockResolvedValue({ rows: [] })

    const done = waitForDb({ query } as unknown as pg.Pool, logMock())
    await vi.advanceTimersByTimeAsync(1000)

    await expect(done).resolves.toBeUndefined()
    expect(query).toHaveBeenCalledTimes(2)
  })

  it('gives up with the last database error', async () => {
    const query = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'))

    const done = expect(
      waitForDb({ query } as unknown as pg.Pool, logMock())
    ).rejects.toThrow('ECONNREFUSED')
    await vi.advanceTimersByTimeAsync(30 * 1000)

    await done
    expect(query).toHaveBeenCalledTimes(30)
  })
})

describe('waitForSchema', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('returns immediately once RemoteWallet exists', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ reg: 'RemoteWallet' }] })
    const pool = { query } as unknown as pg.Pool
    await waitForSchema(pool, logMock())
    expect(query).toHaveBeenCalledTimes(1)
    const [sql] = query.mock.calls[0]
    expect(sql).toContain(`to_regclass('"RemoteWallet"')`)
  })

  it('polls until the table appears, logging while waiting', async () => {
    vi.useFakeTimers()
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ reg: null }] })
      .mockResolvedValueOnce({ rows: [{ reg: null }] })
      .mockResolvedValueOnce({ rows: [{ reg: 'RemoteWallet' }] })
    const pool = { query } as unknown as pg.Pool
    const log = logMock()

    const done = waitForSchema(pool, log)
    await vi.advanceTimersByTimeAsync(2000)
    await vi.advanceTimersByTimeAsync(2000)
    await done

    expect(query).toHaveBeenCalledTimes(3)
    expect(log.info).toHaveBeenCalledWith(
      { attempt: 1 },
      'db.waiting_for_web_migrations'
    )
    expect(log.info).toHaveBeenCalledWith(
      { attempt: 2 },
      'db.waiting_for_web_migrations'
    )
  })

  it('throws after 60 attempts if the table never appears', async () => {
    vi.useFakeTimers()
    const query = vi.fn().mockResolvedValue({ rows: [{ reg: null }] })
    const pool = { query } as unknown as pg.Pool

    let failure: unknown = null
    const done = waitForSchema(pool, logMock()).catch(err => {
      failure = err
    })
    await vi.advanceTimersByTimeAsync(60 * 2000)
    await done

    expect(query).toHaveBeenCalledTimes(60)
    expect(String(failure)).toContain('never appeared')
  })
})

describe('loadActiveNwcWallets', () => {
  it('decrypts RemoteWallet rows before adding them to the pool', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'wallet-1',
            name: 'Primary',
            userId: 'user-1',
            connectionString: encryptRemoteWalletEnvelope(
              NWC_URI,
              'wallet-1',
              NWC_VAULT_SECRET
            )
          }
        ]
      })
      .mockResolvedValueOnce({ rows: [] }) // no proxy wallet
    const pool = { query } as unknown as pg.Pool
    const env = {
      DATABASE_URL: 'postgresql://test',
      LISTENER_AUTH_SECRET: 'listener-secret-0123456789abcdef',
      WEB_ORIGIN: 'https://lawallet.example',
      NWC_VAULT_SECRET
    } as ListenerEnv

    await expect(loadActiveNwcWallets(pool, logMock(), env)).resolves.toEqual([
      {
        id: 'wallet-1',
        name: 'Primary',
        userId: 'user-1',
        connectionString: NWC_URI
      }
    ])
    // An archived wallet must not be connected.
    expect(query.mock.calls[0][0]).toContain(
      "type = 'NWC' AND status = 'ACTIVE'"
    )
  })
})

/** Answers each table's query with its own rows (or error). */
function dbWith(tables: { remote?: unknown[]; proxy?: unknown[] | Error }) {
  const query = vi.fn(async (sql: string, _params?: unknown[]) => {
    const rows = sql.includes('"ProxyServiceConfig"')
      ? (tables.proxy ?? [])
      : (tables.remote ?? [])
    if (rows instanceof Error) throw rows
    return { rows }
  })
  return { query, pool: { query } as unknown as pg.Pool }
}

const vaultEnv = { NWC_VAULT_SECRET } as ListenerEnv
const remoteRow = (id: string, connectionString: string | null) => ({
  id,
  name: id,
  userId: 'user-1',
  connectionString
})
const proxyRow = (connectionString: string, id = 'default') => ({
  id,
  walletId: 'proxy-wallet',
  nwcCiphertext: Buffer.from(
    encryptNwcVaultEnvelope(
      connectionString,
      'default',
      'nwc',
      NWC_VAULT_SECRET
    )
  )
})

describe('a wallet row that cannot be used', () => {
  it.each([
    ['holds a broken envelope', 'lwrw1:bm90LWFuLWVudmVsb3Bl'],
    ['holds no connection string', null],
    ['holds something else', 'https://example.com']
  ])('is skipped when it %s, and the others still load', async (_name, bad) => {
    const { pool } = dbWith({
      remote: [remoteRow('broken', bad), remoteRow('good', NWC_URI)]
    })
    const log = logMock()

    const wallets = await loadActiveNwcWallets(pool, log, vaultEnv)

    expect(wallets.map(wallet => wallet.id)).toEqual(['good'])
    const logged = [...log.error.mock.calls, ...log.warn.mock.calls]
    expect(logged).toHaveLength(1)
    expect(logged[0][0]).toMatchObject({ walletId: 'broken' })
  })
})

describe('the proxy wallet', () => {
  it('joins the pool next to the remote wallets', async () => {
    const { pool } = dbWith({
      remote: [remoteRow('good', NWC_URI)],
      proxy: [proxyRow(NWC_URI)]
    })

    await expect(
      loadActiveNwcWallets(pool, logMock(), vaultEnv)
    ).resolves.toEqual([
      expect.objectContaining({ id: 'good' }),
      {
        id: 'proxy-wallet',
        name: 'LaWallet LUD-16 Proxy',
        userId: null,
        connectionString: NWC_URI
      }
    ])
  })

  it('is not read without the key that opens it', async () => {
    const { pool } = dbWith({ proxy: [proxyRow(NWC_URI)] })

    await expect(
      loadActiveNwcWallets(pool, logMock(), {} as ListenerEnv)
    ).resolves.toEqual([])
  })

  it.each([
    ['belongs to another record', proxyRow(NWC_URI, 'other')],
    ['is no connection string', proxyRow('https://example.com')]
  ])('is left out when its credential %s', async (_name, row) => {
    const { pool } = dbWith({
      remote: [remoteRow('good', NWC_URI)],
      proxy: [row]
    })

    const wallets = await loadActiveNwcWallets(pool, logMock(), vaultEnv)

    expect(wallets.map(wallet => wallet.id)).toEqual(['good'])
  })

  it('may be missing while web has not migrated yet', async () => {
    const { pool } = dbWith({
      remote: [remoteRow('good', NWC_URI)],
      proxy: Object.assign(new Error('no such table'), { code: '42P01' })
    })

    await expect(
      loadActiveNwcWallets(pool, logMock(), vaultEnv)
    ).resolves.toHaveLength(1)
  })

  it('fails the load on any other database error, so the pool keeps what it has', async () => {
    const { pool } = dbWith({
      remote: [remoteRow('good', NWC_URI)],
      proxy: new Error('connection terminated')
    })

    await expect(
      loadActiveNwcWallets(pool, logMock(), vaultEnv)
    ).rejects.toThrow('connection terminated')
  })
})

describe('loadActiveWalletById', () => {
  it('loads the one wallet asked for', async () => {
    const { pool, query } = dbWith({ remote: [remoteRow('w1', NWC_URI)] })

    await expect(
      loadActiveWalletById(pool, 'w1', logMock(), vaultEnv)
    ).resolves.toMatchObject({ id: 'w1', connectionString: NWC_URI })
    expect(query).toHaveBeenCalledTimes(1)
    expect(query.mock.calls[0]).toEqual([
      expect.stringContaining("type = 'NWC' AND status = 'ACTIVE'"),
      ['w1']
    ])
  })

  it('looks for the proxy wallet when no remote wallet has the id', async () => {
    const { pool, query } = dbWith({ proxy: [proxyRow(NWC_URI)] })

    await expect(
      loadActiveWalletById(pool, 'proxy-wallet', logMock(), vaultEnv)
    ).resolves.toMatchObject({ id: 'proxy-wallet' })
    expect(query.mock.calls[1]).toEqual([
      expect.stringContaining('AND "walletId" = $1'),
      ['proxy-wallet']
    ])
  })

  it.each([
    ['with the vault key', vaultEnv],
    ['without it', undefined]
  ])('answers null for a wallet that is gone, %s', async (_name, env) => {
    const { pool } = dbWith({})

    await expect(
      loadActiveWalletById(pool, 'gone', logMock(), env)
    ).resolves.toBeNull()
  })
})

describe('isValidConnectionString', () => {
  it('requires valid keys and at least one ws(s) relay', () => {
    expect(isValidConnectionString(NWC_URI)).toBe(true)
    expect(
      isValidConnectionString(
        `nostr+walletconnect://${'a'.repeat(32)} ${'b'.repeat(32)}?relay=wss%3A%2F%2Frelay.example&secret=${'c'.repeat(64)}`
      )
    ).toBe(false)
    expect(
      isValidConnectionString(
        `nostr+walletconnect://${'a'.repeat(64)}?relay=https%3A%2F%2Frelay.example&secret=${'b'.repeat(64)}`
      )
    ).toBe(false)
  })

  it.each([
    ['no relay', NWC_URI.replace(/relay=[^&]+&/, '')],
    ['a relay that is no URL', NWC_URI.replace(/relay=[^&]+/, 'relay=relay')],
    ['no secret', NWC_URI.replace(/&secret=.*/, '')],
    ['a value that is no text', 42]
  ])('refuses %s', (_name, value) => {
    expect(isValidConnectionString(value)).toBe(false)
  })
})
