/**
 * An absolute http(s) URL that carries no username or password.
 *
 * The `//` is checked on the text: `https:api.example.com` parses here, but a
 * browser on an https page resolves it against that page.
 */
export function isServerUrl(value: string): boolean {
  if (!/^https?:\/\//i.test(value)) return false
  try {
    const { username, password } = new URL(value)
    return !username && !password
  } catch {
    return false
  }
}

/** The server the operator pinned, when it is a usable server URL. */
export function pinnedServerUrl(): string | undefined {
  const url = process.env.OPENAPI_SERVER_URL?.trim()
  return url && isServerUrl(url) ? url : undefined
}
