// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import nodemailer from 'nodemailer'
import { EMAIL_PROVIDERS } from '@/lib/email/providers'

const message = {
  from: '"Acme" <hi@acme.test>',
  to: 'a@b.co',
  subject: 'Hello',
  html: '<p>Hello</p>',
  text: 'Hello'
}

describe('delivery through SMTP', () => {
  const sendMail = vi.fn()

  beforeEach(() => sendMail.mockReset())

  /** Sends the message and returns the connection it was sent through. */
  async function connection(settings: Record<string, string> = {}) {
    const open = vi
      .spyOn(nodemailer, 'createTransport')
      .mockReturnValue({ sendMail } as never)
    await EMAIL_PROVIDERS.smtp.send(
      { smtp_host: ' mail.acme.test ', ...settings },
      message
    )
    return open.mock.lastCall![0]
  }

  it('hands the message to the configured host, unencrypted port by default', async () => {
    expect(await connection()).toMatchObject({
      host: 'mail.acme.test',
      port: 587,
      secure: false,
      auth: undefined
    })
    expect(sendMail).toHaveBeenCalledWith(message)
  })

  it('signs in when there is a username, and always encrypts port 465', async () => {
    expect(
      await connection({
        smtp_port: '465',
        smtp_username: 'mailer',
        smtp_password: 'pw'
      })
    ).toMatchObject({
      port: 465,
      secure: true,
      auth: { user: 'mailer', pass: 'pw' }
    })
  })

  it('encrypts another port when the setting says so', async () => {
    expect(await connection({ smtp_secure: 'true' })).toMatchObject({
      port: 587,
      secure: true
    })
  })
})

describe('delivery through SES', () => {
  it('contacts no host for a region that is not one', async () => {
    const request = vi.spyOn(globalThis, 'fetch')

    await expect(
      EMAIL_PROVIDERS.ses.send(
        {
          ses_region: 'evil.test/x',
          ses_access_key_id: 'AKIATEST',
          ses_secret_access_key: 'secret'
        },
        message
      )
    ).rejects.toThrow('Invalid AWS region')
    expect(request).not.toHaveBeenCalled()
  })
})
