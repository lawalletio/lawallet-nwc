import { describe, it, expect } from 'vitest'
import { z } from 'zod'
import {
  validateBody,
  validateQuery,
  validateParams,
  JsonParseError
} from '@/lib/validation/middleware'
import { PayloadTooLargeError, ValidationError } from '@/types/server/errors'

describe('Validation Middleware', () => {
  const testSchema = z.object({
    name: z.string().min(1),
    age: z.number().optional()
  })

  describe('validateBody', () => {
    it('parses valid JSON body', async () => {
      const request = new Request('http://localhost', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Alice' })
      })
      const result = await validateBody(request, testSchema)
      expect(result).toEqual({ name: 'Alice' })
    })

    it('parses body with optional fields', async () => {
      const request = new Request('http://localhost', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Alice', age: 30 })
      })
      const result = await validateBody(request, testSchema)
      expect(result).toEqual({ name: 'Alice', age: 30 })
    })

    const oversized = (bytes: number) =>
      new Request('http://localhost', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'x'.repeat(bytes) })
      })

    it('refuses a body over the JSON limit by default', async () => {
      // REQUEST_MAX_JSON_SIZE defaults to 100 KB.
      await expect(
        validateBody(oversized(150 * 1024), testSchema)
      ).rejects.toBeInstanceOf(PayloadTooLargeError)
    })

    it('accepts a bigger body only when the caller passes a larger limit', async () => {
      const result = await validateBody(oversized(150 * 1024), testSchema, {
        maxBodySize: 200 * 1024
      })
      expect(result.name).toHaveLength(150 * 1024)
      await expect(
        validateBody(oversized(250 * 1024), testSchema, {
          maxBodySize: 200 * 1024
        })
      ).rejects.toBeInstanceOf(PayloadTooLargeError)
    })

    it('throws ValidationError for invalid body', async () => {
      const request = new Request('http://localhost', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: '' })
      })
      await expect(validateBody(request, testSchema)).rejects.toThrow(
        ValidationError
      )
    })

    it('throws ValidationError for missing required fields', async () => {
      const request = new Request('http://localhost', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      })
      await expect(validateBody(request, testSchema)).rejects.toThrow(
        ValidationError
      )
    })

    it('throws JsonParseError for malformed JSON', async () => {
      const createMalformedRequest = () =>
        new Request('http://localhost', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{"name": "Alice"'
        })

      const error = (await validateBody(
        createMalformedRequest(),
        testSchema
      ).catch((e: unknown) => e)) as JsonParseError
      expect(error).toBeInstanceOf(JsonParseError)
      expect(error).toBeInstanceOf(ValidationError)
      expect(error.statusCode).toBe(400)
      expect(error.message).toBe('Malformed JSON in request body')
    })

    it('throws JsonParseError for truncated JSON array', async () => {
      const arraySchema = z.object({ pubkeys: z.array(z.string()) })
      const request = new Request('http://localhost', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{"pubkeys": ["abc", "def"'
      })
      const error = (await validateBody(request, arraySchema).catch(
        (e: unknown) => e
      )) as JsonParseError
      expect(error).toBeInstanceOf(JsonParseError)
      expect(error).toBeInstanceOf(ValidationError)
      expect(error.statusCode).toBe(400)
      expect(error.message).toBe('Malformed JSON in request body')
    })

    it('throws JsonParseError for empty body', async () => {
      const request = new Request('http://localhost', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: ''
      })
      const error = (await validateBody(request, testSchema).catch(
        (e: unknown) => e
      )) as JsonParseError
      expect(error).toBeInstanceOf(JsonParseError)
      expect(error).toBeInstanceOf(ValidationError)
      expect(error.statusCode).toBe(400)
    })

    it('re-throws non-SyntaxError exceptions', async () => {
      const request = Object.assign(
        new Request('http://localhost', { method: 'POST' }),
        { json: () => Promise.reject(new TypeError('Network error')) }
      )
      await expect(validateBody(request, testSchema)).rejects.toThrow(TypeError)
      await expect(validateBody(request, testSchema)).rejects.toThrow(
        'Network error'
      )
    })
  })

  describe('validateQuery', () => {
    const querySchema = z.object({
      page: z.string().optional(),
      limit: z.string().optional()
    })

    it('parses valid query parameters', () => {
      const result = validateQuery(
        'http://localhost?page=1&limit=10',
        querySchema
      )
      expect(result).toEqual({ page: '1', limit: '10' })
    })

    it('parses URL object', () => {
      const url = new URL('http://localhost?page=2')
      const result = validateQuery(url, querySchema)
      expect(result).toEqual({ page: '2' })
    })

    it('throws ValidationError for invalid query', () => {
      const strictSchema = z.object({
        amount: z.string().min(1, 'Missing amount')
      })
      expect(() => validateQuery('http://localhost', strictSchema)).toThrow(
        ValidationError
      )
    })
  })

  describe('validateParams', () => {
    const paramSchema = z.object({
      id: z.string().min(1)
    })

    it('parses valid params', () => {
      const result = validateParams({ id: 'abc123' }, paramSchema)
      expect(result).toEqual({ id: 'abc123' })
    })

    it('throws ValidationError for empty params', () => {
      expect(() => validateParams({ id: '' }, paramSchema)).toThrow(
        ValidationError
      )
    })

    it('throws ValidationError for missing params', () => {
      expect(() => validateParams({}, paramSchema)).toThrow(ValidationError)
    })
  })
})
