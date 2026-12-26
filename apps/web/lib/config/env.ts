import { z } from 'zod'
import {
  parsePasskeyImportSources,
  passkeyImportSourcesSchema
} from '@/lib/passkey-import-sources'

const emptyEnvToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value.trim() === '' ? undefined : value

const upstashRestUrl = (name: string) =>
  z.preprocess(
    emptyEnvToUndefined,
    z
      .string()
      .url(`${name} must be a valid URL`)
      .refine(value => {
        const url = new URL(value)
        return url.protocol === 'https:' && !url.username && !url.password
      }, `${name} must be the https REST URL, without credentials`)
      .optional()
      .describe(
        'Upstash Redis REST URL (https) for distributed rate limiting (optional)'
      )
  )

const upstashRestToken = (name: string) =>
  z.preprocess(
    emptyEnvToUndefined,
    z
      .string()
      .min(1, `${name} must not be empty`)
      .optional()
      .describe('Upstash Redis REST token (optional)')
  )

/**
 * Environment variable schema with validation
 * This ensures all required environment variables are present and valid
 */
const envSchema = z.object({
  // Node environment
  NODE_ENV: z
    .enum(['development', 'test', 'production'])
    .default('development')
    .describe('Node environment (development, test, production)'),

  // Database
  DATABASE_URL: z
    .string()
    .min(1, 'DATABASE_URL is required')
    .describe('Database connection URL (Prisma format)'),

  // JWT Authentication
  JWT_SECRET: z
    .string()
    .min(32, 'JWT_SECRET must be at least 32 characters long')
    .optional()
    .describe('Secret key for JWT token signing and verification'),

  // Nostr key vault (passkey accounts)
  KEY_VAULT_SECRET: z.preprocess(
    emptyEnvToUndefined,
    z
      .string()
      .min(32, 'KEY_VAULT_SECRET must be at least 32 characters long')
      .optional()
      .describe(
        'Master secret encrypting server-custodied Nostr keys (email-login accounts). Optional: unset, keys are sealed with a key derived from JWT_SECRET. Once it is set, each of those keys is re-sealed under it the next time the key is opened, and the server logs at boot how many remain: keep JWT_SECRET unchanged until it reports none left. Set the same value on every instance. Once a key is re-sealed, removing or changing it makes that key unreadable, including after a rollback.'
      )
  ),

  // NWC connection vault. Kept separate from the user-key vault so the
  // listener never needs access to passkey-custody key material.
  NWC_VAULT_SECRET: z.preprocess(
    emptyEnvToUndefined,
    z
      .string()
      .min(32, 'NWC_VAULT_SECRET must be at least 32 characters long')
      .optional()
      .describe(
        'Master secret encrypting RemoteWallet NWC connection strings, the settings-managed proxy NWC URI, and the zap receipt signer'
      )
  ),

  // NWC Listener service (optional — web runs without it)
  LISTENER_URL: z.preprocess(
    emptyEnvToUndefined,
    z
      .string()
      .url('LISTENER_URL must be a valid URL')
      .optional()
      .describe(
        'Base URL of the NWC listener service (e.g. http://listener:4100)'
      )
  ),

  LISTENER_AUTH_SECRET: z.preprocess(
    emptyEnvToUndefined,
    z
      .string()
      .min(32, 'LISTENER_AUTH_SECRET must be at least 32 characters long')
      .optional()
      .describe(
        'Listener webhook HMAC secret; also used for request auth as a compatibility fallback'
      )
  ),

  LISTENER_REQUEST_AUTH_SECRET: z.preprocess(
    emptyEnvToUndefined,
    z
      .string()
      .min(
        32,
        'LISTENER_REQUEST_AUTH_SECRET must be at least 32 characters long'
      )
      .optional()
      .describe(
        'Dedicated web-to-listener bearer secret (falls back to LISTENER_AUTH_SECRET)'
      )
  ),

  LISTENER_REQUEST_TIMEOUT_MS: z
    .string()
    .default('10000')
    .transform(val => parseInt(val, 10))
    .pipe(z.number().int().positive())
    .describe('Timeout for NWC requests proxied through the listener service'),

  // Server Configuration
  PORT: z
    .string()
    .transform(val => parseInt(val, 10))
    .pipe(z.number().int().positive())
    .optional()
    .describe('Server port number (defaults to Next.js default)'),

  // GitHub (for scripts)
  GITHUB_TOKEN: z
    .string()
    .min(1, 'GITHUB_TOKEN must not be empty')
    .optional()
    .describe('GitHub personal access token for API operations'),

  GITHUB_PROJECT_NUMBER: z
    .string()
    .optional()
    .describe('GitHub project number for issue management'),

  // Maintenance Mode
  MAINTENANCE_MODE: z
    .string()
    .default('false')
    .transform(val => val === 'true')
    .pipe(z.boolean())
    .describe('Enable maintenance mode (returns 503 for all requests)'),

  PUBLIC_URL: z.preprocess(
    emptyEnvToUndefined,
    z
      .string()
      .regex(
        /^https?:\/\//i,
        'PUBLIC_URL must start with http:// or https:// (e.g. https://wallet.example.com)'
      )
      .url('PUBLIC_URL must be a valid URL')
      .optional()
      .describe(
        'Public URL of this instance (e.g. https://wallet.example.com). Stands in for the `endpoint` setting until an admin sets it. In production, NIP-98 sign-in and emailed links are refused when neither is set and there is no `domain` setting.'
      )
  ),

  NIP98_ALLOW_LAN_ORIGINS: z
    .string()
    .default('false')
    .transform(val => val === 'true')
    .pipe(z.boolean())
    .describe(
      'Also accept NIP-98 tokens signed for a LAN address (umbrel.local, 192.168.x.x), next to the configured public URL or, when none is configured, instead of it. For home-node packages (Umbrel, Start9).'
    ),

  // Rate Limiting
  RATE_LIMIT_ENABLED: z
    .string()
    .default('true')
    .transform(val => val === 'true')
    .pipe(z.boolean())
    .describe('Enable rate limiting for public endpoints'),

  RATE_LIMIT_WINDOW_MS: z
    .string()
    .default('60000')
    .transform(val => parseInt(val, 10))
    .pipe(z.number().int().positive())
    .describe('Rate limit window in milliseconds (default: 60000 = 1 minute)'),

  RATE_LIMIT_MAX_REQUESTS: z
    .string()
    .default('60')
    .transform(val => parseInt(val, 10))
    .pipe(z.number().int().positive())
    .describe(
      'Maximum requests per window for unauthenticated users (default: 60)'
    ),

  RATE_LIMIT_MAX_REQUESTS_AUTH: z
    .string()
    .default('300')
    .transform(val => parseInt(val, 10))
    .pipe(z.number().int().positive())
    .describe(
      'Maximum requests per window for authenticated users (default: 300)'
    ),

  TRUSTED_PROXY_HOPS: z
    .string()
    .default('1')
    .transform(val => parseInt(val, 10))
    .pipe(z.number().int().min(1).max(10))
    .describe(
      'Reverse proxies in front of the app that append to X-Forwarded-For; rate limits key on the entry this many places from the right (default: 1)'
    ),

  // The REST URL, not the `rediss://default:<password>@…` connection string
  // the Upstash console shows next to it: that one carries the password, and
  // fetch would echo it in its error message.
  UPSTASH_REDIS_URL: upstashRestUrl('UPSTASH_REDIS_URL'),
  UPSTASH_REDIS_TOKEN: upstashRestToken('UPSTASH_REDIS_TOKEN'),
  // Names the Vercel Marketplace "Upstash for Redis" integration injects;
  // read as fallbacks so connecting the integration needs no extra vars.
  KV_REST_API_URL: upstashRestUrl('KV_REST_API_URL'),
  KV_REST_API_TOKEN: upstashRestToken('KV_REST_API_TOKEN'),

  LOG_PRETTY: z
    .string()
    .default('false')
    .transform(val => val === 'true')
    .pipe(z.boolean())
    .describe('Log pretty mode (true for pretty, false for JSON)'),

  LOG_LEVEL: z
    .string()
    .default('info')
    .transform(val => val.toLowerCase())
    .pipe(
      z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
    )
    .describe('Log level (fatal, error, warn, info, debug, trace, silent)'),

  SLOW_QUERY_THRESHOLD_MS: z
    .string()
    .default('100')
    .transform(val => parseInt(val, 10))
    .pipe(z.number().int().nonnegative())
    .describe(
      'Prisma queries slower than this log at warn level (0 disables slow-query logging)'
    ),

  DATABASE_POOL_MAX: z
    .string()
    .transform(val => parseInt(val, 10))
    .pipe(z.number().int().positive())
    .optional()
    .describe(
      'Max Postgres connections per web instance (default 3 on Vercel, 10 elsewhere)'
    ),

  // Data retention (run from the listener's reconcile tick, at most hourly)
  DATA_RETENTION_DAYS: z.preprocess(
    emptyEnvToUndefined,
    z
      .string()
      .default('90')
      .transform(val => parseInt(val, 10))
      .pipe(z.number().int().nonnegative())
      .describe(
        'Days to keep the activity log, forwarding-hop markers, finished notification deliveries and unpaid expired invoices (0 keeps them forever)'
      )
  ),

  // Request Size Limits
  REQUEST_MAX_BODY_SIZE: z
    .string()
    .default('1048576')
    .transform(val => parseInt(val, 10))
    .pipe(z.number().int().positive())
    .describe('Maximum request body size in bytes (default: 1MB)'),

  REQUEST_MAX_JSON_SIZE: z
    .string()
    .default('102400')
    .transform(val => parseInt(val, 10))
    .pipe(z.number().int().positive())
    .describe('Maximum JSON payload size in bytes (default: 100KB)'),

  REQUEST_MAX_FILE_SIZE: z
    .string()
    .default('5242880')
    .transform(val => parseInt(val, 10))
    .pipe(z.number().int().positive())
    .describe('Maximum single file upload size in bytes (default: 5MB)'),

  REQUEST_MAX_FILES: z
    .string()
    .default('10')
    .transform(val => parseInt(val, 10))
    .pipe(z.number().int().positive())
    .describe('Maximum number of files per upload request (default: 10)'),

  // LNCurl trusted-caller key (optional): lifts the server's per-IP mint limit
  LNCURL_API_KEY: z.preprocess(
    emptyEnvToUndefined,
    z
      .string()
      .min(32, 'LNCURL_API_KEY must be at least 32 characters')
      .optional()
      .describe(
        'Trusted-caller key for the LNCurl server at LNCURL_API_KEY_ORIGIN; it skips that server per-IP wallet-creation limit (optional)'
      )
  ),

  LNCURL_API_KEY_ORIGIN: z.preprocess(
    emptyEnvToUndefined,
    z
      .string()
      .url('LNCURL_API_KEY_ORIGIN must be a valid URL')
      .optional()
      .describe(
        'Origin of the LNCurl server that issued LNCURL_API_KEY; the key is sent only there (optional)'
      )
  ),

  // Sentry error monitoring (optional — nothing initializes without a DSN)
  SENTRY_DSN: z.preprocess(
    emptyEnvToUndefined,
    z
      .string()
      .url('SENTRY_DSN must be a valid URL')
      .optional()
      .describe('Sentry DSN for server-side error reporting (optional)')
  ),

  NEXT_PUBLIC_SENTRY_DSN: z.preprocess(
    emptyEnvToUndefined,
    z
      .string()
      .url('NEXT_PUBLIC_SENTRY_DSN must be a valid URL')
      .optional()
      .describe('Sentry DSN for browser-side error reporting (optional)')
  ),

  NOSTR_PROFILE_CACHE_DIR: z
    .string()
    .min(1, 'NOSTR_PROFILE_CACHE_DIR must not be empty')
    .optional()
    .describe('Optional filesystem directory for cached Nostr profile images'),

  // Native Android wallet (App Links + passkeys via /.well-known/assetlinks.json)
  ANDROID_APP_PACKAGE: z.preprocess(
    emptyEnvToUndefined,
    z
      .string()
      .regex(
        /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z][a-zA-Z0-9_]*)+$/,
        'ANDROID_APP_PACKAGE must be a valid Android package name'
      )
      .default('io.lawallet.wallet')
      .describe('Package name of the native Android wallet app')
  ),

  ANDROID_APP_CERT_SHA256: z.preprocess(
    emptyEnvToUndefined,
    z
      .string()
      .optional()
      .describe(
        'Comma-separated SHA-256 signing-cert fingerprints (AA:BB:…) of the Android app. Empty disables Android App Links and native passkeys.'
      )
  ),

  // Sign-in with a stored-mode passkey from another app's RP.
  PASSKEY_IMPORT_SOURCES: z
    .preprocess(parsePasskeyImportSources, passkeyImportSourcesSchema)
    .describe(
      'JSON array of {label, rpId, relays?} passkey import sources. Empty hides the import option.'
    ),

  // iOS app association (passkeys + universal links). Unset → AASA is a 404.
  APPLE_APP_IDS: z.preprocess(
    emptyEnvToUndefined,
    z
      .string()
      .optional()
      .transform(
        val =>
          val
            ?.split(',')
            .map(id => id.trim())
            .filter(Boolean) ?? []
      )
      .describe(
        'Comma-separated Apple app IDs (TEAMID.bundle.id) served in /.well-known/apple-app-site-association'
      )
  )
})

/**
 * Validated environment variables
 * This will throw an error on application startup if required variables are missing or invalid
 */
export type Env = z.infer<typeof envSchema>

let strictEnv: Env | null = null
let relaxedEnv: Env | null = null

/**
 * Validates and returns environment variables
 * @param strict - If true, throws error on validation failure. If false, uses safeParse and returns defaults.
 * @throws {Error} If validation fails and strict is true
 */
export function getEnv(strict: boolean = true): Env {
  if (strict && strictEnv) {
    return strictEnv
  }

  if (!strict && relaxedEnv) {
    return relaxedEnv
  }

  // Parse and validate environment variables
  const result = envSchema.safeParse(process.env)

  if (!result.success) {
    if (strict) {
      const errors = result.error.issues.map(err => {
        const path = err.path.join('.')
        return `  - ${path}: ${err.message}`
      })

      throw new Error(
        `Environment variable validation failed:\n${errors.join('\n')}\n\n` +
          'Please check your .env file and ensure all required variables are set correctly.'
      )
    } else {
      // In non-strict mode, try to parse with defaults
      // This is useful during build time when not all env vars are available
      const resultWithDefaults = envSchema.safeParse({
        ...process.env,
        NODE_ENV: process.env.NODE_ENV || 'development',
        DATABASE_URL: process.env.DATABASE_URL || 'file:./dev.db'
      })

      if (resultWithDefaults.success) {
        relaxedEnv = resultWithDefaults.data
        return relaxedEnv
      }

      // If still failing, throw in non-strict mode too for critical errors
      throw new Error(
        `Critical environment variable validation failed: ${result.error.issues[0]?.message}`
      )
    }
  }

  strictEnv = result.data
  relaxedEnv = result.data
  return result.data
}

/**
 * Get a specific environment variable
 * @param key - The environment variable key
 * @returns The environment variable value
 */
export function getEnvVar<K extends keyof Env>(key: K): Env[K] {
  const env = getEnv()
  return env[key]
}
