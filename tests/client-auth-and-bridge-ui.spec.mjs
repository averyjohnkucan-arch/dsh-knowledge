/**
 * Browser/JSDOM UI regression tests for Audit #2A findings:
 * - #1 & #7: Real DSH SlotCore contract (`conversation.input.dock` for ChatView,
 *   `conversation.composer` with `select` and `priority: -100` for ResearchConfirmation)
 * - #2: `ResearchRow` rendering a full `runResearch` report with timeline steps
 * - #3: `KnowledgePanel` auth gate & `SignInScreen` (local bootstrap, local login,
 *   AD login, missing `read` permission, and header `Sign out`)
 * - #4: Signed-in `'read'`-only reader loads bases & OneDrive without calling `getConfig`
 * - #8: `researchOnly` / thin-bridge mode (`clientMode`, `installReaderLayout`,
 *   `SidebarKnowledgeAction` `publicOrigin`, `source-viewer` bridge relay, and 404 fallback)
 */
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { beforeAll, describe, expect, it, vi } from 'vitest'

const host = createRequire(new URL('../../dsh/package.json', import.meta.url))
const { JSDOM } = host('jsdom')
const uiNodeModules = fileURLToPath(new URL('../../dsh/packages/client/ui-react/node_modules/', import.meta.url))

const primitivesStub = {
  name: 'primitives-stub',
  setup(b) {
    b.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives$/ }, () => ({
      path: 'primitives', namespace: 'stub',
    }))
    b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
      loader: 'jsx',
      resolveDir: uiNodeModules,
      contents: `
        export function Button({ children, ...rest }) { return <button type="button" {...rest}>{children}</button> }
        export function DisclosureRow({ title, collapsedContent, open, children }) {
          return <div data-disclosure="1"><div data-disclosure-title="1">{title}</div>{collapsedContent}{open && children}</div>
        }
        export function IconSearchOutlineRegular() { return <span data-icon="search" /> }
        export function IconBrowseOutlineRegular() { return <span data-icon="browse" /> }
        export function IconThinkOutlineRegular() { return <span data-icon="think" /> }
        export function TextShimmer({ children }) { return <span data-shimmer="1">{children}</span> }
      `,
    }))
  },
}

let uiBundle

beforeAll(async () => {
  const result = await build({
    plugins: [primitivesStub],
    stdin: {
      loader: 'tsx',
      resolveDir: fileURLToPath(new URL('../', import.meta.url)),
      contents: `
        import * as React from 'react'
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { en } from './src/ui/client/locales'
        import { KnowledgePanel, SidebarKnowledgeAction } from './src/ui/client/KnowledgeSection'
        import { createKnowledgePanelStore } from './src/ui/client/panel-store'
        import { ResearchRow } from './src/ui/client/ResearchRow'
        import { apply as applyClient } from './src/ui/client/index'
        import { KnowledgeSource, SOURCE_CSS, ViewerBridge, ViewerLocale } from './src/ui/client/source-viewer'
        import { LocalModelsSection } from './src/ui/client/LocalModelsSection'
        import { MineruDeploymentSection } from './src/ui/client/MineruDeploymentSection'
        import { DirectorySyncControls } from './src/ui/client/DirectorySyncControls'
        import { installWorkingCollapse } from './src/ui/client/working-collapse'
        import { sessionChanged } from './src/ui/client/session-events'
        const t = key => en[key] ?? key
        let root
        window.SOURCE_CSS = SOURCE_CSS
        window.sessionChanged = sessionChanged
        window.installWorkingCollapse = (ctx) => installWorkingCollapse(ctx, t)
        window.mountDirectorySyncControls = (props) => {
          root = createRoot(document.getElementById('root'))
          flushSync(() => root.render(<DirectorySyncControls t={t} busy={false} scanning={false} onScan={() => {}} onBind={() => {}} onInterval={() => {}} {...props} />))
        }
        window.mountLocalModels = (api) => {
          root = createRoot(document.getElementById('root'))
          flushSync(() => root.render(<LocalModelsSection api={api} t={t} close={() => {}} />))
        }
        window.mountMineruDeployment = (api) => {
          root = createRoot(document.getElementById('root'))
          flushSync(() => root.render(<MineruDeploymentSection api={api} t={t} />))
        }
        window.mountKnowledgePanel = (api) => {
          const store = createKnowledgePanelStore()
          store.toggle()
          root = createRoot(document.getElementById('root'))
          flushSync(() => root.render(<KnowledgePanel store={store} api={api} t={t} />))
          return store
        }
        window.mountSidebarAction = (props) => {
          const store = createKnowledgePanelStore()
          root = createRoot(document.getElementById('root'))
          flushSync(() => root.render(<SidebarKnowledgeAction store={store} t={t} wide={true} {...props} />))
          return store
        }
        window.mountResearchRow = (meta) => {
          root = createRoot(document.getElementById('root'))
          flushSync(() => root.render(
            <ResearchRow
              callId="call-1"
              phase="result"
              block={{ meta }}
              useProjection={() => null}
              useDisclosure={() => ({ expanded: true, toggle() {} })}
              t={t}
            />,
          ))
        }
        window.mountSourceWithBridge = (bridge, href) => {
          root = createRoot(document.getElementById('root'))
          flushSync(() => root.render(
            <ViewerBridge.Provider value={bridge}>
              <ViewerLocale.Provider value={t}>
                <KnowledgeSource useTabInfo={() => ({ tab: { navigation: { params: { href, title: 'Policy' } } } })} />
              </ViewerLocale.Provider>
            </ViewerBridge.Provider>,
          ))
        }
        window.applyClientPlugin = (ctx) => applyClient(ctx)
        window.unmountTest = () => { root?.unmount(); root = undefined }
      `,
    },
    nodePaths: [fileURLToPath(new URL('../../dsh/packages/client/ui-react/node_modules/', import.meta.url))],
    bundle: true,
    write: false,
    jsx: 'automatic',
    platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  uiBundle = result.outputFiles[0].text
})

async function flush(times = 6) {
  for (let i = 0; i < times; i++) await new Promise(resolve => setTimeout(resolve, 10))
}

function createDom(url = 'http://127.0.0.1:4173/') {
  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root"></div></body></html>', {
    runScripts: 'outside-only',
    url,
    pretendToBeVisual: true,
  })
  dom.window.eval(uiBundle)
  return dom
}

function setInputValue(win, input, value) {
  const setter = Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value').set
  setter.call(input, value)
  input.dispatchEvent(new win.Event('input', { bubbles: true }))
}

describe('Client UI Audit #2A regressions (#1, #2, #3, #4, #7, #8)', () => {
  it('renders SignInScreen for local bootstrap (password + confirm + setupToken) without calling authenticated routes (#3)', async () => {
    const dom = createDom()
    const { window } = dom
    const { document } = window
    const listBases = vi.fn(async () => [])
    const getConfig = vi.fn(async () => ({ embeddingProvider: 'none' }))
    const setAdminPassword = vi.fn(async () => ({
      mode: 'local',
      signedIn: true,
      canConfigure: true,
      bootstrap: false,
      user: { id: 'admin', name: 'Admin', kind: 'local', groups: [], permissions: ['read', 'settings', 'sync', 'models', 'policy'] },
    }))
    try {
      window.mountKnowledgePanel({
        authStatus: async () => ({ mode: 'local', signedIn: false, canConfigure: false, bootstrap: true }),
        setAdminPassword,
        listBases,
        getConfig,
        listGroups: async () => [],
        getKnowledgeToggle: async () => ({ enabled: true, enabledBaseIds: null }),
        logout: async () => ({ signedOut: true }),
      })
      await flush()
      expect(listBases).not.toHaveBeenCalled()
      expect(getConfig).not.toHaveBeenCalled()

      const inputs = [...document.querySelectorAll('input')]
      expect(inputs).toHaveLength(3)
      // Mismatched confirm password shows alert and does not call setAdminPassword:
      setInputValue(window, inputs[0], 'super-secret-123')
      setInputValue(window, inputs[1], 'different-pass-123')
      setInputValue(window, inputs[2], 'setup-tok-99')
      document.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
      await flush()
      expect(setAdminPassword).not.toHaveBeenCalled()
      expect(document.body.textContent).toContain('Passwords do not match.')

      // Matching password + confirm submits cleanly and enters workspace with Sign out button:
      setInputValue(window, inputs[1], 'super-secret-123')
      document.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
      await flush()
      expect(setAdminPassword).toHaveBeenCalledWith('super-secret-123', 'setup-tok-99')
      expect(listBases).toHaveBeenCalled()
      expect(document.body.textContent).toContain('Sign out')
    } finally {
      window.unmountTest()
      dom.window.close()
    }
  })

  it('renders AD SignInScreen with username + password and read-denied screen when missing read permission (#3)', async () => {
    const dom = createDom()
    const { window } = dom
    const { document } = window
    const login = vi.fn(async () => ({
      mode: 'ad',
      signedIn: true,
      canConfigure: false,
      bootstrap: false,
      user: { id: 'restricted', name: 'Restricted', kind: 'ad', groups: [], permissions: [] },
    }))
    const logout = vi.fn(async () => ({ signedOut: true }))
    const listBases = vi.fn(async () => [])
    try {
      window.mountKnowledgePanel({
        authStatus: async () => ({ mode: 'ad', signedIn: false, canConfigure: false, bootstrap: false }),
        login,
        logout,
        listBases,
      })
      await flush()
      const inputs = [...document.querySelectorAll('input')]
      expect(inputs).toHaveLength(2)
      setInputValue(window, inputs[0], 'CORP\\restricted')
      setInputValue(window, inputs[1], 'pw-123')
      document.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }))
      await flush()
      expect(login).toHaveBeenCalledWith({ username: 'CORP\\restricted', password: 'pw-123' })
      expect(listBases).not.toHaveBeenCalled()
      expect(document.body.textContent).toContain('requires read permission')
      const signOutBtn = [...document.querySelectorAll('button')].find(b => b.textContent === 'Sign out')
      expect(signOutBtn).toBeDefined()
      signOutBtn.click()
      await flush()
      expect(logout).toHaveBeenCalledOnce()
    } finally {
      window.unmountTest()
      dom.window.close()
    }
  })

  it('loads bases and OneDriveControls for signed-in read-only users without calling getConfig (#4)', async () => {
    const dom = createDom()
    const { window } = dom
    const { document } = window
    const getConfig = vi.fn(async () => { throw new Error('HTTP 403 forbidden') })
    const getIndexingStatus = vi.fn(async () => { throw new Error('HTTP 403 forbidden') })
    const totals = { documentCount: 1, storedDocCount: 1, charCount: 100, tokenCount: 20, chunkCount: 1 }
    try {
      window.mountKnowledgePanel({
        authStatus: async () => ({
          mode: 'ad',
          signedIn: true,
          canConfigure: false,
          bootstrap: false,
          user: { id: 'alice', name: 'Alice', kind: 'ad', groups: ['KB-Readers'], permissions: ['read'] },
        }),
        listBases: async () => [{
          id: 'b-eng', name: 'Engineering', updatedAt: 1, ...totals,
          config: { embeddingProvider: 'none' },
          sourceInfo: [{ sourceId: 'dir-1', kind: 'directory', text: 'Docs' }],
        }],
        getConfig,
        listGroups: async () => [],
        getKnowledgeToggle: async () => ({ enabled: true, enabledBaseIds: null }),
        oneDriveStatus: async () => ({ enabled: true, phase: 'idle' }),
        stats: async () => ({ ...totals, embedded: false }),
        listDocuments: async () => [{ id: 'd1', baseId: 'b-eng', title: 'Spec.md', sourceType: 'text', status: 'completed', createdAt: 1, updatedAt: 1, ...totals }],
        getIndexingStatus,
        logout: async () => ({ signedOut: true }),
      })
      await flush()
      expect(getConfig).not.toHaveBeenCalled()
      expect(document.body.textContent).toContain('Engineering')
      expect(document.body.textContent).toContain('OneDrive folder')
      expect(document.body.textContent).toContain('Connect OneDrive')
      expect(document.body.textContent).toContain('Sign out')
      // Mutation/admin controls must be hidden for read-only users:
      expect([...document.querySelectorAll('button')].some(b => b.textContent?.includes('New base'))).toBe(false)
      // Selecting the base and toggling Recall test must not crash when globalConfig is null,
      // and must NOT poll getIndexingStatus (403) or render interactive lexical settings button (#9):
      document.querySelector('.kb-card').click()
      await flush(10)
      expect(getIndexingStatus).not.toHaveBeenCalled()
      const lexicalEl = document.querySelector('.kb-lexical-settings')
      expect(lexicalEl?.tagName).toBe('SPAN')
      expect([...document.querySelectorAll('button')].some(b => b.textContent?.includes('Bind folder'))).toBe(false)
      const recallBtn = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('Recall Test'))
      expect(recallBtn).toBeDefined()
      recallBtn.click()
      await flush()
      expect(document.body.textContent).toContain('Recall Test')
    } finally {
      window.unmountTest()
      dom.window.close()
    }
  })

  it('renders ResearchRow cleanly with a schema-valid runResearch timeline (#2)', async () => {
    const dom = createDom()
    const { window } = dom
    const { document } = window
    try {
      window.mountResearchRow({
        status: 'complete',
        elapsedMs: 1200,
        timeline: [
          { placement: 'indexer', kind: 'plan', request: 'When does Orion launch?', response: '1. Launch date', passages: [] },
          {
            placement: 'indexer',
            kind: 'search',
            request: 'Project Orion',
            response: '1 matching passage',
            passages: [{ title: 'allowed.md', text: 'Project Orion launches on November 12.', href: 'https://kb.example/knowledge/documents/d1/raw?chunk=c1' }],
          },
          { placement: 'indexer', kind: 'review', request: 'When does Orion launch?', response: 'Evidence checked.', passages: [] },
        ],
      })
      await flush()
      expect(document.body.textContent).toContain('Project Orion launches on November 12.')
      const link = document.querySelector('a[href*="chunk=c1"]')
      expect(link).not.toBeNull()
    } finally {
      window.unmountTest()
      dom.window.close()
    }
  })

  it('wires researchOnly + cross-origin thin-bridge mode, reader layout styles, publicOrigin sidebar action, source-viewer relay, and 404 fallback (#1, #7, #8)', async () => {
    const dom = createDom('http://127.0.0.1:4173/')
    const { window } = dom
    const { document } = window
    try {
      // 1. Cross-origin bridge + researchOnly mode:
      window.fetch = vi.fn(async (url) => {
        if (url === '/api/knowledge/research-mode') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ researchOnly: true, bridge: { publicOrigin: 'https://kb.corp.example', chatReaders: false } }),
          }
        }
        return { ok: true, status: 200, json: async () => ({ ok: true, value: { text: 'Excerpt', start: 0, end: 7, total: 7, line: 1, format: 'text' } }) }
      })
      const cleanups = []
      const registrations = []
      const services = {
        slots: {
          inject: (_name, cb) => cb(),
          register: (opts, comp) => {
            if (opts.name === 'conversation.composer' && opts.select === undefined) {
              throw new Error(`chain slot "${opts.name}" requires options.select`)
            }
            registrations.push({ opts, comp })
          },
        },
        locale: { register: () => () => {}, bind: () => key => key },
      }
      await window.applyClientPlugin({
        get: name => services[name],
        effect: fn => { const stop = fn(); if (typeof stop === 'function') cleanups.push(stop) },
      })
      // Reader layout stylesheet must be injected into document.head:
      const styleEl = [...document.head.querySelectorAll('style')].find(el => el.textContent?.includes('[data-composer-seat]'))
      expect(styleEl).toBeDefined()
      // Local management slots must be skipped on cross-origin thin-bridge chat:
      expect(registrations.some(r => r.opts.name === 'shell.overlay')).toBe(false)
      expect(registrations.some(r => r.opts.name === 'settings.section')).toBe(false)
      expect(registrations.some(r => r.opts.name === 'conversation.input.dock')).toBe(false)
      // SidebarKnowledgeAction gets publicOrigin (not local api):
      const sidebarReg = registrations.find(r => r.opts.name === 'sidebar.footer.action')
      expect(sidebarReg.opts.inject().publicOrigin).toBe('https://kb.corp.example')
      // ResearchConfirmation gets priority: -100 + select:
      const composerReg = registrations.find(r => r.opts.name === 'conversation.composer')
      expect(composerReg.opts.priority).toBe(-100)
      expect(composerReg.opts.select).toBeTypeOf('function')
      // Disposing plugin removes reader layout stylesheet:
      for (const stop of cleanups) stop()
      expect(styleEl.isConnected).toBe(false)

      // 2. SidebarKnowledgeAction with publicOrigin opens external KB window:
      const openSpy = vi.fn()
      window.open = openSpy
      window.mountSidebarAction({ publicOrigin: 'https://kb.corp.example' })
      document.querySelector('.kb-sidebar-action').click()
      expect(openSpy).toHaveBeenCalledWith('https://kb.corp.example/knowledge/', '_blank', 'noopener,noreferrer')
      window.unmountTest()

      // 3. KnowledgeSource with cross-origin bridge relays via /api/knowledge/viewer/documents/:id/text-window:
      const fetchedUrls = []
      window.fetch = vi.fn(async (url) => {
        fetchedUrls.push(String(url))
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, value: { text: 'Relayed text', start: 0, end: 12, total: 12, line: 1, format: 'text' } }),
        }
      })
      window.mountSourceWithBridge(
        { publicOrigin: 'https://kb.corp.example', chatReaders: false },
        'https://kb.corp.example/knowledge/documents/doc-99/raw?chunk=c-1',
      )
      await flush()
      expect(fetchedUrls.some(u => u.startsWith('/api/knowledge/viewer/documents/doc-99/text-window'))).toBe(true)
      window.unmountTest()

      // 4. Persistent 404 on /api/knowledge/research-mode falls back cleanly to combined mode:
      const fallbackRegs = []
      window.fetch = vi.fn(async () => ({ ok: false, status: 404 }))
      await window.applyClientPlugin({
        get: name => name === 'slots'
          ? { inject: (_n, cb) => cb(), register: opts => fallbackRegs.push(opts) }
          : services[name],
        effect: fn => fn(),
      })
      expect(fallbackRegs.some(r => r.name === 'shell.overlay')).toBe(true)
      expect(fallbackRegs.some(r => r.name === 'conversation.input.dock' && r.id === 'knowledge-chat-view')).toBe(true)
    } finally {
      window.unmountTest()
      dom.window.close()
    }
  })

  it('guards working-collapse getConfig by auth/status, enforces viewer/LocalModels/Mineru session cleanup, and includes .kb-research/.kb-credit CSS (#7, #8, #10)', async () => {
    const dom = createDom('http://127.0.0.1:4173/')
    const { window } = dom
    const { document } = window
    try {
      // #10: SOURCE_CSS restores .kb-research* and .kb-credit* rules:
      expect(window.SOURCE_CSS).toContain('.kb-research{')
      expect(window.SOURCE_CSS).toContain('.kb-research-io{')
      expect(window.SOURCE_CSS).toContain('.kb-research-passage{')
      expect(window.SOURCE_CSS).toContain('.kb-credit{')

      // #7: working-collapse checks /knowledge/auth/status before /knowledge/config and never hits /knowledge/config when signed out:
      const calledPaths = []
      window.fetch = vi.fn(async (url) => {
        calledPaths.push(String(url))
        if (String(url).includes('/auth/status')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, value: { mode: 'ad', signedIn: false, canConfigure: false, bootstrap: false } }) }
        }
        return { ok: false, status: 401, json: async () => ({ ok: false, error: { message: 'unauthorized' } }) }
      })
      const cleanups = []
      window.installWorkingCollapse({
        effect: fn => { const stop = fn(); if (typeof stop === 'function') cleanups.push(stop) },
      })
      await flush()
      window.dispatchEvent(new window.Event('focus'))
      await flush()
      expect(calledPaths.some(p => p.includes('/auth/status'))).toBe(true)
      expect(calledPaths.some(p => p.includes('/config'))).toBe(false)
      for (const stop of cleanups) stop()

      // #8: KnowledgeSource shows login link on cross-origin chatReaders bridge and on session clear:
      window.mountSourceWithBridge(
        { publicOrigin: 'https://kb.corp.example', chatReaders: true },
        'https://kb.corp.example/knowledge/documents/doc-1/raw?chunk=c-1',
      )
      await flush()
      expect(document.querySelector('a[href="https://kb.corp.example/knowledge/"]')?.textContent).toContain('Sign in')
      window.unmountTest()

      // #8: LocalModelsSection gates on authStatus ('read'-only user sees modelAccessRequired without calling listLocalModels/getConfig):
      const listLocalModels = vi.fn(async () => [])
      const getConfig = vi.fn(async () => ({}))
      window.mountLocalModels({
        authStatus: async () => ({
          mode: 'ad', signedIn: true, canConfigure: false, bootstrap: false,
          user: { id: 'alice', name: 'Alice', kind: 'ad', groups: [], permissions: ['read'] },
        }),
        listLocalModels,
        getConfig,
      })
      await flush()
      expect(listLocalModels).not.toHaveBeenCalled()
      expect(getConfig).not.toHaveBeenCalled()
      expect(document.body.textContent).toContain('model management permission')
      window.unmountTest()

      // #8: MineruDeploymentSection clears localStorage draft on sessionChanged('clear'):
      window.localStorage.setItem('dsh-knowledge:mineru-deployment-draft:v1', JSON.stringify({ root: '/secret/admin-path' }))
      window.mountMineruDeployment({
        mineruDeploymentStatus: async () => ({ active: false, phase: 'absent', service: 'stopped' }),
        getConfig: async () => ({ mineruPythonIndexUrl: 'https://pypi.org/simple' }),
      })
      await flush()
      window.sessionChanged('clear')
      await flush()
      expect(JSON.parse(window.localStorage.getItem('dsh-knowledge:mineru-deployment-draft:v1') ?? '{}').root ?? '').toBe('')
    } finally {
      window.unmountTest()
      dom.window.close()
    }
  })

  it('keeps bound-directory Rescan for sync users with redacted sourcePath and isolates LocalModelsSection permissions (#1, #6)', async () => {
    const dom = createDom('http://127.0.0.1:4173/')
    const { window } = dom
    const { document } = window
    try {
      // Audit #5A #3: DirectorySyncControls shows Rescan for 'settings' admin even when sourcePath is redacted (bound=true),
      // and hides Rescan/Bind/Interval for non-'settings' sync users:
      const onScan = vi.fn()
      window.mountDirectorySyncControls({
        source: { sourceId: 'dir-1', kind: 'directory', text: 'contracts', bound: true },
        canSync: true,
        canConfigure: false,
        onScan,
      })
      expect([...document.querySelectorAll('button')]).toHaveLength(0)
      expect(document.querySelector('select')).toBeNull()
      window.unmountTest()

      window.mountDirectorySyncControls({
        source: { sourceId: 'dir-1', kind: 'directory', text: 'contracts', bound: true },
        canSync: false,
        canConfigure: true,
        onScan,
      })
      const adminButtons = [...document.querySelectorAll('button')]
      expect(adminButtons.some(b => b.textContent?.includes('Rescan'))).toBe(true)
      adminButtons.find(b => b.textContent?.includes('Rescan')).click()
      expect(onScan).toHaveBeenCalledTimes(1)
      window.unmountTest()

      // Audit #5A #6: 'settings'-only user in KnowledgePanel is NOT conflated with 'sync' (no Add Source button):
      window.mountKnowledgePanel({
        authStatus: async () => ({
          mode: 'ad', signedIn: true, canConfigure: true, bootstrap: false,
          user: { id: 'setter', name: 'Setter', kind: 'ad', groups: [], permissions: ['read', 'settings'] },
        }),
        getConfig: async () => ({
          embeddingProvider: 'none', embeddingBaseUrl: '', embeddingModel: '', embeddingApiKey: '',
          searchMode: 'lexical', autoRetrieve: false,
        }),
        listBases: async () => [{ id: 'b1', name: 'Ops', description: '', documentCount: 0, storedDocCount: 0, chunkCount: 0, charCount: 0, tokenCount: 0, createdAt: 1, updatedAt: 1 }],
        listGroups: async () => [],
        getStats: async () => ({ documentCount: 0, storedDocCount: 0, chunkCount: 0, charCount: 0, tokenCount: 0, embedded: false }),
        listDocuments: async () => [],
        documentPage: async () => ({ page: 0, count: 0, total: 0, scheduled: false, scans: [], active: [], importing: [], documents: [], context: [], failed: [] }),
        listLocalModels: async () => [],
        getLocalModelStatus: async () => null,
      })
      await flush()
      expect(document.querySelector('.kb-add-source')).toBeNull()
      window.unmountTest()

      // Audit #4A #6a: 'models'-only user (canModels=true, canConfigure=false) never calls getConfig or MinerU,
      // hides config cards, disables custom Ollama URL input, and calls listOllamaModels('') with empty baseUrl:
      const getConfigModels = vi.fn(async () => ({}))
      const mineruStatusModels = vi.fn(async () => ({ active: false, phase: 'absent', service: 'stopped' }))
      const listOllamaModels = vi.fn(async () => ({ models: [] }))
      window.mountLocalModels({
        authStatus: async () => ({
          mode: 'ad', signedIn: true, canConfigure: false, bootstrap: false,
          user: { id: 'modeler', name: 'Modeler', kind: 'ad', groups: [], permissions: ['read', 'models'] },
        }),
        getConfig: getConfigModels,
        mineruDeploymentStatus: mineruStatusModels,
        listLocalModels: async () => [],
        getOcrStatus: async () => ({ status: 'idle', progress: 0, message: '' }),
        getOcrInstallStatus: async () => ({ state: 'not_installed', installDir: '', detail: '' }),
        getModelSuggestions: async () => ({ ollamaEmbedding: [], ollamaVision: [] }),
        listActiveOllamaPulls: async () => ({ pulls: [] }),
        listOllamaModels,
      })
      await flush()
      await new Promise(r => setTimeout(r, 320))
      await flush()
      expect(getConfigModels).not.toHaveBeenCalled()
      expect(mineruStatusModels).not.toHaveBeenCalled()
      expect(document.querySelector('input[placeholder="https://hf-mirror.com"]')).toBeNull()
      const ollamaInput = document.querySelector('input[placeholder="http://127.0.0.1:11434"]')
      expect(ollamaInput).not.toBeNull()
      expect(ollamaInput.disabled).toBe(true)
      expect(listOllamaModels).toHaveBeenCalled()
      expect(listOllamaModels.mock.calls.every(([baseUrl]) => baseUrl === '')).toBe(true)
      window.unmountTest()

      // Audit #4A #6b: 'settings'-only user (canConfigure=true, canModels=false) loads config cards & MinerU
      // and NEVER calls model/OCR/Ollama endpoints:
      const listLocalModelsSettings = vi.fn(async () => [])
      const getOcrStatusSettings = vi.fn(async () => ({ status: 'idle', progress: 0, message: '' }))
      const getModelSuggestionsSettings = vi.fn(async () => ({ ollamaEmbedding: [], ollamaVision: [] }))
      const listActiveOllamaPullsSettings = vi.fn(async () => ({ pulls: [] }))
      const listOllamaModelsSettings = vi.fn(async () => ({ models: [] }))
      const getConfigSettings = vi.fn(async () => ({
        hfEndpoint: '', localModelCacheDir: '', localWorkerIdleTimeoutMs: 60_000, mineruPythonIndexUrl: '',
      }))
      window.mountLocalModels({
        authStatus: async () => ({
          mode: 'ad', signedIn: true, canConfigure: true, bootstrap: false,
          user: { id: 'setter', name: 'Setter', kind: 'ad', groups: [], permissions: ['read', 'settings'] },
        }),
        getConfig: getConfigSettings,
        mineruDeploymentStatus: async () => ({ active: false, phase: 'absent', service: 'stopped' }),
        listLocalModels: listLocalModelsSettings,
        getOcrStatus: getOcrStatusSettings,
        getModelSuggestions: getModelSuggestionsSettings,
        listActiveOllamaPulls: listActiveOllamaPullsSettings,
        listOllamaModels: listOllamaModelsSettings,
      })
      await flush()
      await new Promise(r => setTimeout(r, 320))
      await flush()
      expect(getConfigSettings).toHaveBeenCalled()
      expect(document.querySelector('input[placeholder="https://hf-mirror.com"]')).not.toBeNull()
      expect(document.querySelector('input[placeholder="http://127.0.0.1:11434"]')).toBeNull()
      expect(listLocalModelsSettings).not.toHaveBeenCalled()
      expect(getOcrStatusSettings).not.toHaveBeenCalled()
      expect(getModelSuggestionsSettings).not.toHaveBeenCalled()
      expect(listActiveOllamaPullsSettings).not.toHaveBeenCalled()
      expect(listOllamaModelsSettings).not.toHaveBeenCalled()
    } finally {
      window.unmountTest()
      dom.window.close()
    }
  })
})
