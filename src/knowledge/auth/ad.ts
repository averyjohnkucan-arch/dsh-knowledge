/**
 * Active Directory backend.
 *
 * `SambaAdBackend` is the production implementation: `kinit` obtains a
 * Kerberos ticket for the signing-in user, and a Python worker using Samba's
 * bindings resolves nested group membership (LDAP) and verifies SMB3 file
 * access (signing and encryption required) with the user's own ticket.
 *
 * `MockAdBackend` is a JSON-backed stand-in for development and tests; it
 * implements the same interface so the authentication, policy and retrieval
 * paths run end to end without a domain controller.
 * @module dsh-knowledge/knowledge/auth/ad
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface Probe {
  server: string
  share: string
  parts: string[]
  directory: boolean
  digest?: string
}

export interface AdBackend {
  login(username: string, password: string): Promise<{ principal: string; ticket: string }>
  groups(ticket: string): Promise<string[]>
  checkAccess(ticket: string, probes: readonly Probe[]): Promise<boolean[]>
  dispose(ticket: string): Promise<void>
}

export interface SambaAdOptions {
  realm: string
  domainController: string
  /** Group names the policy cares about (resolved to membership). */
  policyGroups: string[]
  kinitPath?: string
  pythonPath?: string
  workerPath?: string
  timeoutMs?: number
}

const WORKER_DEFAULT = join(packageRoot(), 'src', 'runtime', 'ad', 'check_access.py')

/** Nearest directory containing package.json (works from src and lib). */
function packageRoot(): string {
  let directory = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 8; depth++) {
    if (existsSync(join(directory, 'package.json'))) return directory
    directory = dirname(directory)
  }
  return process.cwd()
}

export class SambaAdBackend implements AdBackend {
  constructor(private readonly options: SambaAdOptions) {}

  async login(username: string, password: string): Promise<{ principal: string; ticket: string }> {
    const [account, realm] = username.split('@')
    if (!account || !/^[a-z0-9_][a-z0-9_. '\-]{0,63}$/i.test(account)) throw new Error('Enter your domain username')
    if (!password || password.length > 1024 || /[\r\n\0]/.test(password)) throw new Error('Enter your domain password')
    if (realm && realm.toUpperCase() !== this.options.realm.toUpperCase()) throw new Error('The domain does not match this reader')
    const principal = `${account}@${this.options.realm.toUpperCase()}`
    const dir = await mkdtemp(join(tmpdir(), 'kb-ad-'))
    const ticket = join(dir, 'ticket')
    try {
      await run(this.options.kinitPath ?? '/usr/bin/kinit', ['-F', '-P', '-l', '10m', principal], password + '\n', ticket, this.options.timeoutMs ?? 15_000)
      return { principal, ticket }
    } catch {
      await rm(dir, { recursive: true, force: true })
      throw new Error('Domain sign-in failed')
    }
  }

  async groups(ticket: string): Promise<string[]> {
    const output = await run(this.python(), [this.worker()], JSON.stringify({
      action: 'groups',
      dc: this.options.domainController,
      groups: this.options.policyGroups,
    }), ticket, this.options.timeoutMs ?? 20_000)
    const parsed = JSON.parse(output) as { groups?: unknown }
    if (!Array.isArray(parsed.groups)) throw new Error('Group lookup returned no groups')
    return parsed.groups.filter((group): group is string => typeof group === 'string')
  }

  async checkAccess(ticket: string, probes: readonly Probe[]): Promise<boolean[]> {
    if (!probes.length) return []
    const results: boolean[] = []
    for (let offset = 0; offset < probes.length; offset += 64) {
      const batch = probes.slice(offset, offset + 64)
      const output = await run(this.python(), [this.worker()], JSON.stringify({ action: 'access', items: batch }), ticket, this.options.timeoutMs ?? 90_000)
      const parsed = JSON.parse(output) as { allowed?: unknown }
      if (!Array.isArray(parsed.allowed) || parsed.allowed.length !== batch.length) throw new Error('SMB access check returned an incomplete result')
      results.push(...parsed.allowed.map(Boolean))
    }
    return results
  }

  async dispose(ticket: string): Promise<void> {
    const directory = dirname(ticket)
    if (directory.includes('kb-ad-')) await rm(directory, { recursive: true, force: true })
  }

  private python(): string {
    return this.options.pythonPath ?? '/usr/bin/python3'
  }

  private worker(): string {
    return this.options.workerPath ?? WORKER_DEFAULT
  }
}

export interface MockUser {
  password: string
  groups: string[]
  /** Path globs (relative to the share, e.g. "Engineering/**") the user may read. */
  paths: string[]
}

export class MockAdBackend implements AdBackend {
  private readonly users = new Map<string, MockUser>()

  static async load(file: string): Promise<MockAdBackend> {
    const raw = JSON.parse(await readFile(file, 'utf8')) as { users?: Record<string, MockUser> }
    const backend = new MockAdBackend()
    for (const [account, user] of Object.entries(raw.users ?? {})) {
      if (!user || typeof user.password !== 'string') continue
      backend.users.set(account.toLowerCase(), {
        password: user.password,
        groups: Array.isArray(user.groups) ? user.groups : [],
        paths: Array.isArray(user.paths) ? user.paths : [],
      })
    }
    return backend
  }

  async login(username: string, password: string): Promise<{ principal: string; ticket: string }> {
    const account = username.toLowerCase()
    const user = this.users.get(account)
    if (!user || user.password !== password) throw new Error('Domain sign-in failed')
    return { principal: account, ticket: `mock:${account}` }
  }

  async groups(ticket: string): Promise<string[]> {
    const user = this.userFor(ticket)
    return user ? [...user.groups] : []
  }

  async checkAccess(ticket: string, probes: readonly Probe[]): Promise<boolean[]> {
    const user = this.userFor(ticket)
    if (!user) return probes.map(() => false)
    return probes.map(probe => {
      const path = probe.parts.join('/')
      return user.paths.some(pattern => globMatch(pattern, path))
    })
  }

  async dispose(): Promise<void> {
    // Nothing to release.
  }

  private userFor(ticket: string): MockUser | undefined {
    return ticket.startsWith('mock:') ? this.users.get(ticket.slice(5)) : undefined
  }
}

function globMatch(pattern: string, path: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*').replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`, 'i').test(path)
}

function run(command: string, args: string[], input: string, ticket: string, timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: { ...process.env, KRB5CCNAME: `FILE:${ticket}` },
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    let output = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout)
    timer.unref()
    child.on('error', error => {
      clearTimeout(timer)
      reject(error)
    })
    child.stdout.setEncoding('utf8').on('data', (part: string) => {
      output += part
      if (output.length > 1_000_000) child.kill('SIGKILL')
    })
    child.stdin.on('error', () => undefined)
    child.on('close', code => {
      clearTimeout(timer)
      if (code === 0) resolve(output)
      else reject(new Error(`${dirname(command).split('/').pop()} exited with code ${code}`))
    })
    child.stdin.end(input)
  })
}
