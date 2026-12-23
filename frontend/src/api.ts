// API client for the local Sightline backend.
// Auth: the backend requires a per-launch bearer token. Inside the Tauri app
// the token comes from the Rust shell (invoke('backend_token')); in browser
// dev mode it is fetched from /dev/token (only exposed when SIGHTLINE_DEV=1).

// In dev this is the fixed local backend; inside Tauri the shell picks a
// per-launch port and hands us the base URL via the backend_base_url command.
let API_URL = import.meta.env.VITE_API_URL || 'http://127.0.0.1:8000'

let token: string | null = null

export const isTauri = (): boolean => Boolean(window.__TAURI_INTERNALS__)

// ---------------------------------------------------------------------------
// Domain types (mirror the backend's JSON payloads)
// ---------------------------------------------------------------------------

export type DeviceId = 'auto' | 'directml' | 'cpu'

export interface ModelOption {
  id: string
  repo: string
  label: string
  size: string
  hint: string
}

export interface Settings {
  ocr_default: boolean
  auto_watch: boolean
  search_hybrid_default: boolean
  search_top_k: number
  near_dup_threshold: number
  batch_size: number
  model: string
  device: DeviceId
  onboarded: boolean
  model_options: ModelOption[]
  device_options: DeviceId[]
}

export type SettingsPatch = Partial<Omit<Settings, 'model_options' | 'device_options'>>

export interface GpuInfo {
  name: string
  vram_gb: number
}

export interface Status {
  model_loaded: boolean
  indexed: boolean
  num_images: number
  model_name: string | null
  device: string
  device_label: string
  gpu: GpuInfo | null
  cpu_cores: number | null
  ram_gb: number | null
  indexed_folders: string[]
  dev_mode: boolean
  boot_id: string
  python_version: string
}

export interface Recommendation {
  model: string
  device: DeviceId
  reason: string
}

export interface Hardware {
  cpu_cores: number | null
  ram_gb: number | null
  gpu: GpuInfo | null
  directml: boolean
  recommended: Recommendation
  model_options: ModelOption[]
  device_options: DeviceId[]
  current: { model: string; device: DeviceId }
  resolved_device: string
}

export type JobStatus = 'pending' | 'running' | 'paused' | 'done' | 'failed' | 'cancelled'

export interface TrashResult {
  trashed: string[]
  deleted: string[]
  failed: { path: string; error: string }[]
}

export interface JobPayload {
  folder_path?: string
  ocr?: boolean
  model?: string
  device?: DeviceId
  [key: string]: unknown
}

export interface Job {
  id: number
  type: string
  payload: JobPayload
  status: JobStatus
  phase: string
  phase_args: string | null
  total: number
  processed: number
  error: string | null
  created_at: string
  updated_at: string
}

/** A file row as sent by /api/files and /search (lite columns, path aliased). */
export interface FileRow {
  id: number
  image_path: string
  thumb: string | null
  date_taken: string | null
  indexed_at: string | null
  width: number | null
  height: number | null
  kind: string
  pages: number | null
  gps_lat: number | null
  gps_lon: number | null
}

export interface SearchResult extends FileRow {
  score: number
  semantic_score: number
  text_score: number
}

/** Full row from /api/file, including OCR text and metadata. */
export interface FileDetail extends FileRow {
  folder: string
  hash: string
  mtime: number
  size_bytes: number
  camera_model: string | null
  ocr_text: string | null
}

export interface FilePage {
  total: number
  files: FileRow[]
  next_cursor?: string | null // keyset cursor for the next page (O(limit), unlike deep OFFSET)
}

export interface TimelineBucket {
  ym: string
  c: number
  sample_id: number | null
  sample_thumb: string | null
}


/** A raw files-table row (as in duplicate groups): `path` is not aliased. */
export interface FileRowRaw {
  id: number
  path: string
  folder: string
  hash: string
  mtime: number
  size_bytes: number
  width: number | null
  height: number | null
  date_taken: string | null
  camera_model: string | null
  gps_lat: number | null
  gps_lon: number | null
  thumb: string | null
  indexed_at: string | null
  kind: string
  pages: number | null
}

export interface DupGroup {
  kind: 'exact' | 'near'
  hash?: string
  count: number
  files: FileRowRaw[]
}

export interface Duplicates {
  exact: DupGroup[]
  near: DupGroup[]
  scanned_files: number
  capped: boolean
}

export interface ModelJob {
  id: number
  type: string
  status: JobStatus
  phase: string
  phase_args: string | null
  total: number
  processed: number
  error?: string | null
}

export interface ModelInfo {
  id: string
  repo: string
  label: string
  size_hint: string
  hint: string
  installed: boolean
  bytes: number
  active: boolean
  job: ModelJob | null
}

export interface ModelsResponse {
  models: ModelInfo[]
  models_dir: string
  active: string
}

export interface Storage {
  data_dir: string
  db_bytes: number
  vector_bytes: number
  thumbs_bytes: number
  models_bytes: number
  total_bytes: number
  num_files: number
  num_folders: number
  num_tombstones: number
  vector_count: number
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class ApiError extends Error {
  status: number
  detail: unknown
  /** True when the in-process backend reported a startup crash. */
  fatalBackend = false

  constructor(status: number, detail: unknown) {
    super(typeof detail === 'string' ? detail : 'Something went wrong. Try again.')
    this.name = 'ApiError'
    this.status = status
    this.detail = detail
  }
}

// ---------------------------------------------------------------------------
// Shell commands (Tauri) + log helpers
// ---------------------------------------------------------------------------

// Last lines of the backend log (Tauri shell only; in browser dev the backend
// writes to whatever file you started it with). Used by the backend-down screen.
export async function backendLog(lines = 120): Promise<string | null> {
  if (!isTauri()) return null
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    return await invoke<string>('backend_log_tail', { lines })
  } catch {
    return null
  }
}

// Startup error of the in-process backend (Python traceback etc.), null while
// it is still starting or once it is up. Lets the boot screen fail fast with
// the real error instead of polling until a deadline.
export async function backendError(): Promise<string | null> {
  if (!isTauri()) return null
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    return await invoke<string | null>('backend_error')
  } catch {
    return null
  }
}

export interface BootProgress {
  phase: string
  pct: number // -1 = indeterminate phase
  message: string
}

// Latest backend boot progress as `phase|pct|message`, null before the
// backend has emitted anything (or in browser dev). The boot screen polls
// this to show real progress while the model downloads/loads, because the
// HTTP API only answers once startup has finished.
export async function bootProgress(): Promise<BootProgress | null> {
  if (!isTauri()) return null
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    const raw = await invoke<string | null>('boot_progress')
    if (!raw) return null
    const [phase, pctRaw, ...rest] = raw.split('|')
    const pct = Number.parseInt(pctRaw ?? '', 10)
    if (!phase || Number.isNaN(pct)) return null
    return { phase, pct, message: rest.join('|') }
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Init / token handling
// ---------------------------------------------------------------------------

export async function initApi(): Promise<void> {
  if (isTauri()) {
    const { invoke } = await import('@tauri-apps/api/core')
    // The shell starts the in-process backend on a per-launch port, and the
    // base URL stays empty until the backend answers — poll for it together
    // with the token instead of reading it once. (Leaving the default port in
    // place would send the bearer token to whatever else might listen there.)
    // The backend loads the CLIP model on boot, which can take a while on first
    // run; if it crashed during startup, fail fast with its error instead of
    // polling until the deadline.
    const deadline = Date.now() + 600_000
    for (;;) {
      let base = ''
      try {
        base = await invoke<string>('backend_base_url')
        if (base) API_URL = base
        token = await invoke<string>('backend_token')
      } catch {
        const berr = await backendError()
        if (berr) {
          const err = new ApiError(0, berr)
          err.fatalBackend = true
          throw err
        }
      }
      if (token && base) return
      if (Date.now() > deadline) throw new ApiError(0, 'The indexer did not start in time. Restart the app to try again.')
      await new Promise((r) => setTimeout(r, 1000))
    }
  } else {
    // Dev backend: the port only answers once uvicorn finishes its startup
    // event (which loads the model and can take minutes on first boot, when
    // the model file is still downloading), so poll instead of failing on
    // the first miss. Bail out early only if the port refuses connections
    // outright, which means no backend process was started at all.
    const deadline = Date.now() + 600_000
    let refusedSince: number | null = null
    for (;;) {
      let res: Response | null = null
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
        refused = !e || (e as Error).name !== 'AbortError' // abort = server up but still starting
      }
      if (res && res.ok) {
        token = ((await res.json()) as { token: string }).token
        return
      }
      if (refused) {
        refusedSince = refusedSince ?? Date.now()
        if (Date.now() - refusedSince > 45_000) {
          // no backend process at all: retrying won't help, surface it as fatal
          const err = new ApiError(0, 'Sightline could not start its search engine. Restart the app, then try again.')
          err.fatalBackend = true
          throw err
        }
      } else {
        refusedSince = null
      }
      if (Date.now() > deadline) {
        throw new ApiError(0, 'Sightline is taking too long to start. Restart the app, then try again.')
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
let lastTokenRefreshAt = 0
let lastRefreshOk = false
let refreshInFlight: Promise<boolean> | null = null

async function refreshToken(): Promise<boolean> {
  // single-flight: a backend restart 401s the whole burst of in-flight
  // requests at once; they all share one refresh and retry with the new token
  if (refreshInFlight) return refreshInFlight
  if (Date.now() - lastTokenRefreshAt < 5000) {
    // cooldown after a completed refresh: a 401 storm must not become a
    // refresh storm, but a request that 401s with the fresh token is still
    // worth one retry
    return lastRefreshOk
  }
  refreshInFlight = (async () => {
    lastTokenRefreshAt = Date.now()
    try {
      if (isTauri()) {
        const { invoke } = await import('@tauri-apps/api/core')
        token = await invoke<string>('backend_token')
        lastRefreshOk = true
      } else {
        const res = await fetch(`${API_URL}/dev/token`)
        if (!res.ok) {
          lastRefreshOk = false
          return false
        }
        token = ((await res.json()) as { token: string }).token
        lastRefreshOk = true
      }
      return true
    } catch {
      lastRefreshOk = false
      return false
    }
  })()
  try {
    return await refreshInFlight
  } finally {
    refreshInFlight = null
  }
}

interface FetchOptions {
  method?: string
  body?: unknown
  rawBody?: Blob | FormData | (() => FormData)
  signal?: AbortSignal
}

async function authedFetch(path: string, { method = 'GET', body, rawBody, signal }: FetchOptions = {}): Promise<Response> {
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
  // a TypeError from fetch means the local server is unreachable — say so in
  // human words instead of surfacing "Failed to fetch"
  const asNetworkError = (e: unknown): unknown => (e instanceof TypeError
    ? new ApiError(0, "Sightline isn't responding right now. Restart the app to bring it back.")
    : e)
  let res: Response
  try {
    res = await make()
  } catch (e) {
    // a network error means the backend is down; refreshing the token would
    // only add another failing request, so fail straight away
    throw (e as Error).name === 'AbortError' ? e : asNetworkError(e)
  }
  if (res.status === 401 && (await refreshToken())) res = await make()
  return res
}

export async function api<T>(path: string, { method = 'GET', body, params, signal }: FetchOptions & { params?: Record<string, string | number | boolean | null | undefined> } = {}): Promise<T> {
  const url = new URL(`${API_URL}${path}`)
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== null && v !== undefined && v !== '') url.searchParams.set(k, String(v))
    }
  }
  const res = await authedFetch(url.pathname + url.search, { method, body, signal })
  if (!res.ok) {
    let detail: unknown = 'Something went wrong. Try again.'
    try {
      const j = (await res.json()) as { detail?: unknown }
      detail = j.detail ?? detail
    } catch { /* keep fallback */ }
    throw new ApiError(res.status, detail)
  }
  return (await res.json()) as T
}

// --- endpoints -----------------------------------------------------------

export const getStatus = (signal?: AbortSignal) => api<Status>('/status', { signal })


export const getJobs = (signal?: AbortSignal) => api<Job[]>('/api/jobs', { signal })

export const search = (query: string, { topK = 100, useHybrid = true, folderPaths = null, signal }: { topK?: number; useHybrid?: boolean; folderPaths?: string[] | null; signal?: AbortSignal } = {}) =>
  api<SearchResult[]>('/search', { method: 'POST', body: { query, top_k: topK, use_hybrid: useHybrid, folder_paths: folderPaths }, signal })

export const searchSimilar = (imagePath: string, { topK = 100, folderPaths = null, signal }: { topK?: number; folderPaths?: string[] | null; signal?: AbortSignal } = {}) =>
  api<SearchResult[]>('/api/search-similar', { method: 'POST', body: { image_path: imagePath, top_k: topK, folder_paths: folderPaths }, signal })

export const searchImageFile = (file: File, { topK = 100, signal }: { topK?: number; signal?: AbortSignal } = {}) => {
  const url = new URL(`${API_URL}/api/search-image`)
  url.searchParams.set('top_k', String(topK))
  return authedFetch(url.pathname + url.search, {
    method: 'POST',
    signal,
    rawBody: () => { const fd = new FormData(); fd.append('file', file); return fd },
  }).then(async (res) => {
    if (!res.ok) throw new ApiError(res.status, ((await res.json().catch(() => ({}))) as { detail?: string }).detail || 'Something went wrong. Try again.')
    return (await res.json()) as SearchResult[]
  })
}

// status "registered" (job_id null) means no model is installed yet: the folder
// is only registered and gets indexed once a model is chosen
export const indexFolder = (folderPath: string, ocr = true) =>
  api<{ status: string; job_id: number | null }>('/index', { method: 'POST', body: { folder_path: folderPath, ocr } })

export const removeFolder = (folderPath: string) => api<{ status: string; job_id?: number }>('/api/remove-folder', { method: 'POST', body: { folder_path: folderPath } })

// drop one file from the index without touching the file on disk
export const removeFile = (path: string) => api<{ status: string; removed: number }>('/api/remove-file', { method: 'POST', body: { path } })

export const stopIndexing = () => api<{ status: string; message: string }>('/api/stop-indexing', { method: 'POST' })

export const pauseJob = (jobId: number) => api<{ status: string; job_id: number }>(`/api/jobs/${jobId}/pause`, { method: 'POST' })

export const resumeJob = (jobId: number) => api<{ status: string; job_id: number }>(`/api/jobs/${jobId}/resume`, { method: 'POST' })

export const cancelJob = (jobId: number) => api<{ status: string; job_id: number }>(`/api/jobs/${jobId}/cancel`, { method: 'POST' })

export const listFiles = ({ folder = null, month = null, limit = 200, offset = 0, cluster = null, kind = null, before = null, signal }: { folder?: string | null; month?: string | null; limit?: number; offset?: number; cluster?: string | null; kind?: string | null; before?: string | null; signal?: AbortSignal } = {}) =>
  api<FilePage>('/api/files', { params: { folder, month, limit, offset, cluster, kind, before }, signal })

// full row incl. OCR text (list/search payloads omit it to stay small)
export const getFile = (path: string, signal?: AbortSignal) => api<FileDetail>('/api/file', { params: { path }, signal })

export const getTimeline = (signal?: AbortSignal) => api<TimelineBucket[]>('/api/timeline', { signal })


// threshold null/undefined -> the backend's near_dup_threshold setting is used
export const getDuplicates = (threshold: number | null = null, signal?: AbortSignal) => api<Duplicates>('/api/duplicates', { params: { threshold }, signal })

export const trashFiles = (paths: string[]) => api<TrashResult>('/api/trash', { method: 'POST', body: { paths } })

export const showInFolder = (path: string) => api<{ status: string }>('/api/show-in-folder', { method: 'POST', body: { path } })

export const retryJob = (id: number) => api<{ status: string; job_id: number }>(`/api/jobs/${id}/retry`, { method: 'POST' })

export const revealDataDir = () => api<{ status: string }>('/api/reveal-data-dir', { method: 'POST' })

export const getSettings = (signal?: AbortSignal) => api<Settings>('/api/settings', { signal })

export const getHardware = (signal?: AbortSignal) => api<Hardware>('/api/hardware', { signal })

// Switching the model wipes the index and re-indexes all folders (queued server-side)
export const setModel = (patch: { model: string; device?: DeviceId }) => api<{ status: string; job_id: number; settings: Settings }>('/api/model', { method: 'POST', body: patch })

export const updateSettings = (patch: SettingsPatch) => api<Settings>('/api/settings', { method: 'PUT', body: { settings: patch } })

// Measured OCR cost on this machine (null when the backend can't measure it)
export const ocrEstimate = (device?: DeviceId, signal?: AbortSignal) =>
  api<{ ms_per_image: number | null; provider: string | null }>('/api/ocr-estimate', { method: 'POST', params: { device }, signal })

export const getStorage = (signal?: AbortSignal) => api<Storage>('/api/storage', { signal })

export const resetIndex = () => api<unknown>('/api/reset', { method: 'POST' })

export const factoryReset = () => api<unknown>('/api/factory-reset', { method: 'POST', body: { confirm: 'reset everything' } })

export const compactIndex = () => api<unknown>('/api/compact', { method: 'POST' })

// --- models -----------------------------------------------------------------

export const getModels = (signal?: AbortSignal) => api<ModelsResponse>('/api/models', { signal })

export const downloadModel = (model: string) => api<{ status: string; job_id?: number }>('/api/models/download', { method: 'POST', body: { model } })

export const deleteModel = (model: string) => api<{ status: string; freed_bytes?: number }>('/api/models/delete', { method: 'POST', body: { model } })

// --- media (auth header required, so fetch as blob and hand out object URLs) --

// keyed by endpoint|path so a thumbnail and the full image never collide;
// re-inserted on every hit so eviction is LRU, not FIFO (a visible thumbnail
// must never be the one evicted)
const blobCache = new Map<string, { url: string; at: number }>()
// concurrent callers share one fetch — but never a fetch whose signal was
// already aborted (StrictMode double-mount aborts the first run's fetch; the
// re-run must start a fresh one, not join the rejected promise)
const blobInflight = new Map<string, { p: Promise<string>; signal?: AbortSignal }>()
const BLOB_CACHE_MAX = 600
const BLOB_EVICT_AFTER_MS = 30_000
// full-size /image blobs are multi-MB each (the lightbox shares the cache with
// thumbnails), so they get a much smaller hard cap
const IMAGE_CACHE_MAX = 12
const RENDER_CACHE_MAX = 100

// keys with an outstanding <img> load; the idle eviction pass never revokes
// these (a revoke mid-load is what turns into a spurious load error)
const blobInUse = new Map<string, number>()
// urls that must be revoked once the last <img> using them finishes (a force
// retry dropped the cache entry while an <img> was still loading from it)
const pendingRevoke = new Map<string, string[]>()
export const blobUseStart = (endpoint: string, path: string): void => blobUseStartKey(`${endpoint}|${path}`)
export const blobUseEnd = (endpoint: string, path: string): void => blobUseEndKey(`${endpoint}|${path}`)
export const blobUseStartKey = (key: string): void => {
  blobInUse.set(key, (blobInUse.get(key) ?? 0) + 1)
}
export const blobUseEndKey = (key: string): void => {
  const n = (blobInUse.get(key) ?? 1) - 1
  if (n <= 0) {
    blobInUse.delete(key)
    const pending = pendingRevoke.get(key)
    if (pending) {
      pendingRevoke.delete(key)
      for (const u of pending) URL.revokeObjectURL(u)
    }
  } else {
    blobInUse.set(key, n)
  }
}
const deferRevoke = (key: string, url: string): void => {
  if (blobInUse.has(key)) {
    const list = pendingRevoke.get(key) ?? []
    list.push(url)
    pendingRevoke.set(key, list)
  } else {
    URL.revokeObjectURL(url)
  }
}

// cap concurrent media fetches: a 300-result grid mounting at once must not
// fire 300 blob requests simultaneously
let inFlight = 0
const waiting: Array<() => void> = []

function acquire(): Promise<void> {
  if (inFlight < MAX_INFLIGHT) {
    inFlight += 1
    return Promise.resolve()
  }
  return new Promise((resolve) => waiting.push(resolve))
}

function release(): void {
  const next = waiting.shift()
  if (next) next()
  else inFlight -= 1
}

const MAX_INFLIGHT = 8

const blobFetchAttempts = new Map<string, number>() // per-key fetch count: bounds retry storms across remounts

async function blobUrl(path: string, endpoint: string, signal?: AbortSignal, force = false): Promise<string> {
  const key = `${endpoint}|${path}`
  if (force) {
    // retry path: drop the cached object URL (it may have been revoked by
    // eviction, or hold bytes that failed to decode) and fetch fresh — but
    // never revoke under a live <img>, and never fetch more than a few times
    // per key per session (a permanently corrupt file would otherwise
    // refetch on every mount)
    // read-only here: fetchBlobUrl is the single writer, so one fetch = one
    // count and the budget below survives several genuine retries
    const attempts = blobFetchAttempts.get(key) ?? 0
    if (attempts > 4) {
      const cached = blobCache.get(key)
      if (cached) return cached.url
      throw new ApiError(0, 'Media not found')
    }
    const old = blobCache.get(key)
    if (old) {
      blobCache.delete(key)
      deferRevoke(key, old.url)
    }
  }
  // a forced retry must not join an in-flight promise that may resolve with
  // the just-revoked URL
  const inf = force ? undefined : blobInflight.get(key)
  if (inf && !inf.signal?.aborted) return inf.p
  const p = fetchBlobUrl(path, endpoint, signal, force)
  blobInflight.set(key, { p, signal })
  try {
    return await p
  } finally {
    if (blobInflight.get(key)?.p === p) blobInflight.delete(key) // don't clobber a newer entry
  }
}

async function fetchBlobUrl(path: string, endpoint: string, signal?: AbortSignal, force = false): Promise<string> {
  const key = `${endpoint}|${path}`
  if (!force && blobCache.has(key)) {
    const hit = blobCache.get(key)!
    blobCache.delete(key)
    hit.at = Date.now()
    blobCache.set(key, hit)
    return hit.url
  }
  blobFetchAttempts.set(key, (blobFetchAttempts.get(key) ?? 0) + 1)
  await acquire()
  try {
    const url = new URL(`${API_URL}${endpoint}`)
    if (endpoint === '/api/render') {
      // combined key path|page|width ('|' can't appear in Windows filenames)
      const [p, pg, w] = path.split('|')
      url.searchParams.set('path', p)
      url.searchParams.set('page', pg)
      url.searchParams.set('width', w)
    } else {
      url.searchParams.set('path', path)
    }
    const res = await authedFetch(url.pathname + url.search, { signal })
    if (!res.ok) throw new ApiError(res.status, 'Media not found')
    const blob = await res.blob()
    const objUrl = URL.createObjectURL(blob)
    const prev = blobCache.get(key)
    blobCache.set(key, { url: objUrl, at: Date.now() })
    if (prev && prev.url !== objUrl) deferRevoke(key, prev.url) // revoke the predecessor
    // per-kind hard cap; full-size images get the small one
    const cap = endpoint === '/image' ? IMAGE_CACHE_MAX : endpoint === '/api/render' ? RENDER_CACHE_MAX : BLOB_CACHE_MAX
    const countKind = (k: string) => k.startsWith(`${endpoint}|`)
    const overCap = () => [...blobCache.keys()].filter(countKind).length > cap
    evictIdle() // evict entries idle past the TTL (never one feeding a loading <img>)
    // then enforce the hard cap with true LRU — but never revoke a URL still
    // feeding a loading <img>; if everything left is in use, let the cache
    // transiently exceed the cap rather than break a live image
    while (overCap()) {
      const oldest = [...blobCache.entries()].filter(([k]) => countKind(k) && !blobInUse.has(k))[0]
      if (!oldest) break
      URL.revokeObjectURL(oldest[1].url)
      blobCache.delete(oldest[0])
    }
    return objUrl
  } finally {
    release()
  }
}

// idle pass shared by insert-time and the periodic sweep
function evictIdle(): void {
  const now = Date.now()
  for (const [k, v] of blobCache) {
    if (!blobInUse.has(k) && now - v.at > BLOB_EVICT_AFTER_MS) {
      URL.revokeObjectURL(v.url)
      blobCache.delete(k)
    }
  }
}

// idle entries were previously only swept on insert; a quiet session would
// hold up to the cap forever
setInterval(() => evictIdle(), 30_000)

// test hook for ui:check: blob-cache internals
;(window as unknown as { __sightlineBlobStats?: () => unknown }).__sightlineBlobStats = () => ({
  cache: blobCache.size,
  inUse: blobInUse.size,
  inflight: blobInflight.size,
  pendingRevoke: pendingRevoke.size,
})

export const thumbUrl = (path: string, signal?: AbortSignal, force = false) => blobUrl(path, '/api/thumb', signal, force)

export const imageUrl = (path: string, signal?: AbortSignal, force = false) => blobUrl(path, '/image', signal, force)

// Rendered PDF pages live in the SHARED blob cache under /api/render (combined
// key path|page|width) so refcounting, inflight coalescing and eviction all
// apply to them like any other media.
export const renderUrl = (path: string, page = 1, width = 1400, signal?: AbortSignal, force = false): Promise<string> =>
  blobUrl(`${path}|${page}|${width}`, '/api/render', signal, force)

// --- desktop-shell helpers -------------------------------------------------

// Copy an image file to the OS clipboard through the Rust shell. WebView2's
// browser Clipboard API refuses image writes, so the native path decodes the
// file and writes it with arboard.
export async function copyImageToClipboard(path: string): Promise<void> {
  if (!isTauri()) throw new Error('Native clipboard is only available in the desktop app.')
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('copy_image_to_clipboard', { path })
}

export async function pickFolder(): Promise<string | null> {
  if (isTauri()) {
    const { open } = await import('@tauri-apps/plugin-dialog')
    const selected = await open({ directory: true, multiple: false })
    return selected || null
  }
  return null // browser dev fallback: text input in the UI
}

/** Multi-select folder picker for the setup screen; empty outside the Tauri shell. */
export async function pickFolders(): Promise<string[]> {
  if (isTauri()) {
    const { open } = await import('@tauri-apps/plugin-dialog')
    const selected = await open({ directory: true, multiple: true })
    if (!selected) return []
    return Array.isArray(selected) ? selected : [selected]
  }
  return []
}

export async function revealInFolder(path: string): Promise<void> {
  if (isTauri()) {
    const { revealItemInDir } = await import('@tauri-apps/plugin-opener')
    await revealItemInDir(path)
  } else {
    await showInFolder(path)
  }
}

/** Open a link in the OS browser via the shell's opener plugin — never a new
 * webview window (browser dev mode falls back to a plain tab). */
export async function openExternalUrl(url: string): Promise<void> {
  if (isTauri()) {
    const { openUrl } = await import('@tauri-apps/plugin-opener')
    await openUrl(url)
  } else {
    window.open(url, '_blank', 'noopener,noreferrer')
  }
}
