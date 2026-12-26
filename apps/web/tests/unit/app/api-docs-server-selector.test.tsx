import { useState } from 'react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { blockStorage } from '@/tests/helpers/blocked-storage'
import {
  ServerSelector,
  loadStoredServer
} from '@/app/api-docs/server-selector'

const LOCAL = 'http://localhost:3000'
const CUSTOM = 'https://api.community.test'
const SELECTION_KEY = 'lawallet-nwc.api-docs.server-selection'
const CUSTOM_KEY = 'lawallet-nwc.api-docs.custom-servers'

// The parent owns the selected URL, so the harness feeds it back like the
// docs page does.
function Harness({
  initial,
  onChange
}: {
  initial: string
  onChange: (url: string) => void
}) {
  const [value, setValue] = useState(initial)
  return (
    <>
      <ServerSelector
        localUrl={LOCAL}
        value={value}
        onChange={url => {
          onChange(url)
          setValue(url)
        }}
      />
      <p>Outside the selector</p>
    </>
  )
}

function renderSelector(initial = LOCAL) {
  const onChange = vi.fn<(url: string) => void>()
  render(<Harness initial={initial} onChange={onChange} />)
  return onChange
}

async function openList(
  user: ReturnType<typeof userEvent.setup>,
  current = LOCAL
) {
  await user.click(screen.getByRole('button', { name: current }))
  return screen.getByRole('listbox')
}

async function openAddForm(user: ReturnType<typeof userEvent.setup>) {
  await openList(user)
  await user.click(screen.getByRole('button', { name: 'Add custom server…' }))
  return {
    label: screen.getByPlaceholderText('Label (optional)'),
    url: screen.getByPlaceholderText('https://api.example.com'),
    save: screen.getByRole('button', { name: 'Save and select' })
  }
}

function storedCustoms() {
  return JSON.parse(localStorage.getItem(CUSTOM_KEY) ?? '[]') as Array<{
    label: string
    url: string
  }>
}

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('ServerSelector', () => {
  it('shows the server in use and marks it in the list', async () => {
    const user = userEvent.setup()
    renderSelector()

    const list = await openList(user)

    const option = within(list).getByRole('option', { name: /Public beta/ })
    expect(option).toHaveAttribute('aria-selected', 'true')
    expect(option).toHaveTextContent(LOCAL)
  })

  it('shows the URL in use even when it is not one of the listed servers', () => {
    renderSelector('https://gone.community.test')

    expect(
      screen.getByRole('button', { name: 'https://gone.community.test' })
    ).toBeInTheDocument()
  })

  it('switches to the picked server, remembers it and closes the list', async () => {
    const user = userEvent.setup()
    localStorage.setItem(
      CUSTOM_KEY,
      JSON.stringify([{ id: 'custom-1', label: 'Community', url: CUSTOM }])
    )
    const onChange = renderSelector()

    const list = await openList(user)
    await user.click(within(list).getByRole('option', { name: /Community/ }))

    expect(onChange).toHaveBeenCalledWith(CUSTOM)
    expect(localStorage.getItem(SELECTION_KEY)).toBe(CUSTOM)
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(screen.getByRole('button', { name: CUSTOM })).toBeInTheDocument()
  })

  // The last two resolve against the docs host when its scheme is the same.
  it.each([
    'javascript:alert(1)',
    'ftp://files.community.test',
    'not a url',
    'https:api.community.test',
    'http:/api.community.test'
  ])(
    'refuses the custom server %s: nothing is selected or stored',
    async value => {
      const user = userEvent.setup()
      const onChange = renderSelector()
      const form = await openAddForm(user)

      await user.type(form.url, value)
      await user.click(form.save)

      expect(
        screen.getByText(/^Enter a valid http\(s\) URL/)
      ).toBeInTheDocument()
      expect(form.url).toHaveAttribute('aria-invalid', 'true')
      expect(onChange).not.toHaveBeenCalled()
      expect(localStorage.getItem(CUSTOM_KEY)).toBeNull()
      expect(localStorage.getItem(SELECTION_KEY)).toBeNull()
    }
  )

  it('refuses an empty custom server URL', async () => {
    const user = userEvent.setup()
    const onChange = renderSelector()
    const form = await openAddForm(user)

    await user.type(form.label, 'Only a label')
    await user.click(form.save)

    expect(screen.getByText(/^Enter a valid http\(s\) URL/)).toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalled()
    expect(localStorage.getItem(CUSTOM_KEY)).toBeNull()
  })

  // A credential is never stored, displayed or sent to the docs host.
  it.each([
    'https://admin:hunter2@api.community.test',
    'https://hunter2@api.community.test'
  ])('refuses the custom server %s, which carries credentials', async url => {
    const user = userEvent.setup()
    const onChange = renderSelector()
    const form = await openAddForm(user)

    await user.type(form.url, url)
    await user.click(form.save)

    expect(onChange).not.toHaveBeenCalled()
    expect(localStorage.getItem(CUSTOM_KEY) ?? '').not.toContain('hunter2')
    expect(localStorage.getItem(SELECTION_KEY) ?? '').not.toContain('hunter2')
  })

  it('refuses a server that is already in the list', async () => {
    const user = userEvent.setup()
    const onChange = renderSelector()
    const form = await openAddForm(user)

    await user.type(form.url, LOCAL)
    await user.click(form.save)

    expect(
      screen.getByText('That server is already in the list.')
    ).toBeInTheDocument()
    expect(onChange).not.toHaveBeenCalled()
    expect(localStorage.getItem(CUSTOM_KEY)).toBeNull()
  })

  it('saves a valid custom server, selects it and remembers both', async () => {
    const user = userEvent.setup()
    const onChange = renderSelector()
    const form = await openAddForm(user)

    await user.type(form.label, 'Community')
    await user.type(form.url, `  ${CUSTOM}  `)
    await user.click(form.save)

    expect(onChange).toHaveBeenCalledWith(CUSTOM)
    expect(localStorage.getItem(SELECTION_KEY)).toBe(CUSTOM)
    expect(storedCustoms()).toEqual([
      expect.objectContaining({ label: 'Community', url: CUSTOM })
    ])
    expect(screen.queryByRole('listbox')).toBeNull()

    const list = await openList(user, CUSTOM)
    expect(
      within(list).getByRole('option', { name: /Community/ })
    ).toHaveAttribute('aria-selected', 'true')
    expect(
      within(list).getByRole('option', { name: /Public beta/ })
    ).toHaveAttribute('aria-selected', 'false')
  })

  it('names an unlabelled custom server after its URL and saves on Enter', async () => {
    const user = userEvent.setup()
    const onChange = renderSelector()
    const form = await openAddForm(user)

    await user.type(form.url, `${CUSTOM}{Enter}`)

    expect(onChange).toHaveBeenCalledWith(CUSTOM)
    expect(storedCustoms()).toEqual([
      expect.objectContaining({ label: CUSTOM, url: CUSTOM })
    ])
  })

  it('discards the draft and its error on Cancel', async () => {
    const user = userEvent.setup()
    const onChange = renderSelector()
    const form = await openAddForm(user)
    await user.type(form.label, 'Draft')
    await user.type(form.url, 'ftp://files.community.test')
    await user.click(form.save)

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await user.click(screen.getByRole('button', { name: 'Add custom server…' }))

    expect(screen.getByPlaceholderText('Label (optional)')).toHaveValue('')
    expect(screen.getByPlaceholderText('https://api.example.com')).toHaveValue(
      ''
    )
    expect(screen.queryByText(/^Enter a valid http\(s\) URL/)).toBeNull()
    expect(onChange).not.toHaveBeenCalled()
    expect(localStorage.getItem(CUSTOM_KEY)).toBeNull()
  })

  it('removes a custom server from the list and from storage, never the docs host', async () => {
    const user = userEvent.setup()
    localStorage.setItem(
      CUSTOM_KEY,
      JSON.stringify([
        { id: 'custom-1', label: 'Community', url: CUSTOM },
        { id: 'custom-2', label: 'Staging', url: 'https://staging.test' }
      ])
    )
    renderSelector()
    const list = await openList(user)

    expect(
      within(list).queryByRole('button', { name: 'Remove Public beta' })
    ).toBeNull()
    await user.click(
      within(list).getByRole('button', { name: 'Remove Community' })
    )

    expect(within(list).queryByRole('option', { name: /Community/ })).toBeNull()
    expect(storedCustoms()).toEqual([
      { id: 'custom-2', label: 'Staging', url: 'https://staging.test' }
    ])
  })

  it.each([
    ['text that is not JSON', '{nope'],
    ['a value that is not a list', JSON.stringify({ url: CUSTOM })]
  ])('offers only the docs host when storage holds %s', async (_, raw) => {
    const user = userEvent.setup()
    localStorage.setItem(CUSTOM_KEY, raw)
    renderSelector()

    const list = await openList(user)

    expect(within(list).getAllByRole('option')).toHaveLength(1)
  })

  it('skips stored entries that are not a server', async () => {
    const user = userEvent.setup()
    localStorage.setItem(
      CUSTOM_KEY,
      JSON.stringify([
        null,
        { id: 'custom-1', label: 'No url' },
        { id: 7, label: 'Numeric id', url: 'https://seven.test' },
        { id: 'custom-2', label: 'Community', url: CUSTOM }
      ])
    )
    renderSelector()

    const list = await openList(user)

    expect(
      within(list)
        .getAllByRole('option')
        .map(o => o.textContent)
    ).toEqual([`Public beta${LOCAL}`, `Community${CUSTOM}`])
  })

  it.each(['javascript:alert(1)', 'https://admin:hunter2@tampered.test'])(
    'does not offer the stored custom server %s',
    async url => {
      const user = userEvent.setup()
      localStorage.setItem(
        CUSTOM_KEY,
        JSON.stringify([{ id: 'custom-1', label: 'Tampered', url }])
      )
      renderSelector()

      const list = await openList(user)

      expect(
        within(list).queryByRole('option', { name: /Tampered/ })
      ).toBeNull()
    }
  )

  it('closes the list on Escape and on a click outside, without changing server', async () => {
    const user = userEvent.setup()
    const onChange = renderSelector()

    await openList(user)
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('listbox')).toBeNull()

    await openList(user)
    await user.click(screen.getByText('Outside the selector'))
    expect(screen.queryByRole('listbox')).toBeNull()

    expect(onChange).not.toHaveBeenCalled()
  })

  it('still switches server when the browser refuses to store anything', async () => {
    const user = userEvent.setup()
    blockStorage('localStorage', ['setItem'])
    const onChange = renderSelector()
    const form = await openAddForm(user)

    await user.type(form.url, CUSTOM)
    await user.click(form.save)

    expect(onChange).toHaveBeenCalledWith(CUSTOM)
    expect(screen.getByRole('button', { name: CUSTOM })).toBeInTheDocument()
  })
})

describe('loadStoredServer', () => {
  it('returns the server picked on a previous visit', () => {
    localStorage.setItem(SELECTION_KEY, CUSTOM)

    expect(loadStoredServer()).toBe(CUSTOM)
  })

  it('returns nothing on a first visit or when storage cannot be read', () => {
    expect(loadStoredServer()).toBeNull()

    localStorage.setItem(SELECTION_KEY, CUSTOM)
    blockStorage('localStorage', ['getItem'])

    expect(loadStoredServer()).toBeNull()
  })
})
