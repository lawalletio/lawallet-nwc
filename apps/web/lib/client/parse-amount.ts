/**
 * Amounts typed or pasted by a person. `null` means empty, or that what was
 * written cannot be told for certain: the form shows it and does not go on.
 */

function read(text: string, thousands: '.' | ',', decimals: '.' | ',') {
  const match = new RegExp(
    `^(\\d+|[1-9]\\d{0,2}(?:\\${thousands}\\d{3})+)(?:\\${decimals}(\\d{1,2}))?$`
  ).exec(text)
  if (!match) return null
  const value = Number(
    `${match[1].replaceAll(thousands, '')}.${match[2] ?? '0'}`
  )
  return value <= Number.MAX_SAFE_INTEGER ? value : null
}

/** Without the currency, nor the spaces of "20 000". */
const digitsOf = (text: string, currency: RegExp) =>
  text
    .replace(currency, '')
    .trim()
    .replace(/^\d{1,3}(?:\s\d{3})+(?!\d)/, group => group.replace(/\s/g, ''))

/**
 * Pesos as Argentina writes them: "20.000", "20.000,50". The other way round is
 * taken when it can only mean one thing ("20,000.50", and "20000.50" from a
 * keyboard with no comma). "20,000" is 20 here and 20 thousand elsewhere.
 */
export function parseArs(text: string): number | null {
  const typed = digitsOf(text.replace(/^\s*(?:ARS|\$)/i, ''), /ARS\s*$/i)
  const value = read(typed, '.', ',')
  if (value !== null || /^\d{1,3},\d{3}$/.test(typed)) return value
  return read(typed, ',', '.')
}

/** Sats have no decimals: a separator is only good for groups of three. */
export function parseSats(text: string): number | null {
  const typed = digitsOf(text, /sats?\s*$/i)
  if (/[.,]\d{1,2}$/.test(typed)) return null
  return read(typed, '.', ',') ?? read(typed, ',', '.')
}
