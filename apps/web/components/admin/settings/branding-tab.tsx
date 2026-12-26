'use client'

import React, { useCallback, useEffect, useRef, useState } from 'react'
import Image from 'next/image'
import { ArrowDownLeft, ArrowUpRight, Check, Upload, Zap } from 'lucide-react'
import { toast } from 'sonner'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { Spinner } from '@/components/ui/spinner'
import {
  useTheme,
  type ThemePreset,
  type RoundingOption
} from '@/lib/client/theme-context'
import { onTone } from '@/lib/client/theme-presets'
import { cn } from '@/lib/utils'
import { useSettings } from '@/lib/client/hooks/use-settings'
import {
  useSettingSaver,
  SettingTextInput,
  SettingInputGroup
} from '@/components/admin/settings/auto-save-controls'
import {
  Field,
  SettingsPage,
  SettingsSection
} from '@/components/admin/settings/settings-layout'
import { useBlossomUpload } from '@/lib/client/hooks/use-blossom-upload'
import {
  DEFAULT_ISOTYPO_SRC,
  DEFAULT_LOGOTYPE_SRC
} from '@/lib/client/hooks/use-brand'

const MAX_FILE_SIZE = 2 * 1024 * 1024 // 2MB
const ACCEPTED_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/svg+xml'
]
const ACCEPT_ATTR = '.jpg,.jpeg,.png,.webp,.svg'
const ACCEPTED_HINT = 'JPG, PNG, WebP or SVG'

function validateImageFile(file: File) {
  if (!ACCEPTED_TYPES.includes(file.type)) {
    toast.error('Only JPG, PNG, WebP or SVG files are accepted.')
    return false
  }
  if (file.size > MAX_FILE_SIZE) {
    toast.error('File must be smaller than 2MB.')
    return false
  }
  return true
}

export function BrandingTab() {
  const {
    activePreset,
    setTheme,
    presets,
    rounding,
    setRounding,
    roundingOptions
  } = useTheme()
  const { data: settings } = useSettings()
  const saveSetting = useSettingSaver()
  const [logotypePreview, setLogotypePreview] = useState<string | null>(null)
  const [isotypoPreview, setIsotypoPreview] = useState<string | null>(null)
  const [communityName, setCommunityName] = useState('')
  const [whatsapp, setWhatsapp] = useState('')
  const [telegram, setTelegram] = useState('')
  const [discord, setDiscord] = useState('')
  const [twitter, setTwitter] = useState('')
  const [website, setWebsite] = useState('')
  const [nostr, setNostr] = useState('')
  const [email, setEmail] = useState('')
  const [roundingSaving, setRoundingSaving] = useState(false)
  const [themeSaving, setThemeSaving] = useState(false)
  const logotypeInputRef = useRef<HTMLInputElement>(null)
  const isotypoInputRef = useRef<HTMLInputElement>(null)
  const logo = useBlossomUpload()
  const iso = useBlossomUpload()

  // Restore local form state from the currently stored settings. With per-field
  // auto-save there's no Cancel/reset path, so we hydrate exactly once —
  // re-running on every refetch would clobber a field being actively edited.
  const loadFromSettings = useCallback(() => {
    if (!settings) return
    setCommunityName(settings.community_name ?? '')
    setLogotypePreview(settings.logotype_url?.trim() || null)
    setIsotypoPreview(settings.isotypo_url?.trim() || null)
    setWhatsapp(settings.social_whatsapp ?? '')
    setTelegram(settings.social_telegram ?? '')
    setDiscord(settings.social_discord ?? '')
    setTwitter(settings.social_twitter ?? '')
    setWebsite(settings.social_website ?? '')
    setNostr(settings.social_nostr ?? '')
    setEmail(settings.social_email ?? '')
  }, [settings])

  const hydratedRef = useRef(false)
  useEffect(() => {
    if (hydratedRef.current || !settings) return
    hydratedRef.current = true
    loadFromSettings()
  }, [settings, loadFromSettings])

  // Revoke blob: object URLs on unmount to avoid memory leaks.
  useEffect(() => {
    return () => {
      if (logotypePreview?.startsWith('blob:'))
        URL.revokeObjectURL(logotypePreview)
      if (isotypoPreview?.startsWith('blob:'))
        URL.revokeObjectURL(isotypoPreview)
    }
    // Cleanup only on unmount — we intentionally don't re-run when previews change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const logotypeSrc = logotypePreview ?? DEFAULT_LOGOTYPE_SRC
  const isotypoSrc = isotypoPreview ?? DEFAULT_ISOTYPO_SRC

  // Theme + rounding persist on selection. Optimistically apply for instant
  // preview, then revert if the save fails.
  async function handleRoundingChange(opt: RoundingOption) {
    const prev = rounding
    setRounding(opt)
    setRoundingSaving(true)
    try {
      await saveSetting({ brand_rounding: opt })
    } catch (err) {
      setRounding(prev)
      toast.error(
        err instanceof Error ? err.message : 'Failed to save rounding'
      )
    } finally {
      setRoundingSaving(false)
    }
  }

  async function handleThemeChange(preset: ThemePreset) {
    const prev = activePreset
    setTheme(preset)
    setThemeSaving(true)
    try {
      await saveSetting({ brand_theme: preset.hex })
    } catch (err) {
      setTheme(prev)
      toast.error(err instanceof Error ? err.message : 'Failed to save theme')
    } finally {
      setThemeSaving(false)
    }
  }

  async function handleLogotypeChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    // Reset the input so selecting the same file again re-fires onChange.
    e.target.value = ''
    if (!file || !validateImageFile(file)) return
    if (logo.uploading) return

    const previous = logotypePreview
    const localUrl = URL.createObjectURL(file)
    setLogotypePreview(localUrl)

    try {
      const { url } = await logo.upload(file)
      setLogotypePreview(url)
      if (localUrl.startsWith('blob:')) URL.revokeObjectURL(localUrl)
      await saveSetting({ logotype_url: url })
      toast.success('Logotype updated')
    } catch (err) {
      // Restore the previous preview on failure; keep the blob around briefly
      // so the user sees what they picked.
      setLogotypePreview(previous)
      if (localUrl.startsWith('blob:')) URL.revokeObjectURL(localUrl)
      const message = err instanceof Error ? err.message : 'Upload failed'
      if (message !== 'Upload aborted') toast.error(message)
    }
  }

  async function handleIsotypoChange(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file || !validateImageFile(file)) return
    if (iso.uploading) return

    const previous = isotypoPreview
    const localUrl = URL.createObjectURL(file)
    setIsotypoPreview(localUrl)

    try {
      const { url } = await iso.upload(file)
      setIsotypoPreview(url)
      if (localUrl.startsWith('blob:')) URL.revokeObjectURL(localUrl)
      await saveSetting({ isotypo_url: url })
      toast.success('Isotypo updated')
    } catch (err) {
      setIsotypoPreview(previous)
      if (localUrl.startsWith('blob:')) URL.revokeObjectURL(localUrl)
      const message = err instanceof Error ? err.message : 'Upload failed'
      if (message !== 'Upload aborted') toast.error(message)
    }
  }

  async function handleLogotypeRemove() {
    if (logo.uploading) return
    const previous = logotypePreview
    setLogotypePreview(null)
    if (previous?.startsWith('blob:')) URL.revokeObjectURL(previous)
    try {
      await saveSetting({ logotype_url: '' })
      toast.success('Logotype removed')
    } catch (err) {
      setLogotypePreview(previous ?? null)
      const message = err instanceof Error ? err.message : 'Remove failed'
      toast.error(message)
    }
  }

  async function handleIsotypoRemove() {
    if (iso.uploading) return
    const previous = isotypoPreview
    setIsotypoPreview(null)
    if (previous?.startsWith('blob:')) URL.revokeObjectURL(previous)
    try {
      await saveSetting({ isotypo_url: '' })
      toast.success('Isotypo removed')
    } catch (err) {
      setIsotypoPreview(previous ?? null)
      const message = err instanceof Error ? err.message : 'Remove failed'
      toast.error(message)
    }
  }

  return (
    <SettingsPage>
      <SettingsSection
        title="Identity"
        description="Your community's name and marks, shown across the wallet, the dashboard and emails."
      >
        <AssetUploader
          label="Logotype"
          hint={`${ACCEPTED_HINT}. 400 × 100 px, 2 MB at most.`}
          tileClassName="h-16 w-44 px-4 py-3"
          uploading={logo.uploading}
          progress={logo.progress}
          canRemove={Boolean(logotypePreview)}
          inputRef={logotypeInputRef}
          onFileChange={handleLogotypeChange}
          onRemove={handleLogotypeRemove}
        >
          <img
            src={logotypeSrc}
            alt={logotypePreview ? 'Logotype' : 'Default LaWallet logotype'}
            className="h-full w-full object-contain"
            onError={() => {
              if (logotypePreview) setLogotypePreview(null)
            }}
          />
        </AssetUploader>

        <AssetUploader
          label="Isotypo"
          hint={`${ACCEPTED_HINT}. 200 × 200 px, 2 MB at most.`}
          tileClassName="size-16"
          uploading={iso.uploading}
          progress={iso.progress}
          canRemove={Boolean(isotypoPreview)}
          inputRef={isotypoInputRef}
          onFileChange={handleIsotypoChange}
          onRemove={handleIsotypoRemove}
        >
          <Image
            src={isotypoSrc}
            alt={isotypoPreview ? 'Isotypo' : 'Default LaWallet isotypo'}
            fill
            unoptimized
            className="object-contain p-2.5"
          />
        </AssetUploader>

        <Field
          label="Community name"
          htmlFor="brand-community-name"
          className="max-w-sm"
        >
          <SettingTextInput
            id="brand-community-name"
            placeholder="eg: My Community"
            value={communityName}
            onValueChange={setCommunityName}
            save={v => saveSetting({ community_name: v.trim() })}
          />
        </Field>
      </SettingsSection>

      <SettingsSection
        title="Look"
        description="One colour lights every page and fills the main action. Rounding shapes every control. Both apply as you pick them."
      >
        <div className="flex flex-col gap-3">
          <div className="flex min-h-5 items-center gap-2">
            <p id="brand-colour-label" className="text-sm font-medium">
              Brand colour
            </p>
            <span className="text-sm text-muted-foreground">
              {activePreset.name}
            </span>
            {themeSaving && (
              <Spinner size={16} className="text-muted-foreground" />
            )}
          </div>
          <div
            role="radiogroup"
            aria-labelledby="brand-colour-label"
            className="-m-1 flex flex-wrap gap-1"
          >
            {presets.map(preset => {
              const isActive = activePreset.hex === preset.hex
              return (
                <button
                  key={preset.hex}
                  type="button"
                  role="radio"
                  aria-checked={isActive}
                  aria-label={preset.name}
                  title={preset.name}
                  disabled={themeSaving}
                  onClick={() => handleThemeChange(preset)}
                  className={cn(
                    'group grid size-11 place-items-center rounded-full p-1 transition-opacity disabled:opacity-50',
                    isActive && 'inset-ring-2 inset-ring-white'
                  )}
                >
                  {/* The swatch IS the colour, so the hex is set inline. */}
                  <span
                    className="grid size-full place-items-center rounded-full bg-linear-to-b from-white/25 to-transparent to-55% inset-shadow-[0_1px_0_rgb(255_255_255/0.4)] transition-transform ease-pop group-hover:scale-108 group-active:scale-92 group-active:duration-80"
                    style={{
                      backgroundColor: preset.hex,
                      color: onTone(preset.hex)
                    }}
                  >
                    {isActive && (
                      <Check className="size-4 animate-pop" strokeWidth={3} />
                    )}
                  </span>
                </button>
              )
            })}
          </div>
        </div>

        <div className="flex flex-col gap-3">
          <div className="flex min-h-5 items-center gap-2">
            <p id="brand-rounding-label" className="text-sm font-medium">
              Rounding
            </p>
            {roundingSaving && (
              <Spinner size={16} className="text-muted-foreground" />
            )}
          </div>
          <div
            role="radiogroup"
            aria-labelledby="brand-rounding-label"
            className="inline-flex w-fit max-w-full gap-1 rounded-pill bg-white/6 p-1 inset-ring inset-ring-white/10"
          >
            {roundingOptions.map(opt => (
              <button
                key={opt}
                type="button"
                role="radio"
                aria-checked={rounding === opt}
                disabled={roundingSaving}
                onClick={() => handleRoundingChange(opt)}
                className={cn(
                  'h-9 rounded-pill px-4 text-[13.5px] font-semibold transition-[color,background-color,opacity,transform,translate,scale,rotate] active:scale-96 active:duration-80 disabled:opacity-50',
                  rounding === opt
                    ? 'lw-fill'
                    : 'text-muted-foreground hover:bg-white/8 hover:text-foreground'
                )}
              >
                {opt}
              </button>
            ))}
          </div>
        </div>

        <BrandPreview domain={settings?.domain?.trim() || 'lawallet.io'} />
      </SettingsSection>

      <SettingsSection
        title="Social media"
        description="Where members can find and reach your community. Leave a field empty to hide it."
      >
        <div className="grid gap-5 sm:grid-cols-2">
          <SocialField
            label="WhatsApp"
            prefix="wa.me/"
            placeholder="+1 555 000 0000"
            value={whatsapp}
            onValueChange={setWhatsapp}
            save={v => saveSetting({ social_whatsapp: v.trim() })}
          />
          <SocialField
            label="Telegram"
            prefix="t.me/"
            placeholder="you-handle"
            value={telegram}
            onValueChange={setTelegram}
            save={v => saveSetting({ social_telegram: v.trim() })}
          />
          <SocialField
            label="Discord"
            prefix="discord.gg/"
            placeholder="invite-code"
            value={discord}
            onValueChange={setDiscord}
            save={v => saveSetting({ social_discord: v.trim() })}
          />
          <SocialField
            label="X/Twitter"
            prefix="twitter.com/"
            placeholder="you-handle"
            value={twitter}
            onValueChange={setTwitter}
            save={v => saveSetting({ social_twitter: v.trim() })}
          />
          <SocialField
            label="Website"
            prefix="https://"
            placeholder="domain.com"
            value={website}
            onValueChange={setWebsite}
            save={v => saveSetting({ social_website: v.trim() })}
          />

          <Field label="Nostr" htmlFor="social-nostr">
            <SettingTextInput
              id="social-nostr"
              placeholder="npub..."
              value={nostr}
              onValueChange={setNostr}
              save={v => saveSetting({ social_nostr: v.trim() })}
            />
          </Field>

          <Field label="Email" htmlFor="social-email">
            <SettingTextInput
              id="social-email"
              type="email"
              placeholder="you@email.com"
              value={email}
              onValueChange={setEmail}
              save={v => saveSetting({ social_email: v.trim() })}
            />
          </Field>
        </div>
      </SettingsSection>
    </SettingsPage>
  )
}

/** A logo slot: the current mark on a Night tile, with change and remove. */
function AssetUploader({
  label,
  hint,
  tileClassName,
  uploading,
  progress,
  canRemove,
  inputRef,
  onFileChange,
  onRemove,
  children
}: {
  label: string
  hint: string
  tileClassName: string
  uploading: boolean
  progress: number
  canRemove: boolean
  inputRef: React.RefObject<HTMLInputElement | null>
  onFileChange: (e: React.ChangeEvent<HTMLInputElement>) => void
  onRemove: () => void
  /** The image itself. */
  children: React.ReactNode
}) {
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm font-medium">{label}</p>
      <div className="flex flex-wrap items-center gap-4">
        <div
          className={cn(
            'relative flex shrink-0 items-center justify-center overflow-hidden rounded-lg bg-lw-night inset-ring inset-ring-white/10',
            tileClassName
          )}
        >
          {children}
          {uploading && (
            <>
              <div className="absolute inset-0 flex animate-fade items-center justify-center bg-black/60">
                <Spinner size={16} />
              </div>
              <Progress
                value={progress}
                className="absolute bottom-0 left-0 right-0 h-1 rounded-none"
              />
            </>
          )}
        </div>
        <div className="flex min-w-0 flex-col items-start gap-2">
          <input
            ref={inputRef}
            type="file"
            accept={ACCEPT_ATTR}
            className="hidden"
            onChange={onFileChange}
          />
          <div className="flex items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={uploading}
              onClick={() => inputRef.current?.click()}
            >
              {uploading ? (
                `Uploading… ${progress}%`
              ) : (
                <>
                  <Upload />
                  Change
                </>
              )}
            </Button>
            {canRemove && !uploading && (
              <Button
                variant="ghost"
                size="sm"
                className="text-muted-foreground"
                onClick={onRemove}
              >
                Remove
              </Button>
            )}
          </div>
          <p className="text-[13px] text-muted-foreground">{hint}</p>
        </div>
      </div>
    </div>
  )
}

/**
 * The selection, live: the ThemeProvider has already applied the colour and
 * rounding to the page, so the real primitives show it. Inert — it is a
 * picture of a screen, not controls.
 */
function BrandPreview({ domain }: { domain: string }) {
  return (
    <figure className="flex flex-col gap-3">
      <figcaption className="text-sm font-medium">Preview</figcaption>
      <div
        inert
        className="relative flex flex-col items-center gap-5 overflow-hidden rounded-2xl bg-lw-night bg-[radial-gradient(120%_90%_at_50%_0%,rgb(var(--lw-tone-rgb)/0.3),transparent_70%)] px-5 py-7 inset-ring inset-ring-white/8"
      >
        <span className="lw-tint inline-flex flex-col items-center gap-1.5 rounded-lg px-3.5 pb-2.5 pt-2">
          <span className="lw-label text-[9px]">Lightning address</span>
          <span className="text-sm font-medium">ana@{domain}</span>
        </span>
        <div className="text-center">
          <p className="lw-balance text-4xl">
            21,000 <span className="text-xl text-muted-foreground">sats</span>
          </p>
          <div className="mt-3 flex justify-center gap-2">
            <Badge variant="tone">
              <Zap className="size-3" />
              Lightning
            </Badge>
            <Badge variant="secondary">Member</Badge>
          </div>
        </div>
        <div className="flex flex-wrap justify-center gap-2.5">
          <Button variant="secondary">
            <ArrowDownLeft />
            Receive
          </Button>
          <Button>
            <ArrowUpRight />
            Send
          </Button>
        </div>
      </div>
    </figure>
  )
}

function SocialField({
  label,
  prefix,
  placeholder,
  value,
  onValueChange,
  save
}: {
  label: string
  prefix: string
  placeholder: string
  value: string
  onValueChange: (value: string) => void
  save: (value: string) => Promise<void>
}) {
  const id = `social-${label.toLowerCase().replace(/[^a-z]+/g, '-')}`
  return (
    <Field label={label} htmlFor={id}>
      <SettingInputGroup
        id={id}
        prefix={prefix}
        placeholder={placeholder}
        value={value}
        onValueChange={onValueChange}
        save={save}
      />
    </Field>
  )
}
