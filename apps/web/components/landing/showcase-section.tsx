'use client'

import { ConnectionMapMock } from '@/components/landing/mockups/connection-map-mock'
import { WalletHomeMock } from '@/components/landing/mockups/wallet-home-mock'
import { Reveal, Section } from '@/components/landing/section'

export function ShowcaseSection() {
  return (
    <Section
      eyebrow="One platform"
      title="Addresses, wallets and cards. Wired together."
      lead="Route each Lightning address to a remote wallet and pair NFC cards from one canvas. Members pay and get paid from the wallet on their phone."
    >
      <div className="flex flex-col items-center gap-8 lg:flex-row lg:items-end lg:justify-center lg:gap-0">
        {/* Desktop: the connection map in a browser frame */}
        <Reveal className="lw-card w-full max-w-[856px] overflow-hidden rounded-3xl lg:min-w-0 lg:flex-1">
          <div className="flex items-center gap-3 border-b px-4 py-3 lw-hairline">
            <div aria-hidden className="flex gap-1.5">
              <span className="size-2.5 rounded-full bg-white/12" />
              <span className="size-2.5 rounded-full bg-white/12" />
              <span className="size-2.5 rounded-full bg-white/12" />
            </div>
            <span className="mx-auto truncate rounded-pill bg-white/5 px-3.5 py-1.5 font-mono text-xs leading-none text-subtle">
              app.lawallet.io/admin/connections
            </span>
          </div>
          <div className="aspect-16/10">
            <ConnectionMapMock />
          </div>
        </Reveal>

        {/* Phone: the wallet home, overlapping the frame on wide screens */}
        <Reveal
          index={1}
          className="relative z-10 w-[272px] shrink-0 rounded-4xl bg-black p-1.5 inset-ring inset-ring-white/14 lg:-mb-10 lg:-ml-10"
        >
          <div className="aspect-9/18 overflow-hidden rounded-2xl">
            <WalletHomeMock />
          </div>
        </Reveal>
      </div>
    </Section>
  )
}
