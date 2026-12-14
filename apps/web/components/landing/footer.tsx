'use client'

import Image from 'next/image'
import { CONTAINER } from '@/components/landing/section'
import { cn } from '@/lib/utils'

// Bare and lowercase, in mono: how the brand writes a link.
const LINKS = ['lawallet.io', 'docs.lawallet.io', 'github.com/lawalletio']

export function Footer() {
  return (
    <footer className="border-t lw-hairline">
      <div
        className={cn(
          CONTAINER,
          'flex flex-col gap-8 py-10 sm:flex-row sm:items-end sm:justify-between'
        )}
      >
        <div className="flex flex-col gap-4">
          <span className="text-xs text-subtle">Powered by</span>
          <Image
            src="/logos/lawallet.svg"
            alt="LaWallet"
            width={133}
            height={24}
            className="h-6 w-auto self-start"
          />
          <p className="font-mono text-xs text-subtle">
            © LaWallet. Open source, forever.
          </p>
        </div>

        <ul className="-mx-2 flex flex-col font-mono text-sm sm:mx-0 sm:flex-row sm:gap-2">
          {LINKS.map(link => (
            <li key={link}>
              <a
                href={`https://${link}`}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-11 items-center px-2 text-muted-foreground transition-colors hover:text-foreground"
              >
                {link}
              </a>
            </li>
          ))}
        </ul>
      </div>
    </footer>
  )
}
