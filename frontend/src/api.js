// API client for the local Sightline backend.
// Auth: the backend requires a per-launch bearer token. Inside the Tauri app
// the token comes from the Rust shell (invoke('backend_token')); in browser
// dev mode it is fetched from /dev/token (only exposed when SIGHTLINE_DEV=1).

// In dev this is the fixed local backend; inside Tauri the shell picks a
// per-launch port and hands us the base URL via the backend_base_url command.
let API_URL = import.meta.env.VITE_API_URL || 'http://127.0.0.1:8000'

let token = null

export const isTauri = () => Boolean(window.__TAURI_INTERNALS__)

// Last lines of the backend log (Tauri shell only; in browser dev the backend
// writes to whatever file you started it with). Used by the backend-down screen.
export async function backendLog(lines = 120) {
  if (!isTauri()) return null
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    return await invoke('backend_log_tail', { lines })
  } catch {
    return null
  }
}

// Startup error of the in-process backend (Python traceback etc.), null while
// it is still starting or once it is up. Lets the boot screen fail fast with
// the real error instead of polling until a deadline.
export async function backendError() {
  if (!isTauri()) return null
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    return await invoke('backend_error')
  } catch {
    return null
  }
}

export class ApiError extends Error {
  constructor(status, detail) {
    super(typeof detail === 'string' ? detail : `Request failed (${status})`)
    this.name = 'ApiError'
    this.status = status
    this.detail = detail
  }
}

export async function initApi() {
  if (isTauri()) {
    const { invoke } = await import('@tauri-apps/api/core')
    // the shell starts the in-process backend on a per-launch port; learn it
    try {
      const base = await invoke('backend_base_url')
      if (base) API_URL = base
    } catch { /* keep the default; the token poll below reports the real error */ }
    // The backend loads the CLIP model on boot, which can take a while on
    // first run (the shell only releases the token once the backend actually
    // answers); poll until then. If the backend crashed during startup, fail
    // fast with its error instead of polling until the deadline.
    const deadline = Date.now() + 600_000
    for (;;) {
      try {
        token = await invoke('backend_token')
        break
      } catch {
        const berr = await backendError()
        if (berr) {
          const err = new ApiError(0, berr)
          err.fatalBackend = true
          throw err
        }
        if (Date.now() > deadline) throw new ApiError(0, 'The indexer did not start in time. Restart the app to try again.')
        await new Promise((r) => setTimeout(r, 1000))
      }
    }
  } else {
    // Dev backend: the port only answers once uvicorn finishes its startup
    // event (which loads the model and can take minutes on first boot, when
    // the model file is still downloading), so poll instead of failing on
    // the first miss. Bail out early only if the port refuses connections
    // outright, which means no backend process was started at all.
    const deadline = Date.now() + 600_000
    let refusedSince = null
    for (;;) {
      let res = null
      let refused = false
      try {
        const ac = new AbortController()
        const t = setTimeout(() => ac.abort(), 30_000) // bound to a booting server that isn't answering yet
        try {
          res = await fetch(`${API_URL}/dev/token`, { signal: ac.signal })
        } finally {
          clearTimeout(t)
        }
      } catch (e) {
        refused = !e || e.name !== 'AbortError' // abort = server up but still starting
      }
      if (res && res.ok) {
        token = (await res.json()).token
        return
      }
      if (refused) {
        refusedSince = refusedSince ?? Date.now()
        if (Date.now() - refusedSince > 45_000) {
          throw new ApiError(0, 'Cannot reach the local indexer at ' + API_URL + '. Start it with SIGHTLINE_DEV=1 (see README), then retry.')
        }
      } else {
        refusedSince = null
      }
      if (Date.now() > deadline) {
        throw new ApiError(0, 'The indexer at ' + API_URL + ' did not finish starting in time. Restart the app to try again.')
      }
      await new Promise((r) => setTimeout(r, 1000))
    }
  }
}

// Fetch with the bearer token. The token rotates on every launch, so a 401
// means the page outlived a backend restart: refresh the token once (from
// /dev/token in dev, from the shell's backend_token command in Tauri) and
// retry the request. The base URL never changes mid-session (the backend
// runs in-process on one port per app launch), so only the token is refreshed.
async function refreshToken() {
  try {
    if (isTauri()) {
      const { invoke } = await import('@tauri-apps/api/core')
      token = await invoke('backend_token')
      return true
    }
    const res = await fetch(`${API_URL}/dev/token`)
    if (!res.ok) return false
    token = (await res.json()).token
    return true
  } catch {
    return false
  }
}

async function authedFetch(path, { method = 'GET', body, rawBody, signal } = {}) {
  // rawBody may be a factory so a 401 retry can rebuild a consumed body
  const make = () => fetch(`${API_URL}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: rawBody !== undefined ? (typeof rawBody === 'function' ? rawBody() : rawBody)
      : (body ? JSON.stringify(body) : undefined),
    signal,
  })
  let res
  try {
    res = await make()
  } catch (e) {
    // transient network error: refresh the token once and retry
    if (e.name !== 'AbortError' && (await refreshToken())) {
      try { res = await make() } catch (e2) { if (e2.name === 'AbortError') throw e2; throw e }
    } else {
      throw e
    }
  }
  if (res.status === 401 && (await refreshToken())) res = await make()
  return res
}

export async function api(path, { method = 'GET', body, params, signal } = {}) {
  const url = new URL(`${API_URL}${path}`)
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== null && v !== undefined && v !== '') url.searchParams.set(k, v)
    }
  }
  const res = await authedFetch(url.pathname + url.search, { method, body, signal })
  if (!res.ok) {
    let detail = res.statusText
    try {
      const j = await res.json()
      detail = j.detail ?? detail
    } catch { /* keep statusText */ }
    throw new ApiError(res.status, detail)
  }
  return res.json()
}

// --- endpoints -----------------------------------------------------------

export const getStatus = (signal) => api('/status', { signal })
export const getJobs = (signal) => api('/api/jobs', { signal })
export const search = (query, { topK = 100, useHybrid = true, folderPaths = null, signal } = {}) =>
  api('/search', { method: 'POST', body: { query, top_k: topK, use_hybrid: useHybrid, folder_paths: folderPaths }, signal })
export const searchSimilar = (imagePath, { topK = 100, folderPaths = null, signal } = {}) =>
  api('/api/search-similar', { method: 'POST', body: { image_path: imagePath, top_k: topK, folder_paths: folderPaths }, signal })
export const searchImageFile = (file, { topK = 100, signal } = {}) => {
  const url = new URL(`${API_URL}/api/search-image`)
  url.searchParams.set('top_k', topK)
  return authedFetch(url.pathname + url.search, {
    method: 'POST',
    signal,
    rawBody: () => { const fd = new FormData(); fd.append('file', file); return fd },
  }).then(async (res) => {
    if (!res.ok) throw new ApiError(res.status, (await res.json().catch(() => ({}))).detail || res.statusText)
    return res.json()
  })
}
export const indexFolder = (folderPath, ocr = true) =>
  api('/index', { method: 'POST', body: { folder_path: folderPath, ocr } })
export const removeFolder = (folderPath) => api('/api/remove-folder', { method: 'POST', body: { folder_path: folderPath } })
export const stopIndexing = () => api('/api/stop-indexing', { method: 'POST' })

export const pauseJob = (jobId) => api(`/api/jobs/${jobId}/pause`, { method: 'POST' })

export const resumeJob = (jobId) => api(`/api/jobs/${jobId}/resume`, { method: 'POST' })

export const cancelJob = (jobId) => api(`/api/jobs/${jobId}/cancel`, { method: 'POST' })
export const listFiles = ({ folder = null, month = null, limit = 200, offset = 0, cluster = null, kind = null, signal } = {}) =>
  api('/api/files', { params: { folder, month, limit, offset, cluster, kind }, signal })

// full row incl. OCR text (list/search payloads omit it to stay small)
export const getFile = (path, signal) => api('/api/file', { params: { path }, signal })
export const getTimeline = (signal) => api('/api/timeline', { signal })
export const getLocations = (signal) => api('/api/locations', { signal })
// threshold null/undefined -> the backend's near_dup_threshold setting is used
export const getDuplicates = (threshold = null, signal) => api('/api/duplicates', { params: { threshold }, signal })
export const trashFiles = (paths) => api('/api/trash', { method: 'POST', body: { paths } })
export const showInFolder = (path) => api('/api/show-in-folder', { method: 'POST', body: { path } })
export const retryJob = (id) => api(`/api/jobs/${id}/retry`, { method: 'POST' })
export const revealDataDir = () => api('/api/reveal-data-dir', { method: 'POST' })

export const getSettings = (signal) => api('/api/settings', { signal })
export const getHardware = (signal) => api('/api/hardware', { signal })
// Switching the model wipes the index and re-indexes all folders (queued server-side)
export const setModel = (patch) => api('/api/model', { method: 'POST', body: patch })

export const updateSettings = (patch) => api('/api/settings', { method: 'PUT', body: { settings: patch } })

export const getStorage = (signal) => api('/api/storage', { signal })

export const resetIndex = () => api('/api/reset', { method: 'POST' })

export const factoryReset = () => api('/api/factory-reset', { method: 'POST', body: { confirm: 'reset everything' } })

// --- models -----------------------------------------------------------------

export const getModels = (signal) => api('/api/models', { signal })
export const downloadModel = (model) => api('/api/models/download', { method: 'POST', body: { model } })
export const deleteModel = (model) => api('/api/models/delete', { method: 'POST', body: { model } })

export const compactIndex = () => api('/api/compact', { method: 'POST' })

// --- media (auth header required, so fetch as blob and hand out object URLs) --

// keyed by endpoint|path so a thumbnail and the full image never collide;
// re-inserted on every hit so eviction is LRU, not FIFO (a visible thumbnail
// must never be the one evicted)
const blobCache = new Map() // key -> { url, at }
const BLOB_CACHE_MAX = 600
const BLOB_EVICT_AFTER_MS = 30_000

// cap concurrent media fetches: a 300-result grid mounting at once must not
// fire 300 blob requests simultaneously
let inFlight = 0
const waiting = []
const MAX_INFLIGHT = 8
function acquire() {
  if (inFlight < MAX_INFLIGHT) {
    inFlight += 1
    return Promise.resolve()
  }
  return new Promise((resolve) => waiting.push(resolve))
}
function release() {
  const next = waiting.shift()
  if (next) next()
  else inFlight -= 1
}

async function blobUrl(path, endpoint, signal) {
  const key = `${endpoint}|${path}`
  if (blobCache.has(key)) {
    const hit = blobCache.get(key)
    blobCache.delete(key)
    hit.at = Date.now()
    blobCache.set(key, hit)
    return hit.url
  }
  await acquire()
  try {
    const url = new URL(`${API_URL}${endpoint}`)
    url.searchParams.set('path', path)
    const res = await authedFetch(url.pathname + url.search, { signal })
    if (!res.ok) throw new ApiError(res.status, 'Media not found')
    const blob = await res.blob()
    const objUrl = URL.createObjectURL(blob)
    blobCache.set(key, { url: objUrl, at: Date.now() })
    if (blobCache.size > BLOB_CACHE_MAX) {
      // evict the least-recently-used entry that has been idle long enough to
      // not be feeding a still-loading <img>
      const now = Date.now()
      for (const [k, v] of blobCache) {
        if (now - v.at > BLOB_EVICT_AFTER_MS) {
          URL.revokeObjectURL(v.url)
          blobCache.delete(k)
          break
        }
      }
    }
    return objUrl
  } finally {
    release()
  }
}

export const thumbUrl = (path, signal) => blobUrl(path, '/api/thumb', signal)
export const imageUrl = (path, signal) => blobUrl(path, '/image', signal)

// Rendered PDF pages (cached server-side); keyed separately from thumbs.
// Bounded LRU so a long session reading many PDFs doesn't grow without limit.
const renderCache = new Map()
const RENDER_CACHE_MAX = 100

export const renderUrl = (path, page = 1, width = 1400, signal) => {
  const key = `${path}|${page}|${width}`
  if (renderCache.has(key)) {
    const hit = renderCache.get(key)
    renderCache.delete(key)
    renderCache.set(key, hit)
    return Promise.resolve(hit)
  }
  const url = new URL(`${API_URL}/api/render`)
  url.searchParams.set('path', path)
  url.searchParams.set('page', page)
  url.searchParams.set('width', width)
  return authedFetch(url.pathname + url.search, { signal })
    .then(async (res) => {
      if (!res.ok) throw new ApiError(res.status, 'Could not render page')
      const objUrl = URL.createObjectURL(await res.blob())
      renderCache.set(key, objUrl)
      if (renderCache.size > RENDER_CACHE_MAX) {
        const oldest = renderCache.keys().next().value
        URL.revokeObjectURL(renderCache.get(oldest))
        renderCache.delete(oldest)
      }
      return objUrl
    })
}

// --- desktop-shell helpers -------------------------------------------------

export async function pickFolder() {
  if (isTauri()) {
    const { open } = await import('@tauri-apps/plugin-dialog')
    const selected = await open({ directory: true, multiple: false })
    return selected || null
  }
  return null // browser dev fallback: text input in the UI
}

export async function revealInFolder(path) {
  if (isTauri()) {
    const { revealItemInDir } = await import('@tauri-apps/plugin-opener')
    await revealItemInDir(path)
  } else {
    await showInFolder(path)
  }
}
