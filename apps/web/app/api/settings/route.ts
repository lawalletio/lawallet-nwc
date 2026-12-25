import { NextRequest, NextResponse } from 'next/server'
import { revalidatePath } from 'next/cache'
import { prisma } from '@/lib/prisma'
import { getSettings, invalidateHotSettingsCache } from '@/lib/settings'
import { getConfig } from '@/lib/config'
import { getListenerConfig } from '@/lib/listener-config'
import { withErrorHandling } from '@/types/server/error-handler'
import { ValidationError } from '@/types/server/errors'
import {
  emailAddressSchema,
  settingsBodySchema
} from '@/lib/validation/schemas'
import { validateBody } from '@/lib/validation/middleware'
import { checkRequestLimits } from '@/lib/middleware/request-limits'
import { authenticateWithPermission } from '@/lib/auth/unified-auth'
import { Permission } from '@/lib/auth/permissions'
import { eventBus } from '@/lib/events/event-bus'
import { probeLud21Support } from '@/lib/lnurl-probe'
import { envPublicUrl } from '@/lib/public-url'
import { buildPublicUrl, parseEndpoint } from '@/lib/public-url-utils'
import { ActivityEvent, logActivity } from '@/lib/activity-log'
import { EMAIL_SECRET_KEYS, isEmailProviderType } from '@/lib/email/providers'
import { isEmailConfigured } from '@/lib/email/send'
import { isVaultConfigured } from '@/lib/auth/key-vault'
import type { IntegrationId } from '@lawallet-nwc/shared'
import {
  DNS_INTEGRATION_IDS,
  INTEGRATION_SECRET_KEYS,
  BOLT12_ENABLED_KEY,
  SP_ENABLED_KEY,
  SP_PROVIDER_KEY
} from '@/lib/integrations/catalog'
import {
  getAllIntegrationSettings,
  isAvailable,
  publicIntegrationFlags
} from '@/lib/integrations/server'

/**
 * Settings keys that must NEVER be serialized to clients, regardless of role.
 * `listener_auth_secret` signs the listener's payment webhooks — leaking it to
 * a read-only role (VIEWER has SETTINGS_READ) lets an attacker forge
 * `payment_received` events and move funds. The UI works with presence flags
 * (`listener_secret_configured`) and write-only updates instead.
 */
const SENSITIVE_SETTINGS_KEYS = new Set([
  'listener_auth_secret',
  // Email provider credentials (smtp_password, ses_secret_access_key,
  // resend_api_key) — write-only; the UI reads `<key>_configured` flags.
  ...EMAIL_SECRET_KEYS,
  // Integration API keys (bullbitcoin_api_key, wapu_api_key) — managed only
  // through /api/integrations, which never returns them either.
  ...INTEGRATION_SECRET_KEYS
])

export const GET = withErrorHandling(async (request: NextRequest) => {
  // Validate authentication (JWT or NIP-98). Unauthenticated users only get public settings.
  let canReadFullSettings = false
  try {
    await authenticateWithPermission(request, Permission.SETTINGS_READ)
    canReadFullSettings = true
  } catch {
    canReadFullSettings = false
  }

  // Anonymous and wallet traffic (the bulk of calls) reads the shared hot
  // snapshot; settings readers (the admin UI) read the table fresh so a save
  // shows up at once even when the next request lands on another instance.
  const settings = await getSettings(
    undefined,
    canReadFullSettings ? undefined : { cache: 'hot' }
  )
  const hasRoot = Boolean(settings.root)
  const responseSettings = {
    ...Object.fromEntries(
      Object.entries(settings).filter(
        ([key]) => !SENSITIVE_SETTINGS_KEYS.has(key)
      )
    ),
    hasRoot
  }

  if (!canReadFullSettings) {
    // Public fields: domain/endpoint for lightning address resolution,
    // branding for a consistent look across all visitors, the
    // maintenance flag so clients can render the maintenance banner
    // without first being blocked by the maintenance middleware, and
    // the social_* handles so the Community About page works for any
    // visitor (they're contact links, not credentials).
    return NextResponse.json({
      domain: settings.domain,
      domain_verified: settings.domain_verified,
      endpoint: settings.endpoint,
      hasRoot,
      brand_theme: settings.brand_theme,
      brand_rounding: settings.brand_rounding,
      community_name: settings.community_name,
      logotype_url: settings.logotype_url,
      isotypo_url: settings.isotypo_url,
      community_cover_url: settings.community_cover_url,
      maintenance_enabled: settings.maintenance_enabled,
      // Lets every form that claims an address say so up front when only
      // admins may create one, instead of refusing it once it is filled in.
      registration_user_enabled: settings.registration_user_enabled,
      // LNCurl flags are non-secret feature signals the wallet UI (open to
      // every authenticated user, not just admins/operators with SETTINGS_READ)
      // needs: `lncurl_enabled` gates the "Create LNCurl wallet" option, and
      // `lncurl_auto_create` tells the wallet to offer receive (auto-minting a
      // wallet) instead of an empty "no wallet connected" state.
      lncurl_enabled: settings.lncurl_enabled,
      lncurl_auto_create: settings.lncurl_auto_create,
      social_whatsapp: settings.social_whatsapp,
      social_telegram: settings.social_telegram,
      social_discord: settings.social_discord,
      social_twitter: settings.social_twitter,
      social_website: settings.social_website,
      social_nostr: settings.social_nostr,
      social_email: settings.social_email,
      gtag_id: settings.gtag_id,
      // `integration_<id>: 'true'` for each enabled + configured integration
      // (cash-out providers, alias lookup) — the wallet + Android gate on it.
      ...publicIntegrationFlags(settings),
      // Gates the "Continue with email" login form. Only advertised (key
      // present) when it can actually work: provider + from + key vault.
      ...(settings.email_login_enabled === 'true' && emailLoginUsable(settings)
        ? { email_login_enabled: 'true' }
        : {})
    })
  }

  // Computed NWC-listener keys (full response only — same audience as the
  // sidebar's SETTINGS_READ gate). `listener_enabled` is the EFFECTIVE state
  // (Settings DB merged over LISTENER_* env, incl. the env-auto default), the
  // *_source keys drive the "from environment" badges in the NWC Services
  // tab, and `listener_url_effective` lets the tab probe an env-provisioned
  // listener whose URL isn't stored in the DB. The env secret VALUE is never
  // exposed — only its source.
  const listener = await getListenerConfig()
  return NextResponse.json({
    ...responseSettings,
    listener_enabled: listener.enabled ? 'true' : 'false',
    listener_url_source: listener.urlSource,
    listener_secret_source: listener.secretSource,
    listener_url_effective: listener.url ?? '',
    // The address the operator set outside the app, which applies while
    // `endpoint` is empty: the domain wizard has to suggest this one.
    public_url: envPublicUrl() ?? '',
    // Presence flag only — the secret value itself is never exposed (see
    // SENSITIVE_SETTINGS_KEYS). The settings UI uses this to keep the stored
    // secret when saving unrelated listener fields.
    listener_secret_configured: settings.listener_auth_secret
      ? 'true'
      : 'false',
    ...Object.fromEntries(
      EMAIL_SECRET_KEYS.map(key => [
        `${key}_configured`,
        settings[key] ? 'true' : 'false'
      ])
    ),
    ...publicIntegrationFlags(settings),
    email_configured: isEmailConfigured(settings) ? 'true' : 'false',
    key_vault_configured: isVaultConfigured() ? 'true' : 'false'
  })
})

function emailLoginUsable(settings: Record<string, string>): boolean {
  return isEmailConfigured(settings) && isVaultConfigured()
}

export const POST = withErrorHandling(async (request: NextRequest) => {
  await checkRequestLimits(request, 'json')

  // Validate authentication (JWT or NIP-98)
  const { pubkey: authenticatedPubkey } = await authenticateWithPermission(
    request,
    Permission.SETTINGS_WRITE
  )

  // Fetch all settings records from the database
  const settings = await getSettings([
    'root',
    'registration_ln_address',
    'registration_price',
    'registration_ln_enabled',
    'maintenance_enabled',
    'listener_url',
    'listener_auth_secret',
    'domain',
    'endpoint'
  ])

  const body = await validateBody(request, settingsBodySchema)
  const shouldResetDomainVerification =
    body.domain !== undefined || body.endpoint !== undefined

  delete body.domain_verified
  if (shouldResetDomainVerification) {
    body.domain_verified = 'false'
  }

  // The endpoint must never be left blank once a domain exists: it is what the
  // SDK, device tokens and LNURL callbacks resolve this instance through, and
  // an empty value leaves every one of them guessing from the request host.
  // Saving the domain (or clearing the endpoint) defaults it to the domain
  // itself — the overwhelmingly common single-host setup. Only routing saves
  // trigger this, so an unrelated settings write never rewrites the endpoint
  // (and never resets domain verification as a side effect).
  //
  // Not when the operator set PUBLIC_URL: that already says where the instance
  // runs, and a stored endpoint would outrank it and move sign-in to a host the
  // admin may not be able to open.
  if (shouldResetDomainVerification) {
    const effectiveDomain = body.domain ?? settings.domain ?? ''
    const effectiveEndpoint = body.endpoint ?? settings.endpoint ?? ''
    const domainHost = parseEndpoint(effectiveDomain)?.host

    if (domainHost && !effectiveEndpoint.trim() && !envPublicUrl()) {
      body.endpoint = buildPublicUrl(domainHost)
    }
  }

  // Precondition check: if paid registration is enabled after this save,
  // the configured LN address must be reachable, in-range for the price,
  // and expose LUD-21 `verify`. Probe when the address/price is changing
  // or when paid mode is being flipped on — otherwise we don't hit the
  // provider on unrelated setting updates.
  const effective = {
    enabled:
      (body.registration_ln_enabled ?? settings.registration_ln_enabled) ===
      'true',
    address:
      body.registration_ln_address ?? settings.registration_ln_address ?? '',
    price: body.registration_price ?? settings.registration_price ?? '21'
  }

  if (effective.enabled) {
    if (!effective.address.trim()) {
      throw new ValidationError(
        'Paid registration requires a payment LN address'
      )
    }

    const prevEnabled = settings.registration_ln_enabled === 'true'
    const addressChanged =
      body.registration_ln_address !== undefined &&
      body.registration_ln_address !== settings.registration_ln_address
    const priceChanged =
      body.registration_price !== undefined &&
      body.registration_price !== settings.registration_price
    const enablingNow = !prevEnabled

    if (enablingNow || addressChanged || priceChanged) {
      const priceSats = parseInt(effective.price, 10)
      if (!Number.isFinite(priceSats) || priceSats < 1) {
        throw new ValidationError(
          'Registration price must be a positive integer (sats)'
        )
      }
      await probeLud21Support(effective.address.trim(), priceSats)
    }
  }

  // NWC listener settings — validate before persisting so the DB never holds
  // a broken pairing. Empty strings are allowed (they mean "clear → fall
  // back to the LISTENER_* env vars").
  if (body.listener_url !== undefined && body.listener_url.trim() !== '') {
    let validListenerUrl = false
    try {
      const parsed = new URL(body.listener_url.trim())
      validListenerUrl =
        parsed.protocol === 'http:' || parsed.protocol === 'https:'
    } catch {
      validListenerUrl = false
    }
    if (!validListenerUrl) {
      throw new ValidationError('Listener URL must be a valid http(s) URL')
    }
  }
  if (
    body.listener_auth_secret !== undefined &&
    body.listener_auth_secret !== '' &&
    body.listener_auth_secret.length < 32
  ) {
    throw new ValidationError(
      'Listener shared secret must be at least 32 characters'
    )
  }
  if (body.listener_enabled === 'true') {
    // Enabling requires a resolvable url+secret from the merged view:
    // posted value → stored setting → env var. (Optional chaining: config
    // mocks in tests are partial.)
    const envListener = getConfig(false)?.listener
    const effectiveUrl =
      (body.listener_url ?? settings.listener_url)?.trim() || envListener?.url
    const effectiveSecret =
      (body.listener_auth_secret ?? settings.listener_auth_secret) ||
      envListener?.secret
    if (!effectiveUrl || !effectiveSecret) {
      throw new ValidationError(
        'Enabling the listener requires a listener URL and shared secret (set them below or via LISTENER_URL / LISTENER_AUTH_SECRET)'
      )
    }
  }

  if (
    body.email_default_provider !== undefined &&
    body.email_default_provider !== '' &&
    !isEmailProviderType(body.email_default_provider)
  ) {
    throw new ValidationError('Unknown email provider')
  }
  if (
    body.email_from_address !== undefined &&
    body.email_from_address.trim() !== '' &&
    !emailAddressSchema.safeParse(body.email_from_address).success
  ) {
    throw new ValidationError('"From" address must be a valid email')
  }
  if (body.email_login_enabled === 'true') {
    // Effective email config after this save (posted keys over stored).
    const merged = { ...(await getSettings()), ...body }
    if (!isEmailConfigured(merged)) {
      throw new ValidationError(
        'Email login requires a configured default email provider and a "from" address'
      )
    }
    if (!isVaultConfigured()) {
      throw new ValidationError(
        'Email login requires KEY_VAULT_SECRET or JWT_SECRET (it custodies new users’ keys)'
      )
    }
  }

  // BIP-353 silent payments: the provider must be a DNS integration, and the
  // feature can only be on while that integration is enabled + configured.
  const spProvider = body[SP_PROVIDER_KEY]
  if (
    spProvider !== undefined &&
    spProvider !== '' &&
    !DNS_INTEGRATION_IDS.includes(spProvider as IntegrationId)
  ) {
    throw new ValidationError('Unknown DNS provider')
  }
  // BOLT12 offers publish into the same BIP-353 record, so they share the
  // provider and the same requirement.
  if (
    body[SP_ENABLED_KEY] === 'true' ||
    body[BOLT12_ENABLED_KEY] === 'true' ||
    spProvider !== undefined
  ) {
    const merged = {
      ...(await getSettings([
        SP_ENABLED_KEY,
        BOLT12_ENABLED_KEY,
        SP_PROVIDER_KEY
      ])),
      ...body
    }
    if (
      merged[SP_ENABLED_KEY] === 'true' ||
      merged[BOLT12_ENABLED_KEY] === 'true'
    ) {
      const id = merged[SP_PROVIDER_KEY] as IntegrationId
      if (
        !DNS_INTEGRATION_IDS.includes(id) ||
        !isAvailable(id, await getAllIntegrationSettings())
      ) {
        throw new ValidationError(
          'BIP-353 publishing needs an enabled and configured DNS integration'
        )
      }
    }
  }

  const processedSettings = Object.values(
    Object.entries(body).reduce(
      (acc, [name, value]) => {
        const key = name.trim().toLowerCase()
        acc[key] = { name: key, value }
        return acc
      },
      {} as Record<string, { name: string; value: string }>
    )
  )

  // Upsert each setting
  const upsertPromises = processedSettings.map(({ name, value }) =>
    prisma.settings.upsert({
      where: { name },
      update: { value },
      create: { name, value }
    })
  )

  await Promise.all(upsertPromises)
  invalidateHotSettingsCache()

  eventBus.emit({ type: 'settings:updated', timestamp: Date.now() })

  const changedKeys = processedSettings.map(s => s.name)

  // Listener pairing changed → refresh the /admin/listener dashboard too.
  if (changedKeys.some(key => key.startsWith('listener_'))) {
    eventBus.emit({ type: 'listener:updated', timestamp: Date.now() })
  }

  // The root layout reads `gtag_id` server-side (see app/layout.tsx) and
  // every page inherits that layout. Without this revalidation the static
  // prerender keeps serving the build-time value (or `null` from a missing
  // DB) until the next deploy — operators expect "save → reload → script
  // updates" to just work.
  if (changedKeys.includes('gtag_id')) {
    revalidatePath('/', 'layout')
  }

  logActivity.fireAndForget({
    category: 'SERVER',
    event: ActivityEvent.SERVER_SETTINGS_UPDATED,
    message: `Settings updated: ${changedKeys.join(', ')}`,
    metadata: { keys: changedKeys, changedBy: authenticatedPubkey }
  })

  // Detect a maintenance toggle flip and surface it distinctly — it's a
  // high-signal event operators want to see even when scrolling past the
  // general settings updates.
  const nextMaintenance = body.maintenance_enabled
  if (
    nextMaintenance !== undefined &&
    nextMaintenance !== settings.maintenance_enabled
  ) {
    logActivity.fireAndForget({
      category: 'SERVER',
      event: ActivityEvent.SERVER_MAINTENANCE_TOGGLED,
      level: 'WARN',
      message: `Maintenance mode ${nextMaintenance === 'true' ? 'ENABLED' : 'DISABLED'}`,
      metadata: {
        previous: settings.maintenance_enabled,
        next: nextMaintenance,
        changedBy: authenticatedPubkey
      }
    })
  }

  return NextResponse.json({
    message: 'Settings updated successfully',
    count: processedSettings.length
  })
})
