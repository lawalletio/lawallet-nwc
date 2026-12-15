'use client'

import { ListChecks, ReceiptText } from 'lucide-react'
import { AdminTopbar } from '@/components/admin/admin-topbar'
import { useAuth } from '@/components/admin/auth-context'
import {
  LinkCard,
  LinkCardDescription,
  LinkCardTitle
} from '@/components/ui/link-card'
import { Role } from '@/lib/auth/permissions'

const TOOLS = [
  {
    href: '/admin/tools/polls',
    title: 'Polls',
    icon: ListChecks,
    description:
      'Ask users to rank or pick options from their wallet, then watch the results live.',
    adminOnly: true
  },
  {
    href: '/admin/tools/invoice-lookup',
    title: 'Lightning invoice lookup',
    icon: ReceiptText,
    description:
      'Decode a bolt11 invoice and find its local owner, wallet and preimage — or the payee node for external invoices.'
  }
]

export default function ToolsPage() {
  const { role } = useAuth()
  return (
    <div className="flex flex-col">
      <AdminTopbar title="Tools" subtitle="Operator utilities." />
      <div className="stagger-in grid max-w-4xl gap-3 px-4 py-6 sm:grid-cols-2 sm:gap-4 sm:px-6">
        {TOOLS.filter(tool => !tool.adminOnly || role === Role.ADMIN).map(
          tool => (
            <LinkCard
              key={tool.href}
              href={tool.href}
              className="items-start p-5 sm:p-6"
            >
              <span className="mb-3 grid size-11 place-items-center rounded-lg bg-primary/16 text-tone-light">
                <tool.icon aria-hidden className="size-5" />
              </span>
              <LinkCardTitle className="text-base">{tool.title}</LinkCardTitle>
              <LinkCardDescription className="leading-relaxed">
                {tool.description}
              </LinkCardDescription>
            </LinkCard>
          )
        )}
      </div>
    </div>
  )
}
