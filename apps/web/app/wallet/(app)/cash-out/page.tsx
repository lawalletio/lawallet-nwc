import {
  CashOutHeader,
  CashOutScreen
} from '@/components/wallet/cash-out/cash-out-screen'
import { PageTone } from '@/components/ui/page-tone'

export const metadata = { title: 'Cash out - LaWallet' }

export default function CashOutPage() {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-clip">
      {/* Cash-out is about the bank: the whole screen takes its tone. */}
      <PageTone tone="bank" />
      <CashOutHeader />
      <CashOutScreen />
    </div>
  )
}
