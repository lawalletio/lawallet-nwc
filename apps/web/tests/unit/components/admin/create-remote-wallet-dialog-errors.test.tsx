import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { NwcCapabilities } from '@/lib/client/nwc/probe-capabilities'

// Same boundaries as `create-remote-wallet-dialog.test.tsx`, which covers
// capability detection, naming and the primary-address rules. This file
// covers what the user is told when detection or saving fails, and the
// dialog's own trigger.

const { probeNwcCapabilities, createWallet, createLncurlWallet, settings } =
  vi.hoisted(() => ({
    probeNwcCapabilities: vi.fn(),
    createWallet: vi.fn(),
    createLncurlWallet: vi.fn(),
    settings: { current: {} as Record<string, string> }
  }))

vi.mock('@/lib/client/nwc/probe-capabilities', async () => ({
  ...(await vi.importActual<
    typeof import('@/lib/client/nwc/probe-capabilities')
  >('@/lib/client/nwc/probe-capabilities')),
  probeNwcCapabilities
}))

vi.mock('@/lib/client/hooks/use-settings', () => ({
  useSettings: () => ({ data: settings.current, loading: false })
}))

vi.mock('@/lib/client/hooks/use-remote-wallets', () => ({
  useRemoteWallets: () => ({ data: [{ id: 'existing' }], loading: false }),
  useRemoteWalletMutations: () => ({
    createWallet,
    createLncurlWallet,
    loading: false
  })
}))

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

vi.mock('@/components/ui/input-with-qr-scanner', () => ({
  InputWithQrScanner: ({
    id,
    value,
    onChange
  }: {
    id?: string
    value: string
    onChange: (value: string) => void
  }) => <input id={id} value={value} onChange={e => onChange(e.target.value)} />
}))

import { CreateRemoteWalletDialog } from '@/components/admin/create-remote-wallet-dialog'
import { ApiClientError } from '@/lib/client/api-client'

const NWC_URI = 'nostr+walletconnect://abcdef0123456789?secret=ff'
const PROBE_DEBOUNCE_MS = 600
const CAPABLE: NwcCapabilities = {
  alias: 'Alby Hub',
  methods: ['make_invoice', 'pay_invoice'],
  canReceive: true,
  canSend: true,
  mode: 'SEND_RECEIVE'
}
const CREATED = {
  id: 'w1',
  name: 'Alby Hub',
  type: 'NWC',
  status: 'ACTIVE',
  isDefault: false
}

function renderDialog(
  props: Partial<React.ComponentProps<typeof CreateRemoteWalletDialog>> = {}
) {
  const onOpenChange = vi.fn()
  render(
    <CreateRemoteWalletDialog
      open
      onOpenChange={onOpenChange}
      showTrigger={false}
      {...props}
    />
  )
  return { onOpenChange }
}

async function paste(uri: string) {
  fireEvent.change(screen.getByLabelText('Connection string'), {
    target: { value: uri }
  })
  await act(async () => {
    await vi.advanceTimersByTimeAsync(PROBE_DEBOUNCE_MS + 50)
  })
}

/** Submit with real timers, as the existing suite does. */
function submit(name: string) {
  vi.useRealTimers()
  fireEvent.submit(screen.getByRole('button', { name }))
}

beforeEach(() => {
  vi.useFakeTimers()
  settings.current = {}
  probeNwcCapabilities.mockReset().mockResolvedValue(CAPABLE)
  createWallet.mockReset().mockResolvedValue(CREATED)
  createLncurlWallet.mockReset().mockResolvedValue(CREATED)
  toast.success.mockReset()
  toast.error.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('CreateRemoteWalletDialog — detection', () => {
  it('does not probe, or offer to save, text that is not a connection string', async () => {
    renderDialog()

    await paste('lnbc1notanwcstring')

    expect(probeNwcCapabilities).not.toHaveBeenCalled()
    expect(screen.queryByText('Capabilities')).toBeNull()
    expect(screen.getByRole('button', { name: 'Add wallet' })).toBeDisabled()
  })

  it('cannot be saved with what was learnt about the string typed before', async () => {
    renderDialog()
    await paste(NWC_URI)
    expect(screen.getByRole('button', { name: 'Add wallet' })).toBeEnabled()

    // Another wallet, not probed yet.
    fireEvent.change(screen.getByLabelText('Connection string'), {
      target: { value: 'nostr+walletconnect://fedcba9876543210?secret=ee' }
    })

    expect(screen.getByRole('button', { name: 'Add wallet' })).toBeDisabled()
  })

  it('cannot be saved while the wallet is still being probed', async () => {
    probeNwcCapabilities.mockReturnValue(new Promise(() => {}))
    renderDialog()

    await paste(NWC_URI)

    expect(
      screen.getByText('Detecting wallet capabilities…')
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add wallet' })).toBeDisabled()
  })

  it('says the wallet did not respond in time and saves it as receive-only', async () => {
    const timeout = new Error('The operation timed out')
    timeout.name = 'TimeoutError'
    probeNwcCapabilities.mockRejectedValue(timeout)
    renderDialog()

    await paste(NWC_URI)

    expect(
      screen.getByText(
        'Wallet didn’t respond in time. Wallet will be saved as receive-only.'
      )
    ).toBeInTheDocument()
    submit('Add wallet')
    await waitFor(() => expect(createWallet).toHaveBeenCalledTimes(1))
    expect(createWallet).toHaveBeenCalledWith(
      expect.objectContaining({
        config: { connectionString: NWC_URI, mode: 'RECEIVE' }
      })
    )
  })

  it('shows the relay error when detection fails for another reason', async () => {
    probeNwcCapabilities.mockRejectedValue(
      new Error('relay refused connection')
    )
    renderDialog()

    await paste(NWC_URI)

    expect(
      screen.getByText(
        'relay refused connection. Wallet will be saved as receive-only.'
      )
    ).toBeInTheDocument()
  })

  it('forgets the detected capabilities when the connection string is cleared', async () => {
    renderDialog()
    await paste(NWC_URI)
    expect(screen.getByText('Send and receive')).toBeInTheDocument()

    await paste('')

    expect(screen.queryByText('Send and receive')).toBeNull()
    expect(screen.getByRole('button', { name: 'Add wallet' })).toBeDisabled()
  })
})

describe('CreateRemoteWalletDialog — saving', () => {
  it('confirms the new wallet, closes and hands it to the caller', async () => {
    const onCreated = vi.fn()
    const { onOpenChange } = renderDialog({ onCreated })
    await paste(NWC_URI)

    submit('Add wallet')

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(CREATED))
    expect(toast.success).toHaveBeenCalledWith('Wallet added')
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('binds the primary address only when the user asks for it', async () => {
    renderDialog()
    await paste(NWC_URI)
    fireEvent.click(
      screen.getByRole('switch', { name: /use for primary address/i })
    )

    submit('Add wallet')

    await waitFor(() =>
      expect(createWallet).toHaveBeenCalledWith(
        expect.objectContaining({ isDefault: true })
      )
    )
  })

  it.each([
    [
      'the server rejects the connection string',
      new ApiClientError(400, 'Connection string has no relay'),
      'Connection string has no relay'
    ],
    [
      'the server rejects it without a reason',
      new ApiClientError(400, ''),
      'Invalid wallet details'
    ],
    [
      'the server is down',
      new ApiClientError(503, 'Service unavailable'),
      'Service unavailable'
    ],
    ['the request never completes', 'network down', 'Failed to add wallet']
  ])('stays open and says why when %s', async (_case, failure, message) => {
    createWallet.mockRejectedValue(failure)
    const onCreated = vi.fn()
    const { onOpenChange } = renderDialog({ onCreated })
    await paste(NWC_URI)

    submit('Add wallet')

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(message))
    expect(toast.success).not.toHaveBeenCalled()
    expect(onCreated).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
    // Nothing typed is lost, and no rename field appears for a non-conflict.
    expect(screen.getByLabelText('Connection string')).toHaveValue(NWC_URI)
    expect(screen.queryByLabelText('Name')).toBeNull()
  })

  it('creates nothing when cancelled', () => {
    const { onOpenChange } = renderDialog()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(createWallet).not.toHaveBeenCalled()
  })
})

describe('CreateRemoteWalletDialog — LNCurl', () => {
  beforeEach(() => {
    settings.current = { lncurl_enabled: 'true' }
  })

  it('warns that a disposable wallet is destroyed at zero sats', () => {
    renderDialog()
    fireEvent.click(
      screen.getByRole('button', { name: 'Create LNCurl wallet' })
    )

    expect(screen.getByRole('status')).toHaveTextContent(
      '0 sats, the wallet is permanently destroyed'
    )
    // No connection string is asked for: the server mints it.
    expect(screen.queryByLabelText('Connection string')).toBeNull()
  })

  it('creates the wallet under the name the user typed', async () => {
    renderDialog()
    fireEvent.click(
      screen.getByRole('button', { name: 'Create LNCurl wallet' })
    )
    fireEvent.change(screen.getByLabelText(/Name/), {
      target: { value: '  Pocket money ' }
    })
    fireEvent.click(
      screen.getByRole('switch', { name: /use for primary address/i })
    )

    submit('Create wallet')

    await waitFor(() =>
      expect(createLncurlWallet).toHaveBeenCalledWith({
        name: 'Pocket money',
        isDefault: true
      })
    )
    expect(toast.success).toHaveBeenCalledWith('LNCurl wallet created')
    expect(createWallet).not.toHaveBeenCalled()
  })

  it('reports a taken name without offering the NWC rename field', async () => {
    createLncurlWallet.mockRejectedValue(
      new ApiClientError(409, 'A wallet with that name already exists')
    )
    const { onOpenChange } = renderDialog()
    fireEvent.click(
      screen.getByRole('button', { name: 'Create LNCurl wallet' })
    )

    submit('Create wallet')

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'A wallet with that name already exists'
      )
    )
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(
      screen.queryByText('That name is already used. Pick another.')
    ).toBeNull()
  })

  it('lets the user switch back to pasting their own connection string', () => {
    renderDialog()
    fireEvent.click(
      screen.getByRole('button', { name: 'Create LNCurl wallet' })
    )

    fireEvent.click(
      screen.getByRole('button', { name: 'Paste connection string' })
    )

    expect(screen.getByLabelText('Connection string')).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Paste connection string' })
    ).toHaveAttribute('aria-pressed', 'true')
  })
})

describe('CreateRemoteWalletDialog — its own trigger', () => {
  it('opens from the Add wallet button and starts on LNCurl when that is enabled', () => {
    settings.current = { lncurl_enabled: 'true' }
    render(<CreateRemoteWalletDialog />)
    expect(screen.queryByRole('dialog')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Add wallet' }))

    expect(
      screen.getByRole('dialog', { name: 'Add a wallet' })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Create LNCurl wallet' })
    ).toHaveAttribute('aria-pressed', 'true')
  })

  it('forgets the pasted connection string when closed with the dialog’s close button', async () => {
    render(<CreateRemoteWalletDialog />)
    fireEvent.click(screen.getByRole('button', { name: 'Add wallet' }))
    await paste(NWC_URI)

    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add wallet' }))

    expect(screen.getByLabelText('Connection string')).toHaveValue('')
  })

  // Cancel closes the dialog without resetting the form (the close button and
  // Escape do reset it), so the pasted connection string, secret included, is
  // back in the field the next time the dialog opens. It should be cleared.
  it.fails('forgets the pasted connection string when cancelled', async () => {
    render(<CreateRemoteWalletDialog />)
    fireEvent.click(screen.getByRole('button', { name: 'Add wallet' }))
    await paste(NWC_URI)

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add wallet' }))

    expect(screen.getByLabelText('Connection string')).toHaveValue('')
  })
})
