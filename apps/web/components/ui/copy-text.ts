/**
 * Copy `text` to the clipboard. Resolves `false` instead of throwing, so a
 * caller can tell the user either way: `navigator.clipboard.writeText`
 * rejects on a denied permission and does not exist on an insecure origin
 * (plain http outside localhost), where the hidden-textarea route still works.
 */
export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text).then(
      () => true,
      () => false
    )
  }

  const focused = document.activeElement as HTMLElement | null
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.readOnly = true
  textarea.style.position = 'fixed'
  textarea.style.opacity = '0'
  // Inside the open dialog when there is one: its focus trap takes focus back
  // from anything outside it.
  const host =
    focused?.closest('[role="dialog"], [role="alertdialog"]') ?? document.body
  try {
    host.appendChild(textarea)
    textarea.focus()
    textarea.select()
    // Without focus the selection is not the document's, and `execCommand`
    // answers true having copied nothing.
    return document.activeElement === textarea && document.execCommand('copy')
  } catch {
    return false
  } finally {
    // The text may be a secret: it never outlives the call.
    textarea.remove()
    focused?.focus()
  }
}
