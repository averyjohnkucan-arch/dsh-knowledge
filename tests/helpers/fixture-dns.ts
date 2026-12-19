import { onTestFinished } from 'vitest'
import { setAddressResolver } from '../../src/knowledge/net.js'

/** Stub the address lookup as well as fetch. This exercises the normal
 * address checks without waiting for a public DNS resolver. */
export function resolveFixtureHost() {
  setAddressResolver(async host => {
    if (host !== 'example.com') throw new Error('Unexpected fixture host')
    return [{ address: '93.184.216.34', family: 4 }]
  })
  onTestFinished(() => setAddressResolver(undefined))
}
