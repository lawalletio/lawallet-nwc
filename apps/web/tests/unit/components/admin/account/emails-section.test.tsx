import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import {
  JWT,
  resetHarness,
  respond,
  respondError,
  settle
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { EmailsSection } from '@/components/admin/account/emails-section'
import { clearApiCache } from '@/lib/client/hooks/use-api'

const ACCOUNT = '/api/account'
const EMAILS = '/api/account/emails'
const ADDED = '2026-11-02T10:00:00.000Z'

const account = (emails: string[]) => ({
  userId: 'user-1',
  primaryPubkey: 'a'.repeat(64),
  identities: [],
  credentials: [],
  emails: emails.map(email => ({ email, createdAt: ADDED })),
  hasManagedKey: false,
  managedKeyExported: false
})

function serve(
  emails: string[] = [],
  settings: object = { email_login_enabled: 'true' }
) {
  respond('get', '/api/settings', settings)
  return respond('get', ACCOUNT, account(emails))
}

const input = () => screen.getByRole('textbox', { name: 'Email to link' })
const add = () => screen.getByRole('button', { name: 'Add email' })

beforeEach(() => {
  vi.clearAllMocks()
  clearApiCache()
  resetHarness()
})

describe('EmailsSection', () => {
  it('says email sign-in is off and offers nothing to add when the community disabled it', async () => {
    serve(['ana@example.com'], { email_login_enabled: 'false' })
    render(<EmailsSection />)

    expect(
      await screen.findByText('Email sign-in is turned off for this community.')
    ).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByText('ana@example.com')).toBeNull()
  })

  it('lists the linked emails with the date each was added', async () => {
    serve(['ana@example.com', 'ana@work.example'])
    render(<EmailsSection />)

    expect(await screen.findByText('ana@example.com')).toBeInTheDocument()
    expect(screen.getByText('ana@work.example')).toBeInTheDocument()
    expect(
      screen.getAllByText(`Added ${new Date(ADDED).toLocaleDateString()}`)
    ).toHaveLength(2)
  })

  it('says so when no email is linked yet', async () => {
    serve([])
    render(<EmailsSection />)

    expect(await screen.findByText('No emails linked yet.')).toBeInTheDocument()
    expect(add()).toBeDisabled()
  })

  it('refuses something that is not an email address without asking the server', async () => {
    serve([])
    const posts = respond('post', EMAILS, { ok: true })
    const user = userEvent.setup()
    render(<EmailsSection />)
    await screen.findByText('No emails linked yet.')

    await user.type(input(), 'ana@example{Enter}')

    expect(toast.error).toHaveBeenCalledWith('Enter a valid email address')
    await settle()
    expect(posts).toHaveLength(0)
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('emails a confirmation link to the address entered, lowercased, and says where to look', async () => {
    serve([])
    const posts = respond('post', EMAILS, { ok: true })
    const user = userEvent.setup()
    render(<EmailsSection />)
    await screen.findByText('No emails linked yet.')

    await user.type(input(), '  Ana@Example.com ')
    await user.click(add())

    const notice = await screen.findByRole('status')
    expect(notice).toHaveTextContent('Check ana@example.com')
    expect(posts).toEqual([
      {
        method: 'POST',
        path: EMAILS,
        body: { email: 'ana@example.com' },
        authorization: `Bearer ${JWT}`
      }
    ])
    // Not linked until the link is opened: the list is unchanged.
    expect(screen.getByText('No emails linked yet.')).toBeInTheDocument()

    await user.click(within(notice).getByRole('button', { name: 'Done' }))
    expect(input()).toHaveValue('')
  })

  it("shows the server's reason when the link cannot be sent, and keeps the address for another try", async () => {
    serve([])
    respondError('post', EMAILS, 429, 'Too many link requests, try again later')
    const user = userEvent.setup()
    render(<EmailsSection />)
    await screen.findByText('No emails linked yet.')

    await user.type(input(), 'ana@example.com')
    await user.click(add())

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Too many link requests, try again later'
      )
    )
    expect(screen.queryByRole('status')).toBeNull()
    expect(input()).toHaveValue('ana@example.com')
  })

  it('sends one link however often the form is submitted while it is going out', async () => {
    serve([])
    let release = () => {}
    let received = 0
    server.use(
      http.post(`*${EMAILS}`, async () => {
        received += 1
        await new Promise<void>(resolve => {
          release = resolve
        })
        return HttpResponse.json({ ok: true })
      })
    )
    const user = userEvent.setup()
    render(<EmailsSection />)
    await screen.findByText('No emails linked yet.')
    await user.type(input(), 'ana@example.com')

    await user.dblClick(add())

    await waitFor(() => expect(received).toBe(1))
    expect(add()).toBeDisabled()
    expect(input()).toBeDisabled()
    release()
    await screen.findByRole('status')
    expect(received).toBe(1)
  })

  it('removes nothing until the admin confirms a dialog naming the email', async () => {
    serve(['ana@example.com', 'ana@work.example'])
    const deletes = respond('delete', `${EMAILS}/ana%40work.example`, {
      deleted: true
    })
    const user = userEvent.setup()
    render(<EmailsSection />)

    await user.click(
      await screen.findByRole('button', { name: 'Remove ana@work.example' })
    )
    const dialog = await screen.findByRole('alertdialog', {
      name: 'Remove this email?'
    })
    expect(dialog).toHaveTextContent(
      'ana@work.example will no longer sign you in to this account.'
    )
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await settle()
    expect(deletes).toHaveLength(0)
    expect(screen.getByText('ana@work.example')).toBeInTheDocument()
  })

  it('removes exactly the confirmed email and reloads the list', async () => {
    let linked = ['ana@example.com', 'ana@work.example']
    respond('get', '/api/settings', { email_login_enabled: 'true' })
    const reads = respond('get', ACCOUNT, () => account(linked))
    const deleted: string[] = []
    server.use(
      http.delete(`*${EMAILS}/:email`, ({ params }) => {
        deleted.push(String(params.email))
        linked = linked.filter(email => email !== params.email)
        return HttpResponse.json({ deleted: true })
      })
    )
    const user = userEvent.setup()
    render(<EmailsSection />)

    await user.click(
      await screen.findByRole('button', { name: 'Remove ana@work.example' })
    )
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Remove'
      })
    )

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Email removed')
    )
    expect(deleted).toEqual(['ana@work.example'])
    await waitFor(() =>
      expect(screen.queryByText('ana@work.example')).toBeNull()
    )
    expect(screen.getByText('ana@example.com')).toBeInTheDocument()
    expect(reads.length).toBeGreaterThanOrEqual(2)
  })

  it("keeps the email and shows the server's reason when it is the last way in", async () => {
    serve(['ana@example.com'])
    respondError(
      'delete',
      `${EMAILS}/ana%40example.com`,
      409,
      'This email is the only way to sign in to this account'
    )
    const user = userEvent.setup()
    render(<EmailsSection />)

    await user.click(
      await screen.findByRole('button', { name: 'Remove ana@example.com' })
    )
    await user.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Remove'
      })
    )

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'This email is the only way to sign in to this account'
      )
    )
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.getByText('ana@example.com')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })
})
