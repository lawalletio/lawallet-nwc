'use client'

import { useState, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import {
  Check,
  X as XIcon,
  AtSign,
  Zap,
  ArrowLeft,
  CircleAlert
} from 'lucide-react'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { InputGroup, InputGroupText } from '@/components/ui/input-group'
import { Spinner } from '@/components/ui/spinner'
import {
  LoginStepContent,
  type LoginStep
} from '@/components/admin/login-modal'
import { useAuth } from '@/components/admin/auth-context'
import { useSettings } from '@/lib/client/hooks/use-settings'
import { Role } from '@/lib/auth/permissions'
import { cn } from '@/lib/utils'
import { useUsernameAvailability } from '@/lib/client/hooks/use-username-availability'
import { useTimeout } from '@/lib/client/hooks/use-timeout'

interface ClaimDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  domain: string
}

export function ClaimDialog({ open, onOpenChange, domain }: ClaimDialogProps) {
  const router = useRouter()
  const { status, role } = useAuth()
  const { data: settings } = useSettings()
  const closed =
    settings?.registration_user_enabled === 'false' && role !== Role.ADMIN

  const [step, setStep] = useState<'username' | 'connect'>('username')
  const [username, setUsername] = useState('')
  const [usernameError, setUsernameError] = useState<string | null>(null)
  const { available, checking } = useUsernameAvailability(
    /^[a-z0-9]+$/.test(username) ? username : ''
  )
  // Login wizard state for the connect step (same methods as the Login modal).
  const [loginStep, setLoginStep] = useState<LoginStep>('choose')
  const [bunkerBusy, setBunkerBusy] = useState(false)
  const [emailSent, setEmailSent] = useState(false)
  const resetLater = useTimeout()

  const displayDomain = domain || 'domain.com'
  const shownError =
    usernameError ??
    (available === false ? 'This username is already taken' : null)

  // Reset state when dialog closes
  function handleOpenChange(nextOpen: boolean) {
    onOpenChange(nextOpen)
    if (!nextOpen) {
      resetLater(() => {
        setStep('username')
        setLoginStep('choose')
        setEmailSent(false)
        setUsername('')
        setUsernameError(null)
      }, 200)
    }
  }

  function handleUsernameChange(value: string) {
    const sanitized = value
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '')
      .slice(0, 16)
    setUsername(sanitized)
    setUsernameError(null)
  }

  // Validate username and proceed
  function handleContinue() {
    if (!username || username.length < 1) {
      setUsernameError('Username is required')
      return
    }
    if (username.length > 16) {
      setUsernameError('Username must be 16 characters or less')
      return
    }
    if (!/^[a-z0-9]+$/.test(username)) {
      setUsernameError('Only lowercase letters and numbers allowed')
      return
    }
    if (available === false) {
      setUsernameError('This username is already taken')
      return
    }
    setUsernameError(null)
    // Already signed in — no reason to show the connect step again.
    if (status === 'authenticated') {
      handleLoginSuccess()
      return
    }
    setStep('connect')
  }

  // Claim on the admin dashboard, same as after the navbar Login.
  const claimPath = `/admin/addresses/register?username=${encodeURIComponent(username)}`

  function handleLoginSuccess() {
    router.push(claimPath)
  }

  // Every login method signs in through the auth context; claim once it flips.
  const claimingAfterLogin = open && step === 'connect'
  useEffect(() => {
    if (claimingAfterLogin && status === 'authenticated') {
      router.push(claimPath)
    }
  }, [claimingAfterLogin, status, router, claimPath])

  function handleBack() {
    if (loginStep === 'nostr-create') setLoginStep('nostr')
    else if (loginStep !== 'choose') setLoginStep('choose')
    else setStep('username')
    setEmailSent(false)
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="gap-0">
        {/* Keyed by step, so the next step fades in over the last. */}
        <div key={step} className="animate-fade">
          <span className="flex size-11 items-center justify-center rounded-lg bg-primary/14 text-tone-light">
            {step === 'username' ? (
              <AtSign className="size-5" />
            ) : (
              <Zap className="size-5 fill-current" />
            )}
          </span>

          {step === 'username' && closed && (
            <DialogHeader className="mt-5">
              <DialogTitle className="text-2xl font-extrabold leading-tight tracking-tight">
                New addresses are closed
              </DialogTitle>
              <DialogDescription>
                Only an admin can create Lightning addresses here. Ask one to
                create yours.
              </DialogDescription>
            </DialogHeader>
          )}

          {/* Step 1: Username */}
          {step === 'username' && !closed && (
            <>
              <DialogHeader className="mt-5">
                <DialogTitle className="text-2xl font-extrabold leading-tight tracking-tight">
                  Claim your Lightning address
                </DialogTitle>
                <DialogDescription>
                  Pick a name. It becomes your address for getting paid anywhere
                  over Lightning.
                </DialogDescription>
              </DialogHeader>

              <div className="mt-6 space-y-2">
                <InputGroup>
                  <Input
                    placeholder="ana"
                    aria-label="Username"
                    aria-invalid={shownError ? true : undefined}
                    value={username}
                    onChange={e => handleUsernameChange(e.target.value)}
                    className="text-lg"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    onKeyDown={e => e.key === 'Enter' && handleContinue()}
                  />
                  <InputGroupText
                    position="suffix"
                    className="max-w-[58%] gap-2 border-l-0 bg-transparent pl-0 text-base"
                  >
                    <span className="truncate">
                      <span className="font-semibold text-tone-light">@</span>
                      {displayDomain}
                    </span>
                    {username.length > 0 &&
                      (checking ? (
                        <Spinner size={16} className="shrink-0 text-subtle" />
                      ) : available === true ? (
                        <span className="flex size-5 shrink-0 animate-pop items-center justify-center rounded-full bg-success/14 text-success">
                          <Check className="size-3" strokeWidth={3} />
                          <span className="sr-only">Available</span>
                        </span>
                      ) : available === false ? (
                        <span className="flex size-5 shrink-0 animate-pop items-center justify-center rounded-full bg-danger/14 text-danger">
                          <XIcon className="size-3" strokeWidth={3} />
                          <span className="sr-only">Taken</span>
                        </span>
                      ) : null)}
                  </InputGroupText>
                </InputGroup>
                {shownError && (
                  <p
                    role="alert"
                    className="flex animate-field-in items-center gap-1.5 px-1 text-sm text-danger"
                  >
                    <CircleAlert className="size-4 shrink-0" />
                    {shownError}
                  </p>
                )}
              </div>

              <Button
                size="lg"
                className="mt-5 w-full"
                onClick={handleContinue}
                disabled={!username || checking || available === false}
              >
                Continue
              </Button>
            </>
          )}

          {/* Step 2: Connect with Nostr */}
          {step === 'connect' && (
            <>
              <DialogHeader className="mt-5">
                <DialogTitle className="break-all text-2xl font-extrabold leading-tight tracking-tight">
                  {username}
                  <span className="text-muted-foreground">
                    @{displayDomain}
                  </span>
                </DialogTitle>
                <DialogDescription className={cn(emailSent && 'sr-only')}>
                  Sign in to lock in this address.
                </DialogDescription>
              </DialogHeader>

              <div className="mt-6">
                <LoginStepContent
                  step={loginStep}
                  onStepChange={setLoginStep}
                  bunkerBusy={bunkerBusy}
                  onBunkerBusyChange={setBunkerBusy}
                  onEmailSentChange={setEmailSent}
                  emailContext="admin"
                  claimUsername={username}
                />
              </div>

              {!bunkerBusy && (
                <div className="mt-3 flex justify-center">
                  <Button
                    variant="ghost"
                    className="text-muted-foreground hover:text-foreground"
                    onClick={handleBack}
                  >
                    <ArrowLeft />
                    Back
                  </Button>
                </div>
              )}
            </>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
