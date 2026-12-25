import { useEffect, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  JWT,
  resetHarness,
  respond,
  respondError
} from '@/tests/helpers/client-hooks'

vi.mock('@/components/admin/auth-context', async () =>
  (await import('@/tests/helpers/client-hooks')).authContextMock()
)

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }))
vi.mock('sonner', () => ({ toast }))

import {
  SETTING_DEBOUNCE_MS,
  SettingInputGroup,
  SettingSwitch,
  SettingTextInput,
  useDebouncedCallback,
  useSaveStatus,
  useSettingSaver
} from '@/components/admin/settings/auto-save-controls'
import { clearApiCache } from '@/lib/client/hooks/use-api'
import { useSettings } from '@/lib/client/hooks/use-settings'

type Save = (value: string) => Promise<void>

function TextField({
  save,
  initial = '',
  isInvalidValue
}: {
  save: Save
  initial?: string
  isInvalidValue?: (value: string) => boolean
}) {
  const [value, setValue] = useState(initial)
  return (
    <SettingTextInput
      aria-label="Community name"
      value={value}
      onValueChange={setValue}
      save={save}
      isInvalidValue={isInvalidValue}
      invalid={isInvalidValue?.(value)}
    />
  )
}

/** A field the way the settings tabs use it: empty at mount, filled when the settings load. */
function HydratedField({ save, stored }: { save: Save; stored: string }) {
  const [value, setValue] = useState('')
  // eslint-disable-next-line react-hooks/set-state-in-effect -- the tabs do this
  useEffect(() => setValue(stored), [stored])
  return (
    <SettingTextInput
      aria-label="Community name"
      value={value}
      onValueChange={setValue}
      save={save}
    />
  )
}

function AddressField({ save }: { save: Save }) {
  const [value, setValue] = useState('')
  return (
    <SettingTextInput
      suggestLightningAddress
      placeholder="Payment address"
      value={value}
      onValueChange={setValue}
      save={save}
    />
  )
}

function GroupField({ save }: { save: Save }) {
  const [value, setValue] = useState('')
  return (
    <SettingInputGroup
      aria-label="Telegram"
      prefix="t.me/"
      suffix="handle"
      value={value}
      onValueChange={setValue}
      save={save}
    />
  )
}

function Toggle({
  save,
  disabled
}: {
  save: (checked: boolean) => Promise<void>
  disabled?: boolean
}) {
  const [checked, setChecked] = useState(false)
  return (
    <SettingSwitch
      aria-label="Maintenance"
      checked={checked}
      onCheckedChange={setChecked}
      save={save}
      disabled={disabled}
    />
  )
}

/** A save the test settles by hand. */
function pendingSave<T>() {
  let resolve!: () => void
  let reject!: (error: Error) => void
  const save = vi.fn(
    (_value: T) =>
      new Promise<void>((res, rej) => {
        resolve = res
        reject = rej
      })
  )
  return {
    save,
    resolve: () => act(async () => resolve()),
    reject: (error: Error) => act(async () => reject(error))
  }
}

const field = (name = 'Community name') => screen.getByRole('textbox', { name })

/**
 * user-event cannot type while timers are faked, so the tests that measure
 * the debounce window edit the field directly and move the clock by hand.
 */
function edit(value: string, name?: string) {
  fireEvent.change(field(name), { target: { value } })
}

const elapse = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })

beforeEach(() => {
  vi.clearAllMocks()
  clearApiCache()
  resetHarness()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('SettingTextInput', () => {
  it('waits for a pause in typing, then saves once with the final value', async () => {
    vi.useFakeTimers()
    const save = vi.fn(async () => {})
    render(<TextField save={save} />)

    edit('La')
    await elapse(SETTING_DEBOUNCE_MS - 1)
    edit('La Crypta')
    await elapse(SETTING_DEBOUNCE_MS - 1)
    expect(save).not.toHaveBeenCalled()

    await elapse(1)
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith('La Crypta')
  })

  it('saves at once when the field is left, and not again when the pause ends', async () => {
    vi.useFakeTimers()
    const save = vi.fn(async () => {})
    render(<TextField save={save} />)

    edit('La Crypta')
    fireEvent.blur(field())
    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith('La Crypta')

    await elapse(SETTING_DEBOUNCE_MS * 2)
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('saves nothing when the field is left untouched or typed back to its saved value', async () => {
    const user = userEvent.setup()
    const save = vi.fn(async () => {})
    render(<TextField save={save} initial="La Crypta" />)

    await user.click(field())
    await user.tab()
    await user.type(field(), 'x{Backspace}')
    await user.tab()

    expect(field()).toHaveValue('La Crypta')
    expect(save).not.toHaveBeenCalled()
  })

  it('saves the original value when it is typed back after another one was saved', async () => {
    const user = userEvent.setup()
    const save = vi.fn(async () => {})
    render(<TextField save={save} initial="La Crypta" />)

    await user.type(field(), '!')
    await user.tab()
    expect(await screen.findByLabelText('Saved')).toBeInTheDocument()
    await user.type(field(), '{Backspace}')
    await user.tab()

    expect(save.mock.calls).toEqual([['La Crypta!'], ['La Crypta']])
  })

  it('saves the original value when it is typed back while another one is being saved', async () => {
    const user = userEvent.setup()
    const { save, resolve } = pendingSave<string>()
    render(<TextField save={save} initial="Old name" />)

    await user.type(field(), '!')
    await user.tab()
    await user.type(field(), '{Backspace}')
    await user.tab()
    await resolve()

    expect(save.mock.calls).toEqual([['Old name!'], ['Old name']])
  })

  it('sends the original value after a failed save, which may have been stored', async () => {
    const user = userEvent.setup()
    const save = vi
      .fn<Save>()
      .mockRejectedValueOnce(new Error('No answer'))
      .mockResolvedValue(undefined)
    render(<TextField save={save} initial="Old name" />)

    await user.type(field(), '!')
    await user.tab()
    await waitFor(() => expect(toast.error).toHaveBeenCalled())
    await user.type(field(), '{Backspace}')
    await user.tab()

    expect(save.mock.calls).toEqual([['Old name!'], ['Old name']])
  })

  // A save sends the other settings on screen along (a price goes with its
  // payment address), so one from an earlier render would write old ones back.
  it('saves through the callback of the last render, not of the one that was typed in', async () => {
    vi.useFakeTimers()
    const withOldAddress = vi.fn(async () => {})
    const withNewAddress = vi.fn(async () => {})
    const { rerender } = render(<TextField save={withOldAddress} />)

    edit('La Crypta')
    rerender(<TextField save={withNewAddress} />)
    await elapse(SETTING_DEBOUNCE_MS)

    expect(withNewAddress).toHaveBeenCalledExactlyOnceWith('La Crypta')
    expect(withOldAddress).not.toHaveBeenCalled()
  })

  it('saves a Lightning address at once when its field is left', () => {
    vi.useFakeTimers()
    const save = vi.fn(async () => {})
    render(<AddressField save={save} />)
    const address = screen.getByPlaceholderText('Payment address')

    fireEvent.focus(address)
    fireEvent.change(address, { target: { value: 'admin@getalby.com' } })
    expect(save).not.toHaveBeenCalled()
    fireEvent.blur(address)

    expect(save).toHaveBeenCalledExactlyOnceWith('admin@getalby.com')
  })

  it('saves a pending edit when the screen is left', async () => {
    vi.useFakeTimers()
    const save = vi.fn(async () => {})
    const { unmount } = render(<TextField save={save} />)
    edit('La Crypta')

    unmount()
    expect(save).toHaveBeenCalledExactlyOnceWith('La Crypta')

    await elapse(SETTING_DEBOUNCE_MS)
    expect(save).toHaveBeenCalledTimes(1)
  })

  it('keeps an invalid value local and flags the field instead of saving it', async () => {
    const user = userEvent.setup()
    const save = vi.fn(async () => {})
    render(<TextField save={save} isInvalidValue={v => v.includes(' ')} />)

    await user.type(field(), 'not valid')
    await user.tab()

    expect(save).not.toHaveBeenCalled()
    expect(field()).toHaveAttribute('aria-invalid', 'true')
    expect(field()).toHaveValue('not valid')
  })

  it('shows saving while the request is out, then saved, then goes quiet', async () => {
    vi.useFakeTimers()
    const { save, resolve } = pendingSave<string>()
    render(<TextField save={save} />)

    edit('La Crypta')
    fireEvent.blur(field())
    expect(screen.getByLabelText('Saving')).toBeInTheDocument()
    expect(screen.queryByLabelText('Saved')).toBeNull()

    await resolve()
    expect(screen.getByLabelText('Saved')).toBeInTheDocument()
    expect(screen.queryByLabelText('Saving')).toBeNull()

    await elapse(1500)
    expect(screen.queryByLabelText('Saved')).toBeNull()
  })

  it('drops the saved mark as soon as the admin types again', async () => {
    const user = userEvent.setup()
    const save = vi.fn(async () => {})
    render(<TextField save={save} />)
    await user.type(field(), 'La Crypta')
    await user.tab()
    expect(await screen.findByLabelText('Saved')).toBeInTheDocument()

    await user.type(field(), '!')

    expect(screen.queryByLabelText('Saved')).toBeNull()
  })

  it("shows the server's error when the save fails, never a saved mark, and keeps what was typed", async () => {
    const user = userEvent.setup()
    const { save, reject } = pendingSave<string>()
    render(<TextField save={save} />)

    await user.type(field(), 'La Crypta')
    await user.tab()
    await reject(new Error('Community name is too long'))

    expect(toast.error).toHaveBeenCalledWith('Community name is too long')
    expect(toast.success).not.toHaveBeenCalled()
    expect(screen.queryByLabelText('Saved')).toBeNull()
    expect(screen.queryByLabelText('Saving')).toBeNull()
    expect(field()).toHaveValue('La Crypta')
  })

  it('tries the same value again after a failed save', async () => {
    const user = userEvent.setup()
    const save = vi
      .fn<Save>()
      .mockRejectedValueOnce(new Error('Database unavailable'))
      .mockResolvedValue(undefined)
    render(<TextField save={save} />)
    await user.type(field(), 'La Crypta')
    await user.tab()
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Database unavailable')
    )

    await user.type(field(), 'x{Backspace}')
    await user.tab()

    expect(save).toHaveBeenCalledTimes(2)
    expect(save).toHaveBeenLastCalledWith('La Crypta')
    expect(await screen.findByLabelText('Saved')).toBeInTheDocument()
  })

  it('falls back to a generic message when the failure carries none', async () => {
    const user = userEvent.setup()
    const save = vi.fn<Save>().mockRejectedValue('boom')
    render(<TextField save={save} />)

    await user.type(field(), 'La Crypta')
    await user.tab()

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Failed to save setting')
    )
  })

  it('saves an empty value when a field filled in from the loaded settings is cleared', async () => {
    const user = userEvent.setup()
    const save = vi.fn(async () => {})
    render(<HydratedField save={save} stored="La Crypta" />)
    expect(field()).toHaveValue('La Crypta')

    await user.clear(field())
    await user.tab()

    expect(save).toHaveBeenCalledWith('')
  })

  it('sends nothing when a loaded value is typed back before the pause', async () => {
    const user = userEvent.setup()
    const save = vi.fn(async () => {})
    render(<HydratedField save={save} stored="La Crypta" />)

    await user.type(field(), 'x{Backspace}')
    await user.tab()

    expect(save).not.toHaveBeenCalled()
  })

  it('saves an edit to a field filled in from the loaded settings', async () => {
    const user = userEvent.setup()
    const save = vi.fn(async () => {})
    render(<HydratedField save={save} stored="La Crypta" />)

    await user.type(field(), ' BA')
    await user.tab()

    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith('La Crypta BA')
  })
})

describe('SettingInputGroup', () => {
  it('shows its prefix and suffix and saves the typed value after the pause', async () => {
    vi.useFakeTimers()
    const save = vi.fn(async () => {})
    render(<GroupField save={save} />)

    expect(screen.getByText('t.me/')).toBeInTheDocument()
    expect(screen.getByText('handle')).toBeInTheDocument()
    edit('lacrypta', 'Telegram')
    await elapse(SETTING_DEBOUNCE_MS)

    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith('lacrypta')
    expect(screen.getByLabelText('Saved')).toBeInTheDocument()
  })

  it('saves at once when the field is left', () => {
    vi.useFakeTimers()
    const save = vi.fn(async () => {})
    render(<GroupField save={save} />)

    edit('lacrypta', 'Telegram')
    expect(save).not.toHaveBeenCalled()
    fireEvent.blur(field('Telegram'))

    expect(save).toHaveBeenCalledExactlyOnceWith('lacrypta')
  })

  it("shows the server's error on a failed save and no saved mark", async () => {
    const user = userEvent.setup()
    const save = vi.fn<Save>().mockRejectedValue(new Error('Handle rejected'))
    render(<GroupField save={save} />)

    await user.type(field('Telegram'), 'lacrypta')
    await user.tab()

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('Handle rejected')
    )
    expect(screen.queryByLabelText('Saved')).toBeNull()
  })
})

describe('SettingSwitch', () => {
  it('saves the new state the moment it is toggled', async () => {
    const user = userEvent.setup()
    const save = vi.fn(async () => {})
    render(<Toggle save={save} />)

    await user.click(screen.getByRole('switch', { name: 'Maintenance' }))

    expect(save).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledWith(true)
    expect(screen.getByRole('switch', { name: 'Maintenance' })).toBeChecked()
  })

  it('cannot be toggled again while its save is in flight', async () => {
    const user = userEvent.setup()
    const { save, resolve } = pendingSave<boolean>()
    render(<Toggle save={save} />)
    const toggle = screen.getByRole('switch', { name: 'Maintenance' })

    await user.click(toggle)
    expect(toggle).toBeDisabled()
    await user.click(toggle)
    expect(save).toHaveBeenCalledTimes(1)

    await resolve()
    expect(toggle).toBeEnabled()
    expect(toggle).toBeChecked()
  })

  it("puts the switch back and shows the server's error when the save fails", async () => {
    const user = userEvent.setup()
    const { save, reject } = pendingSave<boolean>()
    render(<Toggle save={save} />)
    const toggle = screen.getByRole('switch', { name: 'Maintenance' })

    await user.click(toggle)
    expect(toggle).toBeChecked()
    await reject(new Error('Only admins can enable maintenance'))

    expect(toggle).not.toBeChecked()
    expect(toggle).toBeEnabled()
    expect(toast.error).toHaveBeenCalledWith(
      'Only admins can enable maintenance'
    )
    expect(toast.success).not.toHaveBeenCalled()
  })

  it('saves nothing while disabled by its owner', async () => {
    const user = userEvent.setup()
    const save = vi.fn(async () => {})
    render(<Toggle save={save} disabled />)

    await user.click(screen.getByRole('switch', { name: 'Maintenance' }))

    expect(save).not.toHaveBeenCalled()
  })
})

describe('useSettingSaver', () => {
  it('posts only the keys it is given, with the session token', async () => {
    const posts = respond('post', '/api/settings', {})
    const { result } = renderHook(() => useSettingSaver())

    await act(() => result.current({ community_name: 'La Crypta' }))

    expect(posts).toEqual([
      {
        method: 'POST',
        path: '/api/settings',
        body: { community_name: 'La Crypta' },
        authorization: `Bearer ${JWT}`
      }
    ])
  })

  it('makes other readers of the settings load the saved value', async () => {
    const gets = respond('get', '/api/settings', seen =>
      seen.length === 1
        ? { community_name: 'Before' }
        : { community_name: 'La Crypta' }
    )
    respond('post', '/api/settings', {})
    const { result } = renderHook(() => ({
      save: useSettingSaver(),
      settings: useSettings()
    }))
    await waitFor(() =>
      expect(result.current.settings.data?.community_name).toBe('Before')
    )

    await act(() => result.current.save({ community_name: 'La Crypta' }))

    await waitFor(() =>
      expect(result.current.settings.data?.community_name).toBe('La Crypta')
    )
    expect(gets).toHaveLength(2)
  })

  it("rejects with the server's message when the save is refused", async () => {
    respondError('post', '/api/settings', 400, 'Domain is not valid')
    const { result } = renderHook(() => useSettingSaver())

    let failure: unknown
    await act(async () => {
      failure = await result.current({ domain: 'nope' }).catch(e => e)
    })

    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toBe('Domain is not valid')
  })
})

describe('useSaveStatus', () => {
  it('goes saving, saved, then idle around a successful save', async () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useSaveStatus())
    let finish!: () => void

    act(() => {
      void result.current.run(
        () => new Promise<void>(resolve => (finish = resolve))
      )
    })
    expect(result.current.status).toBe('saving')

    await act(async () => finish())
    expect(result.current.status).toBe('saved')

    await elapse(1500)
    expect(result.current.status).toBe('idle')
  })

  it("reports a failed save as an error with the server's message, not as saved", async () => {
    const { result } = renderHook(() => useSaveStatus())

    await act(() =>
      result.current.run(async () => {
        throw new Error('Relay list rejected')
      })
    )

    expect(result.current.status).toBe('error')
    expect(toast.error).toHaveBeenCalledWith('Relay list rejected')
  })
})

describe('a save that ends after its owner is gone', () => {
  it.each([
    [
      'a field',
      (save: () => Promise<void>) => (
        <SettingTextInput
          aria-label="field"
          value=""
          onValueChange={() => {}}
          save={save}
        />
      )
    ],
    ['a section', (save: () => Promise<void>) => <Section save={save} />]
  ])('leaves no timer behind: %s', async (_, element) => {
    vi.useFakeTimers()
    let finish = () => {}
    const save = vi.fn(() => new Promise<void>(resolve => (finish = resolve)))
    const { unmount } = render(element(save))
    fireEvent.change(screen.getByLabelText('field'), { target: { value: 'a' } })
    unmount()
    expect(save).toHaveBeenCalledTimes(1)

    await act(async () => finish())

    expect(vi.getTimerCount()).toBe(0)
  })

  function Section({ save }: { save: () => Promise<void> }) {
    const { run } = useSaveStatus()
    return <input aria-label="field" onChange={() => void run(save)} />
  }
})

describe('useDebouncedCallback', () => {
  it('runs once with the latest arguments after the delay', async () => {
    vi.useFakeTimers()
    const fn = vi.fn()
    const { result } = renderHook(() => useDebouncedCallback(fn, 200))

    act(() => {
      result.current('a')
      result.current('b')
    })
    await elapse(199)
    expect(fn).not.toHaveBeenCalled()

    await elapse(1)
    expect(fn).toHaveBeenCalledTimes(1)
    expect(fn).toHaveBeenCalledWith('b')
  })

  // The relay and media server lists save through it.
  it('saves a pending edit when its owner unmounts', async () => {
    vi.useFakeTimers()
    const fn = vi.fn()
    const { result, unmount } = renderHook(() => useDebouncedCallback(fn, 200))
    act(() => result.current('a'))

    unmount()
    expect(fn).toHaveBeenCalledExactlyOnceWith('a')

    await elapse(400)
    expect(fn).toHaveBeenCalledTimes(1)
  })
})
