import { expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { SecretKeyReveal } from '@/components/shared/secret-key-reveal'

vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

const NSEC = 'nsec1qqqsyqcyq5rqwzqfpg9scrgwpugpzysnzs23v9ccrydpk8qarc0sc9vl2e'

it('has the key in the page only while it is revealed, and copies it either way', async () => {
  const user = userEvent.setup()
  const { container } = render(<SecretKeyReveal nsec={NSEC} />)

  expect(container.innerHTML).not.toContain(NSEC)
  expect(screen.getByText('•'.repeat(NSEC.length))).toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Copy private key' }))
  expect(await navigator.clipboard.readText()).toBe(NSEC)
  expect(container.innerHTML).not.toContain(NSEC)

  await user.click(screen.getByRole('button', { name: 'Reveal private key' }))
  expect(screen.getByText(NSEC)).toBeInTheDocument()

  await user.click(screen.getByRole('button', { name: 'Hide private key' }))
  expect(container.innerHTML).not.toContain(NSEC)
})
