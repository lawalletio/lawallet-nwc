import { Suspense, type ReactNode } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { resetPage } from '@/tests/helpers/admin-page'
import { respond } from '@/tests/helpers/client-hooks'

vi.mock('next/navigation', async () =>
  (await import('@/tests/helpers/admin-page')).navigationMock()
)
vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/admin-page')).authContextMock()
)
vi.mock('@/components/ui/sidebar', async () =>
  (await import('@/tests/helpers/admin-page')).sidebarMock()
)
vi.mock('next/image', () => ({ __esModule: true, default: () => null }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/client/nostr-signer', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/client/nostr-signer')>()),
  // The QR code is up and no signer app has scanned it.
  createNostrConnectSigner: ({ onURI }: { onURI: (uri: string) => void }) => {
    onURI('nostrconnect://abc')
    return new Promise(() => {})
  }
}))
const upload = vi.hoisted(() => vi.fn())
vi.mock('@/lib/client/hooks/use-blossom-upload', () => ({
  useBlossomUpload: () => ({ upload, progress: 0, hasServers: true })
}))
vi.mock('@/components/admin/image-crop-dialog', () => ({
  ImageCropDialog: ({ onCropped }: { onCropped: (blob: Blob) => void }) => (
    <button onClick={() => onCropped(new Blob(['image']))}>Crop</button>
  )
}))

import CardDetailPage from '@/app/admin/cards/[id]/page'
import { EditProfileDialog } from '@/components/admin/edit-profile-dialog'
import { CardEmulator } from '@/components/admin/emulator/card-emulator'
import { LightningAddressHero } from '@/components/admin/lightning-address-hero'
import {
  WalletTransactionDetail,
  ZapEventJson
} from '@/components/admin/remote-wallet/transactions-list'
import { ClaimDialog } from '@/components/landing/claim-dialog'
import { NostrConnectForm } from '@/components/shared/nostr-connect-form'
import { SecretKeyReveal } from '@/components/shared/secret-key-reveal'
import { CopyButton } from '@/components/ui/copy-button'
import { Dialog } from '@/components/ui/dialog'
import { QrDisplay } from '@/components/wallet/shared/qr-display'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const HASH = 'ab'.repeat(32)
const CARD = {
  id: 'card-1',
  title: 'My card',
  ntag424: { cid: '04a1b2c3', ctr: 0 },
  kind: 'SIMPLE'
}

/** How many timers or intervals of `ms` are running. */
function running(ms: number) {
  const started = [setTimeout, setInterval].flatMap(start => {
    const { calls, results } = vi.mocked(start).mock
    return results.filter((_, i) => calls[i][1] === ms).map(r => r.value)
  })
  const stopped = [clearTimeout, clearInterval].flatMap(stop =>
    vi.mocked(stop).mock.calls.map(([id]) => id)
  )
  return started.filter(id => !stopped.includes(id)).length
}

beforeEach(() => {
  clearApiCache()
  resetPage()
  // `fireEvent` for the copies, not `userEvent`: it installs its own clipboard.
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: vi.fn(async () => {}) },
    configurable: true
  })
  respond('get', '/api/settings', { domain: 'lawallet.io' })
  respond('get', '/api/cards', [CARD])
  respond('get', '/api/cards/card-1', CARD)
  respond('get', '/api/cards/card-1/transactions', {
    items: [
      {
        id: 'tx-1',
        createdAt: '2026-08-02T12:00:00.000Z',
        amountSats: 10,
        status: 'success',
        error: null,
        paymentHash: HASH
      }
    ]
  })
  respond('post', '/api/cards/card-1/activation-tokens', {
    qrPayload: 'https://lawallet.io/activate/x'
  })
  for (const name of [
    'setTimeout',
    'setInterval',
    'clearTimeout',
    'clearInterval'
  ] as const) {
    vi.spyOn(globalThis, name)
  }
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const copy = async (name: string | RegExp) =>
  fireEvent.click(await screen.findByRole('button', { name }))
const open = async (role: string, name: string | RegExp) =>
  userEvent.click(await screen.findByRole(role, { name }))

it.each<[string, number, ReactNode, () => Promise<unknown>]>([
  [
    'the copy button',
    1600,
    <CopyButton key="" value="abc" label="Payment hash" />,
    () => copy('Copy payment hash')
  ],
  [
    'the private key',
    2000,
    <SecretKeyReveal key="" nsec="nsec1secret" />,
    () => copy('Copy private key')
  ],
  [
    'a QR code',
    1500,
    <QrDisplay key="" value="lnbc1invoice" />,
    () => copy(/copy/i)
  ],
  [
    'a zap event',
    1500,
    <ZapEventJson key="" label="Zap request" value="{}" />,
    () => copy(/copy json/i)
  ],
  [
    'a wallet transaction',
    1500,
    <Dialog key="" open>
      <WalletTransactionDetail
        tx={{
          type: 'incoming',
          amountSats: 10,
          feesPaidSats: 0,
          description: 'Coffee',
          paymentHash: HASH,
          preimage: null,
          settledAt: 1,
          createdAt: 1
        }}
      />
    </Dialog>,
    () => copy(/copy/i)
  ],
  [
    'the signer app link',
    2000,
    <NostrConnectForm key="" handleSigner={vi.fn()} />,
    async () => {
      await open('tab', /bunker/i)
      await copyClipboard()
      await copy(/copy/i)
    }
  ],
  [
    'the emulated card',
    1500,
    <CardEmulator key="" />,
    async () => {
      await userEvent.click(await screen.findByRole('combobox'))
      await open('option', /04a1b2c3/)
      await open('tab', /activation/i)
      await open('button', /mint activation url/i)
      await copyClipboard()
      await copy('Copy')
    }
  ],
  [
    'a card transaction',
    1500,
    <Suspense key="">
      <CardDetailPage params={Promise.resolve({ id: 'card-1' })} />
    </Suspense>,
    async () => {
      await open('tab', /transactions/i)
      await open('button', /details/i)
      await copyClipboard()
      await copy('Copy')
    }
  ],
  [
    'the claim dialog, closing',
    200,
    <ClaimDialog key="" open onOpenChange={() => {}} domain="lawallet.io" />,
    () => open('button', /close/i)
  ]
])('leaves no timer behind: %s', async (_, ms, element, start) => {
  const { unmount } = await act(async () => render(element))
  await start()
  await waitFor(() => expect(running(ms)).toBe(1))

  unmount()

  expect(running(ms)).toBe(0)
})

/** `userEvent` replaced the clipboard on its first use. */
async function copyClipboard() {
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: vi.fn(async () => {}) },
    configurable: true
  })
}

it('leaves no timer behind: the lightning address, copied after leaving', async () => {
  let copied = () => {}
  const writeText = vi.fn(() => new Promise<void>(done => (copied = done)))
  Object.defineProperty(navigator, 'clipboard', {
    value: { writeText },
    configurable: true
  })
  const { unmount } = render(<LightningAddressHero address="ana@lawallet.io" />)
  await copy('Copy your Lightning Address')
  unmount()

  await act(async () => copied())

  expect(writeText).toHaveBeenCalledTimes(1)
  expect(running(3000)).toBe(0)
})

/** Opens the profile dialog and picks a cover, which starts its upload. */
async function cropAnImage() {
  const view = render(
    <EditProfileDialog
      open
      onOpenChange={() => {}}
      profile={null}
      pubkey={HASH}
      onPublished={() => {}}
    />
  )
  const [input] =
    document.querySelectorAll<HTMLInputElement>('input[type="file"]')
  await userEvent.upload(
    input,
    new File(['image'], 'me.png', { type: 'image/png' })
  )
  fireEvent.click(await screen.findByText('Crop'))
  return view
}

it('starts no progress ticker when an upload ends after the dialog is gone', async () => {
  let uploaded = (_: { url: string }) => {}
  upload.mockReturnValue(new Promise(done => (uploaded = done)))
  const { unmount } = await cropAnImage()
  await waitFor(() => expect(upload).toHaveBeenCalledTimes(1))
  unmount()

  await act(async () => uploaded({ url: 'https://img.test/new.jpg' }))

  expect(running(80)).toBe(0)
})

it.each([
  ['while the new image loads', 80, false],
  ['once the image is up', 250, true]
])('leaves no timer behind: the profile dialog %s', async (_, ms, loads) => {
  upload.mockResolvedValue({ url: 'https://img.test/new.jpg' })
  class FakeImage extends window.Image {
    set src(_: string) {
      if (loads) queueMicrotask(() => this.onload?.(new Event('load')))
    }
  }
  vi.stubGlobal('Image', FakeImage)
  const { unmount } = await cropAnImage()
  await waitFor(() => expect(running(ms)).toBe(1))

  unmount()

  expect(running(ms)).toBe(0)
})
