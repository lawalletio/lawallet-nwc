'use client'

import {
  AtSign,
  Wallet,
  CreditCard,
  Bell,
  Webhook,
  Ticket,
  type LucideIcon
} from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Reveal, Section } from '@/components/landing/section'

interface Feature {
  icon: LucideIcon
  title: string
  description: string
  tags?: string[]
  /** Set when the feature names one network: the tile takes its colour. */
  tone?: 'ln' | 'btc' | 'usdt' | 'bank'
}

const FEATURES: Feature[] = [
  {
    icon: AtSign,
    title: 'Lightning address',
    description:
      'One name, many uses. Point each address at a wallet, a card or another address.',
    tags: ['Redirect', 'Spend', 'Card', 'Lend', 'Tip', 'Share'],
    tone: 'ln'
  },
  {
    icon: Wallet,
    title: 'Built-in wallet',
    description:
      'Connect your own wallet with Nostr Wallet Connect, or start with a disposable one from LNCurl.'
  },
  {
    icon: CreditCard,
    title: 'NFC cards',
    description:
      'Tap. Paid. Design your own tap-to-pay cards and hand them out.'
  },
  {
    icon: Bell,
    title: 'Notifications',
    description: 'Hear about every payment, on the conditions you choose.'
  },
  {
    icon: Webhook,
    title: 'Webhooks',
    description:
      'Send each payment to your own code and program what happens next.'
  },
  {
    icon: Ticket,
    title: 'Memberships',
    description: 'Gated access and perks for your community.'
  }
]

export function FeaturesSection() {
  return (
    <Section
      eyebrow="What you get"
      title="One identity. Everything around it."
      lead="Your Nostr identity sits at the centre. Every address, wallet and card hangs off it."
    >
      <ul className="grid gap-4 sm:grid-cols-2 md:gap-6 lg:grid-cols-3">
        {FEATURES.map((f, i) => (
          <li key={f.title} data-tone={f.tone} className="flex">
            {/* Stagger along the row: three columns at most. */}
            <Reveal
              index={i % 3}
              className="lw-card flex w-full flex-col rounded-3xl p-7"
            >
              <span className="flex size-11 items-center justify-center rounded-lg bg-primary/14 text-tone-light">
                <f.icon className="size-5" />
              </span>
              <h3 className="mt-6 text-xl font-semibold leading-tight tracking-tight">
                {f.title}
              </h3>
              <p className="mt-2 leading-normal text-muted-foreground">
                {f.description}
              </p>
              {f.tags && f.tags.length > 0 && (
                <div className="mt-5 flex flex-wrap gap-2">
                  {f.tags.map(t => (
                    <Badge key={t} variant="secondary">
                      {t}
                    </Badge>
                  ))}
                </div>
              )}
            </Reveal>
          </li>
        ))}
      </ul>
    </Section>
  )
}
