/**
 * Shared SSE event type definitions. Kept in a client-safe module (no server
 * imports) so both `lib/events/event-bus.ts` (server) and
 * `lib/client/hooks/use-sse.ts` (client) can share the same source of truth.
 */

export type SSEEventType =
  | 'addresses:updated'
  | 'cards:updated'
  | 'designs:updated'
  | 'settings:updated'
  | 'invoices:updated'
  | 'users:updated'
  | 'activity:new'
  | 'listener:updated'
  | 'remote-wallet-forwarding:updated'
  | 'remote-wallet-notifications:updated'
  | 'vouchers:updated'
  | 'swaps:updated'
  | 'withdraw-links:updated'

export interface SSEEvent {
  type: SSEEventType
  timestamp: number
  // `activity:new` carries the new log row so subscribers can prepend it
  // without a round-trip to the API.
  log?: unknown
  /**
   * Scopes delivery to this account's clients (plus admins). Stripped from
   * the wire payload. Unset = everyone allowed by the event's permission.
   */
  userId?: string
}

export const ALL_SSE_EVENT_TYPES: readonly SSEEventType[] = [
  'addresses:updated',
  'cards:updated',
  'designs:updated',
  'settings:updated',
  'invoices:updated',
  'users:updated',
  'activity:new',
  'listener:updated',
  'remote-wallet-forwarding:updated',
  'remote-wallet-notifications:updated',
  'vouchers:updated',
  'withdraw-links:updated',
  'swaps:updated'
] as const
