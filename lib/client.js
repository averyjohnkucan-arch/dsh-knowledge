window.__ModuleLoader__.load({ id: "dsh-knowledge", factory: (require) => {
var module = { exports: {} };

"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/ui/client/index.tsx
var index_exports = {};
__export(index_exports, {
  apply: () => apply,
  inject: () => inject
});
module.exports = __toCommonJS(index_exports);
var import_react = require("react");

// src/ui/client/api.ts
var KnowledgeApi = class {
  async request(path, init = {}) {
    const response = await fetch(path, {
      credentials: "same-origin",
      headers: { "content-type": "application/json", ...init.headers ?? {} },
      ...init
    });
    const body = await response.json().catch(() => ({ ok: false, error: { message: `HTTP ${response.status}` } }));
    if (!response.ok || body.ok !== true) throw new Error(body.error?.message ?? `Request failed (${response.status})`);
    return body.value;
  }
  status() {
    return this.request("/knowledge/status");
  }
  login(body) {
    return this.request("/knowledge/auth/login", { method: "POST", body: JSON.stringify(body) });
  }
  logout() {
    return this.request("/knowledge/auth/logout", { method: "POST", body: "{}" });
  }
  bases() {
    return this.request("/knowledge/bases");
  }
  createBase(body) {
    return this.request("/knowledge/bases", { method: "POST", body: JSON.stringify(body) });
  }
  updateBase(id, body) {
    return this.request(`/knowledge/bases/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(body) });
  }
  deleteBase(id) {
    return this.request(`/knowledge/bases/${encodeURIComponent(id)}`, { method: "DELETE", body: "{}" });
  }
  documents(baseId) {
    return this.request(`/knowledge/bases/${encodeURIComponent(baseId)}/documents`);
  }
  importDocument(baseId, body) {
    return this.request(`/knowledge/bases/${encodeURIComponent(baseId)}/import`, { method: "POST", body: JSON.stringify(body) });
  }
  sync(baseId) {
    return this.request(`/knowledge/bases/${encodeURIComponent(baseId)}/sync`, { method: "POST", body: "{}" });
  }
  search(query, baseId, topK = 6) {
    const body = JSON.stringify({ query, topK });
    return baseId ? this.request(`/knowledge/bases/${encodeURIComponent(baseId)}/search`, { method: "POST", body }) : this.request("/knowledge/search", { method: "POST", body });
  }
  document(documentId) {
    return this.request(`/knowledge/documents/${encodeURIComponent(documentId)}`);
  }
  settings() {
    return this.request("/knowledge/settings");
  }
  saveSettings(body) {
    return this.request("/knowledge/settings", { method: "PATCH", body: JSON.stringify(body) });
  }
  resolveSharePoint(siteUrl) {
    return this.request("/knowledge/sharepoint/resolve", { method: "POST", body: JSON.stringify({ siteUrl }) });
  }
  stats() {
    return this.request("/knowledge/stats");
  }
  rawUrl(documentId) {
    return `/knowledge/documents/${encodeURIComponent(documentId)}/raw`;
  }
};

// src/ui/client/locales.ts
var en = {
  nav: "Knowledge",
  title: "Knowledge base",
  subtitle: "Documents \xB7 OCR \xB7 retrieval \xB7 access control",
  bases: "Bases",
  search: "Search",
  settings: "Settings",
  close: "Close",
  signIn: "Sign in",
  signOut: "Sign out",
  username: "Domain username",
  password: "Password",
  adminPassword: "Admin password",
  setAdminPassword: "Set admin password",
  signInHintAd: "Use your domain account.",
  signInHintLocal: "Enter the admin password.",
  signedInAs: "Signed in as",
  newBase: "New base",
  create: "Create",
  cancel: "Cancel",
  baseName: "Base name",
  internal: "Internal (uploads)",
  folder: "External folder",
  sharepoint: "SharePoint",
  folderPath: "Folder path on this host",
  siteUrl: "SharePoint site URL",
  resolve: "Resolve",
  resolved: "Resolved",
  documents: "Documents",
  availableToEveryone: "Available to everyone",
  shared: "shared",
  oneDrive: "SharePoint / OneDrive",
  importFiles: "Import files",
  sync: "Sync",
  delete: "Delete",
  open: "Open",
  noDocuments: "No documents yet. Import files or sync the folder.",
  searchPlaceholder: "Search everything\u2026",
  searchInBase: "Search this base\u2026",
  results: "Results",
  noResults: "No passages matched.",
  pages: "pages",
  chunks: "passages",
  page: "Page",
  hide: "hidden by permissions",
  openSource: "Open source",
  settingsSaved: "Settings saved",
  embedding: "Embeddings",
  embeddingProvider: "Provider",
  embeddingModel: "Model",
  embeddingBaseUrl: "API base URL",
  embeddingApiKey: "API key",
  rerank: "Reranking",
  rerankModel: "Rerank model",
  rerankBaseUrl: "Rerank API base URL",
  ocr: "OCR",
  ocrEnabled: "OCR scanned pages",
  ocrProvider: "OCR provider",
  ocrLanguage: "OCR language",
  chunking: "Chunking",
  chunkSize: "Target passage size (tokens)",
  chunkOverlap: "Passage overlap (tokens)",
  topK: "Results per search",
  aclMode: "Permission checks",
  auth: "Authentication",
  authMode: "Mode",
  authNone: "None (trusted local)",
  authLocal: "Local admin password",
  authAd: "Active Directory",
  sharepointSection: "SharePoint",
  tenantId: "Tenant id",
  clientId: "Client id",
  clientSecret: "Client secret",
  save: "Save",
  loading: "Loading\u2026",
  error: "Something went wrong",
  confirmDelete: "Delete this base and its index? Source files are not touched.",
  firstRun: "First run: set an admin password to enable authentication."
};
var zh = {
  nav: "\u77E5\u8BC6\u5E93",
  title: "\u77E5\u8BC6\u5E93",
  subtitle: "\u6587\u6863 \xB7 OCR \xB7 \u68C0\u7D22 \xB7 \u8BBF\u95EE\u63A7\u5236",
  bases: "\u77E5\u8BC6\u5E93",
  search: "\u641C\u7D22",
  settings: "\u8BBE\u7F6E",
  close: "\u5173\u95ED",
  signIn: "\u767B\u5F55",
  signOut: "\u9000\u51FA",
  username: "\u57DF\u8D26\u53F7",
  password: "\u5BC6\u7801",
  adminPassword: "\u7BA1\u7406\u5458\u5BC6\u7801",
  setAdminPassword: "\u8BBE\u7F6E\u7BA1\u7406\u5458\u5BC6\u7801",
  signInHintAd: "\u4F7F\u7528\u57DF\u8D26\u53F7\u767B\u5F55\u3002",
  signInHintLocal: "\u8F93\u5165\u7BA1\u7406\u5458\u5BC6\u7801\u3002",
  signedInAs: "\u5F53\u524D\u7528\u6237",
  newBase: "\u65B0\u5EFA\u77E5\u8BC6\u5E93",
  create: "\u521B\u5EFA",
  cancel: "\u53D6\u6D88",
  baseName: "\u540D\u79F0",
  internal: "\u5185\u90E8\uFF08\u4E0A\u4F20\uFF09",
  folder: "\u5916\u90E8\u6587\u4EF6\u5939",
  sharepoint: "SharePoint",
  folderPath: "\u4E3B\u673A\u4E0A\u7684\u6587\u4EF6\u5939\u8DEF\u5F84",
  siteUrl: "SharePoint \u7AD9\u70B9 URL",
  resolve: "\u89E3\u6790",
  resolved: "\u5DF2\u89E3\u6790",
  documents: "\u6587\u6863",
  availableToEveryone: "\u6240\u6709\u4EBA\u53EF\u7528",
  shared: "\u5171\u4EAB",
  oneDrive: "SharePoint / OneDrive",
  importFiles: "\u5BFC\u5165\u6587\u4EF6",
  sync: "\u540C\u6B65",
  delete: "\u5220\u9664",
  open: "\u6253\u5F00",
  noDocuments: "\u8FD8\u6CA1\u6709\u6587\u6863\u3002\u5BFC\u5165\u6587\u4EF6\u6216\u540C\u6B65\u6587\u4EF6\u5939\u3002",
  searchPlaceholder: "\u641C\u7D22\u5168\u90E8\u2026",
  searchInBase: "\u641C\u7D22\u6B64\u77E5\u8BC6\u5E93\u2026",
  results: "\u7ED3\u679C",
  noResults: "\u6CA1\u6709\u5339\u914D\u7684\u6BB5\u843D\u3002",
  pages: "\u9875",
  chunks: "\u6BB5\u843D",
  page: "\u9875",
  hide: "\u56E0\u6743\u9650\u9690\u85CF",
  openSource: "\u67E5\u770B\u6765\u6E90",
  settingsSaved: "\u8BBE\u7F6E\u5DF2\u4FDD\u5B58",
  embedding: "\u5411\u91CF\u5D4C\u5165",
  embeddingProvider: "\u63D0\u4F9B\u65B9",
  embeddingModel: "\u6A21\u578B",
  embeddingBaseUrl: "API \u5730\u5740",
  embeddingApiKey: "API \u5BC6\u94A5",
  rerank: "\u91CD\u6392\u5E8F",
  rerankModel: "\u91CD\u6392\u6A21\u578B",
  rerankBaseUrl: "\u91CD\u6392 API \u5730\u5740",
  ocr: "OCR",
  ocrEnabled: "\u5BF9\u626B\u63CF\u9875\u6267\u884C OCR",
  ocrProvider: "OCR \u63D0\u4F9B\u65B9",
  ocrLanguage: "OCR \u8BED\u8A00",
  chunking: "\u5206\u5757",
  chunkSize: "\u6BB5\u843D\u76EE\u6807\u5927\u5C0F\uFF08token\uFF09",
  chunkOverlap: "\u6BB5\u843D\u91CD\u53E0\uFF08token\uFF09",
  topK: "\u6BCF\u6B21\u641C\u7D22\u7ED3\u679C\u6570",
  aclMode: "\u6743\u9650\u68C0\u67E5\u65B9\u5F0F",
  auth: "\u8EAB\u4EFD\u9A8C\u8BC1",
  authMode: "\u6A21\u5F0F",
  authNone: "\u65E0\uFF08\u672C\u5730\u4FE1\u4EFB\uFF09",
  authLocal: "\u672C\u5730\u7BA1\u7406\u5458\u5BC6\u7801",
  authAd: "Active Directory",
  sharepointSection: "SharePoint",
  tenantId: "\u79DF\u6237 ID",
  clientId: "\u5BA2\u6237\u7AEF ID",
  clientSecret: "\u5BA2\u6237\u7AEF\u5BC6\u94A5",
  save: "\u4FDD\u5B58",
  loading: "\u52A0\u8F7D\u4E2D\u2026",
  error: "\u51FA\u9519\u4E86",
  confirmDelete: "\u5220\u9664\u6B64\u77E5\u8BC6\u5E93\u53CA\u5176\u7D22\u5F15\uFF1F\u4E0D\u4F1A\u5220\u9664\u6E90\u6587\u4EF6\u3002",
  firstRun: "\u9996\u6B21\u4F7F\u7528\uFF1A\u8BBE\u7F6E\u7BA1\u7406\u5458\u5BC6\u7801\u4EE5\u542F\u7528\u8EAB\u4EFD\u9A8C\u8BC1\u3002"
};

// src/ui/client/index.tsx
var import_jsx_runtime = require("react/jsx-runtime");
var inject = ["slots", "locale"];
var api = new KnowledgeApi();
var NS = "settings.knowledge";
var openState = { open: false, listeners: /* @__PURE__ */ new Set() };
function useKnowledgeOpen() {
  const [, force] = (0, import_react.useState)(0);
  (0, import_react.useEffect)(() => {
    const listener = () => force((value) => value + 1);
    openState.listeners.add(listener);
    return () => {
      openState.listeners.delete(listener);
    };
  }, []);
  return [openState.open, (open) => {
    openState.open = open;
    for (const listener of openState.listeners) listener();
  }];
}
function SidebarAction({ t }) {
  const [, setOpen] = useKnowledgeOpen();
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", { type: "button", onClick: () => setOpen(true), style: styles.sidebarButton, title: t("nav"), children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { "aria-hidden": true, style: { fontSize: 16 }, children: "\u25A4" }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { children: t("nav") })
  ] });
}
function KnowledgePanel({ t }) {
  const [open, setOpen] = useKnowledgeOpen();
  const [tab, setTab] = (0, import_react.useState)("bases");
  const [status, setStatus] = (0, import_react.useState)();
  const [bases, setBases] = (0, import_react.useState)([]);
  const [activeId, setActiveId] = (0, import_react.useState)();
  const [documents, setDocuments] = (0, import_react.useState)([]);
  const [query, setQuery] = (0, import_react.useState)("");
  const [result, setResult] = (0, import_react.useState)();
  const [view, setView] = (0, import_react.useState)();
  const [error, setError] = (0, import_react.useState)("");
  const [busy, setBusy] = (0, import_react.useState)("");
  const [settings, setSettings] = (0, import_react.useState)();
  const [login, setLogin] = (0, import_react.useState)({ username: "", password: "" });
  const [bootstrap, setBootstrap] = (0, import_react.useState)({ password: "" });
  const [creating, setCreating] = (0, import_react.useState)();
  const signedIn = status?.auth.mode === "none" || status?.auth.signedIn === true;
  const canConfigure = status?.auth.mode === "none" || status?.auth.canConfigure === true;
  (0, import_react.useEffect)(() => {
    if (!open) return;
    void refreshStatus();
  }, [open]);
  (0, import_react.useEffect)(() => {
    if (!open || !signedIn) return;
    void refreshBases();
  }, [open, signedIn]);
  (0, import_react.useEffect)(() => {
    if (!open || !activeId) {
      setDocuments([]);
      return;
    }
    void loadDocuments(activeId);
  }, [open, activeId]);
  (0, import_react.useEffect)(() => {
    if (tab !== "settings" || !open) return;
    void loadSettings();
  }, [tab, open]);
  async function refreshStatus() {
    try {
      const value = await api.status();
      setStatus(value);
      setError("");
    } catch (failure) {
      setError(messageOf(failure));
    }
  }
  async function refreshBases() {
    try {
      const list = await api.bases();
      setBases(list);
      if (activeId && !list.some((base) => base.id === activeId)) setActiveId(void 0);
      if (!activeId && list.length) setActiveId(list[0].id);
    } catch (failure) {
      setError(messageOf(failure));
    }
  }
  async function loadDocuments(baseId) {
    try {
      setDocuments(await api.documents(baseId));
    } catch (failure) {
      setError(messageOf(failure));
    }
  }
  async function loadSettings() {
    try {
      setSettings(await api.settings());
    } catch (failure) {
      setError(messageOf(failure));
    }
  }
  async function signIn() {
    setBusy("sign-in");
    setError("");
    try {
      await api.login({ username: login.username, password: login.password });
      setLogin({ username: "", password: "" });
      await refreshStatus();
      await refreshBases();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy("");
    }
  }
  async function setPassword() {
    setBusy("bootstrap");
    setError("");
    try {
      await api.saveSettings({ adminPassword: bootstrap.password });
      setBootstrap({ password: "" });
      await refreshStatus();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy("");
    }
  }
  async function signOut() {
    await api.logout().catch(() => void 0);
    setStatus(void 0);
    setBases([]);
    setActiveId(void 0);
    await refreshStatus();
  }
  async function createBase() {
    if (!creating) return;
    setBusy("create");
    setError("");
    try {
      const name = creating.name.trim() || "Untitled";
      if (creating.kind === "folder") {
        await api.createBase({ name, kind: "folder", source: { root: creating.root.trim() } });
      } else if (creating.kind === "sharepoint") {
        const resolved = await api.resolveSharePoint(creating.siteUrl.trim());
        await api.createBase({ name, kind: "sharepoint", source: { ...resolved, siteUrl: creating.siteUrl.trim() } });
      } else {
        await api.createBase({ name, kind: "internal" });
      }
      setCreating(void 0);
      await refreshBases();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy("");
    }
  }
  async function toggleShared(baseId, shared) {
    try {
      await api.updateBase(baseId, { shared });
      await refreshBases();
    } catch (failure) {
      setError(messageOf(failure));
    }
  }
  async function deleteBase(baseId) {
    if (!window.confirm(t("confirmDelete"))) return;
    try {
      await api.deleteBase(baseId);
      if (activeId === baseId) setActiveId(void 0);
      await refreshBases();
    } catch (failure) {
      setError(messageOf(failure));
    }
  }
  async function importFiles(files) {
    if (!files || !activeId) return;
    setBusy("import");
    setError("");
    try {
      for (const file of Array.from(files)) {
        const data = await fileToBase64(file);
        await api.importDocument(activeId, { name: file.name, data });
      }
      await loadDocuments(activeId);
      await refreshBases();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy("");
    }
  }
  async function syncBase() {
    if (!activeId) return;
    setBusy("sync");
    setError("");
    try {
      await api.sync(activeId);
      await loadDocuments(activeId);
      await refreshBases();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy("");
    }
  }
  async function runSearch() {
    if (!query.trim()) return;
    setBusy("search");
    setError("");
    try {
      setResult(await api.search(query.trim(), activeId));
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy("");
    }
  }
  async function openHit(hit) {
    try {
      const doc = await api.document(hit.documentId);
      setView({ doc, chunkId: hit.chunkId });
    } catch (failure) {
      setError(messageOf(failure));
    }
  }
  async function saveSettings() {
    if (!settings) return;
    setBusy("save");
    setError("");
    try {
      const payload = {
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
        sharepoint: settings.sharepoint
      };
      if (settings.embeddingApiKey && settings.embeddingApiKey !== "\u2022\u2022\u2022\u2022") payload.embeddingApiKey = settings.embeddingApiKey;
      if (typeof settings.newPassword === "string" && settings.newPassword) payload.adminPassword = settings.newPassword;
      setSettings(await api.saveSettings(payload));
      await refreshStatus();
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy("");
    }
  }
  const active = (0, import_react.useMemo)(() => bases.find((base) => base.id === activeId), [bases, activeId]);
  if (!open) return null;
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.overlay, role: "dialog", "aria-label": t("title"), children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsx)("style", { children: keyframes }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("header", { style: styles.header, children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("strong", { style: { fontSize: 15 }, children: t("title") }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.subtitle, children: t("subtitle") })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.headerRight, children: [
        status?.auth.signedIn && status.auth.user && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { style: styles.user, children: [
          t("signedInAs"),
          " ",
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("b", { children: status.auth.user.name })
        ] }),
        status?.auth.signedIn && status.auth.mode !== "none" && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.button, onClick: () => void signOut(), children: t("signOut") }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.primaryButton, onClick: () => setOpen(false), children: t("close") })
      ] })
    ] }),
    error && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.error, children: error }),
    !signedIn ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.center, children: /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.card, children: [
      status?.auth.mode === "local" && !status.auth.signedIn && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("h3", { style: styles.h3, children: t("signIn") }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: styles.hint, children: t("signInHintLocal") }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          "input",
          {
            type: "password",
            style: styles.input,
            placeholder: t("adminPassword"),
            value: login.password,
            onChange: (event) => setLogin({ ...login, password: event.target.value })
          }
        ),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.primaryButton, disabled: busy !== "", onClick: () => void signIn(), children: busy === "sign-in" ? t("loading") : t("signIn") }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("hr", { style: styles.hr }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: styles.hint, children: t("firstRun") }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          "input",
          {
            type: "password",
            style: styles.input,
            placeholder: t("setAdminPassword"),
            value: bootstrap.password,
            onChange: (event) => setBootstrap({ password: event.target.value })
          }
        ),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.button, disabled: busy !== "", onClick: () => void setPassword(), children: t("setAdminPassword") })
      ] }),
      status?.auth.mode === "ad" && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("h3", { style: styles.h3, children: t("signIn") }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: styles.hint, children: t("signInHintAd") }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          "input",
          {
            style: styles.input,
            placeholder: t("username"),
            autoComplete: "username",
            value: login.username,
            onChange: (event) => setLogin({ ...login, username: event.target.value })
          }
        ),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
          "input",
          {
            type: "password",
            style: styles.input,
            placeholder: t("password"),
            autoComplete: "current-password",
            value: login.password,
            onChange: (event) => setLogin({ ...login, password: event.target.value }),
            onKeyDown: (event) => {
              if (event.key === "Enter") void signIn();
            }
          }
        ),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.primaryButton, disabled: busy !== "", onClick: () => void signIn(), children: busy === "sign-in" ? t("loading") : t("signIn") })
      ] })
    ] }) }) : view ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)(SourceView, { t, view: view.doc, chunkId: view.chunkId, onBack: () => setView(void 0), rawUrl: api.rawUrl(view.doc.document.id) }) : /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsx)("nav", { style: styles.tabs, children: ["bases", "search", "settings"].map((name) => /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
        "button",
        {
          type: "button",
          onClick: () => setTab(name),
          style: { ...styles.tab, ...tab === name ? styles.tabActive : {} },
          children: t(name)
        },
        name
      )) }),
      tab === "bases" && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.body, children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("aside", { style: styles.aside, children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.asideHeader, children: [
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: styles.asideTitle, children: t("bases") }),
            canConfigure && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", { type: "button", style: styles.smallButton, onClick: () => setCreating({ name: "", kind: "internal", root: "", siteUrl: "" }), children: [
              "+ ",
              t("newBase")
            ] })
          ] }),
          creating && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.createBox, children: [
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "input",
              {
                style: styles.input,
                placeholder: t("baseName"),
                value: creating.name,
                onChange: (event) => setCreating({ ...creating, name: event.target.value })
              }
            ),
            /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
              "select",
              {
                style: styles.input,
                value: creating.kind,
                onChange: (event) => setCreating({ ...creating, kind: event.target.value }),
                children: [
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "internal", children: t("internal") }),
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "folder", children: t("folder") }),
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "sharepoint", children: t("oneDrive") })
                ]
              }
            ),
            creating.kind === "folder" && /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "input",
              {
                style: styles.input,
                placeholder: t("folderPath"),
                value: creating.root,
                onChange: (event) => setCreating({ ...creating, root: event.target.value })
              }
            ),
            creating.kind === "sharepoint" && /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "input",
              {
                style: styles.input,
                placeholder: "https://contoso.sharepoint.com/sites/HR \u2014 or alice@contoso.com",
                value: creating.siteUrl,
                onChange: (event) => setCreating({ ...creating, siteUrl: event.target.value })
              }
            ),
            /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.row, children: [
              /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.primaryButton, disabled: busy !== "", onClick: () => void createBase(), children: t("create") }),
              /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.button, onClick: () => setCreating(void 0), children: t("cancel") })
            ] })
          ] }),
          bases.map((base) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
            "button",
            {
              type: "button",
              onClick: () => setActiveId(base.id),
              style: { ...styles.baseRow, ...base.id === activeId ? styles.baseRowActive : {} },
              children: [
                /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: styles.baseAvatar, children: base.name.slice(0, 1).toUpperCase() }),
                /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: { flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, children: base.name }),
                base.shared ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("span", { style: styles.badge, children: t("shared") }) : null,
                /* @__PURE__ */ (0, import_jsx_runtime.jsx)("small", { style: styles.muted, children: base.documentCount })
              ]
            },
            base.id
          )),
          !bases.length && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: styles.hint, children: t("noDocuments") })
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("main", { style: styles.main, children: [
          active && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(import_jsx_runtime.Fragment, { children: [
            /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.rowBetween, children: [
              /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { children: [
                /* @__PURE__ */ (0, import_jsx_runtime.jsx)("h3", { style: styles.h3, children: active.name }),
                /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("small", { style: styles.muted, children: [
                  active.kind,
                  " \xB7 ",
                  active.documentCount,
                  " ",
                  t("documents"),
                  " \xB7 ",
                  active.chunkCount,
                  " ",
                  t("chunks"),
                  active.source?.kind === "folder" ? ` \xB7 ${active.source.root}` : ""
                ] })
              ] }),
              /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.row, children: [
                canConfigure && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: styles.sharedToggle, title: t("availableToEveryone"), children: [
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
                    "input",
                    {
                      type: "checkbox",
                      checked: active.shared === true,
                      onChange: (event) => void toggleShared(active.id, event.target.checked)
                    }
                  ),
                  t("availableToEveryone")
                ] }),
                /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: styles.button, children: [
                  t("importFiles"),
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
                    "input",
                    {
                      type: "file",
                      multiple: true,
                      style: { display: "none" },
                      onChange: (event) => {
                        void importFiles(event.target.files);
                        event.target.value = "";
                      }
                    }
                  )
                ] }),
                active.kind !== "internal" && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.button, disabled: busy !== "", onClick: () => void syncBase(), children: busy === "sync" ? t("loading") : t("sync") }),
                canConfigure && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.dangerButton, onClick: () => void deleteBase(active.id), children: t("delete") })
              ] })
            ] }),
            /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.searchRow, children: [
              /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
                "input",
                {
                  style: { ...styles.input, flex: 1 },
                  placeholder: t("searchInBase"),
                  value: query,
                  onChange: (event) => setQuery(event.target.value),
                  onKeyDown: (event) => {
                    if (event.key === "Enter") void runSearch();
                  }
                }
              ),
              /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.primaryButton, disabled: busy === "search", onClick: () => void runSearch(), children: busy === "search" ? t("loading") : t("search") })
            ] }),
            result && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("section", { "aria-label": t("results"), children: [
              /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.resultsMeta, children: [
                result.hits.length,
                " ",
                t("chunks"),
                " \xB7 ",
                result.mode,
                " \xB7 ",
                result.tookMs,
                " ms",
                result.acl ? ` \xB7 ${result.acl.hidden} ${t("hide")}` : ""
              ] }),
              result.hits.map((hit) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", { type: "button", style: styles.hit, onClick: () => void openHit(hit), children: [
                /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.hitTitle, children: [
                  hit.title,
                  hit.heading ? ` \xB7 ${hit.heading}` : "",
                  hit.pageStart ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { style: styles.muted, children: [
                    " \xB7 ",
                    t("page"),
                    " ",
                    hit.pageStart
                  ] }) : null
                ] }),
                /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.hitText, children: [
                  hit.text.slice(0, 420),
                  hit.text.length > 420 ? "\u2026" : ""
                ] })
              ] }, hit.chunkId)),
              !result.hits.length && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: styles.hint, children: t("noResults") })
            ] }),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)("h4", { style: styles.h4, children: t("documents") }),
            /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("table", { style: styles.table, children: [
              /* @__PURE__ */ (0, import_jsx_runtime.jsx)("thead", { children: /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("tr", { children: [
                /* @__PURE__ */ (0, import_jsx_runtime.jsx)("th", { style: styles.th, children: "Title" }),
                /* @__PURE__ */ (0, import_jsx_runtime.jsx)("th", { style: styles.th, children: "Status" }),
                /* @__PURE__ */ (0, import_jsx_runtime.jsx)("th", { style: styles.th, children: t("pages") }),
                /* @__PURE__ */ (0, import_jsx_runtime.jsx)("th", { style: styles.th, children: t("chunks") })
              ] }) }),
              /* @__PURE__ */ (0, import_jsx_runtime.jsx)("tbody", { children: documents.map((doc) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("tr", { children: [
                /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("td", { style: styles.td, children: [
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.link, onClick: () => void openDoc(doc.id), children: doc.title }),
                  doc.error ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.docError, children: doc.error }) : null
                ] }),
                /* @__PURE__ */ (0, import_jsx_runtime.jsx)("td", { style: styles.td, children: doc.status }),
                /* @__PURE__ */ (0, import_jsx_runtime.jsx)("td", { style: styles.td, children: doc.pages }),
                /* @__PURE__ */ (0, import_jsx_runtime.jsx)("td", { style: styles.td, children: doc.chunkCount })
              ] }, doc.id)) })
            ] }),
            !documents.length && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: styles.hint, children: t("noDocuments") })
          ] }),
          !active && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: styles.hint, children: t("newBase") })
        ] })
      ] }),
      tab === "search" && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.main, children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.searchRow, children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
            "input",
            {
              style: { ...styles.input, flex: 1 },
              placeholder: t("searchPlaceholder"),
              value: query,
              onChange: (event) => setQuery(event.target.value),
              onKeyDown: (event) => {
                if (event.key === "Enter") void runSearch();
              }
            }
          ),
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.primaryButton, disabled: busy === "search", onClick: () => void runSearch(), children: t("search") })
        ] }),
        result && /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("section", { children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.resultsMeta, children: [
            result.hits.length,
            " ",
            t("chunks"),
            " \xB7 ",
            result.mode,
            " \xB7 ",
            result.tookMs,
            " ms"
          ] }),
          result.hits.map((hit) => /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("button", { type: "button", style: styles.hit, onClick: () => void openHit(hit), children: [
            /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.hitTitle, children: [
              hit.title,
              hit.heading ? ` \xB7 ${hit.heading}` : "",
              hit.pageStart ? /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("span", { style: styles.muted, children: [
                " \xB7 ",
                t("page"),
                " ",
                hit.pageStart
              ] }) : null
            ] }),
            /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.hitText, children: [
              hit.text.slice(0, 420),
              hit.text.length > 420 ? "\u2026" : ""
            ] })
          ] }, hit.chunkId)),
          !result.hits.length && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: styles.hint, children: t("noResults") })
        ] })
      ] }),
      tab === "settings" && /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.main, children: !settings ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("p", { style: styles.hint, children: t("loading") }) : /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.settingsGrid, children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("section", { style: styles.card, children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("h4", { style: styles.h4, children: t("auth") }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: styles.label, children: [
            t("authMode"),
            /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
              "select",
              {
                style: styles.input,
                value: String(settings.authMode ?? "none"),
                onChange: (event) => setSettings({ ...settings, authMode: event.target.value }),
                children: [
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "none", children: t("authNone") }),
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "local", children: t("authLocal") }),
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "ad", children: t("authAd") })
                ]
              }
            )
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: styles.label, children: [
            t("setAdminPassword"),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "input",
              {
                type: "password",
                style: styles.input,
                placeholder: "\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022",
                value: String(settings.newPassword ?? ""),
                onChange: (event) => setSettings({ ...settings, newPassword: event.target.value })
              }
            )
          ] })
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("section", { style: styles.card, children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("h4", { style: styles.h4, children: t("embedding") }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: styles.label, children: [
            t("embeddingProvider"),
            /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
              "select",
              {
                style: styles.input,
                value: String(settings.embeddingProvider ?? "none"),
                onChange: (event) => setSettings({ ...settings, embeddingProvider: event.target.value }),
                children: [
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "none", children: "none (lexical)" }),
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "openai", children: "openai-compatible" }),
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "ollama", children: "ollama" })
                ]
              }
            )
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: styles.label, children: [
            t("embeddingModel"),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "input",
              {
                style: styles.input,
                value: String(settings.embeddingModel ?? ""),
                onChange: (event) => setSettings({ ...settings, embeddingModel: event.target.value })
              }
            )
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: styles.label, children: [
            t("embeddingBaseUrl"),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "input",
              {
                style: styles.input,
                value: String(settings.embeddingBaseUrl ?? ""),
                onChange: (event) => setSettings({ ...settings, embeddingBaseUrl: event.target.value })
              }
            )
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: styles.label, children: [
            t("embeddingApiKey"),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "input",
              {
                type: "password",
                style: styles.input,
                value: String(settings.embeddingApiKey ?? ""),
                onChange: (event) => setSettings({ ...settings, embeddingApiKey: event.target.value })
              }
            )
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: styles.label, children: [
            t("rerankModel"),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "input",
              {
                style: styles.input,
                value: String(settings.rerankModel ?? ""),
                onChange: (event) => setSettings({ ...settings, rerankModel: event.target.value })
              }
            )
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: styles.label, children: [
            t("rerankBaseUrl"),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "input",
              {
                style: styles.input,
                value: String(settings.rerankBaseUrl ?? ""),
                onChange: (event) => setSettings({ ...settings, rerankBaseUrl: event.target.value })
              }
            )
          ] })
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("section", { style: styles.card, children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("h4", { style: styles.h4, children: t("ocr") }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: styles.label, children: [
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "input",
              {
                type: "checkbox",
                checked: Boolean(settings.ocrEnabled),
                onChange: (event) => setSettings({ ...settings, ocrEnabled: event.target.checked })
              }
            ),
            t("ocrEnabled")
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: styles.label, children: [
            t("ocrProvider"),
            /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
              "select",
              {
                style: styles.input,
                value: String(settings.ocrProvider ?? "tesseract"),
                onChange: (event) => setSettings({ ...settings, ocrProvider: event.target.value }),
                children: [
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "tesseract", children: "tesseract (local)" }),
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "ovis", children: "OvisOCR3 (managed)" }),
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "external", children: "external endpoint" }),
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "none", children: "none" })
                ]
              }
            )
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: styles.label, children: [
            t("ocrLanguage"),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "input",
              {
                style: styles.input,
                value: String(settings.ocrLanguage ?? "eng"),
                onChange: (event) => setSettings({ ...settings, ocrLanguage: event.target.value })
              }
            )
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: styles.label, children: [
            "Ovis OCR model directory (empty = auto-detect)",
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "input",
              {
                style: styles.input,
                value: String(settings.ovisModelDir ?? ""),
                onChange: (event) => setSettings({ ...settings, ovisModelDir: event.target.value })
              }
            )
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: styles.label, children: [
            "When the NVIDIA GPU is busy",
            /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
              "select",
              {
                style: styles.input,
                value: String(settings.ocrFallback ?? "tesseract"),
                onChange: (event) => setSettings({ ...settings, ocrFallback: event.target.value }),
                children: [
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "tesseract", children: "fall back to CPU tesseract" }),
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "external", children: "fall back to the external OCR endpoint" }),
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "none", children: "fail the document" })
                ]
              }
            )
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: styles.label, children: [
            "Skip Ovis below free GPU memory (MiB)",
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "input",
              {
                type: "number",
                style: styles.input,
                value: Number(settings.ovisMinFreeMiB ?? 1024),
                onChange: (event) => setSettings({ ...settings, ovisMinFreeMiB: Number(event.target.value) })
              }
            )
          ] })
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("section", { style: styles.card, children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("h4", { style: styles.h4, children: t("chunking") }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: styles.label, children: [
            t("chunkSize"),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "input",
              {
                type: "number",
                style: styles.input,
                value: Number(settings.chunkSize ?? 800),
                onChange: (event) => setSettings({ ...settings, chunkSize: Number(event.target.value) })
              }
            )
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: styles.label, children: [
            t("chunkOverlap"),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "input",
              {
                type: "number",
                style: styles.input,
                value: Number(settings.chunkOverlap ?? 100),
                onChange: (event) => setSettings({ ...settings, chunkOverlap: Number(event.target.value) })
              }
            )
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: styles.label, children: [
            t("topK"),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "input",
              {
                type: "number",
                style: styles.input,
                value: Number(settings.topK ?? 4),
                onChange: (event) => setSettings({ ...settings, topK: Number(event.target.value) })
              }
            )
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: styles.label, children: [
            t("aclMode"),
            /* @__PURE__ */ (0, import_jsx_runtime.jsxs)(
              "select",
              {
                style: styles.input,
                value: String(settings.aclMode ?? "prefilter"),
                onChange: (event) => setSettings({ ...settings, aclMode: event.target.value }),
                children: [
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "prefilter", children: "prefilter (check before ranking)" }),
                  /* @__PURE__ */ (0, import_jsx_runtime.jsx)("option", { value: "postfilter", children: "postfilter (rank, then check)" })
                ]
              }
            )
          ] })
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("section", { style: styles.card, children: [
          /* @__PURE__ */ (0, import_jsx_runtime.jsx)("h4", { style: styles.h4, children: t("sharepointSection") }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: styles.label, children: [
            t("tenantId"),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "input",
              {
                style: styles.input,
                value: String(settings.sharepoint?.tenantId ?? ""),
                onChange: (event) => setSettings({ ...settings, sharepoint: { ...settings.sharepoint, tenantId: event.target.value } })
              }
            )
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: styles.label, children: [
            t("clientId"),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "input",
              {
                style: styles.input,
                value: String(settings.sharepoint?.clientId ?? ""),
                onChange: (event) => setSettings({ ...settings, sharepoint: { ...settings.sharepoint, clientId: event.target.value } })
              }
            )
          ] }),
          /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("label", { style: styles.label, children: [
            t("clientSecret"),
            /* @__PURE__ */ (0, import_jsx_runtime.jsx)(
              "input",
              {
                type: "password",
                style: styles.input,
                value: String(settings.sharepoint?.clientSecret ?? ""),
                onChange: (event) => setSettings({ ...settings, sharepoint: { ...settings.sharepoint, clientSecret: event.target.value } })
              }
            )
          ] })
        ] }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("div", { style: styles.row, children: /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.primaryButton, disabled: busy === "save", onClick: () => void saveSettings(), children: busy === "save" ? t("loading") : t("save") }) })
      ] }) })
    ] })
  ] });
  async function openDoc(documentId) {
    try {
      const doc = await api.document(documentId);
      setView({ doc });
    } catch (failure) {
      setError(messageOf(failure));
    }
  }
}
function SourceView({ t, view, chunkId, onBack, rawUrl }) {
  const markRef = (0, import_react.useRef)(null);
  const chunk = chunkId ? view.chunks.find((entry) => entry.id === chunkId) : void 0;
  (0, import_react.useEffect)(() => {
    markRef.current?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [chunkId]);
  const markdown = view.markdown;
  const before = chunk ? markdown.slice(0, chunk.charStart) : markdown;
  const highlighted = chunk ? markdown.slice(chunk.charStart, chunk.charEnd) : "";
  const after = chunk ? markdown.slice(chunk.charEnd) : "";
  const lineStart = (before.match(/\n/g) ?? []).length + 1;
  const lineEnd = lineStart + (highlighted.match(/\n/g) ?? []).length;
  return /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.viewer, children: [
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.rowBetween, children: [
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("h3", { style: styles.h3, children: view.document.title }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("small", { style: styles.muted, children: [
          chunk ? `Lines ${lineStart}\u2013${lineEnd}` : `${view.document.pages} ${t("pages")}`,
          " \xB7 revision ",
          view.revision
        ] })
      ] }),
      /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("div", { style: styles.row, children: [
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("a", { href: rawUrl, target: "_blank", rel: "noreferrer", style: styles.button, children: t("openSource") }),
        /* @__PURE__ */ (0, import_jsx_runtime.jsx)("button", { type: "button", style: styles.primaryButton, onClick: onBack, children: t("close") })
      ] })
    ] }),
    /* @__PURE__ */ (0, import_jsx_runtime.jsxs)("pre", { style: styles.pre, children: [
      before,
      chunk ? /* @__PURE__ */ (0, import_jsx_runtime.jsx)("mark", { ref: markRef, className: "kb-cited", style: styles.mark, children: highlighted }) : null,
      after
    ] })
  ] });
}
var keyframes = `@keyframes kb-pulse{0%,45%{background:#f5cb5588}100%{background:#f5cb5528}}.kb-cited{animation:kb-pulse 1.8s ease-out}@media(prefers-reduced-motion:reduce){.kb-cited{animation:none}}`;
var styles = {
  overlay: {
    position: "fixed",
    inset: 0,
    zIndex: 1100,
    display: "flex",
    flexDirection: "column",
    background: "#f3f4f6",
    color: "#111827",
    font: "13px/1.5 Inter, system-ui, -apple-system, Segoe UI, sans-serif"
  },
  header: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    gap: 12,
    padding: "12px 20px",
    background: "#ffffff",
    borderBottom: "1px solid #e5e7eb"
  },
  headerRight: { display: "flex", alignItems: "center", gap: 10 },
  subtitle: { color: "#6b7280", fontSize: 12 },
  user: { fontSize: 12, color: "#4b5563" },
  tabs: { display: "flex", gap: 4, margin: "12px 20px 0", background: "#e9ebef", padding: 3, borderRadius: 10, width: "fit-content" },
  tab: { background: "transparent", color: "#4b5563", border: 0, borderRadius: 8, padding: "6px 14px", cursor: "pointer", fontSize: 13 },
  tabActive: { background: "#ffffff", color: "#111827", fontWeight: 600, boxShadow: "0 1px 2px rgba(0,0,0,.08)" },
  body: { display: "flex", flex: 1, minHeight: 0, margin: "12px 20px 20px", gap: 16 },
  aside: { width: 272, background: "#ffffff", border: "1px solid #e5e7eb", borderRadius: 12, overflow: "auto", padding: 12, boxShadow: "0 1px 2px rgba(0,0,0,.04)" },
  asideHeader: { display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 },
  asideTitle: { fontWeight: 600, color: "#6b7280", fontSize: 11, textTransform: "uppercase", letterSpacing: 0.06 },
  baseRow: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    width: "100%",
    textAlign: "left",
    background: "transparent",
    color: "inherit",
    border: "1px solid transparent",
    borderRadius: 9,
    padding: "7px 8px",
    cursor: "pointer",
    fontSize: 13
  },
  baseRowActive: { background: "#eff6ff", borderColor: "#bfdbfe" },
  baseAvatar: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: 26,
    height: 26,
    borderRadius: 8,
    background: "#e0e7ff",
    color: "#3730a3",
    fontWeight: 600,
    fontSize: 12,
    flexShrink: 0
  },
  badge: {
    fontSize: 10,
    fontWeight: 500,
    background: "#dcfce7",
    color: "#166534",
    borderRadius: 999,
    padding: "1px 7px",
    flexShrink: 0
  },
  sharedToggle: { display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11.5, color: "#374151", cursor: "pointer" },
  main: { flex: 1, overflow: "auto", padding: "18px 20px", background: "#ffffff", border: "1px solid #e5e7eb", borderRadius: 12, minWidth: 0, boxShadow: "0 1px 2px rgba(0,0,0,.04)" },
  row: { display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" },
  rowBetween: { display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, marginBottom: 12 },
  h3: { margin: "0 0 3px", fontSize: 16, color: "#111827" },
  h4: { margin: "18px 0 10px", fontSize: 13, color: "#111827" },
  hint: { opacity: 0.7, fontSize: 12, color: "#6b7280" },
  muted: { color: "#6b7280", fontSize: 12 },
  input: {
    width: "100%",
    boxSizing: "border-box",
    padding: "8px 10px",
    marginBottom: 8,
    borderRadius: 8,
    border: "1px solid #d1d5db",
    background: "#ffffff",
    color: "#111827",
    fontSize: 13
  },
  button: {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    padding: "6px 11px",
    borderRadius: 8,
    border: "1px solid #d1d5db",
    background: "#ffffff",
    color: "#374151",
    fontSize: 12,
    cursor: "pointer",
    textDecoration: "none"
  },
  primaryButton: {
    padding: "6px 13px",
    borderRadius: 8,
    border: "1px solid #2563eb",
    background: "#2563eb",
    color: "#ffffff",
    fontSize: 12,
    fontWeight: 600,
    cursor: "pointer"
  },
  smallButton: {
    padding: "3px 9px",
    borderRadius: 7,
    border: "1px solid #d1d5db",
    background: "#ffffff",
    color: "#374151",
    fontSize: 11,
    cursor: "pointer"
  },
  dangerButton: {
    padding: "6px 11px",
    borderRadius: 8,
    border: "1px solid #fecaca",
    background: "#ffffff",
    color: "#dc2626",
    fontSize: 12,
    cursor: "pointer"
  },
  sidebarButton: {
    display: "flex",
    alignItems: "center",
    gap: 8,
    width: "100%",
    padding: "8px 10px",
    background: "transparent",
    color: "inherit",
    border: 0,
    borderRadius: 8,
    cursor: "pointer",
    fontSize: 13
  },
  center: { flex: 1, display: "flex", alignItems: "center", justifyContent: "center", padding: 24 },
  card: {
    border: "1px solid #e5e7eb",
    borderRadius: 12,
    padding: 18,
    marginBottom: 12,
    minWidth: 280,
    background: "#ffffff",
    boxShadow: "0 1px 2px rgba(0,0,0,.04)"
  },
  createBox: { border: "1px dashed #cbd5e1", borderRadius: 10, padding: 10, marginBottom: 10, background: "#f9fafb" },
  hr: { border: 0, borderTop: "1px solid #e5e7eb", margin: "14px 0" },
  searchRow: { display: "flex", gap: 8, marginBottom: 14, alignItems: "center" },
  resultsMeta: { fontSize: 11, color: "#6b7280", marginBottom: 8 },
  hit: {
    display: "block",
    width: "100%",
    textAlign: "left",
    background: "#ffffff",
    color: "inherit",
    border: "1px solid #e5e7eb",
    borderRadius: 10,
    padding: "10px 12px",
    marginBottom: 8,
    cursor: "pointer"
  },
  hitTitle: { fontWeight: 600, fontSize: 12.5, marginBottom: 4, color: "#111827" },
  hitText: { fontSize: 12, color: "#4b5563", whiteSpace: "pre-wrap", maxHeight: 130, overflow: "hidden" },
  table: { width: "100%", borderCollapse: "collapse", fontSize: 12.5 },
  th: { textAlign: "left", color: "#6b7280", fontWeight: 500, fontSize: 11, textTransform: "uppercase", letterSpacing: 0.04, padding: "6px 6px", borderBottom: "1px solid #e5e7eb" },
  td: { padding: "7px 6px", borderBottom: "1px solid #f3f4f6", verticalAlign: "top" },
  link: { background: "transparent", border: 0, color: "#2563eb", textDecoration: "none", cursor: "pointer", padding: 0, fontSize: 12.5 },
  docError: { color: "#dc2626", fontSize: 11, marginTop: 2 },
  error: { margin: "10px 20px 0", padding: "8px 12px", borderRadius: 8, background: "#fef2f2", color: "#b91c1c", fontSize: 12, border: "1px solid #fecaca" },
  viewer: { flex: 1, display: "flex", flexDirection: "column", padding: "16px 20px", minHeight: 0, background: "#ffffff", margin: "12px 20px 20px", borderRadius: 12, border: "1px solid #e5e7eb" },
  pre: { flex: 1, overflow: "auto", whiteSpace: "pre-wrap", font: "12.5px/1.65 ui-monospace, SFMono-Regular, Menlo, monospace", margin: 0, padding: 14, background: "#f9fafb", borderRadius: 10, border: "1px solid #f3f4f6" },
  mark: { background: "#fef3c7", borderLeft: "3px solid #d97706", color: "inherit" },
  settingsGrid: { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(310px, 1fr))", gap: 12, alignContent: "start" },
  label: { display: "block", fontSize: 12, color: "#374151", marginBottom: 2 }
};
function messageOf(value) {
  return value instanceof Error ? value.message : String(value);
}
function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      const index = result.indexOf(",");
      resolve(index >= 0 ? result.slice(index + 1) : result);
    };
    reader.onerror = () => reject(new Error(`Cannot read ${file.name}`));
    reader.readAsDataURL(file);
  });
}
function apply(ctx) {
  const slots = ctx.get("slots");
  const locale = ctx.get("locale");
  if (!slots || !locale) return;
  ctx.effect(() => locale.register(NS, { en, zh }), "ui-knowledge: dictionaries");
  const t = locale.bind(NS);
  slots.inject("sidebar.footer.action", () => slots.register({
    name: "sidebar.footer.action",
    id: "knowledge",
    order: 10,
    label: () => t("nav"),
    inject: () => ({ t })
  }, SidebarAction));
  slots.inject("shell.overlay", () => slots.register({
    name: "shell.overlay",
    id: "knowledge",
    order: 10,
    label: () => t("title"),
    inject: () => ({ t })
  }, KnowledgePanel));
}
return module.exports; } });
//# sourceMappingURL=client.js.map
