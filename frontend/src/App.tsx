import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { ChangeEvent, DragEvent as ReactDragEvent, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'

import { AlertTriangle, ImagePlus, Loader2 } from 'lucide-react'

import { Toaster, toast } from 'sonner'

import Titlebar from './components/Titlebar'

import SearchBar from './components/SearchBar'

import PhotoGrid from './components/PhotoGrid'

import Lightbox from './components/Lightbox'

import Duplicates from './components/Duplicates'

import DocumentView from './components/DocumentView'

import SearchFilters from './components/SearchFilters'

import Settings from './components/Settings'

import ContextMenu from './components/ContextMenu'

import Select from './components/Select'

import { jobStatusText, monthLabel } from './format'

import { OnboardingEmpty, OnboardingFlow, NoResults, NoSimilarResults, SearchIdle, BackendDown, BootScreen, ErrorBanner, EmptyState } from './components/States'

import * as api from './api'

import type {
  ApiError, FileRow, Hardware, Job, ModelsResponse, SearchResult, Settings as SettingsData,
  SettingsPatch, Status, Storage, TrashResult, DeviceId,
} from './api'

import type { SearchFilterValues } from './components/SearchFilters'

import type { LightboxItem } from './components/Lightbox'

import type { DocumentItem } from './components/DocumentView'

import type { OnboardingChoice, OnboardingHardware } from './components/States'

import type { ThemePref } from './theme'

import { getThemePref, setThemePref, resolveTheme } from './theme'

import { useModal } from './useModal'

import ErrorBoundary from './ErrorBoundary'

// The app is one window: a titlebar, a search row, and one grid. Settings and
// the duplicates review open as overlays on top of the grid; there is no
// page navigation (VISION.md).

export type ViewMode = 'relevance' | 'date'

const VIEW_KEY = 'sightline.view'
const FILTERS_KEY = 'sightline.filters'

type Filters = Pick<SearchFilterValues, 'folder' | 'month' | 'kind'>

const DEFAULT_FILTERS: Filters = { folder: '', month: '', kind: '' }

function loadPersistedFilters(): Filters {
  try {
    const raw = localStorage.getItem(FILTERS_KEY)
    if (!raw) return DEFAULT_FILTERS
    const p = JSON.parse(raw) as Partial<Filters>
    return {
      folder: typeof p.folder === 'string' ? p.folder : '',
      month: typeof p.month === 'string' && /^\d{4}-\d{2}$/.test(p.month) ? p.month : '',
      kind: p.kind === 'image' || p.kind === 'doc' ? p.kind : '',
    }
  } catch {
    return DEFAULT_FILTERS
  }
}

interface HashState { q: string; filters: Filters; view: ViewMode | null }

function parseHash(): HashState {
  const h = window.location.hash.replace(/^#\/?/, '')
  const qi = h.indexOf('?')
  const p = new URLSearchParams(qi === -1 ? '' : h.slice(qi + 1))
  const month = p.get('month')
  const kind = p.get('kind')
  const view = p.get('view')
  return {
    q: p.get('q') || '',
    filters: {
      folder: p.get('folder') || '',
      month: month && /^\d{4}-\d{2}$/.test(month) ? month : '',
      kind: kind === 'image' || kind === 'doc' ? kind : '',
    },
    view: view === 'date' || view === 'relevance' ? view : null,
  }
}

function filtersToParams(q: string, filters: Filters, view: ViewMode | null): URLSearchParams {
  const p = new URLSearchParams()
  if (q) p.set('q', q)
  if (filters.folder) p.set('folder', filters.folder)
  if (filters.month) p.set('month', filters.month)
  if (filters.kind) p.set('kind', filters.kind)
  if (view) p.set('view', view)
  return p
}

function Chip({ label, onClear }: { label: string; onClear: () => void }) {
  return (
    <span className="filter-chip">
      <span className="filter-chip-label">{label}</span>
      <button type="button" className="icon-btn" aria-label={`Remove filter ${label}`} onClick={onClear}>&times;</button>
    </span>
  )
}

function applyFilters(results: SearchResult[], f: Filters): SearchResult[] {
  let out = results
  if (f.month) out = out.filter((r) => (r.date_taken || r.indexed_at || '').slice(0, 7) === f.month)
  if (f.kind === 'image') out = out.filter((r) => (r.kind || 'image') === 'image')
  if (f.kind === 'doc') out = out.filter((r) => (r.kind || 'image') !== 'image')
  return out
}

/** True when filePath lives inside folder (path-boundary aware, so /photos2 is not under /photos). */
function isPathInFolder(filePath: string, folder: string): boolean {
  const root = folder.replace(/[\\/]+$/, '')
  if (!root) return false
  if (filePath === root) return true
  return filePath.length > root.length && filePath.startsWith(root)
    && (filePath[root.length] === '/' || filePath[root.length] === '\\')
}

function isInRemovedFolder(filePath: string, folders: Set<string>): boolean {
  for (const f of folders) if (isPathInFolder(filePath, f)) return true
  return false
}

/** Fullscreen overlay (Settings, Duplicates): truly modal — focus moves in, Tab is trapped, Esc closes, focus returns to the trigger. */
function Overlay({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useModal(ref, true, onClose)
  return (
    <div className="overlay-full" role="dialog" aria-modal="true" aria-label={label} ref={ref} tabIndex={-1}>
      {children}
    </div>
  )
}

const msgsTitle = (coarse: string): string =>
  ({ running: 'Indexing', paused: 'Paused', queued: 'Indexing queued', failed: 'Indexing failed' } as Record<string, string>)[coarse] ?? coarse

export default function App() {
  const [ready, setReady] = useState(false)
  const [fatal, setFatal] = useState<Error | null>(null)
  const [status, setStatus] = useState<Status | null>(null)
  const statusRef = useRef<Status | null>(null)
  useEffect(() => { statusRef.current = status }, [status])
  const [jobs, setJobs] = useState<Job[] | null>(null)
  const jobsRef = useRef<Job[] | null>(null)
  useEffect(() => { jobsRef.current = jobs }, [jobs])
  const [months, setMonths] = useState<string[]>([])
  const [docViewer, setDocViewer] = useState<DocumentItem | null>(null)
  const [folderInput, setFolderInput] = useState('')
  const [ocrOnIndex, setOcrOnIndex] = useState(true)
  const [settings, setSettings] = useState<SettingsData | null>(null)
  const [storage, setStorage] = useState<Storage | null>(null)
  const [storageError, setStorageError] = useState<Error | null>(null)
  const [hardware, setHardware] = useState<Hardware | null>(null)
  const [hwTick, setHwTick] = useState(0)
  const onboardHw: OnboardingHardware | null = hardware ?? (settings?.model_options
    ? { model_options: settings.model_options, device_options: settings.device_options }
    : null)
  const hardwareRef = useRef<Hardware | null>(null)
  const [themePref, setThemePrefState] = useState<ThemePref>(getThemePref())
  const [useHybrid, setUseHybrid] = useState(true)
  const [search, setSearch] = useState<{ query: string; results: SearchResult[] | null; loading: boolean; error: Error | null }>({ query: '', results: null, loading: false, error: null })
  // remembers the last failure even after the banner is dismissed, so the grid can keep a retryable error state
  const [searchFailed, setSearchFailed] = useState<{ message: string } | null>(null)
  const [library, setLibrary] = useState<{ files: FileRow[]; total: number; loading: boolean; error: Error | null }>({ files: [], total: 0, loading: false, error: null })
  const libraryRef = useRef(library)
  useEffect(() => { libraryRef.current = library }, [library])
  const loadMoreUsedRef = useRef(false)
  const libSeqRef = useRef(0)
  const numImagesRef = useRef(0)
  const libraryLenRef = useRef(0)
  const libraryCursorRef = useRef<string | null>(null)
  useEffect(() => { libraryLenRef.current = library.files.length }, [library.files.length])
  const [libFailed, setLibFailed] = useState<{ message: string } | null>(null)
  const [libRefresh, setLibRefresh] = useState(0)
  const [loadingMore, setLoadingMore] = useState(false)
  const [backendDown, setBackendDown] = useState(false)
  const failCountRef = useRef(0)
  const noStatusSinceRef = useRef<number | null>(null)
  const loadMoreAbortRef = useRef<AbortController | null>(null)
  const visualAbortRef = useRef<AbortController | null>(null)
  const folderInputRef = useRef<HTMLInputElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)
  const dragDepthRef = useRef(0)
  const [settingsError, setSettingsError] = useState<Error | null>(null)
  const [settingsRetry, setSettingsRetry] = useState(0)
  const [lightbox, setLightbox] = useState<{ items: LightboxItem[]; index: number; src: 'results' | 'library' | 'other' } | null>(null)
  const [dupLive, setDupLive] = useState(0)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsSection, setSettingsSection] = useState<string | null>(null)
  // open Settings, optionally landing on a specific tab (e.g. 'model' when no
  // search model is installed yet and the empty state sends the user there)
  const openSettings = useCallback((section?: string) => {
    setSettingsSection(section ?? null)
    setSettingsOpen(true)
  }, [])
  const [dupsOpen, setDupsOpen] = useState(false)
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; item: FileRow } | null>(null)
  const [isDragging, setIsDragging] = useState(false)
  const [liveMsg, setLiveMsg] = useState('')
  const abortRef = useRef<AbortController | null>(null)
  // every search lane (text / visual / similar) bumps this; only the newest
  // request may write results, so a slow older response can't overwrite newer ones
  const searchSeqRef = useRef(0)
  const visualBusyRef = useRef(false) // one similar/visual search in flight at a time
  const removedPathsRef = useRef(new Set<string>()) // remove-from-index: in-flight or already done
  const removedFoldersRef = useRef(new Set<string>()) // folders removed this session: filter stale responses
  const settingsSeqRef = useRef(0) // only the newest settings PUT applies its response
  const modelBusyRef = useRef(new Set<string>()) // model download/delete in flight per model
  const tickInFlightRef = useRef(false) // never run two status polls at once
  const dataEpochRef = useRef(0) // bumped when a folder removal lands; discards in-flight stale polls
  const pollNowRef = useRef<(() => void) | null>(null)
  const lastCountRef = useRef(-1)
  const lastTimelineRef = useRef(0)
  const queryRef = useRef('')
  const hashReadyRef = useRef(false)
  const readyRef = useRef(false)
  const fatalRef = useRef(false)
  const rawResultsRef = useRef<SearchResult[] | null>(null)
  const lastVisualRef = useRef<{ kind: 'file'; file: File } | { kind: 'similar'; path: string } | null>(null)
  const runSearchRef = useRef<((query: string, opts?: RunSearchOpts) => Promise<void>) | null>(null)
  const settingsRef = useRef<SettingsData | null>(null)
  const filtersRef = useRef<Filters>(loadPersistedFilters())
  const [filters, setFilters] = useState<Filters>(filtersRef.current)
  const [userView, setUserView] = useState<ViewMode | null>(() => {
    try {
      const v = localStorage.getItem(VIEW_KEY)
      return v === 'date' || v === 'relevance' ? v : null
    } catch {
      return null // storage disabled (private mode): session-only view pref
    }
  })
  const viewRef = useRef<ViewMode | null>(userView)
  useEffect(() => { viewRef.current = userView }, [userView])

  useEffect(() => { filtersRef.current = filters }, [filters])
  useEffect(() => { readyRef.current = ready }, [ready])
  useEffect(() => { fatalRef.current = Boolean(fatal) }, [fatal])

  // hash holds the query + filters (shareable search); the view mode lives in
  // localStorage but is mirrored into the hash for reload-safety
  useEffect(() => {
    const applyHash = () => {
      hashReadyRef.current = true
      const { q, filters: f, view } = parseHash()
      if (view) { setUserView(view) }
      setFilters(f)
      if (q && q !== queryRef.current && readyRef.current) {
        runSearchRef.current?.(q, { folder: f.folder, filters: f, fromHash: true })
      } else if (!q && queryRef.current) {
        queryRef.current = ''
        abortRef.current?.abort()
        setSearch({ query: '', results: null, loading: false, error: null })
      }
    }
    const onHash = () => applyHash()
    window.addEventListener('hashchange', onHash)
    const iv = setInterval(() => {
      if (readyRef.current || fatalRef.current) {
        clearInterval(iv)
        if (readyRef.current) applyHash()
      }
    }, 500)
    return () => { window.removeEventListener('hashchange', onHash); clearInterval(iv) }
  }, [])

  // keep the URL + localStorage in sync with query/filters/view
  useEffect(() => {
    if (!hashReadyRef.current) return
    const params = filtersToParams(queryRef.current, filters, userView)
    window.history.replaceState(null, '', `#/${params.toString() ? `?${params}` : ''}`)
    try {
      localStorage.setItem(FILTERS_KEY, JSON.stringify(filters))
      if (userView) localStorage.setItem(VIEW_KEY, userView)
    } catch { /* storage disabled/quota: session-only prefs are fine */ }
  }, [filters, userView])

  const connect = useCallback(async () => {
    await api.initApi()
    setReady(true)
    setFatal(null)
  }, [])

  const [backendLogText, setBackendLogText] = useState<string | null>(null)
  useEffect(() => {
    if (!fatal) return
    let cancelled = false
    api.backendLog(120)
      .then((t) => { if (!cancelled && t) setBackendLogText(t) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [fatal])

  const [connectTick, setConnectTick] = useState(0)
  useEffect(() => {
    let cancelled = false
    const deadline = Date.now() + 620_000
    const attempt = async () => {
      for (;;) {
        try {
          await connect()
          return
        } catch (e) {
          if (cancelled) return
          if ((e as ApiError).fatalBackend || Date.now() > deadline) { setFatal(e as Error); return }
          await new Promise((r) => setTimeout(r, 2000))
        }
      }
    }
    attempt()
    return () => { cancelled = true }
  }, [connect, connectTick])

  const settingsLoadedRef = useRef(false)
  const [settingsLoaded, setSettingsLoaded] = useState(false)
  const storageLoadedRef = useRef(false)
  const storageSeqRef = useRef(0)
  useEffect(() => {
    if (!ready || !status) return
    let cancelled = false
    const wantSettings = !settingsLoadedRef.current || (settingsOpen && !settingsRef.current)
    if (wantSettings) {
      api.getSettings()
        .then((s) => {
          if (cancelled) return
          settingsLoadedRef.current = true
          setSettingsLoaded(true)
          setSettingsError(null)
          setSettings(s)
          setOcrOnIndex(s.ocr_default)
          setUseHybrid(s.search_hybrid_default)
        })
        .catch((e) => {
          if (cancelled) return
          setSettingsError(e as Error)
          setSettingsRetry((t) => Math.min(t + 1, 5))
        })
    }
    if (settingsOpen && !storageLoadedRef.current) {
      const seq = ++storageSeqRef.current
      api.getStorage()
        .then((s) => {
          if (cancelled || seq !== storageSeqRef.current) return
          storageLoadedRef.current = true
          setStorage(s)
          setStorageError(null)
        })
        .catch((e) => { if (!cancelled && seq === storageSeqRef.current) setStorageError(e as Error) })
    }
    if (!hardwareRef.current && hwTick < 6) {
      api.getHardware()
        .then((h) => { if (!cancelled) { hardwareRef.current = h; setHardware(h) } })
        .catch(() => { if (!cancelled) setHwTick((t) => t + 1) })
    }
    return () => { cancelled = true }
  }, [ready, status, settingsOpen, settingsRetry, hwTick])

  // poll status + jobs; refresh the month list when the index size changes
  useEffect(() => {
    if (!ready) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const schedule = (ms: number) => {
      if (cancelled) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(tick, ms)
    }
    const tick = async () => {
      if (tickInFlightRef.current) return
      tickInFlightRef.current = true
      try {
        if (document.hidden && statusRef.current) { schedule(30000); return }
        try {
          const epoch = dataEpochRef.current
          const [s, j] = await Promise.all([api.getStatus(), api.getJobs()])
          if (cancelled) return
          if (epoch !== dataEpochRef.current) {
            // a folder removal completed while this poll was in flight: the
            // response still lists the removed folder/photos, so discard it
            // and re-poll right away instead of letting stale state win
            schedule(50)
            return
          }
          failCountRef.current = 0
          noStatusSinceRef.current = null
          setBackendDown(false)
          // skip no-change polls so a big mounted grid is not re-rendered every 2.5 s
          setStatus((prev) => (JSON.stringify(prev) === JSON.stringify(s) ? prev : s))
          setJobs((prev) => (JSON.stringify(prev) === JSON.stringify(j) ? prev : j))
          setFatal(null)
          if (s.num_images !== lastCountRef.current && Date.now() - lastTimelineRef.current > 10_000) {
            try {
              const tl = await api.getTimeline()
              if (cancelled) return
              if (epoch !== dataEpochRef.current) { schedule(50); return }
              setMonths(tl.map((b) => b.ym))
              lastCountRef.current = s.num_images
              lastTimelineRef.current = Date.now()
            } catch { /* next tick retries */ }
          }
          const active = (j || []).some((x) => x.status === 'pending' || x.status === 'running')
          schedule(active ? 2500 : 15000)
        } catch (e) {
          if (cancelled) return
          failCountRef.current += 1
          if (!statusRef.current) {
            noStatusSinceRef.current = noStatusSinceRef.current ?? Date.now()
            if (Date.now() - noStatusSinceRef.current > 90_000) setFatal(e as Error)
          } else if (failCountRef.current >= 2) setBackendDown(true)
          schedule(5000)
        }
      } finally {
        tickInFlightRef.current = false
      }
    }
    pollNowRef.current = () => {
      if (tickInFlightRef.current) return // the in-flight tick reschedules itself
      if (timer) { clearTimeout(timer); timer = null }
      void tick()
    }
    tick()
    const onVis = () => { if (!document.hidden) tick() }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      cancelled = true
      clearTimeout(timer ?? undefined)
      if (pollNowRef.current) pollNowRef.current = null
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [ready])

  // announce indexing status transitions (not every 2.5 s poll) to screen
  // readers, and reflect the state in the window title for Alt+Tab
  const prevCoarseRef = useRef('')
  useEffect(() => {
    const active = (jobs || []).filter((j) => j.status === 'pending' || j.status === 'running')
    const failed = (jobs || []).some((j) => j.status === 'failed')
    const running = active.find((j) => j.status === 'running')
    const coarse = running ? (running.phase === 'paused' ? 'paused' : 'running')
      : active.length > 0 ? 'queued' : failed ? 'failed' : 'idle'
    const prev = prevCoarseRef.current
    if (prev && prev !== coarse) {
      const msgs: Record<string, string> = {
        running: 'Indexing started', paused: 'Indexing paused', queued: 'Indexing queued',
        failed: 'Indexing failed', idle: 'Indexing finished',
      }
      setLiveMsg(msgs[coarse] ?? coarse)
    }
    prevCoarseRef.current = coarse
    document.title = coarse === 'idle' ? 'Sightline' : `Sightline - ${msgsTitle(coarse)}`
  }, [jobs])

  // ------------------------------------------------------------------ search

  interface RunSearchOpts { hybrid?: boolean; folder?: string; filters?: Filters; fromHash?: boolean }

  const runSearch = useCallback(async (query: string, opts: RunSearchOpts = {}) => {
    abortRef.current?.abort()
    visualAbortRef.current?.abort()
    const ac = new AbortController()
    abortRef.current = ac
    const seq = ++searchSeqRef.current
    rawResultsRef.current = null
    const prevQuery = queryRef.current
    queryRef.current = query
    const hybrid = opts.hybrid ?? useHybrid
    const folder = opts.folder !== undefined ? opts.folder : filtersRef.current.folder
    const f = opts.filters || filtersRef.current
    const params = filtersToParams(query, f, viewRef.current)
    const url = `#/${params.toString() ? `?${params}` : ''}`
    if (query === prevQuery || opts.fromHash) window.history.replaceState(null, '', url)
    else window.history.pushState(null, '', url)
    setSearch((s) => ({ ...s, query, loading: true, error: null }))
    setSearchFailed(null)
    try {
      let results = await api.search(query, {
        topK: settingsRef.current?.search_top_k ?? 300,
        useHybrid: hybrid,
        folderPaths: folder ? [folder] : null,
        signal: ac.signal,
      })
      if (seq !== searchSeqRef.current) return // a newer search already started
      // a file or folder removed from the index mid-flight must not come back
      // when this in-flight response lands
      results = results.filter((r) =>
        !removedPathsRef.current.has(r.image_path)
        && !isInRemovedFolder(r.image_path, removedFoldersRef.current))
      rawResultsRef.current = results
      results = applyFilters(results, f)
      setSearch({ query, results, loading: false, error: null })
      setLiveMsg(`${results.length} match${results.length === 1 ? '' : 'es'} for \u201C${query}\u201D`)
    } catch (e) {
      if ((e as Error).name === 'AbortError') return
      setSearch((s) => ({ ...s, loading: false, error: e as Error }))
      setSearchFailed({ message: (e as Error).message })
    }
  }, [useHybrid])

  // re-run when folder/month/kind change and a query is active; browse mode
  // re-fetches in the library effect below
  const prevFiltersRef = useRef<Filters>(filters)
  useEffect(() => {
    const prev = prevFiltersRef.current
    prevFiltersRef.current = filters
    if (!ready) return
    const folderChanged = prev.folder !== filters.folder
    const monthKindChanged = prev.month !== filters.month || prev.kind !== filters.kind
    if (!folderChanged && !monthKindChanged) return
    if (queryRef.current) {
      const raw = rawResultsRef.current
      if (!folderChanged && raw) {
        // month/kind filter client-side; only a folder change needs the server
        setSearch((s) => ({ ...s, results: applyFilters(raw, filters) }))
      } else {
        runSearchRef.current?.(queryRef.current)
      }
    }
  }, [filters, ready])

  useEffect(() => { runSearchRef.current = runSearch }, [runSearch])

  // search is home: put focus in the search field once the shell is up and
  // the user hasn't interacted yet
  const autofocusedRef = useRef(false)
  useEffect(() => {
    if (ready && settingsLoaded && settings?.onboarded && !autofocusedRef.current) {
      autofocusedRef.current = true
      searchInputRef.current?.focus()
    }
  }, [ready, settingsLoaded, settings?.onboarded])
  useEffect(() => { settingsRef.current = settings }, [settings])

  const handleVisualSearch = useCallback(async (file: File) => {
    // one visual search at a time: rapid clicks would each embed the image server-side
    if (visualBusyRef.current) return
    visualBusyRef.current = true
    try {
      visualAbortRef.current?.abort()
      abortRef.current?.abort()
      const ac = new AbortController()
      visualAbortRef.current = ac
      const seq = ++searchSeqRef.current
      queryRef.current = ''
      window.history.replaceState(null, '', '#/')
      rawResultsRef.current = null
      lastVisualRef.current = { kind: 'file', file }
      setSearch({ query: '', results: null, loading: true, error: null })
      try {
        let results = await api.searchImageFile(file, { topK: 100, signal: ac.signal })
        if (seq !== searchSeqRef.current) return
        results = results.filter((r) =>
          !removedPathsRef.current.has(r.image_path)
          && !isInRemovedFolder(r.image_path, removedFoldersRef.current))
        rawResultsRef.current = results
        setSearch({ query: '', results, loading: false, error: null })
        setLiveMsg(`${results.length} similar photos`)
      } catch (e) {
        if ((e as Error).name === 'AbortError') return
        setSearch({ query: '', results: null, loading: false, error: e as Error })
        setSearchFailed({ message: (e as Error).message })
      }
    } finally {
      visualBusyRef.current = false
    }
  }, [])

  const handleSimilar = useCallback(async (item: Pick<FileRow, 'image_path'>) => {
    if (visualBusyRef.current) return
    visualBusyRef.current = true
    try {
      abortRef.current?.abort()
      visualAbortRef.current?.abort()
      const ac = new AbortController()
      visualAbortRef.current = ac
      const seq = ++searchSeqRef.current
      queryRef.current = ''
      window.history.replaceState(null, '', '#/')
      rawResultsRef.current = null
      lastVisualRef.current = { kind: 'similar', path: item.image_path }
      setSearch((s) => ({ ...s, query: '', loading: true, error: null }))
      try {
        let results = await api.searchSimilar(item.image_path, { topK: 100, signal: ac.signal })
        if (seq !== searchSeqRef.current) return
        results = results.filter((r) =>
          !removedPathsRef.current.has(r.image_path)
          && !isInRemovedFolder(r.image_path, removedFoldersRef.current))
        rawResultsRef.current = results
        setSearch({ query: '', results, loading: false, error: null })
        setLiveMsg(`${results.length} similar photos`)
      } catch (e) {
        if ((e as Error).name === 'AbortError') return
        setSearch((s) => ({ ...s, loading: false, error: e as Error }))
        setSearchFailed({ message: (e as Error).message })
      }
    } finally {
      visualBusyRef.current = false
    }
  }, [])

  // ------------------------------------------------------------------ browse (empty query = library by time)

  const libFolder = filters.folder || null
  const libMonth = filters.month || null
  const libKind = filters.kind || null

  useEffect(() => {
    if (!ready) return
    const ac = new AbortController()
    const seq = ++libSeqRef.current
    // a new first page invalidates any in-flight Load more from the previous
    // filter/list so stale rows can never be appended or overwrite total
    loadMoreAbortRef.current?.abort()
    loadMoreAbortRef.current = null
    setLoadingMore(false)
    loadMoreUsedRef.current = false
    libraryCursorRef.current = null
    setLibrary((l) => ({ ...l, loading: true, error: null }))
    setLibFailed(null)
    api.listFiles({ folder: libFolder, month: libMonth, kind: libKind, limit: 200, offset: 0, signal: ac.signal })
      .then((r) => {
        if (seq !== libSeqRef.current) return
        libraryCursorRef.current = r.next_cursor ?? null
        setLibrary({ files: r.files, total: r.total, loading: false, error: null })
      })
      .catch((e) => {
        if ((e as Error).name === 'AbortError' || seq !== libSeqRef.current) return
        setLibrary((l) => ({ ...l, loading: false, error: e as Error }))
        setLibFailed({ message: (e as Error).message })
      })
    return () => ac.abort()
  }, [ready, libFolder, libMonth, libKind, libRefresh])

  // the index growing (a new folder's first batch landing, indexing finishing)
  // must refresh the first page — but never collapse a list the user has
  // already scrolled past page 1 (folder removal forces its own refresh)
  useEffect(() => {
    if (!ready) return
    const n = status?.num_images ?? 0
    if (n > 0 && n !== numImagesRef.current && (libraryRef.current.files.length === 0 || !loadMoreUsedRef.current)) {
      setLibRefresh((x) => x + 1)
    }
    numImagesRef.current = n
  }, [ready, status?.num_images, status?.indexed])

  const loadMore = useCallback(async () => {
    if (loadingMore) return
    setLoadingMore(true)
    loadMoreUsedRef.current = true
    loadMoreAbortRef.current?.abort()
    const ac = new AbortController()
    loadMoreAbortRef.current = ac
    const seq = libSeqRef.current
    try {
      // keyset cursor when available: deep OFFSET pages are O(offset) on the
      // backend, the cursor is O(limit)
      const before = libraryCursorRef.current
      const r = await api.listFiles({ folder: libFolder, month: libMonth, kind: libKind, limit: 200, offset: before ? 0 : libraryLenRef.current, before, signal: ac.signal })
      if (seq !== libSeqRef.current || ac.signal.aborted) return // filter/list changed mid-flight
      libraryCursorRef.current = r.next_cursor ?? null
      setLibrary((l) => {
        const seen = new Set(l.files.map((f) => f.id))
        const fresh = r.files.filter((f) =>
          !seen.has(f.id) && !isInRemovedFolder(f.image_path, removedFoldersRef.current))
        return { ...l, files: [...l.files, ...fresh], total: r.total }
      })
    } catch (e) {
      if ((e as Error).name !== 'AbortError' && seq === libSeqRef.current) {
        toast.error(`Could not load more: ${(e as Error).message}`)
      }
    } finally {
      if (loadMoreAbortRef.current === ac) {
        loadMoreAbortRef.current = null
        setLoadingMore(false)
      }
    }
  }, [libFolder, libMonth, libKind, loadingMore])

  // ------------------------------------------------------------------ actions

  const folderBusyRef = useRef<Set<string>>(new Set())

  const refreshJobs = useCallback(async () => {
    try {
      setJobs(await api.getJobs())
    } catch { /* next poll retries */ }
  }, [])

  const refreshStatus = useCallback(async () => {
    try {
      const s = await api.getStatus()
      setStatus((prev) => (JSON.stringify(prev) === JSON.stringify(s) ? prev : s))
    } catch { /* next poll retries */ }
  }, [])

  const refreshStorage = useCallback(async () => {
    const seq = ++storageSeqRef.current
    try {
      const s = await api.getStorage()
      if (seq !== storageSeqRef.current) return
      storageLoadedRef.current = true
      setStorage(s)
      setStorageError(null)
    } catch (e) {
      if (seq === storageSeqRef.current) setStorageError(e as Error)
    }
  }, [])

  // The queue runs folder removal in the background; wait for that job to
  // reach a terminal state instead of treating the enqueue response as done.
  const waitForJob = useCallback(async (jobId: number): Promise<Job | null> => {
    for (;;) {
      const list = await api.getJobs()
      const job = list.find((j) => j.id === jobId)
      if (!job) return null // dropped out of the recent-jobs window: it finished
      if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') return job
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  }, [])

  const forgetRemovedFolder = useCallback((folder: string) => {
    const norm = (s: string) => s.replace(/[\\/]+$/, '')
    const target = norm(folder)
    for (const f of Array.from(removedFoldersRef.current)) {
      if (norm(f) === target) removedFoldersRef.current.delete(f)
    }
  }, [])

  const handleAddFolder = useCallback(async (path: string, ocr = true) => {
    if (folderBusyRef.current.has(path)) return
    folderBusyRef.current.add(path)
    try {
      const r = await api.indexFolder(path, ocr)
      forgetRemovedFolder(path)
      setFolderInput('')
      if (r.status === 'registered') {
        // no model installed yet: the folder is registered but nothing can index it
        toast.info('Folder added. Choose a search model in Settings to start indexing it.')
      } else {
        toast.success('Indexing started in the background.')
      }
      api.updateSettings({ onboarded: true }).then(setSettings).catch(() => {})
      void refreshJobs() // status pill must not sit on "Idle" until the next poll
    } catch (e) {
      // the backend says why (e.g. can't index its own data folder) — show it
      const msg = (e as Error)?.message
      toast.error(msg && msg !== 'Something went wrong. Try again.'
        ? `Couldn't index that folder. ${msg}`
        : `Couldn't index that folder. Check the path exists and try again.`)
    } finally {
      folderBusyRef.current.delete(path)
    }
  }, [refreshJobs, forgetRemovedFolder])

  const handleRemoveFolder = useCallback(async (folder: string) => {
    if (folderBusyRef.current.has(folder)) return
    folderBusyRef.current.add(folder)
    try {
      const res = await api.removeFolder(folder)
      if (typeof res.job_id === 'number') {
        const job = await waitForJob(res.job_id)
        if (job && job.status === 'failed') {
          toast.error(`Couldn't remove that folder from the index. Try again.`)
          void refreshJobs()
          void refreshStatus()
          return
        }
        if (job && job.status === 'cancelled') {
          toast.info('Folder removal was cancelled, so the folder stays in the index.')
          void refreshJobs()
          void refreshStatus()
          return
        }
      }
      // the removal job finished: drop the folder and its rows from every UI surface
      dataEpochRef.current += 1
      removedFoldersRef.current.add(folder)
      setStatus((prev) => prev ? {
        ...prev,
        indexed_folders: prev.indexed_folders.filter((f) => f !== folder),
      } : prev)
      setLibrary((l) => {
        const files = l.files.filter((f) => !isPathInFolder(f.image_path, folder))
        const dropped = l.files.length - files.length
        return { ...l, files, total: Math.max(files.length, l.total - dropped) }
      })
      setSearch((s) => {
        if (!s.results) return s
        return { ...s, results: s.results.filter((r) => !isPathInFolder(r.image_path, folder)) }
      })
      if (rawResultsRef.current) {
        rawResultsRef.current = rawResultsRef.current.filter((r) => !isPathInFolder(r.image_path, folder))
      }
      // old cursor belongs to the pre-removal list and any in-flight first
      // page or Load more response is stale now
      libSeqRef.current += 1
      loadMoreAbortRef.current?.abort()
      loadMoreAbortRef.current = null
      setLoadingMore(false)
      loadMoreUsedRef.current = false
      libraryCursorRef.current = null
      setLibRefresh((x) => x + 1)
      if (filtersRef.current.folder === folder) {
        setFilters((f) => ({ ...f, folder: '' }))
      } else if (queryRef.current) {
        runSearchRef.current?.(queryRef.current)
      }
      void refreshJobs()
      void refreshStatus()
      void refreshStorage()
      pollNowRef.current?.()
      toast.success('Folder removed from the index.')
    } catch {
      toast.error(`Couldn't remove that folder from the index. Try again.`)
      void refreshJobs()
      void refreshStatus()
    } finally {
      folderBusyRef.current.delete(folder)
    }
  }, [waitForJob, refreshJobs, refreshStatus, refreshStorage])

  const handleReindexFolder = useCallback(async (folder: string) => {
    if (folderBusyRef.current.has(folder)) return
    folderBusyRef.current.add(folder)
    try {
      const r = await api.indexFolder(folder, ocrOnIndex)
      forgetRemovedFolder(folder)
      if (r.status === 'registered') {
        toast.info('Choose a search model in Settings to start indexing this folder.')
      } else {
        toast.success('Re-indexing queued for this folder.')
      }
    } catch {
      toast.error(`Couldn't re-index that folder. Check it's still there and try again.`)
    } finally {
      folderBusyRef.current.delete(folder)
    }
  }, [ocrOnIndex, forgetRemovedFolder])

  const clearSearch = useCallback(() => {
    abortRef.current?.abort()
    queryRef.current = ''
    rawResultsRef.current = null
    lastVisualRef.current = null
    window.history.pushState(null, '', '#/')
    setSearch({ query: '', results: null, loading: false, error: null })
  }, [])

  const scoreBadge = useCallback((r: FileRow) => `${Math.round(((r as SearchResult).score ?? 0) * 100)}% match`, [])

  const handlePickFolder = useCallback(async () => {
    try {
      const picked = await api.pickFolder()
      if (picked) await handleAddFolder(picked)
    } catch (e) {
      toast.error(`Folder picker failed: ${(e as Error).message}`)
    }
  }, [handleAddFolder])

  const handleAddClick = useCallback(() => {
    if (api.isTauri()) void handlePickFolder()
    else {
      // no native picker in the browser: land on the Library section instead
      openSettings('library')
      setTimeout(() => folderInputRef.current?.focus(), 60)
    }
  }, [handlePickFolder, openSettings])

  // ------------------------------------------------------------------ model & onboarding

  const switchBusyRef = useRef(false)

  const handleSwitchModel = useCallback(async (patch: { model: string; device: DeviceId }) => {
    if (switchBusyRef.current) return
    switchBusyRef.current = true
    try {
      const r = await api.setModel(patch)
      setSettings(r.settings)
      setModels((m) => (m ? { ...m, active: r.settings.model, models: m.models.map((x) => ({ ...x, active: x.id === r.settings.model })) } : m))
      toast.success('Model switch queued. Your folders will be re-indexed with the new model.')
      void refreshJobs() // show the download/switch on the status pill right away
    } catch (e) {
      toast.error(`Couldn't switch the model. Try again in a moment.`)
      throw e
    } finally {
      switchBusyRef.current = false
    }
  }, [refreshJobs])

  const handlePickFolders = useCallback(async (): Promise<string[]> => {
    try {
      return await api.pickFolders()
    } catch (e) {
      toast.error(`Folder picker failed: ${(e as Error).message}`)
      return []
    }
  }, [])

  // choice=null means "Skip setup": no model is installed and nothing is
  // indexed; search stays disabled until a model is chosen in Settings
  const handleFinishOnboarding = useCallback(async (choice: OnboardingChoice | null, folders: string[]) => {
    try {
      if (choice) {
        if (choice.model !== settings?.model || choice.device !== settings?.device) {
          const r = await api.setModel({ model: choice.model, device: choice.device })
          setSettings(r.settings)
        }
        setSettings(await api.updateSettings({ onboarded: true, ocr_default: choice.ocr }))
        for (const folder of folders) {
          try {
            await api.indexFolder(folder, choice.ocr)
          } catch (e) {
            toast.error(`Couldn't index that folder. ${(e as Error).message}`)
          }
        }
        if (folders.length > 0) toast.success('Indexing started in the background.')
      } else {
        setSettings(await api.updateSettings({ onboarded: true }))
      }
      void refreshJobs() // status pill reflects the queued model/index jobs immediately
      return true
    } catch (e) {
      toast.error(`Could not save setup: ${(e as Error).message}`)
      return false
    }
  }, [settings, refreshJobs])

  const jobBusyRef = useRef<Set<string>>(new Set())
  // same job + same action within a second = a double-click, not two commands
  const jobActionAtRef = useRef<Map<string, number>>(new Map())
  const stopAllBusyRef = useRef(false)

  const guardJobAction = (id: number, action: string): boolean => {
    const key = `${id}:${action}`
    if (jobBusyRef.current.has(key)) return false
    const last = jobActionAtRef.current.get(key) ?? 0
    if (Date.now() - last < 1000) return false
    jobBusyRef.current.add(key)
    jobActionAtRef.current.set(key, Date.now())
    return true
  }

  const handlePauseJob = useCallback(async (id: number) => {
    if (!guardJobAction(id, 'pause')) return
    try {
      await api.pauseJob(id)
      toast.success('Indexing paused.')
      await refreshJobs()
    } catch (e) {
      toast.error(`Could not pause: ${(e as Error).message}`)
    } finally {
      jobBusyRef.current.delete(`${id}:pause`)
    }
  }, [refreshJobs])

  const handleResumeJob = useCallback(async (id: number) => {
    if (!guardJobAction(id, 'resume')) return
    try {
      await api.resumeJob(id)
      toast.success('Indexing resumed.')
      await refreshJobs()
    } catch (e) {
      toast.error(`Could not resume: ${(e as Error).message}`)
    } finally {
      jobBusyRef.current.delete(`${id}:resume`)
    }
  }, [refreshJobs])

  const handleCancelJob = useCallback(async (id: number) => {
    if (!guardJobAction(id, 'cancel')) return
    try {
      await api.cancelJob(id)
      const job = jobsRef.current?.find((j) => j.id === id)
      toast.info(job?.type === 'index_folder' ? 'Indexing stopped.' : 'Job cancelled.')
      await refreshJobs()
    } catch (e) {
      toast.error(`Could not stop: ${(e as Error).message}`)
    } finally {
      jobBusyRef.current.delete(`${id}:cancel`)
    }
  }, [refreshJobs])

  const handleRetryJob = useCallback(async (id: number) => {
    if (!guardJobAction(id, 'retry')) return
    try {
      await api.retryJob(id)
      toast.success('Job queued again.')
      await refreshJobs()
    } catch (e) {
      toast.error(`Could not retry: ${(e as Error).message}`)
    } finally {
      jobBusyRef.current.delete(`${id}:retry`)
    }
  }, [refreshJobs])

  const handleStopAll = useCallback(async () => {
    if (stopAllBusyRef.current) return
    stopAllBusyRef.current = true
    try {
      await api.stopIndexing()
      toast.info('Cancellation requested for all jobs.')
      await refreshJobs()
    } catch (e) {
      toast.error((e as Error).message)
    } finally {
      stopAllBusyRef.current = false
    }
  }, [refreshJobs])

  const handleReveal = useCallback(async (item: Pick<FileRow, 'image_path'>) => {
    try {
      await api.revealInFolder(item.image_path)
    } catch (e) {
      toast.error(`Could not open folder: ${(e as Error).message}`)
    }
  }, [])

  const handleCopyPath = useCallback(async (item: Pick<FileRow, 'image_path'>) => {
    try {
      await navigator.clipboard.writeText(item.image_path)
      toast.success('Path copied.')
    } catch {
      toast.error('Could not copy the path.')
    }
  }, [])

  // Copy the image itself to the clipboard. The Tauri shell writes it through
  // the native OS clipboard (WebView2 refuses browser image writes); browser
  // dev falls back to the async Clipboard API. If either fails, copy the file
  // path so the action never dead-ends.
  const handleCopyImage = useCallback(async (item: Pick<FileRow, 'image_path'>, src?: string | null) => {
    try {
      if (api.isTauri()) {
        await api.copyImageToClipboard(item.image_path)
      } else {
        const url = src ?? await api.imageUrl(item.image_path)
        const blob = await (await fetch(url)).blob()
        const bmp = await createImageBitmap(blob)
        const canvas = document.createElement('canvas')
        canvas.width = bmp.width
        canvas.height = bmp.height
        const ctx = canvas.getContext('2d')
        if (!ctx) throw new Error('Canvas 2D is unavailable.')
        ctx.drawImage(bmp, 0, 0)
        bmp.close()
        const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'))
        if (!png) throw new Error('Could not encode the image as PNG.')
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
      }
      toast.success('Picture copied to the clipboard.')
    } catch {
      try {
        await navigator.clipboard.writeText(item.image_path)
        toast.info('Could not copy the image itself, so the file path was copied instead.')
      } catch {
        toast.error('Could not copy the picture.')
      }
    }
  }, [])

  const handleRemoveFromIndex = useCallback(async (item: Pick<FileRow, 'image_path'>) => {
    if (removedPathsRef.current.has(item.image_path)) return // double-click sends one request
    removedPathsRef.current.add(item.image_path)
    try {
      await api.removeFile(item.image_path)
    } catch (e) {
      if ((e as ApiError).status === 404) {
        // already removed (e.g. the second click of a double-click): same end state
      } else {
        removedPathsRef.current.delete(item.image_path)
        toast.error(`Could not remove from index: ${(e as Error).message}`)
        return
      }
    }
    toast.success('Removed from the index. The file itself was not touched.')
    // drop it from whatever is on screen right now
    setSearch((s) => s.results ? { ...s, results: s.results.filter((r) => r.image_path !== item.image_path) } : s)
    setLibrary((l) => ({ ...l, files: l.files.filter((f) => f.image_path !== item.image_path), total: Math.max(0, l.total - 1) }))
    setLibRefresh((x) => x + 1)
    // the viewer's trigger thumbnail is being removed from the grid; once it
    // unmounts, focus must not fall to <body> — land on the main region
    setTimeout(() => {
      const ae = document.activeElement
      if (!ae || ae === document.body || !document.contains(ae)) document.getElementById('main')?.focus()
    }, 50)
  }, [])

  const handleTrashDone = useCallback((res: TrashResult) => {
    const n = res.trashed.length
    const perm = res.deleted?.length ?? 0
    if (perm > 0) {
      toast.success(`Moved ${n - perm} file${n - perm === 1 ? '' : 's'} to the recycle bin (${perm} permanently deleted, recycle bin unavailable).`)
    } else {
      toast.success(`Moved ${n} file${n === 1 ? '' : 's'} to the recycle bin.`)
    }
    setDupLive((x) => x + 1)
  }, [])

  // ------------------------------------------------------------------ settings

  const [models, setModels] = useState<ModelsResponse | null>(null)
  const modelsRef = useRef<ModelsResponse | null>(null)
  useEffect(() => { modelsRef.current = models }, [models])
  const modelsFetchedAtRef = useRef(0)
  const refreshModels = useCallback(async () => {
    try {
      const m = await api.getModels()
      setModels(m)
      modelsRef.current = m
      modelsFetchedAtRef.current = Date.now()
    } catch { /* retried on the next settings open */ }
  }, [])
  useEffect(() => {
    if (!ready || !status || !settingsOpen) return
    const active = (jobs || []).some((j) =>
      (j.type === 'download_model' || j.type === 'switch_model') &&
      (j.status === 'pending' || j.status === 'running'))
    if (!modelsRef.current || (!active && Date.now() - modelsFetchedAtRef.current > 8000)) {
      refreshModels()
    }
  }, [ready, status, settingsOpen, jobs, refreshModels])

  const handleDownloadModel = useCallback(async (modelId: string) => {
    if (modelBusyRef.current.has(modelId)) return
    modelBusyRef.current.add(modelId)
    try {
      const r = await api.downloadModel(modelId)
      toast.success(r.status === 'already_installed' ? 'Model is already downloaded.' : 'Download queued.')
      await refreshModels()
    } catch (e) {
      toast.error(`Could not start the download: ${(e as Error).message}`)
    } finally {
      modelBusyRef.current.delete(modelId)
    }
  }, [refreshModels])

  const handleDeleteModel = useCallback(async (modelId: string) => {
    if (modelBusyRef.current.has(modelId)) return
    modelBusyRef.current.add(modelId)
    try {
      await api.deleteModel(modelId)
      toast.success('Model files deleted.')
    } catch (e) {
      if ((e as ApiError).status === 404) {
        toast.success('Model files already deleted.') // double-click: second call 404s
      } else {
        toast.error(`Could not delete the model: ${(e as Error).message}`)
        modelBusyRef.current.delete(modelId)
        return
      }
    }
    modelBusyRef.current.delete(modelId)
    await refreshModels()
    await refreshStorage()
  }, [refreshModels, refreshStorage])

  const handleSaveSettings = useCallback(async (patch: SettingsPatch, opts: { silent?: boolean } = {}) => {
    const seq = ++settingsSeqRef.current
    try {
      const merged = await api.updateSettings(patch)
      if (seq !== settingsSeqRef.current) return // a newer save's response wins
      setSettings(merged)
      if ('ocr_default' in patch) setOcrOnIndex(merged.ocr_default)
      if ('search_hybrid_default' in patch) setUseHybrid(merged.search_hybrid_default)
      if (!opts.silent) toast.success('Settings saved.')
    } catch (e) {
      toast.error(`Could not save settings: ${(e as Error).message}`)
      // resync from the server so controls with local state snap back to the stored value
      const fresh = await api.getSettings().catch(() => null)
      if (fresh && seq === settingsSeqRef.current) setSettings(fresh)
    }
  }, [])

  const handleThemeChange = useCallback((v: ThemePref) => {
    setThemePref(v)
    setThemePrefState(v)
  }, [])

  const handleCompact = useCallback(async () => {
    try {
      await api.compactIndex()
      toast.success('Index rebuild queued.')
    } catch (e) {
      toast.error(`Could not queue the rebuild: ${(e as Error).message}`)
    }
  }, [])

  const handleReset = useCallback(async () => {
    try {
      await api.resetIndex()
      toast.success('Index cleared; registered folders are kept.')
      await refreshStorage()
    } catch (e) {
      toast.error(`Could not clear the index: ${(e as Error).message}`)
    }
  }, [refreshStorage])

  const handleFactoryReset = useCallback(async () => {
    try {
      await api.factoryReset()
      toast.success('Everything was reset; first-run setup will show again.')
      setTimeout(() => window.location.reload(), 700)
    } catch (e) {
      toast.error(`Could not reset: ${(e as Error).message}`)
    }
  }, [])

  const handleOpenDataDir = useCallback(async () => {
    if (!storage?.data_dir) return
    try {
      await api.revealDataDir()
    } catch (e) {
      toast.error(`Could not open the data folder: ${(e as Error).message}`)
    }
  }, [storage])

  // ------------------------------------------------------------------ drag & drop

  const indexed = Boolean(status?.indexed)
  const internalDragRef = useRef(false)

  const onDragStart = () => { internalDragRef.current = true }
  const onDragEnd = () => { internalDragRef.current = false; dragDepthRef.current = 0; setIsDragging(false) }
  const onDragEnter = (e: ReactDragEvent<HTMLDivElement>) => {
    e.preventDefault()
    if (!indexed || internalDragRef.current) return
    // only show the overlay for actual file drags, not text/link drags
    if (!Array.from(e.dataTransfer.types || []).includes('Files')) return
    dragDepthRef.current += 1
    setIsDragging(true)
  }
  const onDragOver = (e: ReactDragEvent<HTMLDivElement>) => { e.preventDefault() }
  const onDragLeave = (e: ReactDragEvent<HTMLDivElement>) => {
    e.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setIsDragging(false)
  }
  const onDrop = (e: ReactDragEvent<HTMLDivElement>) => {
    e.preventDefault()
    dragDepthRef.current = 0
    setIsDragging(false)
    if (internalDragRef.current) return
    // a drop behind an open overlay must not change the view underneath
    if (lightbox || docViewer || settingsOpen || dupsOpen || ctxMenu) return
    if (!indexed) {
      toast.info('Index a folder first, then drop an image to find similar ones.')
      return
    }
    const files = Array.from(e.dataTransfer.files || [])
    // Wry sometimes reports an empty MIME type; fall back to the extension
    const isImage = (f: File) =>
      f.type.startsWith('image/') ||
      ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'jfif', 'avif', 'heic', 'heif', 'tiff', 'tif', 'svg']
        .includes((f.name.split('.').pop() || '').toLowerCase())
    const file = files.find(isImage)
    if (!file) {
      if (files.length > 0) toast.error('Drop an image file to find similar images.')
      else toast.info('To index a folder, add it in Settings, under Library.')
      return
    }
    if (files.length > 1) toast.info('Only the first image was used for visual search.')
    handleVisualSearch(file)
  }

  // pasting an image (e.g. a screenshot) does the same as dropping it
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (lightbox || docViewer || settingsOpen || dupsOpen || ctxMenu) return
      const items = Array.from(e.clipboardData?.items || [])
      const img = items.find((i) => i.type.startsWith('image/'))
      const file = img?.getAsFile()
      if (file && indexed) handleVisualSearch(file)
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [indexed, lightbox, docViewer, settingsOpen, dupsOpen, ctxMenu, handleVisualSearch])

  // ------------------------------------------------------------------ keyboard

  // Ctrl+K / Cmd+K focuses search (besides the existing "/" in SearchBar);
  // Esc closes the topmost overlay (viewer handles its own Esc)
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      const modalOpen = Boolean(lightbox || docViewer || ctxMenu || settingsOpen || dupsOpen)
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        if (modalOpen) return
        e.preventDefault()
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
      } else if (e.key === 'Escape') {
        // the viewer handles its own Esc (and stops propagation); overlays
        // handle theirs in useModal — here only the bare context menu remains
        if (lightbox || docViewer) return
        if (ctxMenu) setCtxMenu(null)
        else if (dupsOpen) setDupsOpen(false)
        else if (settingsOpen) setSettingsOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [ctxMenu, dupsOpen, settingsOpen, lightbox, docViewer])

  // ------------------------------------------------------------------ render

  const openItem = (items: FileRow[], item: FileRow, src: 'results' | 'library' | 'other' = 'other') => {
    const kind = item.kind || 'image'
    if (kind === 'pdf' || kind === 'doc') {
      setDocViewer(item)
      return
    }
    const imgs = items.filter((x) => (x.kind || 'image') === 'image')
    setLightbox({ items: imgs, index: Math.max(0, imgs.indexOf(item)), src })
  }

  // if the list the viewer was opened from changes underneath it (e.g. the
  // search was cleared via the URL hash) and the open item is gone, close
  // the viewer instead of navigating a stale snapshot
  useEffect(() => {
    if (!lightbox || lightbox.src === 'other') return
    const list = lightbox.src === 'results' ? (search.results ?? []) : library.files
    const cur = lightbox.items[lightbox.index]
    if (cur && !list.some((f) => f.image_path === cur.image_path)) setLightbox(null)
  }, [lightbox, search.results, library.files])

  const folderName = (f: string) => f.split(/[\\/]/).filter(Boolean).pop() || f

  // the grid shows search results when a query/visual search is active,
  // otherwise the whole library (empty search = browse by time)
  const hasResults = search.results !== null
  const gridItems: FileRow[] = useMemo(
    () => hasResults
      ? (search.results ?? [])
      : library.files, // /api/files returns date-desc order; pages append in order
    [hasResults, search.results, library.files],
  )
  const onOpenResults = useCallback((item: FileRow) => openItem(search.results ?? [], item, 'results'), [search.results])
  const onOpenLibrary = useCallback((item: FileRow) => openItem(library.files, item, 'library'), [library.files])
  const onGridContext = useCallback((item: FileRow, x: number, y: number) => setCtxMenu({ x, y, item }), [])

  if (!ready && !fatal) {
    return (
      <>
        <BootScreen />
        <Toaster theme={resolveTheme(themePref)} richColors closeButton position="top-right" offset={56} />
      </>
    )
  }

  if (fatal && !status) {
    return (
      <>
        <BackendDown
          onRetry={() => { setFatal(null); setConnectTick((t) => t + 1) }}
          log={backendLogText}
          message={fatal?.message}
        />
        <Toaster theme={resolveTheme(themePref)} richColors closeButton position="top-right" offset={56} />
      </>
    )
  }

  if (!settingsLoaded && !(settingsError && status)) {
    return (
      <>
        <BootScreen phase="settings" />
        <Toaster theme={resolveTheme(themePref)} richColors closeButton position="top-right" offset={56} />
      </>
    )
  }
  if (!settings && settingsError) {
    return (
      <>
        <BootScreen error={settingsError} onRetry={() => setSettingsRetry((t) => t + 1)} />
        <Toaster theme={resolveTheme(themePref)} richColors closeButton position="top-right" offset={56} />
      </>
    )
  }

  const showOnboarding = ready && !fatal && !!settings && !settings.onboarded
  if (showOnboarding) {
    return (
      <div className="onboard-full">
        <OnboardingFlow
          hardware={onboardHw}
          current={{ model: settings.model, device: settings.device, ocr_default: settings.ocr_default }}
          onPickFolders={handlePickFolders}
          onFinish={handleFinishOnboarding}
        />
        <Toaster theme={resolveTheme(themePref)} richColors closeButton position="top-right" offset={56} />
      </div>
    )
  }

  const folders = status?.indexed_folders || []

  const activeJobs = (jobs || []).filter((j) => j.status === 'pending' || j.status === 'running')
  const failedJobs = (jobs || []).filter((j) => j.status === 'failed')
  const runningJob = activeJobs.find((j) => j.status === 'running')
  let statusText = 'Idle'
  if (runningJob) {
    // phase-aware: a model download/load says so instead of "Indexing 1 of 1"
    statusText = jobStatusText(runningJob)
  } else if (activeJobs.length > 0) {
    statusText = `${activeJobs.length} job${activeJobs.length === 1 ? '' : 's'} queued`
  } else if (failedJobs.length > 0) {
    statusText = `${failedJobs.length} job${failedJobs.length === 1 ? '' : 's'} failed`
  }

  // Relevance is the default whenever there is a query; Date when there is none
  const viewMode: ViewMode = userView ?? (hasResults ? 'relevance' : 'date')

  const gridBody = () => {
    if (!status) {
      return <PhotoGrid items={[]} loading skeletonCount={24} />
    }
    if (!indexed) {
      if (runningJob) {
        return (
          <EmptyState icon={<Loader2 size={26} className="spin" />}
            title="Indexing your first folder"
          >
            {runningJob.total > 0
              ? `${runningJob.processed} of ${runningJob.total} files done. Your photos become searchable as they are indexed.`
              : 'Scanning the folder. Your photos become searchable as they are indexed.'}
          </EmptyState>
        )
      }
      return <OnboardingEmpty onChooseFolders={handleAddClick} noModel={!status?.model_loaded} foldersCount={folders.length} onOpenSettings={() => openSettings('model')} />
    }
    return (
      <>
        <ErrorBanner
          error={search.error ?? library.error}
          onRetry={() => {
            if (search.query) runSearch(search.query)
            else if (lastVisualRef.current?.kind === 'file') handleVisualSearch(lastVisualRef.current.file)
            else if (lastVisualRef.current?.kind === 'similar') handleSimilar({ image_path: lastVisualRef.current.path })
            else setLibRefresh((x) => x + 1)
          }}
          onDismiss={() => {
            setSearch((s) => ({ ...s, error: null }))
            setLibrary((l) => ({ ...l, error: null }))
          }}
        />
        {search.loading && !search.results && (
          <PhotoGrid items={[]} loading skeletonCount={24} />
        )}
        {!search.loading && !hasResults && search.query && searchFailed && (
          <EmptyState
            icon={<AlertTriangle size={26} />}
            title="Couldn't search right now"
            action={<button type="button" className="btn" onClick={() => runSearch(search.query)}>Try again</button>}
          >
            {searchFailed.message}
          </EmptyState>
        )}
        {!search.loading && hasResults && (search.results ?? []).length === 0 && (
          search.query
            ? <NoResults query={search.query} onClear={clearSearch} />
            : <NoSimilarResults onPickImage={() => fileInputRef.current?.click()} />
        )}
        {hasResults && (search.results ?? []).length > 0 && (
          <PhotoGrid
            items={gridItems}
            loading={false}
            groupByMonth={viewMode === 'date'}
            busy={search.loading}
            onOpen={onOpenResults}
            onSimilar={handleSimilar}
            onReveal={handleReveal}
            onContextMenu={onGridContext}
            badgeFor={scoreBadge}
          />
        )}
        {!hasResults && !search.query && (
          <>
            {library.loading && library.files.length === 0 && <PhotoGrid items={[]} loading skeletonCount={24} />}
            {!library.loading && library.files.length === 0 && libFailed && (
              <EmptyState
                icon={<AlertTriangle size={26} />}
                title="Couldn't load your library"
                action={<button type="button" className="btn" onClick={() => setLibRefresh((x) => x + 1)}>Try again</button>}
              >
                {libFailed.message}
              </EmptyState>
            )}
            {!library.loading && library.files.length === 0 && !library.error && (libFolder || libMonth || libKind) && (
              <EmptyState icon={<ImagePlus size={26} />} title="No files match these filters">
                Try removing a filter or choosing another folder.
              </EmptyState>
            )}
            {library.files.length > 0 && (
              <PhotoGrid
                items={gridItems}
                loading={false}
                groupByMonth={viewMode === 'date'}
                label="Library"
                busy={library.loading}
                onOpen={onOpenLibrary}
                onSimilar={handleSimilar}
                onReveal={handleReveal}
                onContextMenu={onGridContext}
              />
            )}
            {library.files.length > 0 && library.files.length < library.total && (
              <div className="load-more-row">
                <button type="button" className="btn" onClick={loadMore} disabled={library.loading || loadingMore}>
                  {loadingMore ? 'Loading\u2026' : `Load more (${library.files.length}/${library.total.toLocaleString()})`}
                </button>
              </div>
            )}
          </>
        )}
        {!hasResults && !search.loading && !library.loading && library.files.length === 0 && !library.error && !libFailed && !libFolder && !libMonth && !libKind && indexed && (
          <SearchIdle onPickImage={() => fileInputRef.current?.click()} />
        )}
      </>
    )
  }

  return (
    <ErrorBoundary>
    <div className="app" onDragStart={onDragStart} onDragEnd={onDragEnd} onDragEnter={onDragEnter} onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}>
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="visually-hidden"
        tabIndex={-1}
        aria-hidden="true"
        onChange={(e: ChangeEvent<HTMLInputElement>) => {
          const f = e.target.files?.[0]
          if (f) handleVisualSearch(f)
          e.target.value = ''
        }}
      />

      <Titlebar
        statusText={statusText}
        statusActive={activeJobs.length > 0 || failedJobs.length > 0}
        jobs={jobs}
        onPause={handlePauseJob}
        onResume={handleResumeJob}
        onCancel={handleCancelJob}
        onStopAll={handleStopAll}
        onRetry={handleRetryJob}
        onOpenSettings={() => openSettings()}
      />

      <div className="searchrow">
        <SearchBar
          initialQuery={search.query}
          disabled={!ready || !indexed}
          disabledPlaceholder={!status?.model_loaded ? 'Choose a model in Settings first' : undefined}
          onSearch={runSearch}
          onClear={clearSearch}
          inputRef={searchInputRef}
        />
        <div className="topbar-end">
          <SearchFilters
            folders={folders}
            months={months}
            value={filters}
            onChange={(patch: Partial<SearchFilterValues>) => setFilters((f) => ({ ...f, ...patch }))}
          />
          <div className="topbar-right">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => fileInputRef.current?.click()}
              disabled={!indexed}
            >
              <ImagePlus size={13} />
              Search by image
            </button>
            <label className="switch">
              <input
                type="checkbox"
                aria-describedby="hybrid-hint"
                checked={useHybrid}
                onChange={(e) => {
                  const v = e.target.checked
                  setUseHybrid(v)
                  if (search.query) runSearch(search.query, { hybrid: v })
                }}
              />
              <span className="switch-track" aria-hidden="true" />
              Match text in images
              <span id="hybrid-hint" className="visually-hidden">Also match text found inside images</span>
            </label>
            <Select
              ariaLabel="View"
              value={viewMode}
              options={[{ value: 'relevance', label: 'Relevance' }, { value: 'date', label: 'Date' }]}
              onChange={(v) => setUserView(v as ViewMode)}
            />
          </div>
        </div>
      </div>

      <main className="main" id="main" tabIndex={-1} onKeyDown={(e: ReactKeyboardEvent) => { if (e.key === 'Escape') { setCtxMenu(null) } }}>
        {backendDown && (
          <ErrorBanner
            error={{ message: "Sightline isn't responding right now. It runs on this machine, so restart the app to bring it back. Indexing and saving pause until then." }}
            onRetry={async () => {
              try {
                const s = await api.getStatus()
                failCountRef.current = 0
                setBackendDown(false)
                setStatus(s)
              } catch { /* still down; the poll keeps retrying */ }
            }}
            onDismiss={() => { failCountRef.current = 0; setBackendDown(false) }}
          />
        )}
        {isDragging && (
          <div className="drop-overlay">
            <div className="drop-message">Drop an image to find similar ones</div>
          </div>
        )}
        {(search.query || hasResults) && (
          <div className="gallery-head">
            <h1 className="gallery-title">
              {search.query ? `Results for \u201C${search.query}\u201D` : 'Similar photos'}
            </h1>
            <span className="gallery-sub">
              {search.loading
                ? 'Searching\u2026'
                : searchFailed
                  ? 'Search failed'
                  : `${(search.results?.length ?? 0).toLocaleString()} ${search.results?.length === 1 ? 'match' : 'matches'}`}
            </span>
            {filters.folder && (
              <Chip label={`Folder: ${folderName(filters.folder)}`} onClear={() => setFilters((f) => ({ ...f, folder: '' }))} />
            )}
            {filters.month && <Chip label={monthLabel(filters.month)} onClear={() => setFilters((f) => ({ ...f, month: '' }))} />}
            {!search.query && (
              <button type="button" className="btn btn-sm" onClick={clearSearch}>Show all photos</button>
            )}
            {filters.kind && (
              <Chip label={filters.kind === 'doc' ? 'Documents' : 'Images'} onClear={() => setFilters((f) => ({ ...f, kind: '' }))} />
            )}
          </div>
        )}
        {!hasResults && !search.query && (
          <div className="gallery-head">
            <h1 className="gallery-title">Your photos</h1>
            <span className="gallery-sub">{library.loading && library.files.length === 0 ? 'Loading\u2026' : `${library.total.toLocaleString()} files`}</span>
            {filters.folder && (
              <Chip label={`Folder: ${folderName(filters.folder)}`} onClear={() => setFilters((f) => ({ ...f, folder: '' }))} />
            )}
            {filters.month && <Chip label={monthLabel(filters.month)} onClear={() => setFilters((f) => ({ ...f, month: '' }))} />}
            {filters.kind && (
              <Chip label={filters.kind === 'doc' ? 'Documents' : 'Images'} onClear={() => setFilters((f) => ({ ...f, kind: '' }))} />
            )}
          </div>
        )}
        {gridBody()}
      </main>

      <div className="visually-hidden" role="status" aria-live="polite">{liveMsg}</div>

      {settingsOpen && settings && (
        <Overlay label="Settings" onClose={() => setSettingsOpen(false)}>
          <Settings
            settings={settings}
            settingsError={settingsError}
            onRetrySettings={() => setSettingsRetry((x) => x + 1)}
            initialSection={settingsSection ?? 'library'}
            hardware={onboardHw}
            onSave={handleSaveSettings}
            onSwitchModel={handleSwitchModel}
            storage={storage}
            onRefreshStorage={refreshStorage}
            storageError={storageError}
            onReset={handleReset}
            onFactoryReset={handleFactoryReset}
            onCompact={handleCompact}
            models={models}
            jobs={jobs}
            onDownloadModel={handleDownloadModel}
            onDeleteModel={handleDeleteModel}
            onCancelJob={handleCancelJob}
            onRetryJob={handleRetryJob}
            onOpenDataDir={handleOpenDataDir}
            theme={themePref}
            onThemeChange={handleThemeChange}
            status={status}
            onClose={() => setSettingsOpen(false)}
            folders={folders}
            onAddFolder={handleAddFolder}
            onRemoveFolder={handleRemoveFolder}
            onReindexFolder={handleReindexFolder}
            folderInput={folderInput}
            setFolderInput={setFolderInput}
            folderInputRef={folderInputRef}
            ocrOnIndex={ocrOnIndex}
            setOcrOnIndex={setOcrOnIndex}
            onAddClick={handleAddClick}
            onFindDuplicates={() => setDupsOpen(true)}
          />
        </Overlay>
      )}

      {dupsOpen && (
        <Overlay label="Find duplicates" onClose={() => setDupsOpen(false)}>
          <Duplicates
            live={dupLive}
            onOpen={(files, item) => openItem(files, item)}
            onReveal={handleReveal}
            onTrashDone={handleTrashDone}
            onClose={() => setDupsOpen(false)}
          />
        </Overlay>
      )}

      {ctxMenu && (
        <ContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          label={`Actions for ${ctxMenu.item.image_path}`}
          onClose={() => setCtxMenu(null)}
          items={[
            { label: 'Open in folder', icon: 'folder', onClick: () => handleReveal(ctxMenu.item) },
            { label: 'Copy path', icon: 'copy', onClick: () => handleCopyPath(ctxMenu.item) },
            { label: 'Find similar', icon: 'similar', onClick: () => handleSimilar(ctxMenu.item) },
            { label: 'Remove from index', icon: 'remove', danger: true, onClick: () => handleRemoveFromIndex(ctxMenu.item) },
          ]}
        />
      )}

      {lightbox && (
        <Lightbox
          items={lightbox.items}
          index={lightbox.index}
          onClose={() => setLightbox(null)}
          onNavigate={(i) => setLightbox((l) => (l ? { ...l, index: i } : l))}
          onSimilar={(item) => { setLightbox(null); handleSimilar(item) }}
          onReveal={handleReveal}
          onCopyImage={handleCopyImage}
          onRemoveFromIndex={(item) => { setLightbox(null); void handleRemoveFromIndex(item) }}
        />
      )}

      {docViewer && (
        <DocumentView
          item={docViewer}
          onClose={() => setDocViewer(null)}
          onReveal={handleReveal}
        />
      )}

      <Toaster theme={resolveTheme(themePref)} richColors closeButton position="top-right" offset={56} />
    </div>
    </ErrorBoundary>
  )
}
