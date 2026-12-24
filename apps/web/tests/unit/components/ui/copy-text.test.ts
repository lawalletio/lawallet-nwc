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
})
