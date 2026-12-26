import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { getEnv, isPoolerHost, resetEnv } from '../src/env.js'

/**
 * The four values an operator genuinely has to supply. Everything else must
 * boot on its default — an existing deploy upgrading into a release that adds
 * a tunable never learns it exists.
 */
const REQUIRED = {
  DATABASE_URL: 'postgresql://lawallet:pw@localhost:5432/lawallet',
  LISTENER_AUTH_SECRET: 'a'.repeat(32),
  WEB_ORIGIN: 'https://wallet.example.com',
  NWC_VAULT_SECRET: 'b'.repeat(32)
}

const OPTIONAL_KEYS = [
  'NODE_ENV',
  'LISTENER_PORT',
  'LISTENER_REQUEST_AUTH_SECRET',
  'LISTENER_ALLOW_POOLED_DATABASE_URL',
  'PROXY_RECONCILE_INTERVAL_MS',
  'ZAP_SETTLE_INTERVAL_MS',
  'ZAP_SETTLE_MAX_INTERVAL_MS',
  'LOG_LEVEL',
  'LOG_PRETTY',
  'RECONCILE_INTERVAL_MS',
  'NWC_REQUEST_TIMEOUT_MS',
  'RELAY_COOLDOWN_BASE_MS',
  'RELAY_COOLDOWN_MAX_MS',
  'CONNECT_STAGGER_MS',
  'RELAY_MAX_SUBS_PER_SOCKET',
  'WEBHOOK_MAX_ATTEMPTS',
  'EVENT_RETENTION_DAYS',
  'CATCHUP_ENABLED',
  'CATCHUP_MAX_WINDOW_HOURS',
  'CATCHUP_OVERLAP_SECONDS',
  'CATCHUP_INTERVAL_MS',
  'DEAD_WALLET_DETECTION_ENABLED',
  'DEAD_THRESHOLD_HOURS',
  'DEAD_PROBE_INTERVAL_MS',
  'DEAD_PROBE_TIMEOUT_MS',
  'DEAD_CONFIRMATION_PROBES',
  'WALLET_ARCHIVE_IDLE_HOURS',
  'WALLET_ARCHIVE_RETRY_MS',
  'SENTRY_DSN',
  'SENTRY_ENVIRONMENT',
  'SENTRY_RELEASE'
]

const snapshot = { ...process.env }

function bareEnvironment(extra: Record<string, string> = {}): void {
  for (const key of [...OPTIONAL_KEYS, ...Object.keys(REQUIRED)]) {
    delete process.env[key]
  }
  Object.assign(process.env, REQUIRED, extra)
}

describe('listener env', () => {
  beforeEach(() => {
    resetEnv()
  })

  afterEach(() => {
    resetEnv()
    for (const key of Object.keys(process.env)) {
      if (!(key in snapshot)) delete process.env[key]
    }
    Object.assign(process.env, snapshot)
  })

  it('boots with zero optional variables set', () => {
    bareEnvironment()

    const env = getEnv()

    expect(env.WALLET_ARCHIVE_IDLE_HOURS).toBe(48)
    expect(env.WALLET_ARCHIVE_RETRY_MS).toBe(6 * 60 * 60 * 1000)
    expect(env.DEAD_WALLET_DETECTION_ENABLED).toBe(true)
    expect(env.DEAD_THRESHOLD_HOURS).toBe(4)
  })

  it.each(OPTIONAL_KEYS)(
    'falls back to the default when %s is set but empty',
    key => {
      bareEnvironment({ [key]: '' })

      expect(() => getEnv()).not.toThrow()
    }
  )

  it('keeps the archive window and retry on their product defaults when blank', () => {
    bareEnvironment({
      WALLET_ARCHIVE_IDLE_HOURS: '',
      WALLET_ARCHIVE_RETRY_MS: '   '
    })

    const env = getEnv()

    expect(env.WALLET_ARCHIVE_IDLE_HOURS).toBe(48)
    expect(env.WALLET_ARCHIVE_RETRY_MS).toBe(6 * 60 * 60 * 1000)
  })

  it('still honours explicit overrides', () => {
    bareEnvironment({
      WALLET_ARCHIVE_IDLE_HOURS: '72',
      WALLET_ARCHIVE_RETRY_MS: '3600000'
    })

    const env = getEnv()

    expect(env.WALLET_ARCHIVE_IDLE_HOURS).toBe(72)
    expect(env.WALLET_ARCHIVE_RETRY_MS).toBe(3600000)
  })

  it('refuses a pooled database endpoint, where LISTEN is silently dropped', () => {
    bareEnvironment({
      DATABASE_URL:
        'postgresql://u:pw@ep-cool-name-123456-pooler.us-east-1.aws.neon.tech/db'
    })

    expect(() => getEnv()).toThrow(/pooled endpoint/)
  })

  it('accepts the direct endpoint of the same database', () => {
    bareEnvironment({
      DATABASE_URL:
        'postgresql://u:pw@ep-cool-name-123456.us-east-1.aws.neon.tech/db'
    })

    expect(() => getEnv()).not.toThrow()
  })

  it('recognises a pooler host whatever its case', () => {
    expect(
      isPoolerHost('postgresql://u:pw@EP-Cool-123-POOLER.aws.neon.tech/db')
    ).toBe(true)
  })

  it('tells a transaction pooler from a session pooler on the same host', () => {
    const host = 'aws-0-us-east-1.pooler.supabase.com'
    bareEnvironment({ DATABASE_URL: `postgresql://u:pw@${host}:6543/postgres` })
    expect(() => getEnv()).toThrow(/pooled endpoint/)

    resetEnv()
    bareEnvironment({ DATABASE_URL: `postgresql://u:pw@${host}:5432/postgres` })
    expect(() => getEnv()).not.toThrow()
  })

  it('refuses port 6543 on any host, as the deploy script does', () => {
    bareEnvironment({
      DATABASE_URL: 'postgresql://u:pw@pgbouncer.internal:6543/lawallet'
    })

    expect(() => getEnv()).toThrow(/pooled endpoint/)
  })

  it('says how to fix a Supabase URL, and how to keep a session pooler', () => {
    bareEnvironment({
      DATABASE_URL:
        'postgresql://u:pw@aws-0-us-east-1.pooler.supabase.com:6543/postgres'
    })

    expect(() => getEnv()).toThrow(/port 5432/)
    resetEnv()
    expect(() => getEnv()).toThrow(/LISTENER_ALLOW_POOLED_DATABASE_URL=true/)
  })

  it('boots on a pooled-looking endpoint the operator vouches for', () => {
    const pooled =
      'postgresql://u:pw@ep-cool-name-123456-pooler.us-east-1.aws.neon.tech/db'
    bareEnvironment({
      DATABASE_URL: pooled,
      LISTENER_ALLOW_POOLED_DATABASE_URL: 'true'
    })

    expect(getEnv().DATABASE_URL).toBe(pooled)
  })

  it('keeps refusing a pooled endpoint when the override is blank', () => {
    bareEnvironment({
      DATABASE_URL: 'postgresql://u:pw@db-pooler.internal:5432/lawallet',
      LISTENER_ALLOW_POOLED_DATABASE_URL: ''
    })

    expect(() => getEnv()).toThrow(/pooled endpoint/)
  })

  it('raises a retention below two days instead of refusing every event', () => {
    bareEnvironment({ EVENT_RETENTION_DAYS: '1' })

    expect(getEnv().EVENT_RETENTION_DAYS).toBe(2)
  })

  it('keeps a retention of two days or more as set', () => {
    bareEnvironment({ EVENT_RETENTION_DAYS: '7' })

    expect(getEnv().EVENT_RETENTION_DAYS).toBe(7)
  })

  it('still rejects a nonsense override rather than silently defaulting', () => {
    bareEnvironment({ WALLET_ARCHIVE_IDLE_HOURS: 'soon' })

    expect(() => getEnv()).toThrow(/WALLET_ARCHIVE_IDLE_HOURS/)
  })
})
