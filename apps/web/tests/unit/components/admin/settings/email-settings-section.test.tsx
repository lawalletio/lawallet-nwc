import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { server } from '@/tests/mocks/server'
import {
  resetHarness,
  respond,
  respondError,
  settle
} from '@/tests/helpers/client-hooks'
import type { SettingsData } from '@/lib/client/hooks/use-settings'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import { EmailSettingsSection } from '@/components/admin/settings/email-settings-section'

const TEST = '/api/settings/email-test'

/** SMTP is set up and is the default; everything needed for login is ready. */
const READY: SettingsData = {
  email_default_provider: 'smtp',
  email_from_address: 'hello@example.com',
  email_from_name: 'La Crypta',
  email_configured: 'true',
  key_vault_configured: 'true',
  email_login_enabled: 'false',
  smtp_host: 'smtp.example.com',
  smtp_port: '587',
  smtp_username: 'mailer',
  smtp_password_configured: 'true'
}

function mount(settings: SettingsData | null = READY) {
  const saveSetting = vi.fn(async (_patch: Record<string, string>) => {})
  render(<EmailSettingsSection settings={settings} saveSetting={saveSetting} />)
  return { saveSetting, user: userEvent.setup() }
}

const provider = (name: string) =>
  screen.getByRole('button', { name: new RegExp(`^${name}`) })

beforeEach(() => {
  vi.clearAllMocks()
  resetHarness()
})

describe('EmailSettingsSection', () => {
  it('shows nothing until the settings have loaded', () => {
    mount(null)

    expect(screen.queryByText('Email')).toBeNull()
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('fills in the stored sender and SMTP values', () => {
    mount()

    expect(screen.getByLabelText('From address')).toHaveValue(
      'hello@example.com'
    )
    expect(screen.getByLabelText('From name')).toHaveValue('La Crypta')
    expect(screen.getByLabelText('Host')).toHaveValue('smtp.example.com')
    expect(screen.getByLabelText('Port')).toHaveValue('587')
    expect(screen.getByLabelText('Username')).toHaveValue('mailer')
  })

  it('never puts a stored secret into its input, even if the server were to send one', async () => {
    const { user } = mount({
      ...READY,
      smtp_password: 'smtp-secret',
      ses_secret_access_key: 'ses-secret',
      ses_secret_access_key_configured: 'true',
      resend_api_key: 're_live_secret',
      resend_api_key_configured: 'true'
    })

    const password = screen.getByLabelText('Password')
    expect(password).toHaveValue('')
    expect(password).toHaveAttribute('type', 'password')
    expect(password).toHaveAttribute('placeholder', '•••••••• (configured)')
    expect(password).toHaveAttribute('autocomplete', 'new-password')

    await user.click(provider('AWS SES'))
    const sesSecret = screen.getByLabelText('Secret access key')
    expect(sesSecret).toHaveValue('')
    expect(sesSecret).toHaveAttribute('type', 'password')

    await user.click(provider('Resend'))
    const apiKey = screen.getByLabelText('API key')
    expect(apiKey).toHaveValue('')
    expect(apiKey).toHaveAttribute('type', 'password')
    expect(apiKey).toHaveAttribute('placeholder', '•••••••• (configured)')
  })

  it('does not claim a secret is configured when none is stored', () => {
    mount({ ...READY, smtp_password_configured: 'false' })

    expect(screen.getByLabelText('Password')).toHaveAttribute(
      'placeholder',
      '••••••••'
    )
  })

  it('saves the SMTP host the admin typed, trimmed', async () => {
    const { user, saveSetting } = mount({ ...READY, smtp_host: '' })

    await user.type(screen.getByLabelText('Host'), ' mail.lacrypta.ar ')
    await user.tab()

    expect(saveSetting).toHaveBeenCalledTimes(1)
    expect(saveSetting).toHaveBeenCalledWith({ smtp_host: 'mail.lacrypta.ar' })
  })

  it('refuses a host with a protocol and a non-numeric port, with the reason, without saving', async () => {
    const { user, saveSetting } = mount({
      ...READY,
      smtp_host: '',
      smtp_port: ''
    })

    await user.type(screen.getByLabelText('Host'), 'https://mail.lacrypta.ar')
    await user.tab()
    await user.type(screen.getByLabelText('Port'), 'smtp')
    await user.tab()

    expect(screen.getByText('Hostname only — no protocol.')).toBeInTheDocument()
    expect(screen.getByLabelText('Host')).toHaveAttribute(
      'aria-invalid',
      'true'
    )
    expect(screen.getByLabelText('Port')).toHaveAttribute(
      'aria-invalid',
      'true'
    )
    expect(saveSetting).not.toHaveBeenCalled()
  })

  it('saves a new secret exactly as typed and keeps the stored one when the field is emptied', async () => {
    const { user, saveSetting } = mount()
    const password = screen.getByLabelText('Password')

    await user.type(password, ' p4ss word ')
    await user.tab()
    expect(saveSetting).toHaveBeenCalledTimes(1)
    expect(saveSetting).toHaveBeenCalledWith({ smtp_password: ' p4ss word ' })

    await user.clear(password)
    await user.tab()
    expect(saveSetting).toHaveBeenCalledTimes(1)
  })

  it('saves the sender address lowercased and refuses one that is not an email', async () => {
    const { user, saveSetting } = mount({ ...READY, email_from_address: '' })
    const from = screen.getByLabelText('From address')

    await user.type(from, 'not-an-email')
    await user.tab()
    expect(from).toHaveAttribute('aria-invalid', 'true')
    expect(saveSetting).not.toHaveBeenCalled()

    await user.clear(from)
    await user.type(from, 'Hola@LaCrypta.ar')
    await user.tab()
    expect(saveSetting).toHaveBeenCalledWith({
      email_from_address: 'hola@lacrypta.ar'
    })
  })

  it('saves the sender name the admin typed', async () => {
    const { user, saveSetting } = mount({ ...READY, email_from_name: '' })

    await user.type(screen.getByLabelText('From name'), 'La Crypta Wallet')
    await user.tab()

    expect(saveSetting).toHaveBeenCalledWith({
      email_from_name: 'La Crypta Wallet'
    })
  })

  it('marks a provider configured only when all of its credentials are stored', () => {
    mount({
      ...READY,
      ses_region: 'us-east-1',
      ses_access_key_id: 'AKIA123',
      ses_secret_access_key_configured: 'false'
    })

    expect(provider('SMTP')).toHaveTextContent('Configured')
    expect(provider('SMTP')).toHaveTextContent('Default')
    expect(provider('AWS SES')).toHaveTextContent('Not configured')
    expect(provider('Resend')).toHaveTextContent('Not configured')
  })

  it('makes the chosen provider the default', async () => {
    const { user, saveSetting } = mount({
      ...READY,
      resend_api_key_configured: 'true'
    })

    expect(
      screen.getByRole('button', { name: 'Default provider' })
    ).toBeDisabled()
    await user.click(provider('Resend'))
    await user.click(screen.getByRole('button', { name: 'Make default' }))

    expect(saveSetting).toHaveBeenCalledTimes(1)
    expect(saveSetting).toHaveBeenCalledWith({
      email_default_provider: 'resend'
    })
  })

  it("shows the server's error when the default provider cannot be changed", async () => {
    const { user, saveSetting } = mount()
    saveSetting.mockRejectedValueOnce(new Error('Setting refused'))

    await user.click(provider('Resend'))
    await user.click(screen.getByRole('button', { name: 'Make default' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Setting refused')
    )
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('asks for a recipient before sending a test email', async () => {
    const sent = respond('post', TEST, { ok: true })
    const { user } = mount()

    await user.click(screen.getByRole('button', { name: 'Send test email' }))
    await user.type(screen.getByLabelText('Send test emails to'), 'nobody')
    await user.click(screen.getByRole('button', { name: 'Send test email' }))

    expect(toast.error).toHaveBeenCalledTimes(2)
    expect(toast.error).toHaveBeenCalledWith(
      'Enter a recipient address to send the test to'
    )
    await settle()
    expect(sent).toHaveLength(0)
  })

  it('sends the test through the open provider to the address given and confirms it', async () => {
    const sent = respond('post', TEST, { ok: true })
    const { user } = mount()

    await user.type(
      screen.getByLabelText('Send test emails to'),
      ' admin@lacrypta.ar '
    )
    await user.click(screen.getByRole('button', { name: 'Send test email' }))

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith('Test email sent via SMTP')
    )
    expect(sent.map(request => request.body)).toEqual([
      { provider: 'smtp', to: 'admin@lacrypta.ar' }
    ])
    expect(toast.error).not.toHaveBeenCalled()
  })

  it("shows the provider's reason when the test email is not delivered", async () => {
    respond('post', TEST, { ok: false, error: '535 Authentication failed' })
    const { user } = mount()

    await user.type(
      screen.getByLabelText('Send test emails to'),
      'admin@lacrypta.ar'
    )
    await user.click(screen.getByRole('button', { name: 'Send test email' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('535 Authentication failed')
    )
    expect(toast.success).not.toHaveBeenCalled()
  })

  it("shows the server's error when the test request itself is refused", async () => {
    respondError('post', TEST, 400, 'Provider smtp is not configured')
    const { user } = mount()

    await user.type(
      screen.getByLabelText('Send test emails to'),
      'admin@lacrypta.ar'
    )
    await user.click(screen.getByRole('button', { name: 'Send test email' }))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'Provider smtp is not configured'
      )
    )
    expect(toast.success).not.toHaveBeenCalled()
    expect(
      screen.getByRole('button', { name: 'Send test email' })
    ).toBeEnabled()
  })

  it('sends one test email however often the button is pressed while it is going out', async () => {
    let release = () => {}
    let received = 0
    server.use(
      http.post(`*${TEST}`, async () => {
        received += 1
        await new Promise<void>(resolve => {
          release = resolve
        })
        return HttpResponse.json({ ok: true })
      })
    )
    const { user } = mount()
    await user.type(
      screen.getByLabelText('Send test emails to'),
      'admin@lacrypta.ar'
    )

    await user.dblClick(screen.getByRole('button', { name: 'Send test email' }))

    const sending = await screen.findByRole('button', { name: 'Sending…' })
    expect(sending).toBeDisabled()
    await waitFor(() => expect(received).toBe(1))
    release()
    await screen.findByRole('button', { name: 'Send test email' })
    expect(received).toBe(1)
  })

  it('cannot test a provider that is not configured', async () => {
    const { user } = mount()

    await user.click(provider('Resend'))

    expect(
      screen.getByRole('button', { name: 'Send test email' })
    ).toBeDisabled()
  })

  it.each([
    [
      'a provider',
      { email_configured: 'false' },
      /Configure a default provider and a “from” address first/
    ],
    [
      'the key vault',
      { key_vault_configured: 'false' },
      'Requires KEY_VAULT_SECRET (or JWT_SECRET) to be set.'
    ]
  ])(
    'keeps email login off, with the reason, without %s',
    async (_, missing, why) => {
      const { user, saveSetting } = mount({ ...READY, ...missing })

      expect(screen.getByText(why)).toBeInTheDocument()
      expect(screen.getByRole('switch')).toBeDisabled()
      await user.click(screen.getByRole('switch'))
      expect(saveSetting).not.toHaveBeenCalled()
    }
  )

  it('turns email login on when everything it needs is ready', async () => {
    const { user, saveSetting } = mount()

    await user.click(screen.getByRole('switch'))

    expect(saveSetting).toHaveBeenCalledWith({ email_login_enabled: 'true' })
    await waitFor(() => expect(screen.getByRole('switch')).toBeChecked())
  })

  it('can always be turned off, even after its requirements went away', async () => {
    const { user, saveSetting } = mount({
      ...READY,
      email_login_enabled: 'true',
      email_configured: 'false'
    })

    expect(screen.getByRole('switch')).toBeChecked()
    await user.click(screen.getByRole('switch'))

    expect(saveSetting).toHaveBeenCalledWith({ email_login_enabled: 'false' })
  })

  it("leaves email login as it was and shows the server's error when the change is refused", async () => {
    const { user, saveSetting } = mount()
    saveSetting.mockRejectedValueOnce(new Error('Email provider unreachable'))

    await user.click(screen.getByRole('switch'))

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Email provider unreachable')
    )
    expect(screen.getByRole('switch')).not.toBeChecked()
  })
})
