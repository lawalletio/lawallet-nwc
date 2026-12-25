'use client'

import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { Camera } from 'lucide-react'
import { toast } from 'sonner'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import { SettingsHeader } from '@/components/wallet/settings/settings-ui'
import { useAuth } from '@/components/admin/auth-context'
import { useBlossomUpload } from '@/lib/client/hooks/use-blossom-upload'
import { useNostrProfile } from '@/lib/client/nostr-profile'
import { publishProfile } from '@/lib/client/nostr-publish'
import {
  ProfileSignerMismatchError,
  ProfileUnreadableError,
  type NostrProfile
} from '@/lib/nostr/profile'
import { npubInitials } from '@/lib/client/format'
import { useT } from '@/lib/client/i18n'

/**
 * Wallet profile editor (kind-0). Where email-login signups land first, so
 * it greets profile-less users with a short setup prompt.
 */
export function ProfileScreen() {
  const router = useRouter()
  const t = useT()
  const p = t.settings.profileScreen
  const { pubkey, signer, requestSigner } = useAuth()
  const { profile, loading, retryLookup, updateProfile } =
    useNostrProfile(pubkey)
  const { upload, progress, uploading } = useBlossomUpload()

  const [name, setName] = useState('')
  const [about, setAbout] = useState('')
  const [picture, setPicture] = useState('')
  const [saving, setSaving] = useState(false)
  const fileRef = useRef<HTMLInputElement | null>(null)

  // Hydrate once when the profile first arrives, which can be after the form
  // shows; neither it nor a later refetch may clobber what the user is typing.
  // Saving compares with this copy, so an untouched field is not an edit.
  const filledWith = useRef<NostrProfile | null>(null)
  useEffect(() => {
    if (filledWith.current || !profile) return
    filledWith.current = profile
    setName(typed => typed || profile.displayName || profile.name || '')
    setAbout(typed => typed || profile.about || '')
    setPicture(picked => picked || profile.picture || '')
  }, [profile])

  const isSetup = !loading && !(profile?.displayName || profile?.name)

  async function handleFile(file: File | undefined) {
    if (!file) return
    if (!file.type.startsWith('image/')) {
      toast.error(p.notImage)
      return
    }
    const preview = URL.createObjectURL(file)
    const previous = picture
    setPicture(preview)
    try {
      const { url } = await upload(file)
      setPicture(url)
    } catch (err) {
      setPicture(previous)
      toast.error(err instanceof Error ? err.message : p.uploadFailed)
    } finally {
      URL.revokeObjectURL(preview)
    }
  }

  async function handleSave() {
    setSaving(true)
    // Read together with the fields: a profile that arrives while the signer
    // is being unlocked fills a form that this save no longer sees.
    const filled = filledWith.current
    try {
      const activeSigner = signer ?? (await requestSigner())
      const trimmed = name.trim()
      const renamed =
        trimmed !== (filled?.displayName || filled?.name || '').trim()
      const next = await publishProfile(
        activeSigner,
        { pubkey, filledWith: filled, latest: profile, retryLookup },
        {
          // One field stands for both names, so both follow it when edited.
          ...(renamed && { displayName: trimmed, name: trimmed }),
          about: about.trim(),
          picture: picture.trim() || undefined
        }
      )
      updateProfile(next)
      toast.success(p.saved)
      router.replace(isSetup ? '/wallet' : '/wallet/settings')
    } catch (err) {
      toast.error(
        err instanceof ProfileUnreadableError
          ? p.unreadable
          : err instanceof ProfileSignerMismatchError
            ? p.otherKey
            : err instanceof Error
              ? err.message
              : p.saveFailed
      )
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="flex flex-1 flex-col pb-10">
      <SettingsHeader title={t.settings.profile} onBack={() => router.back()} />

      <main className="flex flex-1 flex-col gap-7 px-4 pt-4">
        {loading ? (
          <div className="flex flex-1 items-center justify-center">
            <Spinner size={24} />
          </div>
        ) : (
          <>
            {isSetup && (
              <div className="animate-fade flex flex-col gap-2 px-1">
                <h2 className="text-2xl font-extrabold leading-tight tracking-tight text-foreground">
                  {p.welcomeTitle}
                </h2>
                <p className="text-base text-muted-foreground">
                  {p.welcomeBody}
                </p>
              </div>
            )}

            <div className="animate-pop flex flex-col items-center gap-1">
              <button
                type="button"
                onClick={() => fileRef.current?.click()}
                disabled={uploading}
                aria-label={p.changePhoto}
                className="group relative size-28 rounded-full"
              >
                <Avatar className="size-full ring-1 ring-white/14">
                  {picture && (
                    <AvatarImage
                      src={picture}
                      alt=""
                      className="object-cover"
                    />
                  )}
                  <AvatarFallback className="text-3xl font-bold">
                    {name.trim().slice(0, 2).toUpperCase() ||
                      npubInitials(pubkey)}
                  </AvatarFallback>
                </Avatar>
                <span className="absolute inset-0 flex items-center justify-center rounded-full bg-black/55 text-white opacity-0 transition-opacity duration-200 group-hover:opacity-100">
                  <Camera className="size-6" />
                </span>
                {uploading ? (
                  <span className="absolute inset-0 flex items-center justify-center rounded-full bg-black/60 text-sm font-semibold tabular-nums text-white">
                    {progress}%
                  </span>
                ) : (
                  <span className="absolute bottom-0 right-0 flex size-9 items-center justify-center rounded-full bg-card text-foreground ring-1 ring-white/14">
                    <Camera className="size-4" />
                  </span>
                )}
              </button>
              <Button
                type="button"
                variant="ghost"
                className="text-tone-light"
                onClick={() => fileRef.current?.click()}
                disabled={uploading}
              >
                {uploading ? p.uploading(progress) : p.changePhoto}
              </Button>
              <input
                ref={fileRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={e => {
                  void handleFile(e.target.files?.[0])
                  e.target.value = ''
                }}
              />
            </div>

            <div className="lw-card animate-fade flex flex-col gap-5 rounded-3xl p-5">
              <div className="flex flex-col gap-2">
                <Label
                  htmlFor="profile-name"
                  className="text-[13px] text-muted-foreground"
                >
                  {p.name}
                </Label>
                <Input
                  id="profile-name"
                  value={name}
                  onChange={e => setName(e.target.value)}
                  placeholder={p.namePlaceholder}
                  maxLength={64}
                  autoComplete="nickname"
                />
              </div>
              <div className="flex flex-col gap-2">
                <Label
                  htmlFor="profile-about"
                  className="text-[13px] text-muted-foreground"
                >
                  {p.about}
                </Label>
                <Textarea
                  id="profile-about"
                  value={about}
                  onChange={e => setAbout(e.target.value)}
                  placeholder={p.aboutPlaceholder}
                  rows={3}
                  maxLength={500}
                />
              </div>
            </div>

            <div className="mt-auto flex flex-col gap-2">
              <Button
                size="lg"
                className="w-full"
                onClick={handleSave}
                disabled={saving || uploading || !name.trim()}
              >
                {saving ? (
                  <>
                    <Spinner size={16} />
                    {p.saving}
                  </>
                ) : (
                  p.save
                )}
              </Button>
              {isSetup && (
                <Button
                  variant="ghost"
                  className="w-full"
                  onClick={() => router.replace('/wallet')}
                >
                  {p.skip}
                </Button>
              )}
            </div>
          </>
        )}
      </main>
    </div>
  )
}
