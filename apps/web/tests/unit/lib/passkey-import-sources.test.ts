import { describe, expect, it } from 'vitest'
import {
  parsePasskeyImportSources,
  passkeyImportSourcesSchema
} from '@/lib/passkey-import-sources'

describe('configured passkey sources', () => {
  const sources = Array.from({ length: 8 }, (_, i) => ({
    label: `App ${i}`,
    rpId: `app${i}.example`
  }))
  it('does not impose the ROR origin-label limit on the client source directory', () => {
    expect(passkeyImportSourcesSchema.parse(sources)).toHaveLength(8)
  })
  it('still refuses duplicate RP IDs', () => {
    expect(
      passkeyImportSourcesSchema.safeParse([...sources, sources[0]]).success
    ).toBe(false)
  })
  it.each([
    ['https://signer.example/#/iframe', true],
    ['http://signer.example', false],
    ['https://user:pass@signer.example', false]
  ])('accepts %s as a signing frame: %s', (iframeUrl, success) => {
    expect(
      passkeyImportSourcesSchema.safeParse([{ ...sources[0], iframeUrl }])
        .success
    ).toBe(success)
  })
})

describe('PASSKEY_IMPORT_SOURCES', () => {
  it.each([undefined, null, '', '  '])('%j means no sources', raw => {
    expect(parsePasskeyImportSources(raw)).toEqual([])
  })
  it('parses a JSON list and leaves a parsed value alone', () => {
    const list = [{ label: 'App', rpId: 'app.example' }]
    expect(parsePasskeyImportSources(JSON.stringify(list))).toEqual(list)
    expect(parsePasskeyImportSources(list)).toBe(list)
  })
  it('lets the schema reject broken JSON instead of hiding it', () => {
    const value = parsePasskeyImportSources('[{')
    expect(passkeyImportSourcesSchema.safeParse(value).success).toBe(false)
  })
})
