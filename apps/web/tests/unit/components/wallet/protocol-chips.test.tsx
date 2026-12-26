import { describe, expect, it } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ProtocolChips } from '@/components/wallet/shared/protocol-chips'

describe('ProtocolChips', () => {
  it('tells a supported protocol, an unsupported one and one that was never checked apart', () => {
    render(
      <ProtocolChips protocols={{ lud16: true, nip05: false, lud21: null }} />
    )

    expect(
      screen.getByRole('button', { name: 'LUD-16 — Supported. Open details' })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', {
        name: 'NIP-05 — Not supported. Open details'
      })
    ).toBeInTheDocument()
    // Null (probed, no answer) and missing both mean "we do not know".
    expect(
      screen.getByRole('button', { name: 'LUD-21 — Not checked. Open details' })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'NIP-57 — Not checked. Open details' })
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'LUD-12 — Not checked. Open details' })
    ).toBeInTheDocument()
    expect(screen.getAllByRole('button')).toHaveLength(5)
  })

  it('adds BIP-353 only for an address that publishes it', () => {
    const { rerender } = render(<ProtocolChips protocols={{}} />)
    expect(screen.queryByRole('button', { name: /BIP-353/ })).toBeNull()

    rerender(<ProtocolChips protocols={{}} bip353 />)

    expect(
      screen.getByRole('button', { name: 'BIP-353 — Supported. Open details' })
    ).toBeInTheDocument()
  })

  it('opens the explanation of a protocol, with its state and its specification', async () => {
    const user = userEvent.setup()
    render(<ProtocolChips protocols={{ nip57: false }} />)

    await user.click(
      screen.getByRole('button', {
        name: 'NIP-57 — Not supported. Open details'
      })
    )

    const dialog = within(await screen.findByRole('dialog', { name: /Zaps/ }))
    expect(dialog.getByText('Not supported')).toBeInTheDocument()
    expect(dialog.getByText('What it makes possible')).toBeInTheDocument()
    expect(
      dialog.getByRole('link', { name: /NIP-57 · Lightning Zaps/ })
    ).toHaveAttribute('href', expect.stringMatching(/^https:\/\//))
  })
})
