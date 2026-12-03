// NIP-05: /.well-known/nostr.json?name=<user> (hit + miss).
import http from 'k6/http'
import { check, sleep } from 'k6'
import {
  BASE_URL,
  options as build,
  params,
  list,
  summary
} from './lib/config.js'

const USERS = list(__ENV.USERS, 'alice,bob,diana,eve')

export const options = build(['nip05'])

export default function () {
  // ~1 in 5 lookups is for an unknown name, like real clients probing.
  const name =
    Math.random() < 0.2
      ? `nobody${__VU}`
      : USERS[Math.floor(Math.random() * USERS.length)]
  const res = http.get(
    `${BASE_URL}/.well-known/nostr.json?name=${name}`,
    params('nip05')
  )
  check(res, { 'nip05 200': r => r.status === 200 })
  sleep(1)
}

export const handleSummary = summary('nip05')
