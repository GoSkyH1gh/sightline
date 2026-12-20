// API client for the local Sightline backend.
// Auth: the backend requires a per-launch bearer token. Inside the Tauri app
// the token comes from the Rust shell (invoke('backend_token')); in browser
// dev mode it is fetched from /dev/token (only exposed when SIGHTLINE_DEV=1).

const API_URL = import.meta.env.VITE_API_URL || 'http://127.0.0.1:8000'

let token = null

export const isTauri = () => Boolean(window.__TAURI_INTERNALS__)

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
    // The sidecar loads the CLIP model on boot, which can take a while on
    // first run; poll the shell until the backend token is available.
    const deadline = Date.now() + 180_000
    for (;;) {
      try {
        token = await invoke('backend_token')
        break
      } catch {
        if (Date.now() > deadline) throw new ApiError(0, 'The indexer did not start in time. Restart the app to try again.')
        await new Promise((r) => setTimeout(r, 1000))
      }
    }
  } else {
    const res = await fetch(`${API_URL}/dev/token`)
    if (!res.ok) {
      throw new ApiError(res.status, 'Backend not reachable in dev mode. Start it with SIGHTLINE_DEV=1 (see README).')
    }
    token = (await res.json()).token
  }
}

// Fetch with the bearer token. In dev mode the sidecar rotates its token on
// every launch, so a 401 means the page outlived a backend restart: refresh
// the token once from /dev/token and retry. Inside Tauri the token is owned by
// the shell, so there is nothing to refresh there.
async function refreshDevToken() {
  if (isTauri()) return false
  try {
    const res = await fetch(`${API_URL}/dev/token`)
    if (!res.ok) return false
    token = (await res.json()).token
    return true
  } catch {
    return false
  }
}

async function authedFetch(url, { method = 'GET', body, rawBody, signal } = {}) {
  const payload = rawBody !== undefined ? rawBody : (body ? JSON.stringify(body) : undefined)
  const make = () => fetch(url, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: payload,
    signal,
  })
  let res = await make()
  if (res.status === 401 && (await refreshDevToken())) res = await make()
  return res
}

export async function api(path, { method = 'GET', body, params, signal } = {}) {
  const url = new URL(`${API_URL}${path}`)
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== null && v !== undefined && v !== '') url.searchParams.set(k, v)
    }
  }
  const res = await authedFetch(url, { method, body, signal })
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
  const fd = new FormData()
  fd.append('file', file)
  const url = new URL(`${API_URL}/api/search-image`)
  url.searchParams.set('top_k', topK)
  return authedFetch(url, { method: 'POST', signal, rawBody: fd }).then(async (res) => {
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
export const listFiles = ({ folder = null, tag = null, month = null, limit = 200, offset = 0, cluster = null, kind = null, signal } = {}) =>
  api('/api/files', { params: { folder, tag, month, limit, offset, cluster, kind }, signal })

// full row incl. OCR text (list/search payloads omit it to stay small)
export const getFile = (path, signal) => api('/api/file', { params: { path }, signal })
export const getTimeline = (signal) => api('/api/timeline', { signal })
export const getLocations = (signal) => api('/api/locations', { signal })
// threshold null/undefined -> the backend's near_dup_threshold setting is used
export const getDuplicates = (threshold = null, signal) => api('/api/duplicates', { params: { threshold }, signal })
export const trashFiles = (paths) => api('/api/trash', { method: 'POST', body: { paths } })
export const showInFolder = (path) => api('/api/show-in-folder', { method: 'POST', body: { path } })

export const getSettings = (signal) => api('/api/settings', { signal })
export const getHardware = (signal) => api('/api/hardware', { signal })
// Switching the model wipes the index and re-indexes all folders (queued server-side)
export const setModel = (patch) => api('/api/model', { method: 'POST', body: patch })

export const updateSettings = (patch) => api('/api/settings', { method: 'PUT', body: { settings: patch } })

export const getStorage = (signal) => api('/api/storage', { signal })

export const resetIndex = () => api('/api/reset', { method: 'POST' })

export const compactIndex = () => api('/api/compact', { method: 'POST' })

// --- media (auth header required, so fetch as blob and hand out object URLs) --

// keyed by endpoint|path so a thumbnail and the full image never collide;
// re-inserted on every hit so eviction is LRU, not FIFO (a visible thumbnail
// must never be the one evicted)
const blobCache = new Map() // key -> object URL
const BLOB_CACHE_MAX = 600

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
    blobCache.set(key, hit)
    return hit
  }
  await acquire()
  try {
    const url = new URL(`${API_URL}${endpoint}`)
    url.searchParams.set('path', path)
    const res = await authedFetch(url, { signal })
    if (!res.ok) throw new ApiError(res.status, 'Media not found')
    const blob = await res.blob()
    const objUrl = URL.createObjectURL(blob)
    blobCache.set(key, objUrl)
    if (blobCache.size > BLOB_CACHE_MAX) {
      const oldest = blobCache.keys().next().value
      URL.revokeObjectURL(blobCache.get(oldest))
      blobCache.delete(oldest)
    }
    return objUrl
  } finally {
    release()
  }
}

export const thumbUrl = (path, signal) => blobUrl(path, '/api/thumb', signal)
export const imageUrl = (path, signal) => blobUrl(path, '/image', signal)

// Rendered PDF pages (cached server-side); keyed separately from thumbs.
const renderCache = new Map()

export const renderUrl = (path, page = 1, width = 1400, signal) => {
  const key = `${path}|${page}|${width}`
  if (renderCache.has(key)) return Promise.resolve(renderCache.get(key))
  const url = new URL(`${API_URL}/api/render`)
  url.searchParams.set('path', path)
  url.searchParams.set('page', page)
  url.searchParams.set('width', width)
  return authedFetch(url, { signal })
    .then(async (res) => {
      if (!res.ok) throw new ApiError(res.status, 'Could not render page')
      const objUrl = URL.createObjectURL(await res.blob())
      renderCache.set(key, objUrl)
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
