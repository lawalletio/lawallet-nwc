import { afterEach, describe, expect, it, vi } from 'vitest'
import { copyText } from '@/components/ui/copy-text'

function stubClipboard(clipboard: unknown) {
  Object.defineProperty(navigator, 'clipboard', {
    value: clipboard,
    configurable: true
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('copyText', () => {
  it('writes through the async clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    stubClipboard({ writeText })

    await expect(copyText('lnbc1')).resolves.toBe(true)
    expect(writeText).toHaveBeenCalledWith('lnbc1')
  })

  it('resolves false, never throws, when the write is refused', async () => {
    stubClipboard({
      writeText: vi.fn().mockRejectedValue(new Error('denied'))
    })

    await expect(copyText('lnbc1')).resolves.toBe(false)
  })

  it('falls back to a hidden textarea where the async clipboard is missing', async () => {
    stubClipboard(undefined)
    let selected = ''
    document.execCommand = vi.fn(() => {
      selected = (document.querySelector('textarea') as HTMLTextAreaElement)
        .value
      return true
    })

    await expect(copyText('lnbc1')).resolves.toBe(true)
    expect(selected).toBe('lnbc1')
    expect(document.querySelector('textarea')).toBeNull()
  })

  it('reports a fallback that did not copy', async () => {
    stubClipboard(undefined)
    document.execCommand = vi.fn(() => false)

    await expect(copyText('lnbc1')).resolves.toBe(false)
  })

  it('leaves no textarea behind when the fallback throws', async () => {
    stubClipboard(undefined)
    document.execCommand = vi.fn(() => {
      throw new Error('not allowed')
    })

    await expect(copyText('nsec1secret')).resolves.toBe(false)
    expect(document.querySelector('textarea')).toBeNull()
  })

  it('copies from inside the open dialog, and gives focus back', async () => {
    stubClipboard(undefined)
    document.body.innerHTML =
      '<div role="dialog"><button type="button">Copy</button></div>'
    const button = document.querySelector('button') as HTMLButtonElement
    button.focus()
    let host: Element | null = null
    document.execCommand = vi.fn(() => {
      // A dialog's focus trap pulls focus back from anything outside it.
      host = (document.querySelector('textarea') as Element).closest(
        '[role="dialog"]'
      )
      return true
    })

    await expect(copyText('nsec1secret')).resolves.toBe(true)
    expect(host).toBe(document.querySelector('[role="dialog"]'))
    expect(document.querySelector('textarea')).toBeNull()
    expect(document.activeElement).toBe(button)
  })

  it('does not claim a copy when the textarea could not take focus', async () => {
    stubClipboard(undefined)
    // What a focus trap does to an element it does not own. `execCommand`
    // answers true all the same, having copied nothing.
    vi.spyOn(HTMLTextAreaElement.prototype, 'focus').mockImplementation(
      () => {}
    )
    vi.spyOn(HTMLTextAreaElement.prototype, 'select').mockImplementation(
      () => {}
    )
    document.execCommand = vi.fn(() => true)

    await expect(copyText('nsec1secret')).resolves.toBe(false)
    expect(document.execCommand).not.toHaveBeenCalled()
  })
})
