import { describe, expect, it } from 'vitest'
import { parseArs, parseSats } from '@/lib/client/parse-amount'

describe('parseArs', () => {
  it.each([
    ['10000', 10_000],
    ['20.000', 20_000],
    ['1.000.000', 1_000_000],
    ['10000,50', 10_000.5],
    ['20.000,5', 20_000.5],
    // A keyboard whose only separator is the dot.
    ['10000.50', 10_000.5],
    // Pasted from a page in English.
    ['20,000.50', 20_000.5],
    ['1,234,567', 1_234_567],
    // Pasted with the currency, or with spaces.
    [' $ 20.000,00 ', 20_000],
    ['ARS 20.000', 20_000],
    ['20.000 ARS', 20_000],
    ['1 234 567', 1_234_567],
    ['0', 0]
  ])('reads %j as %d pesos', (text, value) => {
    expect(parseArs(text)).toBe(value)
  })

  it.each([
    // 20 pesos here, 20 thousand in English.
    '20,000',
    '20.00.000',
    '2000.000',
    '0.500',
    '10000,505',
    '20.000.50',
    '1 5',
    '10.',
    '-10',
    '1e5',
    '$ 1a0',
    'ARS',
    '99999999999999999999',
    '',
    ' '
  ])('does not guess %j', text => {
    expect(parseArs(text)).toBeNull()
  })
})

describe('parseSats', () => {
  it.each([
    ['1000', 1000],
    ['1.000', 1000],
    ['1,000', 1000],
    ['1 000', 1000],
    ['1,234,567', 1_234_567],
    ['1.234.567 sats', 1_234_567],
    ['1 sat', 1],
    ['0', 0]
  ])('reads %j as %d sats', (text, value) => {
    expect(parseSats(text)).toBe(value)
  })

  it.each([
    '1.5',
    '1,5',
    '1000.00',
    '1,000.50',
    '1.000,5',
    '1.000,500',
    '0,500',
    '0.500',
    '0.001',
    '1000.',
    '2,1a00',
    '-5',
    '1e5',
    ''
  ])('does not guess %j', text => {
    expect(parseSats(text)).toBeNull()
  })
})
