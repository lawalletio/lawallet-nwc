'use client'

import { useState, useMemo } from 'react'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import { generateSecretKey } from 'nostr-tools/pure'
import { nip19 } from 'nostr-tools'
import { bytesToHex } from 'nostr-tools/utils'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { useAuth } from '@/components/admin/auth-context'
import { createNsecSigner } from '@/lib/client/nostr-signer'
import { SecretKeyReveal } from '@/components/shared/secret-key-reveal'
import { postAuthPath } from '@/lib/client/pending-activation'
import { useT } from '@/lib/client/i18n'
import {
  AuthIntro,
  AuthScreen,
  ErrorLine,
  riseDelay
} from '@/components/wallet/onboarding/auth-screen'

/**
 * Two-step create-account flow:
 *   1. Generate a fresh nsec client-side, require the user to reveal + copy
 *      it, check "I've saved it", then sign in.
 *   2. On submit, wrap the nsec in an NsecSigner and run the full NIP-98 →
 *      JWT login, then push to `/wallet/create-account/community`.
 *
 * The key never leaves the browser — we never send it to the server.
 */
export function CreateAccountFlow() {
  const router = useRouter()
  const { login } = useAuth()
  const t = useT()
  const tc = t.onboarding.createAccount

  const { nsec, hex } = useMemo(() => {
    const secretKey = generateSecretKey()
    return {
      nsec: nip19.nsecEncode(secretKey),
      hex: bytesToHex(secretKey)
    }
  }, [])

  const [confirmed, setConfirmed] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function handleContinue() {
    setError(null)
    setLoading(true)
    try {
      const signer = createNsecSigner(hex)
      // Persist the nsec so reloads silently rebuild the signer.
      await login(signer, 'nsec', { secret: nsec })
      router.replace(postAuthPath('/wallet/welcome'))
    } catch (err) {
      const message = err instanceof Error ? err.message : tc.failed
      setError(message)
      toast.error(message)
    } finally {
      setLoading(false)
    }
  }

  return (
    <AuthScreen
      actions={
        <Button
          type="button"
          size="lg"
          onClick={handleContinue}
          disabled={!confirmed || loading}
          className="w-full"
        >
          {loading ? (
            <>
              <Spinner size={16} />
              {tc.creating}
            </>
          ) : (
            t.common.continue
          )}
        </Button>
      }
    >
      <div className="flex flex-col gap-8 pt-6">
        <AuthIntro title={tc.title} lead={tc.subtitle} />

        <div className="animate-rise" style={riseDelay(2)}>
          <SecretKeyReveal
            nsec={nsec}
            disabled={loading}
            confirmed={confirmed}
            onConfirmedChange={setConfirmed}
            confirmLabel={tc.confirmLabel}
          />
        </div>

        {error && <ErrorLine>{error}</ErrorLine>}
      </div>
    </AuthScreen>
  )
}
