'use client'

import { useState, useEffect, useRef } from 'react'
import { Zap, ArrowRight } from 'lucide-react'
import { Button } from '@/components/ui/button'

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
    <section className="relative flex min-h-[90vh] items-center justify-center px-4 pt-16 overflow-hidden">
      {/* Double gradient background */}
      <div
        className="pointer-events-none absolute inset-0"
        style={{
          background: `
            radial-gradient(ellipse 80% 60% at 50% 0%, var(--theme-200) 0%, transparent 60%),
            radial-gradient(ellipse 60% 50% at 80% 100%, var(--theme-400) 0%, transparent 50%)
          `,
          opacity: 0.08
        }}
      />

      {/* Grid pattern overlay */}
      <div
        className="pointer-events-none absolute inset-0 opacity-[0.04]"
        style={{
          backgroundImage: `linear-gradient(currentColor 1px, transparent 1px), linear-gradient(90deg, currentColor 1px, transparent 1px)`,
          backgroundSize: '60px 60px',
          color: 'var(--theme-400)'
        }}
      />

      {/* Background @ symbol */}
      <div className="pointer-events-none absolute inset-0 flex items-center justify-center overflow-hidden select-none">
        <span
          className="text-[30rem] md:text-[50rem] font-black leading-none opacity-[0.02]"
          style={{
            background: `linear-gradient(180deg, var(--theme-400) 0%, transparent 80%)`,
            WebkitBackgroundClip: 'text',
            WebkitTextFillColor: 'transparent'
          }}
        >
          @
        </span>
      </div>

      {/* Content */}
      <div className="relative z-10 flex flex-col items-center gap-8 max-w-3xl mx-auto text-center">
        {/* Headline */}
        <h1 className="text-6xl md:text-8xl lg:text-[96px] font-black tracking-tight leading-none">
          <span
            style={{
              background: 'linear-gradient(180deg, #ffffff 0%, #a3a3a3 100%)',
              WebkitBackgroundClip: 'text',
              WebkitTextFillColor: 'transparent'
            }}
          >
            Get your
          </span>
          <br />
          <span
            style={{
              background: `linear-gradient(135deg, var(--theme-400), var(--theme-200), var(--theme-400))`,
              WebkitBackgroundClip: 'text',
              WebkitTextFillColor: 'transparent'
            }}
          >
            Lightning Address
          </span>
        </h1>

        {/* Address display */}
        <div className="relative rounded-2xl border border-white/8 bg-[rgba(10,10,15,0.6)] px-8 py-4 backdrop-blur-xs">
          <div
            className="pointer-events-none absolute inset-0 rounded-2xl"
            style={{
              background: `linear-gradient(135deg, rgba(var(--theme-400), 0.05), transparent 60%)`
            }}
          />
          <span className="relative z-10 font-mono text-xl md:text-2xl tracking-wide text-muted-foreground">
            <span style={{ color: 'var(--theme-400)' }}>&#9889;</span>{' '}
            <ScrambleText words={usernames} />@{displayDomain}{' '}
            <span style={{ color: 'var(--theme-400)' }}>&#9889;</span>
          </span>
        </div>

        {/* CTA */}
        <Button
          variant="theme"
          className="px-8 h-12 text-base"
          onClick={setupNeeded ? onSetup : onClaim}
          disabled={loading}
        >
          {setupNeeded ? 'Setup now' : 'Get Started'}
          <ArrowRight className="size-4 ml-1" />
        </Button>
      </div>

      {/* Tech marquee */}
      <div className="absolute bottom-0 left-0 right-0 w-full overflow-hidden border-y border-white/6 py-3">
        <div className="flex marquee-scroll whitespace-nowrap gap-8 text-xs font-mono text-muted-foreground/50">
          {[...techItems, ...techItems].map((item, i) => (
            <span key={i} className="flex items-center gap-2">
              <Zap className="size-3" style={{ color: 'var(--theme-400)' }} />
              {item}
            </span>
          ))}
        </div>
      </div>

      <style jsx>{`
        @keyframes marquee {
          0% {
            transform: translateX(0);
          }
          100% {
            transform: translateX(-50%);
          }
        }
        .marquee-scroll {
          animation: marquee 30s linear infinite;
        }
      `}</style>
    </section>
  )
}
