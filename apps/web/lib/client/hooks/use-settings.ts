'use client'

import { useApi, useMutation } from '@/lib/client/hooks/use-api'

export interface SettingsData {
  domain?: string
  domain_verified?: string
  endpoint?: string
  hasRoot?: boolean
  root?: string
  is_community?: string
  community_id?: string
  community_name?: string
  /** Brand theme color hex (matches one of THEME_PRESETS). */
  brand_theme?: string
  /** Brand rounding option: 'None' | 'Small' | 'Medium' | 'Full'. */
  brand_rounding?: string
  /** JSON-stringified array of Nostr relay URLs (e.g. `["wss://relay.damus.io"]`). */
  relays?: string
  /** JSON-stringified array of Blossom media server URLs. */
  blossom_servers?: string
  /** Absolute URL to the Blossom-hosted logotype (wide brand mark). */
  logotype_url?: string
  /** Absolute URL to the Blossom-hosted isotypo (square icon). */
  isotypo_url?: string
  /** Absolute URL to the Blossom-hosted community profile cover image. */
  community_cover_url?: string
  /** Email: which provider `sendEmail()` uses — 'smtp' | 'ses' | 'resend'. */
  email_default_provider?: string
  email_from_address?: string
  email_from_name?: string
  /** 'true' | 'false'. Public GET reports the EFFECTIVE (usable) state. */
  email_login_enabled?: string
  /** Computed: default provider + from address configured. */
  email_configured?: string
  /** Computed: a vault secret is set (KEY_VAULT_SECRET, or JWT_SECRET fallback). */
  key_vault_configured?: string
  /** SMTP server hostname (no protocol, e.g. `smtp.example.com`). */
  smtp_host?: string
  smtp_port?: string
  smtp_username?: string
  smtp_secure?: string
  /** Presence flags — secret values are write-only, never returned. */
  smtp_password_configured?: string
  ses_region?: string
  ses_access_key_id?: string
  ses_secret_access_key_configured?: string
  resend_api_key_configured?: string
  /** Social media handles / URLs surfaced on the branding tab. */
  social_whatsapp?: string
  social_telegram?: string
  social_discord?: string
  social_twitter?: string
  social_website?: string
  social_nostr?: string
  social_email?: string
  /** 'true' when the integration is enabled + configured (public signal). */
  integration_bullbitcoin?: string
  integration_wapu?: string
  integration_alias?: string
  integration_vercel_dns?: string
  integration_cloudflare_dns?: string
  integration_fixedfloat?: string
  /** BIP-353 silent payments: 'true' | 'false'. */
  silent_payments_enabled?: string
  /** BIP-353: the DNS integration id that publishes records. */
  silent_payments_dns_provider?: string
  /** BIP-353 BOLT12 offers (`lno=`): 'true' | 'false'. */
  bolt12_offers_enabled?: string
  /** Feature toggles persisted as the strings 'true' / 'false'. */
  maintenance_enabled?: string
  /** Whether non-admin users can create Lightning Addresses. Defaults to true when absent. */
  registration_user_enabled?: string
  registration_ln_address?: string
  registration_price?: string
  registration_ln_enabled?: string
  registration_admin_bypass?: string
  /** With paid registration on, an account's first address is free. */
  registration_first_free?: string
  /** LNCurl disposable-wallet integration. All persisted as 'true' / 'false' strings except the URL. */
  lncurl_enabled?: string
  /** LNCurl provider base URL (default `https://lncurl.lol/`). */
  lncurl_server_url?: string
  /** Provision an LNCurl wallet as the default for every new account at signup. */
  lncurl_auto_create?: string
  /** When an LNCurl wallet is destroyed, mint a replacement on the next incoming payment. */
  lncurl_auto_recreate?: string
  /** First activation of a never-paired card grants a free Lightning Address (default on). */
  card_free_ln_enabled?: string
  /** Pay a one-time sats bonus from an admin treasury wallet on card activation. */
  card_sats_bonus_enabled?: string
  card_sats_bonus_amount?: string
  /** RemoteWallet.id of the admin treasury that funds the sats bonus. */
  card_sats_bonus_wallet_id?: string
  /** Google Tag ID (e.g. `G-XXXXXXXXXX`). Empty string disables analytics. */
  gtag_id?: string
  /** NWC listener pairing. `listener_enabled` is the EFFECTIVE state ('true'/'false'),
   * computed server-side from the Settings DB merged over the LISTENER_* env vars. */
  listener_enabled?: string
  /** Stored listener base URL (DB value only; empty = fall back to env). */
  listener_url?: string
  /** The shared secret is write-only and never returned by the API — only its
   * presence is reported via this flag ('true' when a DB value is stored). */
  listener_secret_configured?: string
  /** Where the effective URL/secret come from (computed, full response only). */
  listener_url_source?: 'settings' | 'env' | 'none'
  listener_secret_source?: 'settings' | 'env' | 'none'
  /** Resolved listener URL (DB or env) — used for probes and placeholders. */
  listener_url_effective?: string
  /** Computed: the `PUBLIC_URL` env var, in effect while `endpoint` is empty. */
  public_url?: string
  [key: string]: string | boolean | undefined
}

/**
 * Fetch current settings.
 */
export function useSettings(enabled = true) {
  return useApi<SettingsData>(enabled ? '/api/settings' : null)
}

/**
 * Mutation hook for updating settings.
 */
export function useUpdateSettings() {
  const { mutate, loading, error } = useMutation<Record<string, string>>()

  return {
    updateSettings: (data: Record<string, string>) =>
      mutate('post', '/api/settings', data),
    loading,
    error
  }
}
