/**
 * Group policy: which AD security groups grant which capability.
 *
 * The policy file is operator-owned JSON (SIDs or sAMAccountName values):
 * ```json
 * { "read": ["KB-Readers"], "settings": ["KB-Settings-Admins"],
 *   "sync": ["KB-Operators"], "models": ["KB-Model-Admins"], "policy": ["KB-Access-Admins"] }
 * ```
 * Membership is resolved against the domain at sign-in (nested groups count).
 * @module dsh-knowledge/knowledge/auth/policy
 */

import { readFile } from 'node:fs/promises'

export interface GroupPolicy {
  read: string[]
  settings: string[]
  sync: string[]
  models: string[]
  policy: string[]
}

export const EMPTY_POLICY: GroupPolicy = { read: [], settings: [], sync: [], models: [], policy: [] }

export async function loadPolicy(path: string): Promise<GroupPolicy> {
  if (!path) return EMPTY_POLICY
  let raw: unknown
  try {
    raw = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    throw new Error(`Cannot read the group policy file ${path}: ${error instanceof Error ? error.message : String(error)}`)
  }
  const record = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '') : []
  const object = typeof raw === 'object' && raw !== null ? raw as Record<string, unknown> : {}
  return {
    read: record(object.read),
    settings: record(object.settings),
    sync: record(object.sync),
    models: record(object.models),
    policy: record(object.policy),
  }
}

/** Capabilities granted by the user's groups. */
export function permissionsFor(groups: readonly string[], policy: GroupPolicy): string[] {
  const held = new Set(groups.map(group => group.toLowerCase()))
  const granted: string[] = []
  for (const action of ['read', 'settings', 'sync', 'models', 'policy'] as const) {
    if (policy[action].some(group => held.has(group.toLowerCase()))) granted.push(action)
  }
  return granted
}
