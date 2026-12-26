'use client'

import React, { useState, useEffect, useCallback, useRef } from 'react'
import { toast } from 'sonner'
import { Switch } from '@/components/ui/switch'
import { Spinner } from '@/components/ui/spinner'
import { SATS_UNCLEAR } from '@/components/shared/amount-hint'
import { parseSats } from '@/lib/client/parse-amount'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { isLightningAddress } from '@/lib/ln-address'
import {
  useSettingSaver,
  SettingSwitch,
  SettingTextInput,
  SettingInputGroup
} from '@/components/admin/settings/auto-save-controls'
import {
  Field,
  Notice,
  SettingRow,
  SettingsPage,
  SettingsSection
} from '@/components/admin/settings/settings-layout'
import { DEFAULT_LNCURL_SERVER } from '@/lib/lncurl'
import { useRemoteWallets } from '@/lib/client/hooks/use-remote-wallets'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'

/**
 * A switch whose fields disappear with it. Those save a pending edit on their
 * way out, with the callback of the render that still showed them on, so the
 * save reads the switch from the ref.
 */
function useSwitchState() {
  const [on, setOn] = useState(false)
  const ref = useRef(false)
  const set = useCallback((next: boolean) => {
    ref.current = next
    setOn(next)
  }, [])
  return [on, set, ref] as const
}

const satsUnclear = (text: string) => text !== '' && parseSats(text) === null
const satsHint = (text: string) =>
  text && `${parseSats(text)?.toLocaleString()} sats`

export function WalletTab() {
  const { data: settings, loading: settingsLoading } = useSettings()
  const saveSetting = useSettingSaver()

  const [maintenanceEnabled, setMaintenanceEnabled] = useState(false)
  const [registrationLnAddress, setRegistrationLnAddress] = useState('')
  const [registrationPrice, setRegistrationPrice] = useState('21')
  const [registrationUserEnabled, setRegistrationUserEnabled] = useState(true)
  const [registrationEnabled, setRegistrationEnabled, registrationEnabledRef] =
    useSwitchState()
  const [registrationAdminBypass, setRegistrationAdminBypass] = useState(true)
  const [registrationFirstFree, setRegistrationFirstFree] = useState(false)
  const [lncurlEnabled, setLncurlEnabled] = useState(false)
  const [lncurlServerUrl, setLncurlServerUrl] = useState(DEFAULT_LNCURL_SERVER)
  const [lncurlAutoCreate, setLncurlAutoCreate] = useState(false)
  const [lncurlAutoRecreate, setLncurlAutoRecreate] = useState(false)
  const [paidToggleSaving, setPaidToggleSaving] = useState(false)
  const [cardFreeLnEnabled, setCardFreeLnEnabled] = useState(true)
  const [cardSatsEnabled, setCardSatsEnabled, cardSatsEnabledRef] =
    useSwitchState()
  const [cardSatsAmount, setCardSatsAmount] = useState('1000')
  const [cardSatsWalletId, setCardSatsWalletId] = useState('')
  const [satsToggleSaving, setSatsToggleSaving] = useState(false)
  const { data: adminWallets } = useRemoteWallets({ status: 'ACTIVE' })
  // The default stands in for a bonus that was never set, or is stored as 0.
  const storedBonus = settings?.card_sats_bonus_amount ?? ''
  const bonusAmount = Number(storedBonus) > 0 ? storedBonus : '1000'

  // Restore local form state from the currently stored settings. With per-field
  // auto-save there's no Cancel/reset path, so we hydrate exactly once — re-running
  // on every settings refetch would clobber a field the user is actively editing.
  const loadFromSettings = useCallback(() => {
    if (!settings) return
    setMaintenanceEnabled(settings.maintenance_enabled === 'true')
    setRegistrationLnAddress(settings.registration_ln_address ?? '')
    setRegistrationPrice(settings.registration_price ?? '21')
    setRegistrationUserEnabled(
      (settings.registration_user_enabled ?? 'true') === 'true'
    )
    setRegistrationEnabled(settings.registration_ln_enabled === 'true')
    setRegistrationAdminBypass(
      (settings.registration_admin_bypass ?? 'true') === 'true'
    )
    setRegistrationFirstFree(settings.registration_first_free === 'true')
    setLncurlEnabled(settings.lncurl_enabled === 'true')
    setLncurlServerUrl(settings.lncurl_server_url ?? DEFAULT_LNCURL_SERVER)
    setLncurlAutoCreate(settings.lncurl_auto_create === 'true')
    setLncurlAutoRecreate(settings.lncurl_auto_recreate === 'true')
    setCardFreeLnEnabled((settings.card_free_ln_enabled ?? 'true') === 'true')
    setCardSatsEnabled(settings.card_sats_bonus_enabled === 'true')
    setCardSatsAmount(bonusAmount)
    setCardSatsWalletId(settings.card_sats_bonus_wallet_id ?? '')
  }, [settings, bonusAmount, setRegistrationEnabled, setCardSatsEnabled])

  const hydratedRef = useRef(false)
  useEffect(() => {
    if (hydratedRef.current || !settings) return
    hydratedRef.current = true
    loadFromSettings()
  }, [settings, loadFromSettings])

  // Paid registration is interdependent: the API rejects `enabled` without a
  // reachable payment address (and re-probes when the address/price changes),
  // so the toggle + address + price persist together as one unit.
  const persistPaid = useCallback(
    async (patch: { enabled?: boolean; address?: string; price?: string }) => {
      const enabled = patch.enabled ?? registrationEnabledRef.current
      const address = (patch.address ?? registrationLnAddress).trim()
      const price = parseSats((patch.price ?? registrationPrice) || '21')
      // Can't enable paid registration without a payment address — keep the DB
      // consistent (disabled) until one is provided; the inline hint explains it.
      if (enabled && !address) {
        await saveSetting({ registration_ln_enabled: 'false' })
        return
      }
      if (enabled && price === null) throw new Error(SATS_UNCLEAR)
      await saveSetting({
        registration_ln_enabled: enabled ? 'true' : 'false',
        registration_ln_address: address,
        ...(price === null ? {} : { registration_price: String(price) })
      })
    },
    [
      saveSetting,
      registrationEnabledRef,
      registrationLnAddress,
      registrationPrice
    ]
  )

  async function handlePaidToggle(next: boolean) {
    const prev = registrationEnabled
    setRegistrationEnabled(next)
    // Turning on with no address yet just reveals the fields — persistence
    // happens once a valid address is entered. Turning off persists at once.
    if (next && !registrationLnAddress.trim()) return
    setPaidToggleSaving(true)
    try {
      await persistPaid({ enabled: next })
    } catch (err) {
      setRegistrationEnabled(prev)
      toast.error(
        err instanceof Error ? err.message : 'Failed to update setting'
      )
    } finally {
      setPaidToggleSaving(false)
    }
  }

  const persistSats = useCallback(
    async (patch: {
      enabled?: boolean
      amount?: string
      walletId?: string
    }) => {
      const enabled = patch.enabled ?? cardSatsEnabledRef.current
      const amount = parseSats((patch.amount ?? cardSatsAmount) || '1000')
      const walletId = (patch.walletId ?? cardSatsWalletId).trim()
      if (enabled && (!walletId || amount === 0)) {
        await saveSetting({ card_sats_bonus_enabled: 'false' })
        // A bonus of 0 is no bonus: the switch says so, and the field is ready
        // for the next time. Without a wallet the hint asks for one instead.
        if (walletId) {
          setCardSatsEnabled(false)
          setCardSatsAmount(bonusAmount)
        }
        return
      }
      if (enabled && amount === null) throw new Error(SATS_UNCLEAR)
      await saveSetting({
        card_sats_bonus_enabled: enabled ? 'true' : 'false',
        ...(amount === null ? {} : { card_sats_bonus_amount: String(amount) }),
        card_sats_bonus_wallet_id: walletId
      })
    },
    [
      saveSetting,
      bonusAmount,
      setCardSatsEnabled,
      cardSatsEnabledRef,
      cardSatsAmount,
      cardSatsWalletId
    ]
  )

  async function handleSatsToggle(next: boolean) {
    const prev = cardSatsEnabled
    setCardSatsEnabled(next)
    if (next && !cardSatsWalletId.trim()) return
    setSatsToggleSaving(true)
    try {
      await persistSats({ enabled: next })
    } catch (err) {
      setCardSatsEnabled(prev)
      toast.error(
        err instanceof Error ? err.message : 'Failed to update setting'
      )
    } finally {
      setSatsToggleSaving(false)
    }
  }

  const paidNeedsAddress = registrationEnabled && !registrationLnAddress.trim()
  const satsNeedsWallet = cardSatsEnabled && !cardSatsWalletId.trim()
  const activeWallets = (adminWallets ?? []).filter(
    wallet => wallet.status === 'ACTIVE'
  )

  if (settingsLoading) {
    return (
      <div className="flex items-center justify-center py-24">
        <Spinner size={24} />
      </div>
    )
  }

  return (
    <SettingsPage>
      <SettingsSection
        title="Maintenance"
        description="Put services into maintenance mode."
      >
        <SettingRow
          title="General maintenance"
          description="Enable maintenance mode for all services."
        >
          <SettingSwitch
            checked={maintenanceEnabled}
            onCheckedChange={setMaintenanceEnabled}
            save={next =>
              saveSetting({ maintenance_enabled: next ? 'true' : 'false' })
            }
          />
        </SettingRow>
      </SettingsSection>

      <SettingsSection
        title="Lightning Address"
        description="Configure Lightning Address registration and pricing."
      >
        <SettingRow
          title="User registration"
          description="Allow non-admin users to create Lightning Addresses. When off, only admins can create them."
        >
          <SettingSwitch
            checked={registrationUserEnabled}
            onCheckedChange={setRegistrationUserEnabled}
            save={next =>
              saveSetting({
                registration_user_enabled: next ? 'true' : 'false'
              })
            }
          />
        </SettingRow>
        <SettingRow
          title="Paid registration"
          description="Charge users a fee to register a Lightning Address."
        >
          <span className="inline-flex items-center gap-2">
            {paidToggleSaving && (
              <Spinner size={16} className="text-muted-foreground" />
            )}
            <Switch
              checked={registrationEnabled}
              disabled={paidToggleSaving}
              onCheckedChange={handlePaidToggle}
            />
          </span>
        </SettingRow>
        {registrationEnabled && (
          <DependentSettings>
            <Field
              label="Payment address"
              htmlFor="wallet-registration-address"
              warning={
                paidNeedsAddress &&
                'Enter a payment address to activate paid registration.'
              }
              hint="Lightning address where registration payments will be sent."
            >
              <SettingTextInput
                id="wallet-registration-address"
                type="text"
                suggestLightningAddress
                placeholder="admin@getalby.com"
                value={registrationLnAddress}
                onValueChange={setRegistrationLnAddress}
                save={addr => persistPaid({ address: addr })}
                invalid={
                  registrationLnAddress.length > 0 &&
                  !isLightningAddress(registrationLnAddress)
                }
                isInvalidValue={next =>
                  next.length > 0 && !isLightningAddress(next)
                }
              />
            </Field>
            <Field
              label="Price"
              htmlFor="wallet-registration-price"
              hint={satsHint(registrationPrice)}
              error={satsUnclear(registrationPrice) && SATS_UNCLEAR}
              className="max-w-xs"
            >
              <SettingInputGroup
                id="wallet-registration-price"
                inputMode="numeric"
                placeholder="21"
                invalid={satsUnclear(registrationPrice)}
                isInvalidValue={satsUnclear}
                value={registrationPrice}
                onValueChange={setRegistrationPrice}
                save={price => persistPaid({ price })}
                suffix="sats"
                className="tabular-nums"
              />
            </Field>
            <SettingRow
              title="First address free"
              description="Each account registers its first Lightning Address for free. Additional addresses require payment."
            >
              <SettingSwitch
                checked={registrationFirstFree}
                onCheckedChange={setRegistrationFirstFree}
                save={next =>
                  saveSetting({
                    registration_first_free: next ? 'true' : 'false'
                  })
                }
              />
            </SettingRow>
            <SettingRow
              title="Admins & operators bypass payment"
              description="When an admin or operator creates an address, skip the registration fee."
            >
              <SettingSwitch
                checked={registrationAdminBypass}
                onCheckedChange={setRegistrationAdminBypass}
                save={next =>
                  saveSetting({
                    registration_admin_bypass: next ? 'true' : 'false'
                  })
                }
              />
            </SettingRow>
          </DependentSettings>
        )}
      </SettingsSection>

      <SettingsSection
        title="Card activation bonuses"
        description="Activating a card lets a new account register its first Lightning Address for free, and can optionally fund the new wallet from an admin treasury."
      >
        <SettingRow
          title="Free Lightning Address"
          description="A cardholder with no Lightning Address registers their first one for free, even when paid registration is on and even if the card was activated before. Each account can do this once."
        >
          <SettingSwitch
            checked={cardFreeLnEnabled}
            onCheckedChange={setCardFreeLnEnabled}
            save={next =>
              saveSetting({
                card_free_ln_enabled: next ? 'true' : 'false'
              })
            }
          />
        </SettingRow>
        <SettingRow
          title="Sats bonus"
          description="Send sats from a treasury Remote Wallet the first time a card is activated. Delivered once per card."
        >
          <span className="inline-flex items-center gap-2">
            {satsToggleSaving && (
              <Spinner size={16} className="text-muted-foreground" />
            )}
            <Switch
              checked={cardSatsEnabled}
              disabled={satsToggleSaving}
              onCheckedChange={handleSatsToggle}
            />
          </span>
        </SettingRow>
        {cardSatsEnabled && (
          <DependentSettings>
            <Field
              label="Amount"
              htmlFor="wallet-card-sats-amount"
              hint={satsHint(cardSatsAmount)}
              error={satsUnclear(cardSatsAmount) && SATS_UNCLEAR}
              className="max-w-xs"
            >
              <SettingInputGroup
                id="wallet-card-sats-amount"
                inputMode="numeric"
                placeholder="1000"
                invalid={satsUnclear(cardSatsAmount)}
                isInvalidValue={satsUnclear}
                value={cardSatsAmount}
                onValueChange={setCardSatsAmount}
                save={amount => persistSats({ amount })}
                suffix="sats"
                className="tabular-nums"
              />
            </Field>
            <Field
              label="Treasury wallet"
              htmlFor="wallet-card-sats-wallet"
              warning={
                satsNeedsWallet &&
                'Select a funded Remote Wallet to activate the sats bonus.'
              }
              hint="Funds are taken from this wallet and paid into the newly activated card wallet."
            >
              <Select
                value={cardSatsWalletId || undefined}
                onValueChange={async next => {
                  const prev = cardSatsWalletId
                  setCardSatsWalletId(next)
                  try {
                    await persistSats({ walletId: next })
                  } catch (err) {
                    setCardSatsWalletId(prev)
                    toast.error(
                      err instanceof Error
                        ? err.message
                        : 'Failed to update setting'
                    )
                  }
                }}
              >
                <SelectTrigger id="wallet-card-sats-wallet">
                  <SelectValue placeholder="Select a Remote Wallet" />
                </SelectTrigger>
                <SelectContent>
                  {activeWallets.map(wallet => (
                    <SelectItem key={wallet.id} value={wallet.id}>
                      {wallet.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          </DependentSettings>
        )}
      </SettingsSection>

      <SettingsSection
        title="LNCurl wallets"
        description="Let users spin up a disposable custodial wallet instead of pasting an NWC connection string."
      >
        <SettingRow
          title="Enable LNCurl"
          description="Show a “Create an LNCurl wallet” option when connecting a wallet."
        >
          <SettingSwitch
            checked={lncurlEnabled}
            onCheckedChange={setLncurlEnabled}
            save={async next => {
              if (next) {
                await saveSetting({ lncurl_enabled: 'true' })
              } else {
                // Disabling LNCurl also clears its dependent auto-* flags so
                // they can't fire while the feature is off.
                await saveSetting({
                  lncurl_enabled: 'false',
                  lncurl_auto_create: 'false',
                  lncurl_auto_recreate: 'false'
                })
                setLncurlAutoCreate(false)
                setLncurlAutoRecreate(false)
              }
            }}
          />
        </SettingRow>

        {lncurlEnabled && (
          <DependentSettings>
            <Field
              label="Server URL"
              htmlFor="wallet-lncurl-server"
              hint={
                <>
                  LNCurl provider that mints the wallets. Defaults to{' '}
                  <code className="font-mono text-foreground">
                    {DEFAULT_LNCURL_SERVER}
                  </code>
                  .
                </>
              }
            >
              <SettingTextInput
                id="wallet-lncurl-server"
                type="url"
                placeholder={DEFAULT_LNCURL_SERVER}
                value={lncurlServerUrl}
                onValueChange={setLncurlServerUrl}
                save={url =>
                  saveSetting({
                    lncurl_server_url: url.trim() || DEFAULT_LNCURL_SERVER
                  })
                }
              />
            </Field>

            <Notice variant="warning">
              LNCurl wallets cost{' '}
              <strong className="font-semibold text-foreground">
                1 sat every 4 hours
              </strong>{' '}
              to stay alive, and the{' '}
              <strong className="font-semibold text-foreground">
                first hour costs nothing
              </strong>
              . If the balance runs out and hits{' '}
              <strong className="font-semibold text-foreground">
                0 sats the wallet is permanently destroyed
              </strong>
              . They&apos;re for quick, low-value use, not for storing funds.
            </Notice>

            <SettingRow
              title="Autocreate wallet on new account"
              description="Give every new account a default LNCurl wallet at signup."
            >
              <SettingSwitch
                checked={lncurlAutoCreate}
                onCheckedChange={setLncurlAutoCreate}
                save={next =>
                  saveSetting({ lncurl_auto_create: next ? 'true' : 'false' })
                }
              />
            </SettingRow>

            <SettingRow
              title="Recreate when a wallet dies"
              description="If an LNCurl wallet is destroyed, mint a replacement on the next incoming payment so the Lightning Address keeps receiving."
            >
              <SettingSwitch
                checked={lncurlAutoRecreate}
                onCheckedChange={setLncurlAutoRecreate}
                save={next =>
                  saveSetting({
                    lncurl_auto_recreate: next ? 'true' : 'false'
                  })
                }
              />
            </SettingRow>
          </DependentSettings>
        )}
      </SettingsSection>
    </SettingsPage>
  )
}

/** Settings a switch reveals: set apart on an inner panel under their switch. */
function DependentSettings({ children }: { children: React.ReactNode }) {
  return (
    <div className="lw-inset flex animate-fade flex-col gap-5 rounded-2xl p-4 sm:p-5">
      {children}
    </div>
  )
}
