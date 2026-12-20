import { lookup } from 'node:dns/promises'
import { beforeEach } from 'vitest'
import { setAddressResolver } from '../../src/knowledge/net.js'

// The corresponding provider transports are fakes. Give their reserved DNS
// names a stable public address so pinning and address checks still run.
beforeEach(() => {
  const originalFetch = globalThis.fetch
  setAddressResolver(async host => {
    if (host.endsWith('.invalid') || host.endsWith('.test')) {
      if (globalThis.fetch === originalFetch) throw new Error('Mock the provider transport before resolving ' + host)
      return [{ address: '93.184.216.34', family: 4 }]
    }
    return (await lookup(host, { all: true, verbatim: true })).map(({ address, family }) =>
      ({ address, family: family === 6 ? 6 : 4 }))
  })
  return () => setAddressResolver(undefined)
})
