import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'

// The Spanish dictionary is its own chunk; this is what a first visit with
// no network looks like.
vi.mock('@/lib/client/i18n/es', () => {
  throw new Error('Loading chunk failed')
})

import { I18nProvider, useLocale, useT } from '@/lib/client/i18n'

function Title() {
  return <h1 lang={useLocale()}>{useT().settings.title}</h1>
}

beforeEach(() => {
  window.localStorage.clear()
})

describe('I18nProvider when a dictionary cannot be downloaded', () => {
  it('shows the wallet in English instead of leaving it hidden', async () => {
    window.localStorage.setItem('lawallet-locale:v1', 'es')

    render(
      <I18nProvider>
        <Title />
      </I18nProvider>
    )

    const heading = await screen.findByRole('heading', { name: 'Settings' })
    await waitFor(() => expect(heading).toBeVisible())
  })
})
