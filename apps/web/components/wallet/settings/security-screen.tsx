'use client'

import React, { useState } from 'react'
import { useRouter } from 'next/navigation'
import {
  BadgeCheck,
  Check,
  Copy,
  KeyRound,
  Lock,
  LogIn,
  LogOut,
  ShieldCheck,
  UserRound
} from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { NavTabbar } from '@/components/wallet/shared/nav-tabbar'
import {
  IconDisc,
  RowText,
  SettingsGroup,
  SettingsHeader,
  SettingsHint,
  SettingsSection,
  settingsRowClass,
  settingsRowInteractiveClass
} from '@/components/wallet/settings/settings-ui'
import { SecretKeyReveal } from '@/components/shared/secret-key-reveal'
import { useAuth } from '@/components/admin/auth-context'
import { PasskeysSection } from '@/components/wallet/settings/passkeys-section'
import { CardRecoverySection } from '@/components/wallet/settings/card-recovery-section'
import { ConnectedApps } from '@/components/oauth/connected-apps'
import { getPublicKeyFromPrivate, hexToNsec } from '@/lib/nostr'
import {
  authenticateWithPasskey,
  translatePasskeyError
} from '@/lib/client/passkey-api'
import { toNpub, truncateNpub } from '@/lib/client/format'
import { useT } from '@/lib/client/i18n'
import { errorText } from '@/lib/client/i18n/errors'
import type { PasskeyImportSource } from '@/lib/passkey-import-sources'
import { cn } from '@/lib/utils'
import { copyText } from '@/components/ui/copy-text'

const SIGNER_SECRET_KEY = 'lawallet-signer-secret'

export function SecurityScreen({
  passkeyImportSources = []
}: {
  passkeyImportSources?: PasskeyImportSource[]
} = {}) {
  const router = useRouter()
  const {
    jwt,
    loginMethod,
    logout,
    pubkey,
    requestSigner,
    role,
    signer,
    status
  } = useAuth()
  const [revealedSecret, setRevealedSecret] = useState<string | null>(null)
  const t = useT()
  const s = t.settings.securityScreen

  async function handleCopyPubkey() {
    if (!pubkey) return
    const npub = toNpub(pubkey)
    if (await copyText(npub)) toast.success(s.npubCopied)
    else toast.error(s.copyFailed)
  }

  async function handleVerifySigner() {
    try {
      await requestSigner()
      toast.success(s.signerReady)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : s.signerUnavailable)
    }
  }

  function handleRemoveDevice() {
    const confirmed = window.confirm(s.removeConfirm)
    if (!confirmed) return
    logout()
    router.replace('/wallet/landing')
  }

  // A temporary passkey session keeps no secret, so the passkey is asked again
  // and must open the key this session signs with.
  async function unlockPasskeySecret() {
    if (!signer) return toast.error(s.noSecret)
    try {
      const { secretHex } = await authenticateWithPasskey()
      if (getPublicKeyFromPrivate(secretHex) !== (await signer.getPublicKey()))
        return toast.error(s.otherPasskey)
      setRevealedSecret(hexToNsec(secretHex))
    } catch (err) {
      const error = translatePasskeyError(err)
      if (error.kind !== 'cancelled')
        toast.error(errorText(t, error, error.message))
    }
  }

  // Other sessions keep the secret in localStorage; read it at click time so
  // we never hold it in state before the user asks.
  function handleRevealSecret() {
    let stored: string | null = null
    try {
      stored = localStorage.getItem(SIGNER_SECRET_KEY)
    } catch {
      // Storage blocked — same as nothing stored.
    }
    if (!stored) {
      if (loginMethod === 'passkey') void unlockPasskeySecret()
      else toast.error(s.noSecret)
      return
    }
    setRevealedSecret(
      /^[0-9a-f]{64}$/i.test(stored) ? hexToNsec(stored) : stored
    )
  }

  return (
    <div className="flex flex-1 flex-col pb-36">
      <SettingsHeader
        title={t.settings.security}
        onBack={() => router.back()}
      />

      <main className="stagger-in flex flex-1 flex-col gap-7 px-4 pt-4">
        <SettingsSection title={t.settings.account}>
          <SettingsGroup>
            <InfoRow
              icon={<UserRound />}
              label={s.publicKey}
              // Short enough to keep its head and tail on a 360px phone.
              value={pubkey ? truncateNpub(pubkey, 4) : s.notSignedIn}
              valueClassName="max-w-none font-mono text-xs"
              onClick={pubkey ? () => void handleCopyPubkey() : undefined}
            />
            <InfoRow
              icon={<BadgeCheck />}
              label={s.role}
              value={role ? (s.roles[role] ?? role.toLowerCase()) : s.unknown}
              valueClassName="capitalize"
            />
            <InfoRow
              icon={<LogIn />}
              label={s.loginMethod}
              value={
                loginMethod && loginMethod in s.methods
                  ? s.methods[loginMethod as keyof typeof s.methods]
                  : s.unknown
              }
            />
          </SettingsGroup>
        </SettingsSection>

        <SettingsSection title={s.session}>
          <SettingsGroup>
            <StatusRow
              icon={<ShieldCheck />}
              label={s.session}
              active={status === 'authenticated' && Boolean(jwt)}
              activeLabel={s.active}
              inactiveLabel={s.sessionLocked}
            />
            <StatusRow
              icon={<KeyRound />}
              label={s.signer}
              active={Boolean(signer)}
              activeLabel={s.unlocked}
              inactiveLabel={s.signerLocked}
            />
          </SettingsGroup>
          <Button
            type="button"
            variant="secondary"
            className="w-full"
            onClick={() => void handleVerifySigner()}
          >
            <ShieldCheck />
            {s.verifySigner}
          </Button>
        </SettingsSection>

        <SettingsSection title={s.passkeys}>
          <PasskeysSection importSources={passkeyImportSources} />
        </SettingsSection>

        <SettingsSection title={s.connectedApps}>
          <ConnectedApps />
        </SettingsSection>

        <SettingsSection title={s.cardRecovery.title}>
          <CardRecoverySection />
        </SettingsSection>

        {(loginMethod === 'nsec' ||
          loginMethod === 'passkey' ||
          loginMethod === 'email') && (
          <SettingsSection title={s.secretKey}>
            {revealedSecret ? (
              <SecretKeyReveal nsec={revealedSecret} />
            ) : (
              <Button
                type="button"
                variant="secondary"
                className="w-full"
                onClick={handleRevealSecret}
              >
                <KeyRound />
                {s.revealSecret}
              </Button>
            )}
            <SettingsHint>
              {loginMethod === 'passkey'
                ? s.passkeyKeyHint
                : loginMethod === 'email'
                  ? s.emailKeyHint
                  : s.nsecKeyHint}
            </SettingsHint>
          </SettingsSection>
        )}

        <SettingsSection title={s.device}>
          <SettingsGroup>
            <button
              type="button"
              onClick={handleRemoveDevice}
              className={cn(settingsRowClass, settingsRowInteractiveClass)}
            >
              <IconDisc tone="danger">
                <LogOut />
              </IconDisc>
              <span className="flex-1 text-base font-medium text-danger">
                {s.removeDevice}
              </span>
            </button>
          </SettingsGroup>
        </SettingsSection>
      </main>

      <NavTabbar />
    </div>
  )
}

function InfoRow({
  icon,
  label,
  onClick,
  value,
  valueClassName
}: {
  icon?: React.ReactNode
  label: string
  onClick?: () => void
  value: string
  valueClassName?: string
}) {
  const t = useT()
  const content = (
    <>
      {icon && <IconDisc>{icon}</IconDisc>}
      {/* The label stays whole; the value gives way. */}
      <RowText title={label} className="flex-none" />
      <span
        className={cn(
          'ml-auto min-w-0 max-w-[48%] truncate text-right text-sm text-muted-foreground',
          valueClassName
        )}
      >
        {value}
      </span>
    </>
  )

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        aria-label={t.settings.securityScreen.copyLabel(label)}
        className={cn(settingsRowClass, settingsRowInteractiveClass)}
      >
        {content}
        <Copy className="size-4 shrink-0 text-subtle" />
      </button>
    )
  }

  return <div className={settingsRowClass}>{content}</div>
}

function StatusRow({
  active,
  activeLabel,
  icon,
  inactiveLabel,
  label
}: {
  active: boolean
  activeLabel: string
  icon?: React.ReactNode
  inactiveLabel: string
  label: string
}) {
  return (
    <div className={settingsRowClass}>
      {icon && <IconDisc>{icon}</IconDisc>}
      <RowText title={label} />
      <Badge variant={active ? 'success' : 'secondary'}>
        {active ? <Check className="size-3" /> : <Lock className="size-3" />}
        {active ? activeLabel : inactiveLabel}
      </Badge>
    </div>
  )
}
