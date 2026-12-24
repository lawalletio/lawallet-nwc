/**
 * Copy `text` to the clipboard. Resolves `false` instead of throwing, so a
 * caller can tell the user either way: `navigator.clipboard.writeText`
 * rejects on a denied permission and does not exist on an insecure origin
 * (plain http outside localhost), where the hidden-textarea route still works.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
    const textarea = document.createElement('textarea')
    textarea.value = text
    textarea.style.position = 'fixed'
    textarea.style.opacity = '0'
    document.body.appendChild(textarea)
    textarea.select()
    const copied = document.execCommand('copy')
    textarea.remove()
    return copied
  } catch {
    return false
  }
}
