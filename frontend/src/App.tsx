import { useCallback, useEffect, useRef, useState } from 'react'
import type { ChangeEvent, DragEvent as ReactDragEvent } from 'react'
import { Search, ImagePlus } from 'lucide-react'
import { Toaster, toast } from 'sonner'
import Sidebar from './components/Sidebar'
import SearchBar from './components/SearchBar'
import Gallery from './components/Gallery'
import Lightbox from './components/Lightbox'
import Timeline from './components/Timeline'
import Duplicates from './components/Duplicates'

import Activity from './components/Activity'
import Locations from './components/Locations'
import DocumentView from './components/DocumentView'
import SearchFilters from './components/SearchFilters'
import { monthLabel } from './format'
import Settings from './components/Settings'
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

export type View = 'search' | 'library' | 'timeline' | 'duplicates' | 'locations' | 'activity' | 'settings'

const VIEWS: View[] = ['search', 'library', 'timeline', 'duplicates', 'locations', 'activity', 'settings']

type Filters = Omit<SearchFilterValues, 'folder'>

const DEFAULT_FILTERS: Filters = { month: '', kind: '', sort: 'relevance', min: 0 }

interface HashState { view: View; q: string; folder: string; filters: Filters }

function parseHash(): HashState {
  const h = window.location.hash.replace(/^#\/?/, '')
  // split on the FIRST '?' only: a query can legitimately contain more
  const qi = h.indexOf('?')
  const v = qi === -1 ? h : h.slice(0, qi)
  const p = new URLSearchParams(qi === -1 ? '' : h.slice(qi + 1))
  const sort = p.get('sort')
  const kind = p.get('kind')
  const month = p.get('month')
  return {
    view: (VIEWS.includes(v as View) ? v : 'search') as View,
    q: p.get('q') || '',
    folder: p.get('folder') || '',
    filters: {
      // whitelist values coming from a (possibly hand-edited) URL
      month: month && /^\d{4}-\d{2}$/.test(month) ? month : '',
      kind: kind === 'image' || kind === 'doc' ? kind : '',
      sort: (sort === 'date' || sort === 'relevance' ? sort : 'relevance'),
      min: (() => { const m = Number(p.get('min')); return Number.isFinite(m) && m > 0 ? Math.min(m, 100) : 0 })(),
    },
  }
}

function filtersToParams(q: string, folder: string, filters: Filters): URLSearchParams {
  const p = new URLSearchParams()
  if (q) p.set('q', q)
  if (folder) p.set('folder', folder)
  if (filters.month) p.set('month', filters.month)
  if (filters.kind) p.set('kind', filters.kind)
  if (filters.sort !== 'relevance') p.set('sort', filters.sort)
  if (filters.min > 0) p.set('min', String(filters.min))
  return p
}

function Chip({ label, onClear }: { label: string; onClear: () => void }) {
  return (
    <span className="filter-chip">
      {label}
      <button type="button" className="icon-btn" aria-label={`Remove filter ${label}`} onClick={onClear}>&times;</button>
    </span>
  )
}

function applyFilters(results: SearchResult[], f: Filters): SearchResult[] {
  let out = results
  if (f.month) out = out.filter((r) => (r.date_taken || r.indexed_at || '').slice(0, 7) === f.month)
  if (f.kind === 'image') out = out.filter((r) => (r.kind || 'image') === 'image')
  if (f.kind === 'doc') out = out.filter((r) => (r.kind || 'image') !== 'image')
  if (f.min > 0) out = out.filter((r) => r.score * 100 >= f.min)
  if (f.sort === 'date') {
    out = [...out].sort((a, b) =>
      (b.date_taken || b.indexed_at || '').localeCompare(a.date_taken || a.indexed_at || ''))
  }
  return out
}

export default function App() {
  const [ready, setReady] = useState(false)
  const [fatal, setFatal] = useState<Error | null>(null)
  const [status, setStatus] = useState<Status | null>(null)
  const statusRef = useRef<Status | null>(null)
  useEffect(() => { statusRef.current = status }, [status])
  const [jobs, setJobs] = useState<Job[] | null>(null)
  const [view, setView] = useState<View>(() => parseHash().view)
  const [activeFolder, setActiveFolder] = useState('')
  const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS)
  const [months, setMonths] = useState<string[]>([])
  const [docViewer, setDocViewer] = useState<DocumentItem | null>(null)
  const [folderInput, setFolderInput] = useState('')
  const [ocrOnIndex, setOcrOnIndex] = useState(true)
  const [settings, setSettings] = useState<SettingsData | null>(null)
  const [storage, setStorage] = useState<Storage | null>(null)
  const [storageError, setStorageError] = useState<Error | null>(null)
  const [hardware, setHardware] = useState<Hardware | null>(null)
  const [hwTick, setHwTick] = useState(0)
  // fallback for the onboarding screen when /api/hardware failed: the static
  // model/device options come with /api/settings, so setup still works
  const onboardHw: OnboardingHardware | null = hardware ?? (settings?.model_options
    ? { model_options: settings.model_options, device_options: settings.device_options }
    : null)
  const hardwareRef = useRef<Hardware | null>(null)
  const [themePref, setThemePrefState] = useState<ThemePref>(getThemePref())
  const [useHybrid, setUseHybrid] = useState(true)
  const [search, setSearch] = useState<{ query: string; results: SearchResult[] | null; loading: boolean; error: Error | null }>({ query: '', results: null, loading: false, error: null })
  const [library, setLibrary] = useState<{ files: FileRow[]; total: number; loading: boolean; error: Error | null }>({ files: [], total: 0, loading: false, error: null })
  const [libRefresh, setLibRefresh] = useState(0)
  const [loadingMore, setLoadingMore] = useState(false)
  const [backendDown, setBackendDown] = useState(false)
  const failCountRef = useRef(0)
  const noStatusSinceRef = useRef<number | null>(null)
  const loadMoreAbortRef = useRef<AbortController | null>(null)
  const visualAbortRef = useRef<AbortController | null>(null)
  const folderInputRef = useRef<HTMLInputElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const dragDepthRef = useRef(0)
  const [settingsError, setSettingsError] = useState<Error | null>(null)
  const [settingsRetry, setSettingsRetry] = useState(0)
  const [lightbox, setLightbox] = useState<{ items: LightboxItem[]; index: number } | null>(null)
  const [dupLive, setDupLive] = useState(0)
  const [isDragging, setIsDragging] = useState(false)
  const [liveMsg, setLiveMsg] = useState('')
  const abortRef = useRef<AbortController | null>(null)
  const lastCountRef = useRef(-1)
  const queryRef = useRef('')
  const hashReadyRef = useRef(false)
  const readyRef = useRef(false)
  const fatalRef = useRef(false)
  const rawResultsRef = useRef<SearchResult[] | null>(null) // unfiltered results, for client-side filters
  const lastVisualRef = useRef<{ kind: 'file'; file: File } | { kind: 'similar'; path: string } | null>(null) // last by-image search, for error retry
  const runSearchRef = useRef<((query: string, opts?: RunSearchOpts) => Promise<void>) | null>(null)
  const settingsRef = useRef<SettingsData | null>(null)
  const filtersRef = useRef(filters)
  const folderRef = useRef(activeFolder)

  useEffect(() => { filtersRef.current = filters }, [filters])
  useEffect(() => { folderRef.current = activeFolder }, [activeFolder])
  const viewRef = useRef(view)
  useEffect(() => { viewRef.current = view }, [view])

  const navigate = useCallback((v: View) => {
    if (!VIEWS.includes(v)) return
    // keep the current query/folder/filters in the URL so switching views
    // doesn't wipe them (the hashchange handler re-applies them)
    const params = filtersToParams(v === 'search' ? queryRef.current : '', folderRef.current, filtersRef.current)
    window.location.hash = `#/${v}${params.toString() ? `?${params}` : ''}`
  }, [])

  useEffect(() => { readyRef.current = ready }, [ready])
  useEffect(() => { fatalRef.current = Boolean(fatal) }, [fatal])

  // hash routing; the search query lives in the hash so searches are
  // shareable and back/forward steps through them
  useEffect(() => {
    const applyHash = (run: boolean) => {
      hashReadyRef.current = true
      const { view: v, q, folder, filters: f } = parseHash()
      if (v !== viewRef.current) setLightbox(null) // view changed (back/forward): close any open viewer
      setView(v)
      setActiveFolder(folder)
      setFilters(f)
      if (v === 'search' && !q && queryRef.current) {
        // back/forward landed on a query-less search URL: drop the stale results
        queryRef.current = ''
        abortRef.current?.abort()
        setSearch({ query: '', results: null, loading: false, error: null })
      } else if (run && v === 'search' && q && q !== queryRef.current && readyRef.current) {
        // fromHash: this search was triggered by back/forward (or a deep link),
        // so it must replaceState -- pushing would make Back unable to escape
        // the search chain
        runSearchRef.current?.(q, { folder, filters: f, fromHash: true })
      }
    }
    const onHash = () => applyHash(true)
    window.addEventListener('hashchange', onHash)
    // initial deep link, once the API token is available (or connect failed)
    const iv = setInterval(() => {
      if (readyRef.current || fatalRef.current) {
        clearInterval(iv)
        if (readyRef.current) applyHash(true)
      }
    }, 500)
    return () => { window.removeEventListener('hashchange', onHash); clearInterval(iv) }
  }, [])

  const connect = useCallback(async () => {
    await api.initApi()
    setReady(true)
    setFatal(null)
  }, [])

  // when the backend is declared unreachable, pull the backend log tail so the
  // error screen can show the actual crash (Tauri only; dev returns null)
  const [backendLogText, setBackendLogText] = useState<string | null>(null)
  useEffect(() => {
    if (!fatal) return
    let cancelled = false
    api.backendLog(120)
      .then((t) => { if (!cancelled && t) setBackendLogText(t) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [fatal])

  // initial connect. The backend can take a long time on first boot (model
  // download/load), so retry for a while before declaring it unreachable --
  // the boot screen is showing meanwhile. A startup crash (fatalBackend)
  // fails immediately with the backend's own error. connectTick re-runs the
  // whole window when the user hits "Try again".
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

  // load persisted settings + storage stats once the backend is reachable;
  // search/indexing defaults initialize from them exactly once. Re-runs when
  // the view changes so opening Settings retries after a backend restart.
  const settingsLoadedRef = useRef(false)
  const [settingsLoaded, setSettingsLoaded] = useState(false)
  const storageLoadedRef = useRef(false)
  useEffect(() => {
    // Wait until the backend has answered at least once: the token can exist
    // while the backend is still loading the model, and firing settings or
    // hardware requests at it then just burns the retries and lands on the
    // error screen while the boot screen should still be showing.
    if (!ready || !status) return
    let cancelled = false
    // load at boot no matter which view is showing; retry a failed load a
    // few times instead of waiting for a view change (backend restart, etc.)
    const wantSettings = !settingsLoadedRef.current || (view === 'settings' && !settingsRef.current)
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
    if (view === 'settings' && !storageLoadedRef.current) {
      api.getStorage()
        .then((s) => { if (!cancelled) { storageLoadedRef.current = true; setStorage(s) } })
        .catch(() => {})
    }
    if (!hardwareRef.current && hwTick < 6) {
      api.getHardware()
        .then((h) => { if (!cancelled) { hardwareRef.current = h; setHardware(h) } })
        // a failed/aborted attempt must not leave onboarding without hardware
        // forever: retry a few times (detect() is cached server-side after
        // boot, so retries are cheap)
        .catch(() => { if (!cancelled) setHwTick((t) => t + 1) })
    }
    return () => { cancelled = true }
  }, [ready, status, view, settingsRetry, hwTick])

  // poll status + jobs; refresh the month list when the index size changes.
  // Polling is fast (2.5 s) while a job is active and backs off to 15 s when
  // idle, so an idle app doesn't re-render the whole tree every few seconds.
  // Deps are [ready] only: including `status` re-subscribed every tick and the
  // cleanup flag cancelled the in-flight timeline fetch before it landed.
  useEffect(() => { jobsRef.current = jobs }, [jobs])
  useEffect(() => {
    if (!ready) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const schedule = (ms: number) => { if (!cancelled) timer = setTimeout(tick, ms) }
    const tick = async () => {
      // hidden window/tab: skip the poll entirely, just check again later.
      // Only after the first successful status load, so a window that starts
      // hidden still boots normally.
      if (document.hidden && statusRef.current) { schedule(30000); return }
      try {
        const [s, j] = await Promise.all([api.getStatus(), api.getJobs()])
        if (cancelled) return
        failCountRef.current = 0
        noStatusSinceRef.current = null
        setBackendDown(false)
        setStatus(s)
        setJobs(j)
        setFatal(null)
        if (s.num_images !== lastCountRef.current) {
          try {
            const tl = await api.getTimeline()
            if (cancelled) return
            setMonths(tl.map((b) => b.ym))
            lastCountRef.current = s.num_images // only mark as loaded on success
          } catch { /* leave lastCountRef unchanged so the next tick retries */ }
        }
        const active = (j || []).some((x) => x.status === 'pending' || x.status === 'running')
        schedule(active ? 2500 : 15000)
      } catch (e) {
        if (cancelled) return
        failCountRef.current += 1
        // while the backend is still starting (first launch loads the model),
        // tolerate a generous window of failed polls before declaring it
        // unreachable -- time-based, since a slow model load is not a count
        // of failures but of minutes
        if (!statusRef.current) {
          noStatusSinceRef.current = noStatusSinceRef.current ?? Date.now()
          if (Date.now() - noStatusSinceRef.current > 90_000) setFatal(e as Error)
        } else if (failCountRef.current >= 2) setBackendDown(true)
        schedule(5000) // retry a bit faster while the backend is down
      }
    }
    tick()
    // when the window becomes visible again, refresh immediately instead of
    // waiting out the hidden-mode 30 s
    const onVis = () => { if (!document.hidden) tick() }
    document.addEventListener('visibilitychange', onVis)
    return () => { cancelled = true; clearTimeout(timer ?? undefined); document.removeEventListener('visibilitychange', onVis) }
  }, [ready])

  // ------------------------------------------------------------------ search

  interface RunSearchOpts { hybrid?: boolean; folder?: string; filters?: Filters; fromHash?: boolean }

  const runSearch = useCallback(async (query: string, opts: RunSearchOpts = {}) => {
    abortRef.current?.abort()
    const ac = new AbortController()
    abortRef.current = ac
    rawResultsRef.current = null
    const prevQuery = queryRef.current
    queryRef.current = query
    const hybrid = opts.hybrid ?? useHybrid
    const folder = opts.folder !== undefined ? opts.folder : folderRef.current
    const f = opts.filters || filtersRef.current
    // pushState (not location.hash) so this doesn't re-trigger the hashchange
    // handler; only a genuinely new, user-initiated query gets its own history
    // entry -- back/forward re-runs and filter/folder re-runs replace it
    const params = filtersToParams(query, folder, f)
    const url = `#/search${params.toString() ? `?${params}` : ''}`
    if (query === prevQuery || opts.fromHash) window.history.replaceState(null, '', url)
    else window.history.pushState(null, '', url)
    setView('search')
    setSearch((s) => ({ ...s, query, loading: true, error: null }))
    try {
      let results = await api.search(query, {
        topK: settingsRef.current?.search_top_k ?? 300,
        useHybrid: hybrid,
        folderPaths: folder ? [folder] : null,
        signal: ac.signal,
      })
      rawResultsRef.current = results
      results = applyFilters(results, f)
      setSearch({ query, results, loading: false, error: null })
      setLiveMsg(`${results.length} result${results.length === 1 ? '' : 's'} for \u201C${query}\u201D`)
    } catch (e) {
      if ((e as Error).name === 'AbortError') return
      setSearch((s) => ({ ...s, loading: false, error: e as Error }))
    }
  }, [useHybrid])

  // Re-run the current search when server-side filters change (month, kind,
  // folder scope). Min score and sort order are applied client-side to the
  // raw results, so dragging the slider doesn't re-hit the backend per tick.
  const prevFiltersRef = useRef<Filters>(filters)
  const prevFolderRef = useRef<string>(activeFolder)
  useEffect(() => {
    const prev = prevFiltersRef.current
    const serverSideChanged =
      prev.month !== filters.month || prev.kind !== filters.kind || prevFolderRef.current !== activeFolder
    prevFiltersRef.current = filters
    prevFolderRef.current = activeFolder
    if (!ready || view !== 'search' || !queryRef.current) return
    const raw = rawResultsRef.current
    if (!serverSideChanged && raw) {
      setSearch((s) => ({ ...s, results: applyFilters(raw, filters) }))
    } else {
      runSearchRef.current?.(queryRef.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters, activeFolder, ready])

  useEffect(() => { runSearchRef.current = runSearch }, [runSearch])
  useEffect(() => { settingsRef.current = settings }, [settings])

  const handleVisualSearch = useCallback(async (file: File) => {
    visualAbortRef.current?.abort()
    const ac = new AbortController()
    visualAbortRef.current = ac
    queryRef.current = ''
    rawResultsRef.current = null
    lastVisualRef.current = { kind: 'file', file }
    navigate('search')
    setSearch({ query: '', results: null, loading: true, error: null })
    try {
      const results = await api.searchImageFile(file, { topK: 100, signal: ac.signal })
      rawResultsRef.current = results
      setSearch({ query: '', results, loading: false, error: null })
      setLiveMsg(`${results.length} visually similar images`)
    } catch (e) {
      if ((e as Error).name === 'AbortError') return
      setSearch({ query: '', results: null, loading: false, error: e as Error })
    }
  }, [navigate])

  const handleSimilar = useCallback(async (item: Pick<FileRow, 'image_path'>) => {
    queryRef.current = ''
    rawResultsRef.current = null
    lastVisualRef.current = { kind: 'similar', path: item.image_path }
    navigate('search')
    setSearch((s) => ({ ...s, query: '', loading: true, error: null }))
    try {
      const results = await api.searchSimilar(item.image_path, { topK: 100 })
      rawResultsRef.current = results
      setSearch({ query: '', results, loading: false, error: null })
      setLiveMsg(`Found ${results.length} similar images`)
    } catch (e) {
      setSearch((s) => ({ ...s, loading: false, error: e as Error }))
    }
  }, [navigate])

  // ------------------------------------------------------------------ library

  const libFolder = activeFolder || null
  const libMonth = filters.month || null
  const libKind = filters.kind || null

  useEffect(() => {
    if (!ready || view !== 'library') return
    const ac = new AbortController()
    setLibrary((l) => ({ ...l, loading: true, error: null }))
    api.listFiles({ folder: libFolder, month: libMonth, kind: libKind, limit: 200, offset: 0, signal: ac.signal })
      .then((r) => setLibrary({ files: r.files, total: r.total, loading: false, error: null }))
      .catch((e) => { if ((e as Error).name !== 'AbortError') setLibrary((l) => ({ ...l, loading: false, error: e as Error })) })
    return () => ac.abort()
  }, [ready, view, libFolder, libMonth, libKind, libRefresh])

  const loadMore = useCallback(async () => {
    if (loadingMore) return
    setLoadingMore(true)
    loadMoreAbortRef.current?.abort()
    const ac = new AbortController()
    loadMoreAbortRef.current = ac
    try {
      const r = await api.listFiles({ folder: libFolder, month: libMonth, kind: libKind, limit: 200, offset: library.files.length, signal: ac.signal })
      setLibrary((l) => {
        const seen = new Set(l.files.map((f) => f.id))
        const fresh = r.files.filter((f) => !seen.has(f.id))
        return { ...l, files: [...l.files, ...fresh], total: r.total }
      })
    } catch (e) {
      if ((e as Error).name !== 'AbortError') toast.error(`Could not load more: ${(e as Error).message}`)
    } finally {
      if (!ac.signal.aborted) setLoadingMore(false)
    }
  }, [libFolder, libMonth, libKind, library.files.length, loadingMore])

  // ------------------------------------------------------------------ actions

  const handleAddFolder = useCallback(async (path: string, ocr = true) => {
    try {
      await api.indexFolder(path, ocr)
      setFolderInput('')
      toast.success('Indexing started in the background')
      // adding a folder completes the first-run setup
      api.updateSettings({ onboarded: true }).then(setSettings).catch(() => {})
    } catch (e) {
      toast.error(`Could not index folder: ${(e as Error).message}`)
    }
  }, [])

  const handleRemoveFolder = useCallback(async (folder: string) => {
    try {
      await api.removeFolder(folder)
      toast.success('Folder removed from the index')
      // don't leave the UI scoped to a folder that no longer exists
      if (folderRef.current === folder) {
        setActiveFolder('')
        const params = filtersToParams(viewRef.current === 'search' ? queryRef.current : '', '', filtersRef.current)
        window.history.replaceState(null, '', `#/${viewRef.current}${params.toString() ? `?${params}` : ''}`)
      }
    } catch (e) {
      toast.error(`Could not remove folder: ${(e as Error).message}`)
    }
  }, [])

  // Change the folder scope and mirror it into the URL in one history entry.
  const setFolderScope = useCallback((next: string) => {
    setActiveFolder(next)
    const params = filtersToParams(viewRef.current === 'search' ? queryRef.current : '', next, filtersRef.current)
    window.history.pushState(null, '', `#/${viewRef.current}${params.toString() ? `?${params}` : ''}`)
  }, [])

  const clearSearch = useCallback(() => {
    abortRef.current?.abort()
    queryRef.current = ''
    rawResultsRef.current = null
    lastVisualRef.current = null
    window.history.pushState(null, '', '#/search')
    setSearch({ query: '', results: null, loading: false, error: null })
  }, [])

  const scoreBadge = useCallback((r: FileRow) => `${Math.round(((r as SearchResult).score ?? 0) * 100)}%`, [])

  const handlePickFolder = useCallback(async () => {
    try {
      const picked = await api.pickFolder()
      if (picked) await handleAddFolder(picked)
    } catch (e) {
      toast.error(`Folder picker failed: ${(e as Error).message}`)
    }
  }, [handleAddFolder])

  // "Add folder" button: native picker inside Tauri; in browser dev mode
  // there is no picker, so focus the path input instead of doing nothing.
  const handleAddClick = useCallback(() => {
    if (api.isTauri()) void handlePickFolder()
    else folderInputRef.current?.focus()
  }, [handlePickFolder])

  const refreshJobs = useCallback(async () => {
    try {
      setJobs(await api.getJobs())
    } catch { /* next poll retries */ }
  }, [])

  // ------------------------------------------------------------------ model & onboarding

  const handleSwitchModel = useCallback(async (patch: { model: string; device: DeviceId }) => {
    try {
      const r = await api.setModel(patch)
      setSettings(r.settings)
      // flip the active chip immediately; installed flags refresh via the
      // settings-view models poll once the switch job finishes
      setModels((m) => (m ? { ...m, active: r.settings.model, models: m.models.map((x) => ({ ...x, active: x.id === r.settings.model })) } : m))
      toast.success('Model switch queued; re-indexing all folders.')
    } catch (e) {
      toast.error(`Could not switch model: ${(e as Error).message}`)
      throw e
    }
  }, [])

  const handleFinishOnboarding = useCallback(async (choice: OnboardingChoice | null) => {
    try {
      if (choice && (choice.model !== settings?.model || choice.device !== settings?.device)) {
        const r = await api.setModel(choice)
        setSettings(r.settings)
      }
      setSettings(await api.updateSettings({ onboarded: true }))
      return true
    } catch (e) {
      toast.error(`Could not save setup: ${(e as Error).message}`)
      return false
    }
  }, [settings])

  const handlePauseJob = useCallback(async (id: number) => {
    try {
      await api.pauseJob(id)
      toast.success('Indexing paused')
      await refreshJobs()
    } catch (e) {
      toast.error(`Could not pause: ${(e as Error).message}`)
    }
  }, [refreshJobs])

  const handleResumeJob = useCallback(async (id: number) => {
    try {
      await api.resumeJob(id)
      toast.success('Indexing resumed')
      await refreshJobs()
    } catch (e) {
      toast.error(`Could not resume: ${(e as Error).message}`)
    }
  }, [refreshJobs])

  const handleCancelJob = useCallback(async (id: number) => {
    try {
      await api.cancelJob(id)
      const job = jobsRef.current?.find((j) => j.id === id)
      toast.info(job?.type === 'index_folder' ? 'Indexing stopped' : 'Job cancelled')
      await refreshJobs()
    } catch (e) {
      toast.error(`Could not stop: ${(e as Error).message}`)
    }
  }, [refreshJobs])

  const handleRetryJob = useCallback(async (id: number) => {
    try {
      const r = await api.retryJob(id)
      toast.success(`Job re-queued as #${r.job_id}`)
      await refreshJobs()
    } catch (e) {
      toast.error(`Could not retry: ${(e as Error).message}`)
    }
  }, [refreshJobs])

  const handleStopAll = useCallback(async () => {
    try {
      await api.stopIndexing()
      toast.info('Cancellation requested for all jobs')
      await refreshJobs()
    } catch (e) {
      toast.error((e as Error).message)
    }
  }, [refreshJobs])

  const handleReveal = useCallback(async (item: Pick<FileRow, 'image_path'>) => {
    try {
      await api.revealInFolder(item.image_path)
    } catch (e) {
      toast.error(`Could not open folder: ${(e as Error).message}`)
    }
  }, [])

  const handleTrashDone = useCallback((res: TrashResult) => {
    const n = res.trashed.length
    const perm = res.deleted?.length ?? 0
    if (perm > 0) {
      toast.success(`Moved ${n - perm} file${n - perm === 1 ? '' : 's'} to the recycle bin; permanently deleted ${perm} (recycle bin unavailable)`)
    } else {
      toast.success(`Moved ${n} file${n === 1 ? '' : 's'} to the recycle bin`)
    }
    setDupLive((x) => x + 1)
  }, [])

  const handleFolderClick = useCallback((folder: string) => {
    const next = folderRef.current === folder ? '' : folder
    // keep the user in context: an active search stays a scoped search,
    // anything else browses the folder in the library
    const inSearch = viewRef.current === 'search' && queryRef.current
    const v = inSearch ? 'search' : 'library'
    const q = inSearch ? queryRef.current : ''
    setActiveFolder(next)
    const params = filtersToParams(q, next, filtersRef.current)
    window.location.hash = `#/${v}${params.toString() ? `?${params}` : ''}`
  }, [])

  const handleFiltersChange = useCallback((patch: Partial<Filters>) => {
    setFilters((f) => ({ ...f, ...patch }))
  }, [])

  // keep active filters in the URL for the current view (shareable/reload-safe);
  // replaceState because filter tweaks are ephemeral UI state, not history entries
  useEffect(() => {
    // don't rewrite the URL before the initial deep link has been applied
    if (!hashReadyRef.current) return
    const params = filtersToParams(viewRef.current === 'search' ? queryRef.current : '', folderRef.current, filters)
    window.history.replaceState(null, '', `#/${viewRef.current}${params.toString() ? `?${params}` : ''}`)
  }, [filters, view, activeFolder])

  // ------------------------------------------------------------------ settings

  const refreshStorage = useCallback(async () => {
    try {
      setStorage(await api.getStorage())
      setStorageError(null)
    } catch (e) {
      setStorageError(e as Error) // keep the stale stats; the row stays usable
    }
  }, [])

  const [models, setModels] = useState<ModelsResponse | null>(null)
  const modelsRef = useRef<ModelsResponse | null>(null)
  useEffect(() => { modelsRef.current = models }, [models])
  const modelsFetchedAtRef = useRef(0)
  const jobsRef = useRef<Job[] | null>(null)
  const refreshModels = useCallback(async () => {
    try {
      const m = await api.getModels()
      setModels(m)
      modelsRef.current = m
      modelsFetchedAtRef.current = Date.now()
    } catch { /* retried on the next settings visit */ }
  }, [])
  // on the settings view: load the model list, and keep it fresh (throttled) so
  // installed flags clear when a download/switch job finishes even if a status
  // poll was skipped because the window is hidden
  useEffect(() => {
    if (!ready || !status || view !== 'settings') return
    const active = (jobs || []).some((j) =>
      (j.type === 'download_model' || j.type === 'switch_model') &&
      (j.status === 'pending' || j.status === 'running'))
    if (!modelsRef.current || (!active && Date.now() - modelsFetchedAtRef.current > 8000)) {
      refreshModels()
    }
  }, [ready, status, view, jobs, refreshModels])

  const handleDownloadModel = useCallback(async (modelId: string) => {
    try {
      const r = await api.downloadModel(modelId)
      toast.success(r.status === 'already_installed' ? 'Model is already downloaded' : 'Download queued')
      await refreshModels()
    } catch (e) {
      toast.error(`Could not start the download: ${(e as Error).message}`)
    }
  }, [refreshModels])

  const handleDeleteModel = useCallback(async (modelId: string) => {
    try {
      await api.deleteModel(modelId)
      toast.success('Model files deleted')
      await refreshModels()
      await refreshStorage()
    } catch (e) {
      toast.error(`Could not delete the model: ${(e as Error).message}`)
    }
  }, [refreshModels, refreshStorage])

  const handleSaveSettings = useCallback(async (patch: SettingsPatch, opts: { silent?: boolean } = {}) => {
    try {
      const merged = await api.updateSettings(patch)
      setSettings(merged)
      if ('ocr_default' in patch) setOcrOnIndex(merged.ocr_default)
      if ('search_hybrid_default' in patch) setUseHybrid(merged.search_hybrid_default)
      // debounced slider saves stay silent so dragging doesn't stack toasts
      if (!opts.silent) toast.success('Settings saved')
    } catch (e) {
      toast.error(`Could not save settings: ${(e as Error).message}`)
    }
  }, [])

  const handleThemeChange = useCallback((v: ThemePref) => {
    setThemePref(v)
    setThemePrefState(v)
  }, [])

  const handleCompact = useCallback(async () => {
    try {
      await api.compactIndex()
      toast.success('Index rebuild queued')
    } catch (e) {
      toast.error(`Could not queue the rebuild: ${(e as Error).message}`)
    }
  }, [])

  const handleReset = useCallback(async () => {
    try {
      await api.resetIndex()
      toast.success('Index cleared; registered folders are kept')
      await refreshStorage()
    } catch (e) {
      toast.error(`Could not clear the index: ${(e as Error).message}`)
    }
  }, [refreshStorage])

  const handleFactoryReset = useCallback(async () => {
    try {
      await api.factoryReset()
      toast.success('Everything was reset; first-run setup will show again')
      // reload so every piece of local state is rebuilt from the wiped backend
      // and the onboarding flow takes over (settings are back to defaults)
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

  // Dragging an image that is already inside the app must not trigger visual
  // search — that feature is for files dragged in from outside the app.
  const internalDragRef = useRef(false)

  const onDragStart = () => { internalDragRef.current = true }
  const onDragEnd = () => { internalDragRef.current = false; dragDepthRef.current = 0; setIsDragging(false) }
  // dragenter/dragleave fire for every child crossed, so track depth instead
  // of toggling on leave — otherwise the overlay flickers while dragging over
  const onDragEnter = (e: ReactDragEvent<HTMLDivElement>) => {
    e.preventDefault()
    if (!indexed || internalDragRef.current) return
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
    if (!indexed) {
      toast.info('Index a folder first, then drop an image to find similar ones')
      return
    }
    const files = Array.from(e.dataTransfer.files || [])
    const file = files.find((f) => f.type.startsWith('image/'))
    if (!file) {
      if (files.length > 0) toast.error('Drop an image file to find similar images')
      return
    }
    if (files.length > 1) toast.info('Only the first image was used for visual search')
    handleVisualSearch(file)
  }

  // ------------------------------------------------------------------ render

  // First boot: a fullscreen "setting things up" screen is the only thing
  // shown until the local backend answers -- no app shell, no skeletons.
  if (!ready && !fatal) {
    return (
      <>
        <BootScreen />
        <Toaster theme={resolveTheme(themePref)} richColors closeButton position="top-right" />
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
        <Toaster theme={resolveTheme(themePref)} richColors closeButton position="top-right" />
      </>
    )
  }

  // Backend is up but settings haven't landed yet: keep the boot screen for a
  // beat so an already-onboarded user doesn't see the setup flow flash by.
  // The error variant only applies once the backend has actually answered
  // (status != null); before that a failed settings load is just the backend
  // still starting, so keep showing the loading screen.
  if (!settingsLoaded && !(settingsError && status)) {
    return (
      <>
        <BootScreen phase="settings" />
        <Toaster theme={resolveTheme(themePref)} richColors closeButton position="top-right" />
      </>
    )
  }
  if (!settings && settingsError) {
    return (
      <>
        <BootScreen error={settingsError} onRetry={() => setSettingsRetry((t) => t + 1)} />
        <Toaster theme={resolveTheme(themePref)} richColors closeButton position="top-right" />
      </>
    )
  }

  // First-run setup is fullscreen too: the app shell only appears after the
  // flow is completed or skipped.
  const showOnboarding = ready && !fatal && !!settings && !settings.onboarded
  if (showOnboarding) {
    return (
      <div className="onboard-full">
        <OnboardingFlow
          hardware={onboardHw}
          current={{ model: settings.model, device: settings.device }}
          onChooseFolders={handleAddClick}
          onFinish={handleFinishOnboarding}
        />
        <Toaster theme={resolveTheme(themePref)} richColors closeButton position="top-right" />
      </div>
    )
  }

  const folders = status?.indexed_folders || []
  const numImages = status?.num_images || 0

  const activeJobs = (jobs || []).filter((j) => j.status === 'pending' || j.status === 'running')
  const runningJob = activeJobs.find((j) => j.status === 'running')
  let statusText = 'Idle'
  if (runningJob) {
    const verb = runningJob.phase === 'paused' ? 'Paused' : 'Indexing'
    statusText = runningJob.total > 0
      ? `${verb} ${runningJob.processed}/${runningJob.total}`
      : verb
  } else if (activeJobs.length > 0) {
    statusText = `${activeJobs.length} queued`
  }

  const openItem = (items: FileRow[], item: FileRow) => {
    const kind = item.kind || 'image'
    if (kind === 'pdf' || kind === 'doc') {
      setDocViewer(item)
      return
    }
    const imgs = items.filter((x) => (x.kind || 'image') === 'image')
    setLightbox({ items: imgs, index: Math.max(0, imgs.indexOf(item)) })
  }

  const folderName = (f: string) => f.split(/[\\/]/).filter(Boolean).pop() || f

  const searchBody = () => {
    if (!status) {
      return (
        <div>
          <div className="gallery-head"><h1 className="gallery-title">Search</h1></div>
          <Gallery items={[]} loading skeletonCount={24} />
        </div>
      )
    }
    if (!indexed) {
      // first-run setup is fullscreen (handled above); here it's just the
      // "nothing indexed yet" empty state
      return <OnboardingEmpty onChooseFolders={handleAddClick} />
    }
    return (
      <>
        <ErrorBanner
          error={search.error}
          onRetry={() => {
            if (search.query) runSearch(search.query)
            else if (lastVisualRef.current?.kind === 'file') handleVisualSearch(lastVisualRef.current.file)
            else if (lastVisualRef.current?.kind === 'similar') handleSimilar({ image_path: lastVisualRef.current.path })
          }}
          onDismiss={() => setSearch((s) => ({ ...s, error: null }))}
        />
        {search.loading && !search.results && <Gallery items={[]} loading skeletonCount={24} />}
        {!search.loading && search.results && search.results.length === 0 && (
          search.query
            ? <NoResults query={search.query} onClear={clearSearch} />
            : <NoSimilarResults onPickImage={() => fileInputRef.current?.click()} />
        )}
        {search.results && search.results.length > 0 && (
          <Gallery
            items={search.results}
            loading={false}
            onOpen={(item) => openItem(search.results ?? [], item)}
            onSimilar={handleSimilar}
            onReveal={handleReveal}
            badgeFor={scoreBadge}
          />
        )}
        {!search.loading && !search.results && (
          <SearchIdle onPickImage={() => fileInputRef.current?.click()} />
        )}
      </>
    )
  }

  const libraryBody = () => {
    if (!status) {
      return (
        <>
          <div className="gallery-head">
            <h1 className="gallery-title">Library</h1>
            <span className="gallery-sub">{'loading\u2026'}</span>
          </div>
          <Gallery items={[]} loading skeletonCount={24} />
        </>
      )
    }
    return (
    <>
      <div className="gallery-head">
        <h1 className="gallery-title">Library</h1>
        <span className="gallery-sub">
          {library.loading && library.files.length === 0 ? 'loading\u2026' : `${library.total.toLocaleString()} files`}
        </span>
        {activeFolder && (
          <Chip label={`Folder: ${folderName(activeFolder)}`} onClear={() => setFolderScope('')} />
        )}
        {filters.month && <Chip label={monthLabel(filters.month)} onClear={() => handleFiltersChange({ month: '' })} />}
        {filters.kind && (
          <Chip label={filters.kind === 'doc' ? 'Documents' : 'Images'} onClear={() => handleFiltersChange({ kind: '' })} />
        )}
      </div>
      <ErrorBanner error={library.error} onRetry={() => setLibRefresh((x) => x + 1)} onDismiss={() => setLibrary((l) => ({ ...l, error: null }))} />
      {library.files.length === 0 && !library.loading && !library.error && (libFolder || libMonth || libKind) && (
        <EmptyState icon={<Search size={26} />} title="No files match these filters">
          Try removing a filter or choosing another folder.
        </EmptyState>
      )}
      {library.files.length === 0 && !library.loading && !library.error && !libFolder && !libMonth && !libKind && (
        <OnboardingEmpty onChooseFolders={handleAddClick} />
      )}
      <Gallery
        items={library.files}
        label="Files"
        loading={library.loading && library.files.length === 0}
        skeletonCount={24}
        onOpen={(item) => openItem(library.files, item)}
        onSimilar={handleSimilar}
        onReveal={handleReveal}
      />
      {library.files.length > 0 && library.files.length < library.total && (
        <div className="load-more-row">
          <button type="button" className="btn" onClick={loadMore} disabled={library.loading || loadingMore}>
            {loadingMore ? 'Loading\u2026' : `Load more (${library.files.length}/${library.total.toLocaleString()})`}
          </button>
        </div>
      )}
    </>
    )
  }

  return (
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

      <Sidebar
        view={view}
        onNavigate={navigate}
        numImages={numImages}
        numFolders={folders.length}
        folders={folders}
        onAddFolder={handleAddFolder}
        onAddClick={handleAddClick}
        onRemoveFolder={handleRemoveFolder}
        folderInput={folderInput}
        setFolderInput={setFolderInput}
        folderInputRef={folderInputRef}
        ocrOnIndex={ocrOnIndex}
        setOcrOnIndex={setOcrOnIndex}
        activeJobs={activeJobs.length}
        activeFolder={activeFolder}
        onFolderClick={handleFolderClick}
      />

      <header className="topbar">
        <SearchBar
          initialQuery={search.query}
          disabled={!ready || !indexed}
          onSearch={runSearch}
          onClear={clearSearch}
        />
        <div className="topbar-end">
          <SearchFilters
            key={view} // reset popover state when switching views
            folders={folders}
            months={months}
            value={{ folder: activeFolder, ...filters }}
            onChange={(patch: Partial<SearchFilterValues>) => {
              const { folder, ...rest } = patch
              if ('folder' in patch) setFolderScope(folder ?? '')
              if (Object.keys(rest).length > 0) handleFiltersChange(rest)
            }}
          />
          <div className="topbar-right">
            <button
              type="button"
              className="btn btn-sm"
              title="Search by image: pick a photo to find similar ones"
              onClick={() => fileInputRef.current?.click()}
              disabled={!indexed}
            >
              <ImagePlus size={13} />
              By image
            </button>
            <label className="switch" title="Also match text found inside images (OCR)">
              <input
                type="checkbox"
                checked={useHybrid}
                onChange={(e) => {
                  const v = e.target.checked
                  setUseHybrid(v)
                  if (search.query) runSearch(search.query, { hybrid: v })
                }}
              />
              <span className="switch-track" aria-hidden="true" />
              Match text in images
            </label>
            <div>
              <button
                type="button"
                className={`index-status ${runningJob ? 'active' : ''}`}
                onClick={() => navigate('activity')}
                title="View indexing activity"
              >
                {statusText}
              </button>
            </div>
          </div>
        </div>
      </header>

      <main className="main" id="main" tabIndex={-1}>
        {backendDown && (
          <ErrorBanner
            error={{ message: "The local server isn't responding right now. It runs inside this app, so restart Sightline to bring it back (in dev mode, restart the backend). Indexing and saving pause until then." }}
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
        {view === 'search' && (
          <>
            {(search.query || search.results) && (
              <div className="gallery-head">
                <h1 className="gallery-title">
                  {search.query ? `Results for \u201C${search.query}\u201D` : 'Similar images'}
                </h1>
                <span className="gallery-sub">
                  {search.loading && !search.results
                    ? 'searching\u2026'
                    : (() => {
                        const n = search.results?.length ?? 0
                        return `${n} ${n === 1 ? 'match' : 'matches'}`
                      })()}
                </span>
                {activeFolder && (
                  <Chip label={`Folder: ${folderName(activeFolder)}`} onClear={() => setFolderScope('')} />
                )}
                {filters.month && <Chip label={monthLabel(filters.month)} onClear={() => handleFiltersChange({ month: '' })} />}
                {filters.kind && (
                  <Chip label={filters.kind === 'doc' ? 'Documents' : 'Images'} onClear={() => handleFiltersChange({ kind: '' })} />
                )}
                {filters.min > 0 && <Chip label={`at least ${filters.min}% match`} onClear={() => handleFiltersChange({ min: 0 })} />}
                {filters.sort === 'date' && <Chip label="newest first" onClear={() => handleFiltersChange({ sort: 'relevance' })} />}
              </div>
            )}
            {searchBody()}
          </>
        )}
        {view === 'library' && libraryBody()}
        {view === 'timeline' && (
          <Timeline
            onOpen={(items, item) => openItem(items, item)}
            onSimilar={handleSimilar}
            onReveal={handleReveal}
          />
        )}
        {view === 'duplicates' && (
          <Duplicates
            live={dupLive}
            onOpen={(files, item) => openItem(files, item)}
            onReveal={handleReveal}
            onTrashDone={handleTrashDone}
          />
        )}
        {view === 'locations' && (
          <Locations
            onOpen={(items, item) => openItem(items, item)}
            onSimilar={handleSimilar}
            onReveal={handleReveal}
          />
        )}
        {view === 'activity' && (
          <Activity
            jobs={jobs}
            onPause={handlePauseJob}
            onResume={handleResumeJob}
            onCancel={handleCancelJob}
            onRetry={handleRetryJob}
            onStopAll={handleStopAll}
          />
        )}
        {view === 'settings' && (
          <Settings
            settings={settings}
            settingsError={settingsError}
            onRetrySettings={() => setSettingsRetry((x) => x + 1)}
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
          />
        )}
      </main>

      <div className="visually-hidden" aria-live="polite">{liveMsg}</div>

      {lightbox && (
        <Lightbox
          items={lightbox.items}
          index={lightbox.index}
          onClose={() => setLightbox(null)}
          onNavigate={(i) => setLightbox((l) => (l ? { ...l, index: i } : l))}
          onSimilar={(item) => { setLightbox(null); handleSimilar(item) }}
          onReveal={handleReveal}
        />
      )}

      {docViewer && (
        <DocumentView
          item={docViewer}
          onClose={() => setDocViewer(null)}
          onReveal={handleReveal}
        />
      )}

      <Toaster theme={resolveTheme(themePref)} richColors closeButton position="top-right" />
    </div>
  )
}
