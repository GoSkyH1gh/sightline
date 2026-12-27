import fs from 'node:fs'
import path from 'node:path'
import type { Page, Route } from 'playwright/test'

/**
 * Mock backend for UI tests. Intercepts every request to the API base URL and
 * answers from the generated fixture manifest (tests/fixtures/manifest.json,
 * produced by scripts/gen_fixtures.py — synthetic images only, never personal
 * photos). Media endpoints serve the real fixture bytes from disk so <img>
 * loading, decode errors (corrupt files) and very wide/tall images behave
 * like the real app.
 */

export const API = process.env.VITE_API_URL || 'http://127.0.0.1:8000'
const FIXTURES_DIR = path.resolve(process.cwd(), 'tests/fixtures')

export interface FixtureEntry {
  path: string
  file: string
  folder: string
  width: number
  height: number
  date_taken: string
  indexed_at: string
  gps_lat: number | null
  gps_lon: number | null
  kind: string
  corrupt: boolean
  ocr: string | null
  hash: string
  size_bytes: number
  mtime: number
}

let manifestCache: FixtureEntry[] | null = null
export function loadManifest(): FixtureEntry[] {
  if (!manifestCache) {
    manifestCache = (JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, 'manifest.json'), 'utf8')) as { fixtures: FixtureEntry[] }).fixtures
  }
  return manifestCache!
}

export const MODEL_OPTIONS = [
  { id: 'clip-ViT-B-32', repo: 'sentence-transformers/clip-ViT-B-32', label: 'Fast', size: '~350 MB', hint: 'Good quality and quick on any machine. Best for CPU-only or older PCs.' },
  { id: 'clip-ViT-B-16', repo: 'sentence-transformers/clip-ViT-B-16', label: 'Balanced', size: '~630 MB', hint: 'Sharper than the fast model, still a modest download. Good middle ground for most machines.' },
  { id: 'clip-ViT-L-14', repo: 'sentence-transformers/clip-ViT-L-14', label: 'Highest quality', size: '~1.7 GB', hint: 'Sharpest results. Fast on a GPU; on CPU it is slow on large folders.' },
]

export interface MockOptions {
  onboarded?: boolean
  empty?: boolean // no folders indexed at all (first run after skip)
  indexing?: { phase?: string; processed?: number; total?: number } | null
  modelJob?: { phase?: string; label?: string; processed?: number; total?: number; status?: 'pending' | 'running' } | null // a switch_model/download_model job in flight
  jobs?: unknown[]
  models?: unknown[] // ModelInfo[] overrides
  hardwareFail?: boolean
  settingsFail?: boolean
  bootDelay?: number // ms to delay /dev/token, simulating a slow backend boot
  tauri?: boolean // emulate the Tauri shell via a __TAURI_INTERNALS__.invoke mock
  tauriBaseDelay?: number // ms before backend_base_url returns a non-empty URL
  huge?: number // synthesize N extra rows (thumbs served from placeholder.jpg)
  docs?: number // synthesize N pdf/doc rows (render + thumb fall back to placeholder.jpg)
  searchDelay?: number // ms to hold /search responses (for observing busy states)
  failOnce401?: string // path prefix that returns 401 exactly once (exercises token refresh+retry)
  burst401?: number // first request to each of the first N distinct paths gets a 401 once — a concurrent 401 burst
  thumbCorruptOnce?: boolean // first /api/thumb response is garbage bytes (img decode fails once)
  imageCorruptOnce?: boolean // first /image response is garbage bytes (lightbox img decode fails once)
  imageDelay?: number // ms to hold /image responses (exercises abort/inflight behaviour; use instead of page.route, which bypasses this mock)
  trashFail?: number // first N trashed paths come back in `failed` (partial trash failure)
  pickFolderResult?: string | null // what the native folder picker returns (null = user cancelled)
  pickFoldersResult?: string[] | null // what the multi-select picker returns (setup screen)
  ocrEstimateMs?: number | null // what /api/ocr-estimate reports (null = unmeasurable)
  ocrEstimateDelay?: number // ms to hold the /api/ocr-estimate response (observe the skeleton)
  ocrEstimateFail?: boolean // /api/ocr-estimate returns a 500
  noModel?: boolean // setup was skipped: model="" and nothing is loaded
  registeredFolders?: string[] // folders registered but not indexed (no model): only meaningful with empty:true
  settingsPutFail?: number // first N PUT /api/settings fail with a 500
  weirdName?: boolean // rename the first row to a ~250-char emoji filename
  removeFolderDelay?: number // ms the queued remove_folder job stays pending before completing (default 120)
  removeFolderFail?: boolean // the queued remove_folder job fails instead of removing rows
  loadMoreDelay?: number // ms to hold /api/files requests that page past the first (before cursor)
}

interface Row {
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
  score?: number
  folder?: string
  hash?: string
  mtime?: number
  size_bytes?: number
  ocr_text?: string | null
}

export interface MockBackend {
  state: {
    settings: Record<string, unknown>
    status: Record<string, unknown>
    jobs: Record<string, unknown>[]
    models: Record<string, unknown>
    files: FixtureEntry[]
    rows: Row[]
    requests: string[]
  }
  setJobs(jobs: Record<string, unknown>[]): void
  setStatus(patch: Record<string, unknown>): void
  setSettings(patch: Record<string, unknown>): void
  setModels(models: Record<string, unknown>): void
  setIndexing(processed: number, total: number, phase?: string): void
  stopIndexing(): void
  setDown(down: boolean): void // simulate the backend dying mid-session
  tokenFetches(): number // how many times /dev/token was hit
}

function hashStr(s: string): number {
  let h = 0
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0
  return Math.abs(h)
}

function toRow(f: FixtureEntry, id: number): Row {
  return {
    id,
    image_path: f.path,
    thumb: f.path,
    date_taken: f.date_taken,
    indexed_at: f.indexed_at,
    width: f.width,
    height: f.height,
    kind: f.kind,
    pages: null,
    gps_lat: f.gps_lat,
    gps_lon: f.gps_lon,
    folder: f.folder,
    hash: f.hash,
    mtime: f.mtime,
    size_bytes: f.size_bytes,
    ocr_text: f.ocr,
  }
}

function json(route: Route, body: unknown, status = 200): void {
  void route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }).catch(() => {
    /* the page may have aborted the request or closed (e.g. a stale Load more) */
  })
}

const MIME: Record<string, string> = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.bmp': 'image/bmp', '.pdf': 'application/pdf' }

function serveMedia(route: Route, url: URL, corrupt = false): void {
  if (corrupt) {
    route.fulfill({ status: 200, contentType: 'image/jpeg', body: Buffer.from('not-really-a-jpeg') })
    return
  }
  const p = url.searchParams.get('path') || ''
  const entry = loadManifest().find((f) => f.path === p)
  const file = entry ? path.join(FIXTURES_DIR, entry.file) : path.join(FIXTURES_DIR, 'placeholder.jpg')
  if (!fs.existsSync(file)) {
    route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ detail: 'not found' }) })
    return
  }
  const ext = path.extname(file).toLowerCase()
  route.fulfill({ status: 200, contentType: MIME[ext] || 'application/octet-stream', body: fs.readFileSync(file) })
}

export async function installMock(page: Page, opts: MockOptions = {}): Promise<MockBackend> {
  const files = loadManifest()
  const rows: Row[] = files.map((f, i) => toRow(f, i + 1))
  if (opts.weirdName && rows.length) {
    const w = '/fixtures/photos/' + '😀'.repeat(60) + 'photo.jpg'
    rows[0] = { ...rows[0], image_path: w, thumb: null }
  }
  if (opts.huge) {
    for (let i = 0; i < opts.huge; i++) {
      const p = `/fixtures/huge/h${String(i).padStart(5, '0')}.jpg`
      rows.push({
        id: rows.length + 1, image_path: p, thumb: p,
        date_taken: `2026-0${(i % 9) + 1}-15T10:00:00`, indexed_at: '2026-12-01T10:00:00',
        width: 96, height: 72, kind: 'image', pages: null, gps_lat: null, gps_lon: null,
        folder: '/fixtures/huge', hash: `synth${i}`, mtime: 1760000000, size_bytes: 2000, ocr_text: null,
      })
    }
  }

  if (opts.docs) {
    for (let i = 0; i < opts.docs; i++) {
      const isPdf = i % 2 === 0
      rows.push({
        id: rows.length + 1,
        image_path: `/fixtures/docs/doc${i}.${isPdf ? 'pdf' : 'txt'}`,
        thumb: isPdf ? null : '/fixtures/placeholder.jpg',
        date_taken: `2026-03-${String((i % 27) + 1).padStart(2, '0')}T09:00:00`,
        indexed_at: '2026-12-01T10:00:00',
        width: 800, height: 600, kind: isPdf ? 'pdf' : 'doc', pages: isPdf ? 3 : null,
        gps_lat: null, gps_lon: null, folder: '/fixtures/docs',
        hash: `doc${i}`, mtime: 1760000000, size_bytes: 5000,
        ocr_text: i === opts.docs - 1 ? '' : 'Quarterly report draft with revenue figures',
      })
    }
  }

  const folders = [...new Set(rows.map((r) => r.folder).filter(Boolean))] as string[]
  // outside the handler: "first N PUTs fail" must count across requests
  let settingsPutFailsLeft = opts.settingsPutFail ?? 0
  const settings: Record<string, unknown> = {
    ocr_default: true,
    auto_watch: true,
    search_hybrid_default: true,
    search_top_k: 300,
    near_dup_threshold: 0.98,
    batch_size: 200,
    model: opts.noModel ? '' : 'clip-ViT-L-14',
    device: 'auto',
    onboarded: opts.onboarded ?? true,
    model_options: MODEL_OPTIONS,
    device_options: ['auto', 'directml', 'cpu'],
  }
  const status: Record<string, unknown> = {
    model_loaded: !opts.noModel,
    indexed: !opts.empty,
    num_images: opts.empty ? 0 : rows.length,
    model_name: opts.noModel ? null : settings.model,
    device: 'directml',
    device_label: 'GPU',
    gpu: { name: 'Fixture GPU 9070', vram_gb: 16 },
    cpu_cores: 20,
    ram_gb: 32,
    indexed_folders: opts.empty ? (opts.registeredFolders ?? []) : folders,
    dev_mode: true,
    boot_id: 'ui-test-boot',
    python_version: '3.12.10',
  }
  const jobs: Record<string, unknown>[] = opts.jobs ? (opts.jobs as Record<string, unknown>[]) : []
  if (opts.indexing) {
    jobs.push({
      id: 1, type: 'index_folder', payload: { folder_path: folders[0] ?? '/fixtures/photos' },
      status: 'running', phase: opts.indexing.phase ?? 'Indexing', phase_args: null, total: opts.indexing.total ?? 23,
      processed: opts.indexing.processed ?? 5, error: null, created_at: '2026-12-21T10:00:00', updated_at: '2026-12-21T10:01:00',
    })
  }
  if (opts.modelJob) {
    jobs.push({
      id: 2, type: 'switch_model', payload: { model: 'clip-ViT-L-14', device: 'auto' },
      status: opts.modelJob.status ?? 'running', phase: opts.modelJob.phase ?? 'downloading',
      phase_args: JSON.stringify({ label: opts.modelJob.label ?? 'Highest quality' }),
      total: opts.modelJob.total ?? 1_700_000_000, processed: opts.modelJob.processed ?? 120_000_000,
      error: null, created_at: '2026-12-21T10:00:00', updated_at: '2026-12-21T10:01:00',
    })
  }
  const models = {
    active: settings.model,
    models_dir: 'C:/fixture-data/models',
    models: (opts.models as Record<string, unknown>[]) ?? MODEL_OPTIONS.map((o) => ({
      id: o.id, repo: o.repo, label: o.label, size_hint: o.size, hint: o.hint,
      installed: o.id === settings.model || o.id === 'clip-ViT-B-16',
      bytes: o.id === settings.model ? 1_700_000_000 : o.id === 'clip-ViT-B-16' ? 630_000_000 : 0,
      active: o.id === settings.model,
      job: null,
    })),
  }

  const state = { settings, status, jobs, models, files, rows, down: false, fails: {} as Record<string, number>, tokenFetches: 0, burstPaths: new Set<string>(), thumbHits: 0, imageHits: 0, requests: [] as string[] }

  const backend: MockBackend = {
    state,
    setJobs: (j) => { state.jobs = j },
    setStatus: (p) => { Object.assign(state.status, p) },
    setSettings: (p) => { Object.assign(state.settings, p) },
    setModels: (m) => { state.models = m as Record<string, unknown> },
    setIndexing: (processed, total, phase = 'Indexing') => {
      const j = state.jobs.find((x) => x.status === 'running' || x.status === 'pending')
      if (j) { j.processed = processed; j.total = total; j.phase = phase; j.status = 'running' }
      else state.jobs.push({ id: 1, type: 'index_folder', payload: { folder_path: folders[0] }, status: 'running', phase, total, processed, error: null, created_at: '', updated_at: '' })
    },
    stopIndexing: () => { for (const j of state.jobs) if (j.status === 'running' || j.status === 'pending') j.status = 'cancelled' },
    setDown: (d) => { state.down = d },
    tokenFetches: () => state.tokenFetches,
  }

  const progress = () => {
    const running = state.jobs.find((j) => j.status === 'running')
    return {
      is_running: Boolean(running),
      paused: state.jobs.some((j) => j.status === 'paused'),
      status: running ? running.phase : null,
      phase: running?.phase ?? '',
      total: running?.total ?? 0,
      processed: running?.processed ?? 0,
      queued: state.jobs.filter((j) => j.status === 'pending').length,
      job_id: running?.id ?? null,
      num_images: state.status.num_images,
    }
  }

  const searchRows = (query: string, folderPaths: string[] | null): Row[] => {
    let out = state.rows
    if (folderPaths && folderPaths.length) out = out.filter((r) => folderPaths.includes(r.folder ?? ''))
    if (query) {
      const tokens = query.toLowerCase().split(/\s+/).filter(Boolean)
      out = out.filter((r) => {
        const hay = `${r.image_path} ${r.ocr_text ?? ''}`.toLowerCase()
        return tokens.every((t) => hay.includes(t))
      })
    }
    return out
      .map((r) => ({ ...r, score: 0.5 + (hashStr(r.image_path + '|' + query) % 500) / 1000 }))
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
  }

  const handler = async (route: Route) => {
    const url = new URL(route.request().url())
    const p = url.pathname
    const method = route.request().method()
    let body: Record<string, unknown> = {}
    if (method === 'POST' || method === 'PUT') {
      try { body = JSON.parse(route.request().postData() || '{}') as Record<string, unknown> } catch { /* form data etc. */ }
    }
    state.requests.push(`${method} ${p}${Object.keys(body).length ? ` ${JSON.stringify(body)}` : ''}`)

    if (p === '/dev/token') {
      state.tokenFetches += 1
      if (opts.bootDelay) await new Promise((r) => setTimeout(r, opts.bootDelay))
      return json(route, { token: `ui-test-token-${state.tokenFetches}` })
    }
    if (state.down) return route.abort('connectionrefused')
    if (opts.failOnce401 && p.startsWith(opts.failOnce401)) {
      const n = state.fails[opts.failOnce401] ?? 0
      if (n < 1) {
        state.fails[opts.failOnce401] = n + 1
        return json(route, { detail: 'Unauthorized' }, 401)
      }
    }
    if (opts.burst401 && !state.burstPaths.has(p) && state.burstPaths.size < opts.burst401) {
      // 401 each distinct path once (a backend restart rejects everything in
      // flight once); retries with the refreshed token succeed
      state.burstPaths.add(p)
      return json(route, { detail: 'Unauthorized' }, 401)
    }
    if (p === '/status') return json(route, state.status)
    if (p === '/progress') return json(route, progress())
    if (p === '/api/jobs' && method === 'GET') return json(route, state.jobs)
    if (p === '/search' && method === 'POST') {
      if (!state.settings.model) return json(route, { detail: 'Choose a search model in Settings first.' }, 409)
      const folders = Array.isArray(body.folder_paths) ? (body.folder_paths as string[]) : null
      const topK = Number(body.top_k || 300)
      const rows = searchRows(String(body.query ?? ''), folders).slice(0, Math.max(1, topK))
      if (opts.searchDelay) {
        await new Promise((r) => setTimeout(r, opts.searchDelay))
        return json(route, rows)
      }
      return json(route, rows)
    }
    if (p === '/api/search-similar' && method === 'POST') return json(route, searchRows('', null))
    if (p === '/api/search-image' && method === 'POST') return json(route, searchRows('', null))
    if (p === '/api/files' && method === 'GET') {
      const folder = url.searchParams.get('folder')
      const month = url.searchParams.get('month')
      const kind = url.searchParams.get('kind')
      const limit = Number(url.searchParams.get('limit') || 200)
      const offset = Number(url.searchParams.get('offset') || 0)
      const before = url.searchParams.get('before')
      let out = state.rows
      if (folder) out = out.filter((r) => r.folder === folder)
      if (month) out = out.filter((r) => (r.date_taken || '').startsWith(month))
      if (kind === 'image') out = out.filter((r) => r.kind === 'image')
      if (kind === 'doc') out = out.filter((r) => r.kind !== 'image')
      // same ordering as the backend: sort_date DESC, id DESC
      out = [...out].sort((a, b) => {
        const d = (b.date_taken || '').localeCompare(a.date_taken || '')
        return d !== 0 ? d : b.id - a.id
      })
      const total = out.length // full filter match, before the cursor narrows it
      if ((before || offset > 0) && opts.loadMoreDelay) {
        await new Promise((r) => setTimeout(r, opts.loadMoreDelay))
      }
      if (before) {
        const [bd, bi] = before.split('|')
        const bid = Number(bi)
        out = out.filter((r) => {
          const d = r.date_taken || ''
          return d < bd || (d === bd && r.id < bid)
        })
        const slice = out.slice(0, limit).map((r) => { const { folder: _f, hash: _h, mtime: _m, size_bytes: _s, ocr_text: _o, ...rest } = r; return rest })
        const last = out[Math.min(limit, out.length) - 1]
        return json(route, { total, files: slice, next_cursor: last ? `${last.date_taken || ''}|${last.id}` : null })
      }
      const slice = out.slice(offset, offset + limit).map((r) => { const { folder: _f, hash: _h, mtime: _m, size_bytes: _s, ocr_text: _o, ...rest } = r; return rest })
      const last = out[offset + limit - 1]
      return json(route, { total, files: slice, next_cursor: last ? `${last.date_taken || ''}|${last.id}` : null })
    }
    if (p === '/api/file' && method === 'GET') {
      const row = state.rows.find((r) => r.image_path === url.searchParams.get('path'))
      if (!row) return json(route, { detail: 'not found' }, 404)
      return json(route, row)
    }
    if (p === '/api/timeline' && method === 'GET') {
      const byMonth = new Map<string, Row[]>()
      for (const r of state.rows) {
        const ym = (r.date_taken || '').slice(0, 7)
        if (!ym) continue
        if (!byMonth.has(ym)) byMonth.set(ym, [])
        byMonth.get(ym)!.push(r)
      }
      const buckets = [...byMonth.entries()]
        .sort((a, b) => b[0].localeCompare(a[0]))
        .map(([ym, rs]) => ({ ym, c: rs.length, sample_id: rs[0].id, sample_thumb: rs[0].thumb }))
      return json(route, buckets)
    }
    if (p === '/api/locations' && method === 'GET') {
      const byKey = new Map<string, Row[]>()
      for (const r of state.rows) {
        if (r.gps_lat == null || r.gps_lon == null) continue
        const key = `${r.gps_lat.toFixed(1)},${r.gps_lon.toFixed(1)}`
        if (!byKey.has(key)) byKey.set(key, [])
        byKey.get(key)!.push(r)
      }
      return json(route, [...byKey.entries()].map(([key, rs]) => ({
        key, lat: rs[0].gps_lat, lon: rs[0].gps_lon,
        mean_lat: rs[0].gps_lat, mean_lon: rs[0].gps_lon,
        c: rs.length, sample_id: rs[0].id, sample_thumb: rs[0].thumb, sample_path: rs[0].image_path,
      })))
    }
    if (p === '/api/duplicates' && method === 'GET') {
      const byHash = new Map<string, Row[]>()
      for (const r of state.rows) {
        if (!byHash.has(r.hash ?? '')) byHash.set(r.hash ?? '', [])
        byHash.get(r.hash ?? '')!.push(r)
      }
      // backend dup rows use `path` (FILE_COLUMNS_LITE); the frontend maps it to image_path
      const lite = (r: Row) => { const { image_path, folder, hash, mtime, size_bytes, ocr_text, ...rest } = r; return { ...rest, path: image_path } }
      const exact = [...byHash.values()].filter((g) => g.length > 1).map((g) => ({ kind: 'exact', hash: g[0].hash, count: g.length, files: g.map(lite) }))
      return json(route, { exact, near: [], scanned_files: state.rows.length, capped: false })
    }
    if (p === '/api/settings' && method === 'GET') {
      if (opts.settingsFail) return json(route, { detail: 'settings unavailable' }, 500)
      return json(route, state.settings)
    }
    if (p === '/api/settings' && method === 'PUT') {
      if (settingsPutFailsLeft > 0) {
        settingsPutFailsLeft--
        return json(route, { detail: 'disk full while saving settings' }, 500)
      }
      const patch = (body.settings ?? {}) as Record<string, unknown>
      Object.assign(state.settings, patch)
      return json(route, state.settings)
    }
    if (p === '/api/hardware' && method === 'GET') {
      if (opts.hardwareFail) return json(route, { detail: 'no hardware' }, 500)
      return json(route, {
        cpu_cores: 20, ram_gb: 32, gpu: { name: 'Fixture GPU 9070', vram_gb: 16 }, directml: true,
        recommended: { model: 'clip-ViT-L-14', device: 'directml', reason: 'Strong GPU detected (Fixture GPU 9070, 16 GB VRAM) with 32 GB RAM.' },
        model_options: MODEL_OPTIONS, device_options: ['auto', 'directml', 'cpu'],
        current: { model: state.settings.model, device: state.settings.device },
        resolved_device: 'directml',
      })
    }
    if (p === '/api/model' && method === 'POST') {
      const nextJobId = 90 + state.jobs.length
      if (body.model) state.settings.model = body.model
      if (body.device) state.settings.device = body.device
      state.jobs.push({ id: nextJobId, type: 'switch_model', payload: body, status: 'pending', phase: 'Queued', phase_args: null, total: 0, processed: 0, error: null, created_at: '', updated_at: '' })
      return json(route, { status: 'queued', job_id: nextJobId, settings: state.settings })
    }
    if (p === '/api/ocr-estimate' && method === 'POST') {
      if (opts.ocrEstimateFail) return json(route, { detail: 'measurement failed' }, 500)
      if (opts.ocrEstimateDelay) await new Promise((r) => setTimeout(r, opts.ocrEstimateDelay))
      return json(route, { ms_per_image: opts.ocrEstimateMs === null ? null : (opts.ocrEstimateMs ?? 120), provider: 'directml' })
    }
    if (p === '/api/models' && method === 'GET') return json(route, state.models)
    if (p === '/api/models/download' && method === 'POST') {
      const id = String(body.model)
      const nextJobId = 70 + state.jobs.length
      const label = MODEL_OPTIONS.find((m) => m.id === id)?.label ?? id
      state.jobs.push({ id: nextJobId, type: 'download_model', payload: { model: id }, status: 'running', phase: 'downloading', phase_args: JSON.stringify({ label }), total: 1_700_000_000, processed: 120_000_000, error: null, created_at: '', updated_at: '' })
      return json(route, { status: 'queued', job_id: nextJobId })
    }
    if (p === '/api/models/delete' && method === 'POST') {
      const id = String(body.model)
      for (const m of (state.models.models as Record<string, unknown>[])) if (m.id === id) { m.installed = false; m.bytes = 0 }
      return json(route, { status: 'ok', freed_bytes: 630_000_000 })
    }
    if (p === '/api/storage' && method === 'GET') {
      return json(route, {
        data_dir: 'C:/fixture-data', db_bytes: 1_000_000, vector_bytes: 5_000_000, thumbs_bytes: 800_000,
        models_bytes: 2_330_000_000, total_bytes: 9_130_000_000, num_files: state.rows.length,
        num_folders: (state.status.indexed_folders as string[]).length, num_tombstones: 0, vector_count: state.rows.length,
      })
    }
    if (p === '/index' && method === 'POST') {
      const folderPath = String(body.folder_path ?? '')
      if (!state.settings.model) {
        // setup skipped: no model installed, the folder is only registered
        const f0 = state.status.indexed_folders as string[]
        if (!f0.includes(folderPath)) f0.push(folderPath)
        return json(route, { status: 'registered', job_id: null })
      }
      const id = state.jobs.length + 1
      state.jobs.push({ id, type: 'index_folder', payload: body, status: 'running', phase: 'Scanning', phase_args: null, total: 23, processed: 0, error: null, created_at: '', updated_at: '' })
      const f = state.status.indexed_folders as string[]
      if (!f.includes(folderPath)) f.push(folderPath)
      state.status.indexed = true
      return json(route, { status: 'queued', job_id: id })
    }
    if (p === '/api/remove-folder' && method === 'POST') {
      const folderPath = String(body.folder_path ?? '')
      // like the real backend: enqueue a remove_folder job and let it run
      // asynchronously, so the UI must wait for completion before refreshing
      const id = state.jobs.reduce((m, j) => Math.max(m, Number(j.id) || 0), 0) + 1
      const job: Record<string, unknown> = {
        id, type: 'remove_folder', payload: { folder_path: folderPath },
        status: 'pending', phase: 'Queued', phase_args: null, total: 0, processed: 0,
        error: null, created_at: '', updated_at: '',
      }
      state.jobs.push(job)
      const complete = () => {
        if (job.status === 'cancelled') return
        if (opts.removeFolderFail) {
          job.status = 'failed'
          job.phase = 'failed'
          job.error = 'index files are locked by another process'
          return
        }
        const f = state.status.indexed_folders as string[]
        const i = f.indexOf(folderPath)
        if (i >= 0) f.splice(i, 1)
        const root = folderPath.replace(/[\\/]+$/, '')
        state.rows = state.rows.filter((r) => !(r.folder === root || r.folder === folderPath
          || (r.image_path.startsWith(root + '/') || r.image_path.startsWith(root + '\\'))))
        state.status.num_images = state.rows.length
        state.status.indexed = state.rows.length > 0
        job.status = 'done'
        job.phase = 'done'
      }
      const delay = opts.removeFolderDelay ?? 120
      if (delay <= 0) complete()
      else setTimeout(complete, delay)
      return json(route, { status: 'accepted', job_id: id })
    }
    if (p === '/api/stop-indexing' && method === 'POST') {
      backend.stopIndexing()
      return json(route, { status: 'ok', message: 'cancellation requested' })
    }
    const jobMatch = p.match(/^\/api\/jobs\/(\d+)\/(pause|resume|cancel|retry)$/)
    if (jobMatch && method === 'POST') {
      const id = Number(jobMatch[1])
      const action = jobMatch[2]
      const job = state.jobs.find((j) => j.id === id)
      if (action === 'pause' && job) { job.status = 'running'; job.phase = 'paused' } // matches backend: running + phase 'paused'
      if (action === 'resume' && job) { job.status = 'running'; job.phase = 'Indexing' }
      if (action === 'cancel' && job) job.status = 'cancelled'
      if (action === 'retry') {
        const nid = 100 + state.jobs.length
        state.jobs.push({ id: nid, type: job?.type ?? 'index_folder', payload: job?.payload ?? {}, status: 'pending', phase: 'Queued', phase_args: null, total: 0, processed: 0, error: null, created_at: '', updated_at: '' })
        return json(route, { status: 'queued', job_id: nid })
      }
      return json(route, { status: 'ok', job_id: id })
    }
    if (p === '/api/remove-file' && method === 'POST') {
      const pth = String(body.path ?? '')
      const i = state.rows.findIndex((r) => r.image_path === pth)
      if (i < 0) return json(route, { detail: 'File is not in the index' }, 404)
      state.rows.splice(i, 1)
      state.status.num_images = state.rows.length
      return json(route, { status: 'ok', removed: 1 })
    }
    if (p === '/api/trash' && method === 'POST') {
      const paths = Array.isArray(body.paths) ? (body.paths as string[]) : []
      const nFail = opts.trashFail ?? 0
      const failed = paths.slice(0, nFail).map((fp) => ({ path: fp, error: "Couldn't move this file to the recycle bin" }))
      const ok = paths.slice(nFail)
      for (const pth of ok) {
        const i = state.rows.findIndex((r) => r.image_path === pth)
        if (i >= 0) state.rows.splice(i, 1)
      }
      return json(route, { trashed: ok, deleted: [], failed })
    }
    if (p === '/api/show-in-folder' || p === '/api/reveal-data-dir') return json(route, { status: 'ok' })
    if (p === '/api/reset' || p === '/api/compact') return json(route, { status: 'queued' })
    if (p === '/api/factory-reset' && method === 'POST') {
      state.settings.onboarded = false
      state.status.num_images = 0
      state.status.indexed = false
      state.status.indexed_folders = []
      state.jobs = []
      return json(route, { status: 'ok' })
    }
    if (p === '/api/thumb' || p === '/image') {
      const corrupt = (p === '/api/thumb' && opts.thumbCorruptOnce === true && state.thumbHits++ === 0)
        || (p === '/image' && opts.imageCorruptOnce === true && state.imageHits++ === 0)
      if (p === '/image' && opts.imageDelay) await new Promise((r) => setTimeout(r, opts.imageDelay))
      return serveMedia(route, url, corrupt)
    }
    if (p === '/api/render') return serveMedia(route, url)
    return json(route, { status: 'ok' })
  }

  await page.route(`${API}/**`, handler)
  await page.route(API, handler)

  // Tauri-shell emulation: the app takes the invoke() path and learns the
  // backend base URL from the shell. The base URL stays empty for
  // tauriBaseDelay ms (as on a cold boot) and then points at a SEPARATE mock
  // origin, so tests can prove no request ever hits the default port.
  const tauriBase = opts.tauri ? 'http://127.0.0.1:8899' : null
  if (tauriBase) {
    await page.route(`${tauriBase}/**`, handler)
    await page.addInitScript(
      (cfg: { base: string; baseDelay: number; tokenDelay: number; pickFolderResult: string | null; pickFoldersResult?: string[] | null }) => {
        const started = Date.now()
        interface TauriInternals { invoke: (cmd: string, args?: unknown) => Promise<unknown> }
        const w = window as unknown as { __TAURI_INTERNALS__?: TauriInternals }
        ;(w as unknown as { __sightlineInvokes?: string[] }).__sightlineInvokes = []
        w.__TAURI_INTERNALS__ = {
          invoke: (cmd: string): Promise<unknown> => {
            ;(w as unknown as { __sightlineInvokes: string[] }).__sightlineInvokes.push(cmd)
            switch (cmd) {
              case 'backend_base_url':
                return Promise.resolve(Date.now() - started < cfg.baseDelay ? '' : cfg.base)
              case 'backend_token':
                // the shell releases the token only once the backend answers
                if (Date.now() - started < cfg.tokenDelay) return Promise.reject(new Error('backend not ready'))
                return Promise.resolve('ui-test-token')
              case 'backend_error':
                return Promise.resolve(null)
              case 'boot_progress':
                return Promise.resolve(null)
              case 'backend_log_tail':
                return Promise.resolve('')
              case 'copy_image_to_clipboard':
                return Promise.resolve(null)
              case 'plugin:opener|open_url':
              case 'plugin:opener|reveal_item_in_dir':
                return Promise.resolve(null)
              case 'plugin:dialog|open':
                if (cfg.pickFoldersResult !== undefined) return Promise.resolve(cfg.pickFoldersResult)
                return Promise.resolve(cfg.pickFolderResult ?? null)
              default:
                return Promise.reject(new Error('unexpected invoke: ' + cmd))
            }
          },
        }
      },
      { base: tauriBase, baseDelay: opts.tauriBaseDelay ?? 1500, tokenDelay: opts.bootDelay ?? 0, pickFolderResult: opts.pickFolderResult ?? null, pickFoldersResult: opts.pickFoldersResult },
    )
  }
  return backend
}
