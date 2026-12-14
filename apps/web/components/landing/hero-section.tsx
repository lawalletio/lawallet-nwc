'use client'

import { useState, useEffect, useRef } from 'react'
import { Button } from '@/components/ui/button'
import { CONTAINER } from '@/components/landing/section'
import { cn } from '@/lib/utils'

interface HeroSectionProps {
  onClaim: () => void
  onSetup: () => void
  setupNeeded: boolean
  domain: string
  loading: boolean
}

const usernames = [
  'user',
  'agent',
  'bot',
  'member',
  'volunteer',
  'friend',
  'father',
  'brother'
]
const SCRAMBLE_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789!@#$%&*'

const techItems = [
  'Lightning Network',
  'LNURL',
  'Nostr',
  'NWC',
  'BoltCard',
  'NTAG424',
  'NIP-05',
  'NIP-57',
  'NIP-98',
  'NIP-47',
  'WebLN',
  'LND',
  'PostgreSQL',
  'Next.js'
]

/**
 * Cycles through `words` every `interval` ms with a scramble transition.
 * Lives in its own component so the 35ms scramble ticks re-render only this
 * span, not the whole hero. Reduced-motion users get a plain word swap.
 */
function ScrambleText({
  words,
  interval = 3000
}: {
  words: string[]
  interval?: number
}) {
  const [display, setDisplay] = useState(words[0])
  const displayRef = useRef(words[0])

  useEffect(() => {
    const reduceMotion = window.matchMedia(
      '(prefers-reduced-motion: reduce)'
    ).matches
    const show = (text: string) => {
      displayRef.current = text
      setDisplay(text)
    }
    let index = 0
    let scramble: ReturnType<typeof setInterval> | undefined

    const timer = setInterval(() => {
      index = (index + 1) % words.length
      const target = words[index]
      clearInterval(scramble)
      if (reduceMotion) return show(target)

      const from = displayRef.current.length
      const totalSteps = Math.max(from, target.length) + 6
      let iteration = 0

      scramble = setInterval(() => {
        const result = target.split('').map((char, i) => {
          if (i < iteration - 3) return char
          return SCRAMBLE_CHARS[
            // nosemgrep: node_insecure_random_generator -- decorative text-scramble animation
            Math.floor(Math.random() * SCRAMBLE_CHARS.length)
          ]
        })
        // Trim or pad to animate the length transition.
        const currentLen = Math.round(
          from + (target.length - from) * (iteration / totalSteps)
        )
        setDisplay(result.slice(0, Math.max(currentLen, 1)).join(''))

        iteration++
        if (iteration > totalSteps) {
          clearInterval(scramble)
          show(target)
        }
      }, 35)
    }, interval)

    return () => {
      clearInterval(timer)
      clearInterval(scramble)
    }
  }, [words, interval])

  return <span className="text-foreground">{display}</span>
}

export function HeroSection({
  onClaim,
  onSetup,
  setupNeeded,
  domain,
  loading
}: HeroSectionProps) {
  const displayDomain = domain || 'domain.com'

  return (
    // Pulled up under the transparent navbar so the watermark runs behind it.
    <section className="relative -mt-16 flex min-h-[calc(100dvh-2rem)] flex-col overflow-hidden text-center">
      {/* The giant @ behind the headline, in the page's tone, fading out. */}
      <span
        aria-hidden
        className="pointer-events-none absolute right-[-7%] top-[-12vw] -rotate-10 select-none bg-clip-text text-[74vw] font-extrabold leading-none text-transparent opacity-[0.34]"
        style={{
          backgroundImage:
            'linear-gradient(140deg, var(--lw-tone-light) 12%, var(--lw-tone) 42%, rgb(var(--lw-tone-pool-rgb)) 78%)',
          maskImage: 'linear-gradient(200deg, black 30%, transparent 82%)',
          WebkitMaskImage: 'linear-gradient(200deg, black 30%, transparent 82%)'
        }}
      >
        @
      </span>

      <div
        className={cn(
          CONTAINER,
          'relative flex flex-1 flex-col items-center justify-center pb-16 pt-36 md:pb-24 md:pt-44'
        )}
      >
        {/* The address you get, as the wallet shows it. */}
        <p className="lw-tint flex max-w-full animate-rise flex-col items-center gap-2 rounded-pill px-6 py-2.5">
          <span className="lw-label text-[10px]">Lightning address</span>
          <span className="max-w-full truncate text-base font-medium leading-none text-muted-foreground">
            <ScrambleText words={usernames} />@{displayDomain}
          </span>
        </p>

        <h1 className="lw-display mt-8 animate-rise text-balance [animation-delay:80ms]">
          {setupNeeded ? (
            <>
              Your community.
              <br />
              Your server.
            </>
          ) : (
            <>
              Get your
              <br />
              Lightning address.
            </>
          )}
        </h1>

        <p className="mt-6 max-w-[672px] animate-rise text-balance text-lg leading-normal text-muted-foreground [animation-delay:160ms] md:text-xl">
          {setupNeeded
            ? 'This instance is not set up yet. Sign in to take the root role and finish setup.'
            : `Claim a name at ${displayDomain} and get paid from any Lightning wallet. Connect your own wallet, or start with the one built in.`}
        </p>

        <Button
          size="lg"
          className="mt-8 animate-rise [animation-delay:240ms]"
          onClick={setupNeeded ? onSetup : onClaim}
          disabled={loading}
        >
          {setupNeeded ? 'Set up' : 'Claim your address'}
        </Button>

        <p className="mt-8 animate-rise font-mono text-xs leading-none text-subtle [animation-delay:320ms]">
          open source · MIT · Nostr · NFC cards
        </p>
      </div>

      {/* What it is built on: a quiet strip, no movement. */}
      <div className="relative border-t lw-hairline">
        <ul
          aria-label="Built on"
          className={cn(
            CONTAINER,
            'flex flex-wrap justify-center gap-x-6 gap-y-2.5 py-5 font-mono text-xs leading-none text-subtle'
          )}
        >
          {techItems.map(item => (
            <li key={item}>{item}</li>
          ))}
        </ul>
      </div>
    </section>
  )
}
