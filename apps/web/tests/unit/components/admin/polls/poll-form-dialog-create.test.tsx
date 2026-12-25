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

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import {
  PollFormDialog,
  type AdminPoll
} from '@/components/admin/polls/poll-form-dialog'
import { clearApiCache } from '@/lib/client/hooks/use-api'

// Keeping live edits across a refetch and reseeding on reopen are covered by
// `poll-form-dialog.test.tsx`; this file covers creating a poll, the
// validation, and what an existing poll lets the admin change.

const POLLS = '/api/admin/polls'

const existing = (overrides: Partial<AdminPoll> = {}): AdminPoll => ({
  id: 'p1',
  slug: 'usdt-tech',
  title: 'USDT tech',
  description: 'Which rail first?',
  type: 'RANKING',
  options: [
    { id: 'tron', label: 'Tron' },
    { id: 'rgb', label: 'RGB' },
    { id: 'liquid', label: 'Liquid' }
  ],
  allowCustom: true,
  updatable: true,
  status: 'OPEN',
  createdAt: '2026-11-16T12:00:00.000Z',
  updatedAt: '2026-11-16T12:00:00.000Z',
  responseCount: 0,
  ...overrides
})

function renderDialog(poll?: AdminPoll) {
  const props = { onOpenChange: vi.fn(), onSaved: vi.fn() }
  render(<PollFormDialog open poll={poll} {...props} />)
  return { ...props, user: userEvent.setup() }
}

const title = () => screen.getByLabelText('Title')
const slug = () => screen.getByLabelText('Slug')
const label = (n: number) => screen.getByLabelText(`Option ${n} label`)
const id = (n: number) => screen.getByLabelText(`Option ${n} id`)
const publish = () => screen.getByRole('button', { name: 'Publish' })
const saveDraft = () => screen.getByRole('button', { name: 'Save draft' })
const type = (name: RegExp) => screen.getByRole('radio', { name })

/** A new poll with a title and two options: the least that can be saved. */
async function fillMinimal(user: ReturnType<typeof userEvent.setup>) {
  await user.type(title(), 'USDT tech')
  await user.type(label(1), 'Tron')
  await user.type(label(2), 'RGB')
}

beforeEach(() => {
  clearApiCache()
  resetHarness()
  toast.success.mockReset()
  toast.error.mockReset()
})

describe('PollFormDialog — creating a poll', () => {
  it('derives the slug from the title and shows where the poll will be answered', async () => {
    const { user } = renderDialog()

    await user.type(title(), '¿Qué técnica USDT?')

    expect(slug()).toHaveValue('que-tecnica-usdt')
    expect(screen.getByText('/api/polls/que-tecnica-usdt')).toBeInTheDocument()
  })

  it('stops following the title once the slug is edited by hand', async () => {
    const { user } = renderDialog()

    await user.type(title(), 'USDT tech')
    await user.clear(slug())
    await user.type(slug(), 'Rails2027!')
    await user.type(title(), ' round two')

    expect(slug()).toHaveValue('rails2027')
  })

  // The slug is re-slugified on every keystroke, which trims the trailing
  // dash before the next character lands: "usdt-tech" comes out "usdttech".
  // Typing a dash between two words should keep it.
  it.fails('lets the admin type a hyphenated slug by hand', async () => {
    const { user } = renderDialog()

    await user.type(slug(), 'usdt-tech')

    expect(slug()).toHaveValue('usdt-tech')
  })

  // Same cause as the slug above: "trc-20" comes out "trc20".
  it.fails('lets the admin type a hyphenated option id by hand', async () => {
    const { user } = renderDialog()

    await user.type(id(1), 'trc-20')

    expect(id(1)).toHaveValue('trc-20')
  })

  it('derives an option id from its label until the id is edited by hand', async () => {
    const { user } = renderDialog()

    await user.type(label(1), 'Lightning Network')
    expect(id(1)).toHaveValue('lightning-network')

    await user.clear(id(1))
    await user.type(id(1), 'ln')
    await user.type(label(1), ' (BOLT)')

    expect(id(1)).toHaveValue('ln')
  })

  it('cannot be saved without a title and two labelled options', async () => {
    const { user } = renderDialog()

    expect(publish()).toBeDisabled()
    expect(saveDraft()).toBeDisabled()
    await user.type(title(), 'USDT tech')
    await user.type(label(1), 'Tron')
    expect(publish()).toBeDisabled()
    await user.type(label(2), 'RGB')

    expect(publish()).toBeEnabled()
    expect(saveDraft()).toBeEnabled()
  })

  it('refuses two options that share an id', async () => {
    const sent = respond('post', POLLS, existing())
    const { user } = renderDialog()
    await fillMinimal(user)

    await user.clear(id(2))
    await user.type(id(2), 'tron')

    expect(publish()).toBeDisabled()
    await user.click(publish())
    await settle()
    expect(sent).toHaveLength(0)
  })

  it('publishes the poll as open with its options in order', async () => {
    const sent = respond('post', POLLS, existing())
    const { user, onSaved, onOpenChange } = renderDialog()
    await fillMinimal(user)
    await user.type(screen.getByLabelText('Description'), '  Which rail?  ')
    await user.click(
      screen.getByRole('switch', { name: 'Allow a custom answer' })
    )

    await user.click(publish())

    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    expect(sent.map(r => r.body)).toEqual([
      {
        title: 'USDT tech',
        slug: 'usdt-tech',
        description: 'Which rail?',
        type: 'RANKING',
        options: [
          { id: 'tron', label: 'Tron' },
          { id: 'rgb', label: 'RGB' }
        ],
        allowCustom: true,
        updatable: true,
        status: 'OPEN'
      }
    ])
    expect(toast.success).toHaveBeenCalledWith('Poll published')
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('saves a draft without opening it to voters', async () => {
    const sent = respond('post', POLLS, existing({ status: 'DRAFT' }))
    const { user, onSaved } = renderDialog()
    await fillMinimal(user)

    await user.click(saveDraft())

    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    expect(sent[0].body).toMatchObject({ status: 'DRAFT', description: null })
    expect(toast.success).toHaveBeenCalledWith('Draft created')
  })

  it('sends the options in the order the admin arranged them', async () => {
    const sent = respond('post', POLLS, existing())
    const { user, onSaved } = renderDialog()
    await fillMinimal(user)
    await user.click(screen.getByRole('button', { name: 'Add option' }))
    await user.type(label(3), 'Liquid')

    // Liquid up to second, then Tron down to second: Liquid, Tron, RGB.
    await user.click(screen.getAllByRole('button', { name: 'Move up' })[2])
    await user.click(screen.getAllByRole('button', { name: 'Move down' })[0])
    await user.click(publish())

    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    expect(sent[0].body).toMatchObject({
      options: [
        { id: 'liquid', label: 'Liquid' },
        { id: 'tron', label: 'Tron' },
        { id: 'rgb', label: 'RGB' }
      ]
    })
  })

  it('cannot move the first option up or the last one down', async () => {
    renderDialog()

    expect(screen.getAllByRole('button', { name: 'Move up' })[0]).toBeDisabled()
    expect(
      screen.getAllByRole('button', { name: 'Move down' }).at(-1)
    ).toBeDisabled()
  })

  it('never lets a choice poll drop below two options', async () => {
    const { user } = renderDialog()
    const removers = () =>
      screen.getAllByRole('button', { name: 'Remove option' })

    expect(removers().every(button => button.hasAttribute('disabled'))).toBe(
      true
    )
    await user.click(screen.getByRole('button', { name: 'Add option' }))
    await user.type(label(3), 'Liquid')
    await user.click(removers()[2])

    expect(screen.queryByLabelText('Option 3 label')).toBeNull()
    expect(removers().every(button => button.hasAttribute('disabled'))).toBe(
      true
    )
  })

  it('asks a free-text question with no options and no custom answer', async () => {
    const sent = respond('post', POLLS, existing({ type: 'TEXT' }))
    const { user, onSaved } = renderDialog()
    await user.type(label(1), 'Left over from a choice poll')
    await user.click(
      screen.getByRole('switch', { name: 'Allow a custom answer' })
    )

    await user.click(type(/Free text/))

    expect(screen.queryByLabelText('Option 1 label')).toBeNull()
    expect(
      screen.queryByRole('switch', { name: 'Allow a custom answer' })
    ).toBeNull()
    await user.type(title(), 'What should we build next?')
    await user.click(publish())

    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    expect(sent[0].body).toMatchObject({
      type: 'TEXT',
      options: [],
      allowCustom: false
    })
  })

  it('creates a one-time poll when Updatable is switched off', async () => {
    const sent = respond('post', POLLS, existing())
    const { user, onSaved } = renderDialog()
    await fillMinimal(user)
    await user.click(type(/Multiple choice/))
    await user.click(screen.getByRole('switch', { name: 'Updatable' }))

    await user.click(publish())

    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    expect(sent[0].body).toMatchObject({
      type: 'SINGLE_CHOICE',
      updatable: false
    })
  })

  it('keeps the form open with the server reason when the slug is taken', async () => {
    respondError('post', POLLS, 409, 'A poll with this slug already exists')
    const { user, onSaved, onOpenChange } = renderDialog()
    await fillMinimal(user)

    await user.click(publish())

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        'A poll with this slug already exists'
      )
    )
    expect(onSaved).not.toHaveBeenCalled()
    expect(onOpenChange).not.toHaveBeenCalled()
    expect(toast.success).not.toHaveBeenCalled()
    expect(title()).toHaveValue('USDT tech')
  })

  it('cannot be published twice while the request is in flight', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => (release = resolve))
    let requests = 0
    server.use(
      http.post(`*${POLLS}`, async () => {
        requests += 1
        await gate
        return HttpResponse.json(existing())
      })
    )
    const { user, onSaved } = renderDialog()
    await fillMinimal(user)

    await user.click(publish())

    await waitFor(() => expect(publish()).toBeDisabled())
    expect(saveDraft()).toBeDisabled()
    await user.click(publish())
    await user.click(saveDraft())
    release()

    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    expect(requests).toBe(1)
  })
})

describe('PollFormDialog — editing a poll', () => {
  it('saves the changes without touching the poll status', async () => {
    const sent = respond('patch', `${POLLS}/p1`, existing())
    const { user, onSaved, onOpenChange } = renderDialog(existing())

    expect(
      screen.getByRole('heading', { name: 'Edit poll' })
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Publish' })).toBeNull()
    await user.clear(screen.getByLabelText('Description'))
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1))
    expect(sent).toHaveLength(1)
    expect(sent[0].body).toEqual({
      title: 'USDT tech',
      slug: 'usdt-tech',
      description: null,
      type: 'RANKING',
      options: [
        { id: 'tron', label: 'Tron' },
        { id: 'rgb', label: 'RGB' },
        { id: 'liquid', label: 'Liquid' }
      ],
      allowCustom: true,
      updatable: true
    })
    expect(toast.success).toHaveBeenCalledWith('Poll saved')
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('keeps the slug when the title of an existing poll changes', async () => {
    const { user } = renderDialog(existing())

    await user.type(title(), ' v2')

    expect(slug()).toHaveValue('usdt-tech')
  })

  it('keeps an option id when its label is reworded', async () => {
    const { user } = renderDialog(existing())

    await user.clear(label(1))
    await user.type(label(1), 'Tron (TRC-20)')

    expect(id(1)).toHaveValue('tron')
  })

  it('locks the type and the option ids once the poll has responses', async () => {
    const { user } = renderDialog(existing({ responseCount: 3 }))

    expect(
      screen.getByText(/Ids locked — poll\s+has responses/)
    ).toBeInTheDocument()
    expect(type(/Free text/)).toBeDisabled()
    expect(id(1)).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Add option' })).toBeDisabled()
    expect(
      screen
        .getAllByRole('button', { name: 'Remove option' })
        .every(button => button.hasAttribute('disabled'))
    ).toBe(true)
    // Wording and order can still change: they do not invalidate answers.
    await user.clear(label(1))
    await user.type(label(1), 'Tron (TRC-20)')
    expect(label(1)).toHaveValue('Tron (TRC-20)')
    expect(
      screen.getAllByRole('button', { name: 'Move down' })[0]
    ).toBeEnabled()
  })

  it('leaves an unanswered poll fully editable', () => {
    renderDialog(existing())

    expect(screen.queryByText(/Ids locked/)).toBeNull()
    expect(type(/Free text/)).toBeEnabled()
    expect(id(1)).toBeEnabled()
  })
})
