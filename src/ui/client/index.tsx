/**
 * Browser half of the knowledge base: a sidebar footer action and a
 * full-screen management panel (bases, documents, search, source viewer,
 * settings, sign-in).
 * @module dsh-knowledge/ui/client
 */

import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { KnowledgeApi } from './api.js'
import type { ApiAuthStatus, ApiBase, ApiDocument, ApiDocumentView, ApiHit, ApiSearch } from './api.js'
import { en, zh } from './locales.js'

export const inject = ['slots', 'locale']

interface Translate { (key: keyof typeof en): string }

interface SlotsService {
  inject(name: string, callback: () => void): void
  register(options: Record<string, unknown>, component: unknown): unknown
}

interface LocaleService {
  register(ns: string, dict: { en: typeof en; zh: typeof zh }): () => void
  bind(ns: string): Translate
}

const api = new KnowledgeApi()
const NS = 'settings.knowledge'

// ── shared open state (sidebar action ↔ overlay) ───────────────────────────

const openState = { open: false, listeners: new Set<() => void>() }

function useKnowledgeOpen(): [boolean, (open: boolean) => void] {
  const [, force] = useState(0)
  useEffect(() => {
    const listener = () => force(value => value + 1)
    openState.listeners.add(listener)
    return () => { openState.listeners.delete(listener) }
  }, [])
  return [openState.open, (open: boolean) => {
    openState.open = open
    for (const listener of openState.listeners) listener()
  }]
}

function SidebarAction({ t }: { t: Translate }) {
  const [, setOpen] = useKnowledgeOpen()
  return (
    <button type="button" onClick={() => setOpen(true)} style={styles.sidebarButton} title={t('nav')}>
      <span aria-hidden style={{ fontSize: 16 }}>▤</span>
      <span>{t('nav')}</span>
    </button>
  )
}

// ── panel ──────────────────────────────────────────────────────────────────

function KnowledgePanel({ t }: { t: Translate }) {
  const [open, setOpen] = useKnowledgeOpen()
  const [tab, setTab] = useState<'bases' | 'search' | 'settings'>('bases')
  const [status, setStatus] = useState<{ auth: ApiAuthStatus } | undefined>()
  const [bases, setBases] = useState<ApiBase[]>([])
  const [activeId, setActiveId] = useState<string | undefined>()
  const [documents, setDocuments] = useState<ApiDocument[]>([])
  const [query, setQuery] = useState('')
  const [result, setResult] = useState<ApiSearch | undefined>()
  const [view, setView] = useState<{ doc: ApiDocumentView; chunkId?: string } | undefined>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState('')
  const [settings, setSettings] = useState<Record<string, unknown> | undefined>()
  const [login, setLogin] = useState({ username: '', password: '' })
  const [bootstrap, setBootstrap] = useState({ password: '' })
  const [creating, setCreating] = useState<{ name: string; kind: ApiBase['kind']; root: string; siteUrl: string } | undefined>()

  const signedIn = status?.auth.mode === 'none' || status?.auth.signedIn === true
  const canConfigure = status?.auth.mode === 'none' || status?.auth.canConfigure === true

  useEffect(() => {
    if (!open) return
    void refreshStatus()
  }, [open])

  useEffect(() => {
    if (!open || !signedIn) return
    void refreshBases()
  }, [open, signedIn])

  useEffect(() => {
    if (!open || !activeId) { setDocuments([]); return }
    void loadDocuments(activeId)
  }, [open, activeId])

  useEffect(() => {
    if (tab !== 'settings' || !open) return
    void loadSettings()
  }, [tab, open])

  async function refreshStatus(): Promise<void> {
    try {
      const value = await api.status()
      setStatus(value as never)
      setError('')
    } catch (failure) {
      setError(messageOf(failure))
    }
  }

  async function refreshBases(): Promise<void> {
    try {
      const list = await api.bases()
      setBases(list)
      if (activeId && !list.some(base => base.id === activeId)) setActiveId(undefined)
      if (!activeId && list.length) setActiveId(list[0]!.id)
    } catch (failure) {
      setError(messageOf(failure))
    }
  }

  async function loadDocuments(baseId: string): Promise<void> {
    try {
      setDocuments(await api.documents(baseId))
    } catch (failure) {
      setError(messageOf(failure))
    }
  }

  async function loadSettings(): Promise<void> {
    try {
      setSettings(await api.settings())
    } catch (failure) {
      setError(messageOf(failure))
    }
  }

  async function signIn(): Promise<void> {
    setBusy('sign-in')
    setError('')
    try {
      await api.login({ username: login.username, password: login.password })
      setLogin({ username: '', password: '' })
      await refreshStatus()
      await refreshBases()
    } catch (failure) {
      setError(messageOf(failure))
    } finally {
      setBusy('')
    }
  }

  async function setPassword(): Promise<void> {
    setBusy('bootstrap')
    setError('')
    try {
      await api.saveSettings({ adminPassword: bootstrap.password })
      setBootstrap({ password: '' })
      await refreshStatus()
    } catch (failure) {
      setError(messageOf(failure))
    } finally {
      setBusy('')
    }
  }

  async function signOut(): Promise<void> {
    await api.logout().catch(() => undefined)
    setStatus(undefined)
    setBases([])
    setActiveId(undefined)
    await refreshStatus()
  }

  async function createBase(): Promise<void> {
    if (!creating) return
    setBusy('create')
    setError('')
    try {
      const name = creating.name.trim() || 'Untitled'
      if (creating.kind === 'folder') {
        await api.createBase({ name, kind: 'folder', source: { root: creating.root.trim() } })
      } else if (creating.kind === 'sharepoint') {
        const resolved = await api.resolveSharePoint(creating.siteUrl.trim())
        await api.createBase({ name, kind: 'sharepoint', source: { ...resolved, siteUrl: creating.siteUrl.trim() } })
      } else {
        await api.createBase({ name, kind: 'internal' })
      }
      setCreating(undefined)
      await refreshBases()
    } catch (failure) {
      setError(messageOf(failure))
    } finally {
      setBusy('')
    }
  }

  async function toggleShared(baseId: string, shared: boolean): Promise<void> {
    try {
      await api.updateBase(baseId, { shared })
      await refreshBases()
    } catch (failure) {
      setError(messageOf(failure))
    }
  }

  async function deleteBase(baseId: string): Promise<void> {
    if (!window.confirm(t('confirmDelete'))) return
    try {
      await api.deleteBase(baseId)
      if (activeId === baseId) setActiveId(undefined)
      await refreshBases()
    } catch (failure) {
      setError(messageOf(failure))
    }
  }

  async function importFiles(files: FileList | null): Promise<void> {
    if (!files || !activeId) return
    setBusy('import')
    setError('')
    try {
      for (const file of Array.from(files)) {
        const data = await fileToBase64(file)
        await api.importDocument(activeId, { name: file.name, data })
      }
      await loadDocuments(activeId)
      await refreshBases()
    } catch (failure) {
      setError(messageOf(failure))
    } finally {
      setBusy('')
    }
  }

  async function syncBase(): Promise<void> {
    if (!activeId) return
    setBusy('sync')
    setError('')
    try {
      await api.sync(activeId)
      await loadDocuments(activeId)
      await refreshBases()
    } catch (failure) {
      setError(messageOf(failure))
    } finally {
      setBusy('')
    }
  }

  async function runSearch(): Promise<void> {
    if (!query.trim()) return
    setBusy('search')
    setError('')
    try {
      setResult(await api.search(query.trim(), activeId))
    } catch (failure) {
      setError(messageOf(failure))
    } finally {
      setBusy('')
    }
  }

  async function openHit(hit: ApiHit): Promise<void> {
    try {
      const doc = await api.document(hit.documentId)
      setView({ doc, chunkId: hit.chunkId })
    } catch (failure) {
      setError(messageOf(failure))
    }
  }

  async function saveSettings(): Promise<void> {
    if (!settings) return
    setBusy('save')
    setError('')
    try {
      const payload: Record<string, unknown> = {
        authMode: settings.authMode,
        embeddingProvider: settings.embeddingProvider,
        embeddingModel: settings.embeddingModel,
        embeddingBaseUrl: settings.embeddingBaseUrl,
        rerankModel: settings.rerankModel,
        rerankBaseUrl: settings.rerankBaseUrl,
        chunkSize: Number(settings.chunkSize),
        chunkOverlap: Number(settings.chunkOverlap),
        topK: Number(settings.topK),
        aclMode: settings.aclMode,
        ocrEnabled: Boolean(settings.ocrEnabled),
        ocrProvider: settings.ocrProvider,
        ocrLanguage: settings.ocrLanguage,
        ovisModelDir: settings.ovisModelDir,
        ocrFallback: settings.ocrFallback,
        ovisMinFreeMiB: Number(settings.ovisMinFreeMiB),
        sharepoint: settings.sharepoint,
      }
      if (settings.embeddingApiKey && settings.embeddingApiKey !== '••••') payload.embeddingApiKey = settings.embeddingApiKey
      if (typeof settings.newPassword === 'string' && settings.newPassword) payload.adminPassword = settings.newPassword
      setSettings(await api.saveSettings(payload))
      await refreshStatus()
    } catch (failure) {
      setError(messageOf(failure))
    } finally {
      setBusy('')
    }
  }

  const active = useMemo(() => bases.find(base => base.id === activeId), [bases, activeId])
  if (!open) return null

  return (
    <div style={styles.overlay} role="dialog" aria-label={t('title')}>
      <style>{keyframes}</style>
      <header style={styles.header}>
        <div>
          <strong style={{ fontSize: 15 }}>{t('title')}</strong>
          <div style={styles.subtitle}>{t('subtitle')}</div>
        </div>
        <div style={styles.headerRight}>
          {status?.auth.signedIn && status.auth.user && (
            <span style={styles.user}>{t('signedInAs')} <b>{status.auth.user.name}</b></span>
          )}
          {status?.auth.signedIn && status.auth.mode !== 'none' && (
            <button type="button" style={styles.button} onClick={() => void signOut()}>{t('signOut')}</button>
          )}
          <button type="button" style={styles.primaryButton} onClick={() => setOpen(false)}>{t('close')}</button>
        </div>
      </header>

      {error && <div style={styles.error}>{error}</div>}

      {!signedIn ? (
        <div style={styles.center}>
          <div style={styles.card}>
            {status?.auth.mode === 'local' && !status.auth.signedIn && (
              <>
                <h3 style={styles.h3}>{t('signIn')}</h3>
                <p style={styles.hint}>{t('signInHintLocal')}</p>
                <input
                  type="password" style={styles.input} placeholder={t('adminPassword')}
                  value={login.password} onChange={event => setLogin({ ...login, password: event.target.value })}
                />
                <button type="button" style={styles.primaryButton} disabled={busy !== ''} onClick={() => void signIn()}>
                  {busy === 'sign-in' ? t('loading') : t('signIn')}
                </button>
                <hr style={styles.hr} />
                <p style={styles.hint}>{t('firstRun')}</p>
                <input
                  type="password" style={styles.input} placeholder={t('setAdminPassword')}
                  value={bootstrap.password} onChange={event => setBootstrap({ password: event.target.value })}
                />
                <button type="button" style={styles.button} disabled={busy !== ''} onClick={() => void setPassword()}>
                  {t('setAdminPassword')}
                </button>
              </>
            )}
            {status?.auth.mode === 'ad' && (
              <>
                <h3 style={styles.h3}>{t('signIn')}</h3>
                <p style={styles.hint}>{t('signInHintAd')}</p>
                <input
                  style={styles.input} placeholder={t('username')} autoComplete="username"
                  value={login.username} onChange={event => setLogin({ ...login, username: event.target.value })}
                />
                <input
                  type="password" style={styles.input} placeholder={t('password')} autoComplete="current-password"
                  value={login.password} onChange={event => setLogin({ ...login, password: event.target.value })}
                  onKeyDown={event => { if (event.key === 'Enter') void signIn() }}
                />
                <button type="button" style={styles.primaryButton} disabled={busy !== ''} onClick={() => void signIn()}>
                  {busy === 'sign-in' ? t('loading') : t('signIn')}
                </button>
              </>
            )}
          </div>
        </div>
      ) : view ? (
        <SourceView t={t} view={view.doc} chunkId={view.chunkId} onBack={() => setView(undefined)} rawUrl={api.rawUrl(view.doc.document.id)} />
      ) : (
        <>
          <nav style={styles.tabs}>
            {(['bases', 'search', 'settings'] as const).map(name => (
              <button
                key={name} type="button" onClick={() => setTab(name)}
                style={{ ...styles.tab, ...(tab === name ? styles.tabActive : {}) }}
              >{t(name)}</button>
            ))}
          </nav>

          {tab === 'bases' && (
            <div style={styles.body}>
              <aside style={styles.aside}>
                <div style={styles.asideHeader}>
                  <span style={styles.asideTitle}>{t('bases')}</span>
                  {canConfigure && (
                    <button type="button" style={styles.smallButton} onClick={() => setCreating({ name: '', kind: 'internal', root: '', siteUrl: '' })}>
                      + {t('newBase')}
                    </button>
                  )}
                </div>
                {creating && (
                  <div style={styles.createBox}>
                    <input style={styles.input} placeholder={t('baseName')} value={creating.name}
                      onChange={event => setCreating({ ...creating, name: event.target.value })} />
                    <select style={styles.input} value={creating.kind}
                      onChange={event => setCreating({ ...creating, kind: event.target.value as ApiBase['kind'] })}>
                      <option value="internal">{t('internal')}</option>
                      <option value="folder">{t('folder')}</option>
                      <option value="sharepoint">{t('oneDrive')}</option>
                    </select>
                    {creating.kind === 'folder' && (
                      <input style={styles.input} placeholder={t('folderPath')} value={creating.root}
                        onChange={event => setCreating({ ...creating, root: event.target.value })} />
                    )}
                    {creating.kind === 'sharepoint' && (
                      <input style={styles.input} placeholder="https://contoso.sharepoint.com/sites/HR — or alice@contoso.com" value={creating.siteUrl}
                        onChange={event => setCreating({ ...creating, siteUrl: event.target.value })} />
                    )}
                    <div style={styles.row}>
                      <button type="button" style={styles.primaryButton} disabled={busy !== ''} onClick={() => void createBase()}>{t('create')}</button>
                      <button type="button" style={styles.button} onClick={() => setCreating(undefined)}>{t('cancel')}</button>
                    </div>
                  </div>
                )}
                {bases.map(base => (
                  <button
                    key={base.id} type="button" onClick={() => setActiveId(base.id)}
                    style={{ ...styles.baseRow, ...(base.id === activeId ? styles.baseRowActive : {}) }}
                  >
                    <span style={styles.baseAvatar}>{base.name.slice(0, 1).toUpperCase()}</span>
                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{base.name}</span>
                    {base.shared ? <span style={styles.badge}>{t('shared')}</span> : null}
                    <small style={styles.muted}>{base.documentCount}</small>
                  </button>
                ))}
                {!bases.length && <p style={styles.hint}>{t('noDocuments')}</p>}
              </aside>

              <main style={styles.main}>
                {active && (
                  <>
                    <div style={styles.rowBetween}>
                      <div>
                        <h3 style={styles.h3}>{active.name}</h3>
                        <small style={styles.muted}>
                          {active.kind} · {active.documentCount} {t('documents')} · {active.chunkCount} {t('chunks')}
                          {active.source?.kind === 'folder' ? ` · ${active.source.root}` : ''}
                        </small>
                      </div>
                      <div style={styles.row}>
                        {canConfigure && (
                          <label style={styles.sharedToggle} title={t('availableToEveryone')}>
                            <input type="checkbox" checked={active.shared === true}
                              onChange={event => void toggleShared(active.id, event.target.checked)} />
                            {t('availableToEveryone')}
                          </label>
                        )}
                        <label style={styles.button}>
                          {t('importFiles')}
                          <input type="file" multiple style={{ display: 'none' }}
                            onChange={event => { void importFiles(event.target.files); event.target.value = '' }} />
                        </label>
                        {active.kind !== 'internal' && (
                          <button type="button" style={styles.button} disabled={busy !== ''} onClick={() => void syncBase()}>
                            {busy === 'sync' ? t('loading') : t('sync')}
                          </button>
                        )}
                        {canConfigure && (
                          <button type="button" style={styles.dangerButton} onClick={() => void deleteBase(active.id)}>{t('delete')}</button>
                        )}
                      </div>
                    </div>

                    <div style={styles.searchRow}>
                      <input
                        style={{ ...styles.input, flex: 1 }} placeholder={t('searchInBase')} value={query}
                        onChange={event => setQuery(event.target.value)}
                        onKeyDown={event => { if (event.key === 'Enter') void runSearch() }}
                      />
                      <button type="button" style={styles.primaryButton} disabled={busy === 'search'} onClick={() => void runSearch()}>
                        {busy === 'search' ? t('loading') : t('search')}
                      </button>
                    </div>

                    {result && (
                      <section aria-label={t('results')}>
                        <div style={styles.resultsMeta}>
                          {result.hits.length} {t('chunks')} · {result.mode} · {result.tookMs} ms
                          {result.acl ? ` · ${result.acl.hidden} ${t('hide')}` : ''}
                        </div>
                        {result.hits.map(hit => (
                          <button key={hit.chunkId} type="button" style={styles.hit} onClick={() => void openHit(hit)}>
                            <div style={styles.hitTitle}>
                              {hit.title}{hit.heading ? ` · ${hit.heading}` : ''}
                              {hit.pageStart ? <span style={styles.muted}> · {t('page')} {hit.pageStart}</span> : null}
                            </div>
                            <div style={styles.hitText}>{hit.text.slice(0, 420)}{hit.text.length > 420 ? '…' : ''}</div>
                          </button>
                        ))}
                        {!result.hits.length && <p style={styles.hint}>{t('noResults')}</p>}
                      </section>
                    )}

                    <h4 style={styles.h4}>{t('documents')}</h4>
                    <table style={styles.table}>
                      <thead>
                        <tr>
                          <th style={styles.th}>Title</th>
                          <th style={styles.th}>Status</th>
                          <th style={styles.th}>{t('pages')}</th>
                          <th style={styles.th}>{t('chunks')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {documents.map(doc => (
                          <tr key={doc.id}>
                            <td style={styles.td}>
                              <button type="button" style={styles.link} onClick={() => void openDoc(doc.id)}>{doc.title}</button>
                              {doc.error ? <div style={styles.docError}>{doc.error}</div> : null}
                            </td>
                            <td style={styles.td}>{doc.status}</td>
                            <td style={styles.td}>{doc.pages}</td>
                            <td style={styles.td}>{doc.chunkCount}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {!documents.length && <p style={styles.hint}>{t('noDocuments')}</p>}
                  </>
                )}
                {!active && <p style={styles.hint}>{t('newBase')}</p>}
              </main>
            </div>
          )}

          {tab === 'search' && (
            <div style={styles.main}>
              <div style={styles.searchRow}>
                <input
                  style={{ ...styles.input, flex: 1 }} placeholder={t('searchPlaceholder')} value={query}
                  onChange={event => setQuery(event.target.value)}
                  onKeyDown={event => { if (event.key === 'Enter') void runSearch() }}
                />
                <button type="button" style={styles.primaryButton} disabled={busy === 'search'} onClick={() => void runSearch()}>{t('search')}</button>
              </div>
              {result && (
                <section>
                  <div style={styles.resultsMeta}>{result.hits.length} {t('chunks')} · {result.mode} · {result.tookMs} ms</div>
                  {result.hits.map(hit => (
                    <button key={hit.chunkId} type="button" style={styles.hit} onClick={() => void openHit(hit)}>
                      <div style={styles.hitTitle}>
                        {hit.title}{hit.heading ? ` · ${hit.heading}` : ''}
                        {hit.pageStart ? <span style={styles.muted}> · {t('page')} {hit.pageStart}</span> : null}
                      </div>
                      <div style={styles.hitText}>{hit.text.slice(0, 420)}{hit.text.length > 420 ? '…' : ''}</div>
                    </button>
                  ))}
                  {!result.hits.length && <p style={styles.hint}>{t('noResults')}</p>}
                </section>
              )}
            </div>
          )}

          {tab === 'settings' && (
            <div style={styles.main}>
              {!settings ? <p style={styles.hint}>{t('loading')}</p> : (
                <div style={styles.settingsGrid}>
                  <section style={styles.card}>
                    <h4 style={styles.h4}>{t('auth')}</h4>
                    <label style={styles.label}>{t('authMode')}
                      <select style={styles.input} value={String(settings.authMode ?? 'none')}
                        onChange={event => setSettings({ ...settings, authMode: event.target.value })}>
                        <option value="none">{t('authNone')}</option>
                        <option value="local">{t('authLocal')}</option>
                        <option value="ad">{t('authAd')}</option>
                      </select>
                    </label>
                    <label style={styles.label}>{t('setAdminPassword')}
                      <input type="password" style={styles.input} placeholder="••••••••" value={String(settings.newPassword ?? '')}
                        onChange={event => setSettings({ ...settings, newPassword: event.target.value })} />
                    </label>
                  </section>

                  <section style={styles.card}>
                    <h4 style={styles.h4}>{t('embedding')}</h4>
                    <label style={styles.label}>{t('embeddingProvider')}
                      <select style={styles.input} value={String(settings.embeddingProvider ?? 'none')}
                        onChange={event => setSettings({ ...settings, embeddingProvider: event.target.value })}>
                        <option value="none">none (lexical)</option>
                        <option value="openai">openai-compatible</option>
                        <option value="ollama">ollama</option>
                      </select>
                    </label>
                    <label style={styles.label}>{t('embeddingModel')}
                      <input style={styles.input} value={String(settings.embeddingModel ?? '')}
                        onChange={event => setSettings({ ...settings, embeddingModel: event.target.value })} />
                    </label>
                    <label style={styles.label}>{t('embeddingBaseUrl')}
                      <input style={styles.input} value={String(settings.embeddingBaseUrl ?? '')}
                        onChange={event => setSettings({ ...settings, embeddingBaseUrl: event.target.value })} />
                    </label>
                    <label style={styles.label}>{t('embeddingApiKey')}
                      <input type="password" style={styles.input} value={String(settings.embeddingApiKey ?? '')}
                        onChange={event => setSettings({ ...settings, embeddingApiKey: event.target.value })} />
                    </label>
                    <label style={styles.label}>{t('rerankModel')}
                      <input style={styles.input} value={String(settings.rerankModel ?? '')}
                        onChange={event => setSettings({ ...settings, rerankModel: event.target.value })} />
                    </label>
                    <label style={styles.label}>{t('rerankBaseUrl')}
                      <input style={styles.input} value={String(settings.rerankBaseUrl ?? '')}
                        onChange={event => setSettings({ ...settings, rerankBaseUrl: event.target.value })} />
                    </label>
                  </section>

                  <section style={styles.card}>
                    <h4 style={styles.h4}>{t('ocr')}</h4>
                    <label style={styles.label}>
                      <input type="checkbox" checked={Boolean(settings.ocrEnabled)}
                        onChange={event => setSettings({ ...settings, ocrEnabled: event.target.checked })} />
                      {t('ocrEnabled')}
                    </label>
                    <label style={styles.label}>{t('ocrProvider')}
                      <select style={styles.input} value={String(settings.ocrProvider ?? 'tesseract')}
                        onChange={event => setSettings({ ...settings, ocrProvider: event.target.value })}>
                        <option value="tesseract">tesseract (local)</option>
                        <option value="ovis">OvisOCR3 (managed)</option>
                        <option value="external">external endpoint</option>
                        <option value="none">none</option>
                      </select>
                    </label>
                    <label style={styles.label}>{t('ocrLanguage')}
                      <input style={styles.input} value={String(settings.ocrLanguage ?? 'eng')}
                        onChange={event => setSettings({ ...settings, ocrLanguage: event.target.value })} />
                    </label>
                    <label style={styles.label}>Ovis OCR model directory (empty = auto-detect)
                      <input style={styles.input} value={String(settings.ovisModelDir ?? '')}
                        onChange={event => setSettings({ ...settings, ovisModelDir: event.target.value })} />
                    </label>
                    <label style={styles.label}>When the NVIDIA GPU is busy
                      <select style={styles.input} value={String(settings.ocrFallback ?? 'tesseract')}
                        onChange={event => setSettings({ ...settings, ocrFallback: event.target.value })}>
                        <option value="tesseract">fall back to CPU tesseract</option>
                        <option value="external">fall back to the external OCR endpoint</option>
                        <option value="none">fail the document</option>
                      </select>
                    </label>
                    <label style={styles.label}>Skip Ovis below free GPU memory (MiB)
                      <input type="number" style={styles.input} value={Number(settings.ovisMinFreeMiB ?? 1024)}
                        onChange={event => setSettings({ ...settings, ovisMinFreeMiB: Number(event.target.value) })} />
                    </label>
                  </section>

                  <section style={styles.card}>
                    <h4 style={styles.h4}>{t('chunking')}</h4>
                    <label style={styles.label}>{t('chunkSize')}
                      <input type="number" style={styles.input} value={Number(settings.chunkSize ?? 800)}
                        onChange={event => setSettings({ ...settings, chunkSize: Number(event.target.value) })} />
                    </label>
                    <label style={styles.label}>{t('chunkOverlap')}
                      <input type="number" style={styles.input} value={Number(settings.chunkOverlap ?? 100)}
                        onChange={event => setSettings({ ...settings, chunkOverlap: Number(event.target.value) })} />
                    </label>
                    <label style={styles.label}>{t('topK')}
                      <input type="number" style={styles.input} value={Number(settings.topK ?? 4)}
                        onChange={event => setSettings({ ...settings, topK: Number(event.target.value) })} />
                    </label>
                    <label style={styles.label}>{t('aclMode')}
                      <select style={styles.input} value={String(settings.aclMode ?? 'prefilter')}
                        onChange={event => setSettings({ ...settings, aclMode: event.target.value })}>
                        <option value="prefilter">prefilter (check before ranking)</option>
                        <option value="postfilter">postfilter (rank, then check)</option>
                      </select>
                    </label>
                  </section>

                  <section style={styles.card}>
                    <h4 style={styles.h4}>{t('sharepointSection')}</h4>
                    <label style={styles.label}>{t('tenantId')}
                      <input style={styles.input} value={String((settings.sharepoint as Record<string, unknown> | undefined)?.tenantId ?? '')}
                        onChange={event => setSettings({ ...settings, sharepoint: { ...(settings.sharepoint as object), tenantId: event.target.value } })} />
                    </label>
                    <label style={styles.label}>{t('clientId')}
                      <input style={styles.input} value={String((settings.sharepoint as Record<string, unknown> | undefined)?.clientId ?? '')}
                        onChange={event => setSettings({ ...settings, sharepoint: { ...(settings.sharepoint as object), clientId: event.target.value } })} />
                    </label>
                    <label style={styles.label}>{t('clientSecret')}
                      <input type="password" style={styles.input} value={String((settings.sharepoint as Record<string, unknown> | undefined)?.clientSecret ?? '')}
                        onChange={event => setSettings({ ...settings, sharepoint: { ...(settings.sharepoint as object), clientSecret: event.target.value } })} />
                    </label>
                  </section>

                  <div style={styles.row}>
                    <button type="button" style={styles.primaryButton} disabled={busy === 'save'} onClick={() => void saveSettings()}>
                      {busy === 'save' ? t('loading') : t('save')}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  )

  async function openDoc(documentId: string): Promise<void> {
    try {
      const doc = await api.document(documentId)
      setView({ doc })
    } catch (failure) {
      setError(messageOf(failure))
    }
  }
}

// ── source viewer with verified highlight ──────────────────────────────────

function SourceView({ t, view, chunkId, onBack, rawUrl }: { t: Translate; view: ApiDocumentView; chunkId?: string; onBack: () => void; rawUrl: string }) {
  const markRef = useRef<HTMLElement | null>(null)
  const chunk = chunkId ? view.chunks.find(entry => entry.id === chunkId) : undefined
  useEffect(() => {
    markRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [chunkId])
  const markdown = view.markdown
  const before = chunk ? markdown.slice(0, chunk.charStart) : markdown
  const highlighted = chunk ? markdown.slice(chunk.charStart, chunk.charEnd) : ''
  const after = chunk ? markdown.slice(chunk.charEnd) : ''
  const lineStart = (before.match(/\n/g) ?? []).length + 1
  const lineEnd = lineStart + (highlighted.match(/\n/g) ?? []).length

  return (
    <div style={styles.viewer}>
      <div style={styles.rowBetween}>
        <div>
          <h3 style={styles.h3}>{view.document.title}</h3>
          <small style={styles.muted}>
            {chunk ? `Lines ${lineStart}–${lineEnd}` : `${view.document.pages} ${t('pages')}`} · revision {view.revision}
          </small>
        </div>
        <div style={styles.row}>
          <a href={rawUrl} target="_blank" rel="noreferrer" style={styles.button}>{t('openSource')}</a>
          <button type="button" style={styles.primaryButton} onClick={onBack}>{t('close')}</button>
        </div>
      </div>
      <pre style={styles.pre}>
        {before}
        {chunk ? <mark ref={markRef as never} className="kb-cited" style={styles.mark}>{highlighted}</mark> : null}
        {after}
      </pre>
    </div>
  )
}

// ── styles ─────────────────────────────────────────────────────────────────

const keyframes = `@keyframes kb-pulse{0%,45%{background:#f5cb5588}100%{background:#f5cb5528}}.kb-cited{animation:kb-pulse 1.8s ease-out}@media(prefers-reduced-motion:reduce){.kb-cited{animation:none}}`

const styles: Record<string, React.CSSProperties> = {
  overlay: {
    position: 'fixed', inset: 0, zIndex: 1100, display: 'flex', flexDirection: 'column',
    background: '#f3f4f6', color: '#111827', font: '13px/1.5 Inter, system-ui, -apple-system, Segoe UI, sans-serif',
  },
  header: {
    display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12,
    padding: '12px 20px', background: '#ffffff', borderBottom: '1px solid #e5e7eb',
  },
  headerRight: { display: 'flex', alignItems: 'center', gap: 10 },
  subtitle: { color: '#6b7280', fontSize: 12 },
  user: { fontSize: 12, color: '#4b5563' },
  tabs: { display: 'flex', gap: 4, margin: '12px 20px 0', background: '#e9ebef', padding: 3, borderRadius: 10, width: 'fit-content' },
  tab: { background: 'transparent', color: '#4b5563', border: 0, borderRadius: 8, padding: '6px 14px', cursor: 'pointer', fontSize: 13 },
  tabActive: { background: '#ffffff', color: '#111827', fontWeight: 600, boxShadow: '0 1px 2px rgba(0,0,0,.08)' },
  body: { display: 'flex', flex: 1, minHeight: 0, margin: '12px 20px 20px', gap: 16 },
  aside: { width: 272, background: '#ffffff', border: '1px solid #e5e7eb', borderRadius: 12, overflow: 'auto', padding: 12, boxShadow: '0 1px 2px rgba(0,0,0,.04)' },
  asideHeader: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 },
  asideTitle: { fontWeight: 600, color: '#6b7280', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.06 },
  baseRow: {
    display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left',
    background: 'transparent', color: 'inherit', border: '1px solid transparent', borderRadius: 9,
    padding: '7px 8px', cursor: 'pointer', fontSize: 13,
  },
  baseRowActive: { background: '#eff6ff', borderColor: '#bfdbfe' },
  baseAvatar: {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 26, height: 26,
    borderRadius: 8, background: '#e0e7ff', color: '#3730a3', fontWeight: 600, fontSize: 12, flexShrink: 0,
  },
  badge: {
    fontSize: 10, fontWeight: 500, background: '#dcfce7', color: '#166534',
    borderRadius: 999, padding: '1px 7px', flexShrink: 0,
  },
  sharedToggle: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: '#374151', cursor: 'pointer' },
  main: { flex: 1, overflow: 'auto', padding: '18px 20px', background: '#ffffff', border: '1px solid #e5e7eb', borderRadius: 12, minWidth: 0, boxShadow: '0 1px 2px rgba(0,0,0,.04)' },
  row: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
  rowBetween: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, marginBottom: 12 },
  h3: { margin: '0 0 3px', fontSize: 16, color: '#111827' },
  h4: { margin: '18px 0 10px', fontSize: 13, color: '#111827' },
  hint: { opacity: 0.7, fontSize: 12, color: '#6b7280' },
  muted: { color: '#6b7280', fontSize: 12 },
  input: {
    width: '100%', boxSizing: 'border-box', padding: '8px 10px', marginBottom: 8, borderRadius: 8,
    border: '1px solid #d1d5db', background: '#ffffff', color: '#111827', fontSize: 13,
  },
  button: {
    display: 'inline-flex', alignItems: 'center', gap: 6, padding: '6px 11px', borderRadius: 8,
    border: '1px solid #d1d5db', background: '#ffffff', color: '#374151',
    fontSize: 12, cursor: 'pointer', textDecoration: 'none',
  },
  primaryButton: {
    padding: '6px 13px', borderRadius: 8, border: '1px solid #2563eb',
    background: '#2563eb', color: '#ffffff', fontSize: 12, fontWeight: 600, cursor: 'pointer',
  },
  smallButton: {
    padding: '3px 9px', borderRadius: 7, border: '1px solid #d1d5db',
    background: '#ffffff', color: '#374151', fontSize: 11, cursor: 'pointer',
  },
  dangerButton: {
    padding: '6px 11px', borderRadius: 8, border: '1px solid #fecaca',
    background: '#ffffff', color: '#dc2626', fontSize: 12, cursor: 'pointer',
  },
  sidebarButton: {
    display: 'flex', alignItems: 'center', gap: 8, width: '100%', padding: '8px 10px',
    background: 'transparent', color: 'inherit', border: 0, borderRadius: 8, cursor: 'pointer', fontSize: 13,
  },
  center: { flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24 },
  card: {
    border: '1px solid #e5e7eb', borderRadius: 12, padding: 18, marginBottom: 12, minWidth: 280,
    background: '#ffffff', boxShadow: '0 1px 2px rgba(0,0,0,.04)',
  },
  createBox: { border: '1px dashed #cbd5e1', borderRadius: 10, padding: 10, marginBottom: 10, background: '#f9fafb' },
  hr: { border: 0, borderTop: '1px solid #e5e7eb', margin: '14px 0' },
  searchRow: { display: 'flex', gap: 8, marginBottom: 14, alignItems: 'center' },
  resultsMeta: { fontSize: 11, color: '#6b7280', marginBottom: 8 },
  hit: {
    display: 'block', width: '100%', textAlign: 'left', background: '#ffffff', color: 'inherit',
    border: '1px solid #e5e7eb', borderRadius: 10, padding: '10px 12px', marginBottom: 8, cursor: 'pointer',
  },
  hitTitle: { fontWeight: 600, fontSize: 12.5, marginBottom: 4, color: '#111827' },
  hitText: { fontSize: 12, color: '#4b5563', whiteSpace: 'pre-wrap', maxHeight: 130, overflow: 'hidden' },
  table: { width: '100%', borderCollapse: 'collapse', fontSize: 12.5 },
  th: { textAlign: 'left', color: '#6b7280', fontWeight: 500, fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.04, padding: '6px 6px', borderBottom: '1px solid #e5e7eb' },
  td: { padding: '7px 6px', borderBottom: '1px solid #f3f4f6', verticalAlign: 'top' },
  link: { background: 'transparent', border: 0, color: '#2563eb', textDecoration: 'none', cursor: 'pointer', padding: 0, fontSize: 12.5 },
  docError: { color: '#dc2626', fontSize: 11, marginTop: 2 },
  error: { margin: '10px 20px 0', padding: '8px 12px', borderRadius: 8, background: '#fef2f2', color: '#b91c1c', fontSize: 12, border: '1px solid #fecaca' },
  viewer: { flex: 1, display: 'flex', flexDirection: 'column', padding: '16px 20px', minHeight: 0, background: '#ffffff', margin: '12px 20px 20px', borderRadius: 12, border: '1px solid #e5e7eb' },
  pre: { flex: 1, overflow: 'auto', whiteSpace: 'pre-wrap', font: '12.5px/1.65 ui-monospace, SFMono-Regular, Menlo, monospace', margin: 0, padding: 14, background: '#f9fafb', borderRadius: 10, border: '1px solid #f3f4f6' },
  mark: { background: '#fef3c7', borderLeft: '3px solid #d97706', color: 'inherit' },
  settingsGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(310px, 1fr))', gap: 12, alignContent: 'start' },
  label: { display: 'block', fontSize: 12, color: '#374151', marginBottom: 2 },
}

function messageOf(value: unknown): string {
  return value instanceof Error ? value.message : String(value)
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = String(reader.result ?? '')
      const index = result.indexOf(',')
      resolve(index >= 0 ? result.slice(index + 1) : result)
    }
    reader.onerror = () => reject(new Error(`Cannot read ${file.name}`))
    reader.readAsDataURL(file)
  })
}

export function apply(ctx: Context): void {
  const slots = ctx.get('slots') as SlotsService | undefined
  const locale = ctx.get('locale') as LocaleService | undefined
  if (!slots || !locale) return
  ctx.effect(() => locale.register(NS, { en, zh }), 'ui-knowledge: dictionaries')
  const t = locale.bind(NS)
  slots.inject('sidebar.footer.action', () => slots.register({
    name: 'sidebar.footer.action', id: 'knowledge', order: 10, label: () => t('nav'),
    inject: () => ({ t }),
  }, SidebarAction))
  slots.inject('shell.overlay', () => slots.register({
    name: 'shell.overlay', id: 'knowledge', order: 10, label: () => t('title'),
    inject: () => ({ t }),
  }, KnowledgePanel))
}
