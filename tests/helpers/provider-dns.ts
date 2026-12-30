import { lookup } from 'node:dns/promises'
import { beforeEach } from 'vitest'
import { setAddressResolver } from '../../src/knowledge/net.js'

// Provider transports in unit tests often stub `globalThis.fetch` with
// reserved/synthetic hostnames (.invalid, .test, single-label fake hosts).
// Give those names a stable public address ONLY when `globalThis.fetch` has
// been replaced by the test, so DNS pinning and private-IP checks still run.
beforeEach(() => {
  const originalFetch = globalThis.fetch
  setAddressResolver(async host => {
    if (host.endsWith('.invalid') || host.endsWith('.test') || !host.includes('.')) {
      if (globalThis.fetch === originalFetch) {
        if (host.endsWith('.invalid') || host.endsWith('.test')) {
          throw new Error('Mock the provider transport before resolving ' + host)
        }
      } else {
        return [{ address: '93.184.216.34', family: 4 }]
      }
    }
    return (await lookup(host, { all: true, verbatim: true })).map(({ address, family }) =>
      ({ address, family: family === 6 ? 6 : 4 }))
  })
  return () => setAddressResolver(undefined)
})
