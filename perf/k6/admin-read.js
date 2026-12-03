// Authenticated reads: the wallet dashboard's /api/users/me plus two admin
// list endpoints (/api/users and /api/cards are unpaginated findMany calls).
import http from 'k6/http'
import { check, sleep } from 'k6'
import {
  BASE_URL,
  options as build,
  params,
  adminToken,
  summary
} from './lib/config.js'

export const options = build(['users_me', 'admin_users', 'admin_cards'])

export function setup() {
  return { token: adminToken() }
}

export default function ({ token }) {
  const auth = { headers: { Authorization: `Bearer ${token}` } }
  for (const [endpoint, path] of [
    ['users_me', '/api/users/me'],
    ['admin_users', '/api/users'],
    ['admin_cards', '/api/cards']
  ]) {
    const res = http.get(`${BASE_URL}${path}`, params(endpoint, auth))
    check(res, { [`${endpoint} 200`]: r => r.status === 200 })
  }
  sleep(1)
}

export const handleSummary = summary('admin-read')
