/**
 * Local admin credentials: scrypt hash, constant-time verification.
 * @module dsh-knowledge/knowledge/auth/local
 */

import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'

const PARAMS = { N: 16384, r: 8, p: 1, keylen: 32 }

export function hashPassword(password: string): string {
  if (password.length < 10) throw new Error('The admin password must be at least 10 characters')
  const salt = randomBytes(16)
  const hash = scryptSync(password, salt, PARAMS.keylen, { N: PARAMS.N, r: PARAMS.r, p: PARAMS.p })
  return `scrypt$${PARAMS.N}$${PARAMS.r}$${PARAMS.p}$${salt.toString('base64url')}$${hash.toString('base64url')}`
}

export function verifyPassword(password: string, stored: string): boolean {
  try {
    const [scheme, N, r, p, salt, hash] = stored.split('$')
    if (scheme !== 'scrypt' || !salt || !hash) return false
    const expected = Buffer.from(hash, 'base64url')
    const actual = scryptSync(password, Buffer.from(salt, 'base64url'), expected.length, {
      N: Number(N), r: Number(r), p: Number(p),
    })
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  } catch {
    return false
  }
}
