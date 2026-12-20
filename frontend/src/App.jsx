import { useCallback, useEffect, useRef, useState } from 'react'
import { Search } from 'lucide-react'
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
import Settings from './components/Settings'
import { OnboardingEmpty, OnboardingFlow, NoResults, SearchIdle, BackendDown, ErrorBanner, EmptyState } from './components/States'
import * as api from './api'
import { getThemePref, setThemePref, resolveTheme } from './theme'

const VIEWS = ['search', 'library', 'timeline', 'duplicates', 'locations', 'activity', 'settings']
const DEFAULT_FILTERS = { tag: '', month: '', kind: '', sort: 'relevance', min: 0 }

function parseHash() {
  const h = window.location.hash.replace(/^#\/?/, '')
  const [v, qs] = h.split('?')
  const p = new URLSearchParams(qs || '')
  return {
    view: VIEWS.includes(v) ? v : 'search',
    q: p.get('q') || '',
    folder: p.get('folder') || '',
    filters: {
      tag: p.get('tag') || '',
      month: p.get('month') || '',
      kind: p.get('kind') || '',
      sort: p.get('sort') || 'relevance',
      min: p.get('min') ? Number(p.get('min')) : 0,
    },
  }
}

function filtersToParams(q, folder, filters) {
  const p = new URLSearchParams()
  if (q) p.set('q', q)
  if (folder) p.set('folder', folder)
  if (filters.tag) p.set('tag', filters.tag)
  if (filters.month) p.set('month', filters.month)
  if (filters.kind) p.set('kind', filters.kind)
  if (filters.sort !== 'relevance') p.set('sort', filters.sort)
  if (filters.min > 0) p.set('min', String(filters.min))
  return p
}

function Chip({ label, onClear }) {
  return (
    <span className="filter-chip">
      {label}
      <button type="button" className="icon-btn" aria-label={`Remove filter ${label}`} onClick={onClear}>&times;</button>
    </span>
  )
}

function applyFilters(results, f) {
  let out = results
  if (f.tag) out = out.filter((r) => (r.tags || []).includes(f.tag))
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
  const [fatal, setFatal] = useState(null)
  const [status, setStatus] = useState(null)
  const statusRef = useRef(null)
  useEffect(() => { statusRef.current = status }, [status])
  const [jobs, setJobs] = useState(null)
  const [tags, setTags] = useState([])
  const [view, setView] = useState(() => parseHash().view)
  const [activeTag, setActiveTag] = useState(null)
  const [activeFolder, setActiveFolder] = useState('')
  const [filters, setFilters] = useState(DEFAULT_FILTERS)
  const [months, setMonths] = useState([])
  const [docViewer, setDocViewer] = useState(null)
  const [folderInput, setFolderInput] = useState('')
  const [ocrOnIndex, setOcrOnIndex] = useState(true)
  const [settings, setSettings] = useState(null)
  const [storage, setStorage] = useState(null)
  const [hardware, setHardware] = useState(null)
  const hardwareRef = useRef(null)
  const [themePref, setThemePrefState] = useState(getThemePref())
  const [useHybrid, setUseHybrid] = useState(true)
  const [search, setSearch] = useState({ query: '', results: null, loading: false, error: null })
  const [library, setLibrary] = useState({ files: [], total: 0, loading: false, error: null })
  const [lightbox, setLightbox] = useState(null) // { items, index }
  const [dupLive, setDupLive] = useState(0)
  const [isDragging, setIsDragging] = useState(false)
  const [liveMsg, setLiveMsg] = useState('')
  const abortRef = useRef(null)
  const lastCountRef = useRef(-1)
  const queryRef = useRef('')
  const readyRef = useRef(false)
  const runSearchRef = useRef(null)
  const settingsRef = useRef(null)
  const filtersRef = useRef(filters)
  const folderRef = useRef(activeFolder)

  useEffect(() => { filtersRef.current = filters }, [filters])
  useEffect(() => { folderRef.current = activeFolder }, [activeFolder])
  const viewRef = useRef(view)
  useEffect(() => { viewRef.current = view }, [view])

  const navigate = useCallback((v) => {
    if (VIEWS.includes(v)) window.location.hash = `#/${v}`
  }, [])

  useEffect(() => { readyRef.current = ready }, [ready])

  // hash routing; the search query lives in the hash so searches are
  // shareable and back/forward steps through them
  useEffect(() => {
    const applyHash = (run) => {
      const { view: v, q, folder, filters: f } = parseHash()
      setView(v)
      setActiveFolder(folder)
      setFilters(f)
      if (run && v === 'search' && q && q !== queryRef.current && readyRef.current) {
        runSearchRef.current?.(q, { folder, filters: f })
      }
    }
    const onHash = () => applyHash(true)
    window.addEventListener('hashchange', onHash)
    // initial deep link, once the API token is available
    const iv = setInterval(() => {
      if (readyRef.current) {
        clearInterval(iv)
        applyHash(true)
      }
    }, 500)
    return () => { window.removeEventListener('hashchange', onHash); clearInterval(iv) }
  }, [])

  const connect = useCallback(async () => {
    await api.initApi()
    setReady(true)
    setFatal(null)
  }, [])

  // initial connect
  useEffect(() => {
    connect().catch((e) => setFatal(e))
  }, [connect])

  // load persisted settings + storage stats once the backend is reachable;
  // search/indexing defaults initialize from them exactly once. Re-runs when
  // the view changes so opening Settings retries after a backend restart.
  const settingsLoadedRef = useRef(false)
  useEffect(() => {
    if (!ready) return
    let cancelled = false
    if (!settingsLoadedRef.current) {
      api.getSettings()
        .then((s) => {
          if (cancelled) return
          settingsLoadedRef.current = true
          setSettings(s)
          setOcrOnIndex(s.ocr_default)
          setUseHybrid(s.search_hybrid_default)
        })
        .catch(() => {})
    }
    if (view === 'settings') {
      api.getStorage()
        .then((s) => { if (!cancelled) setStorage(s) })
        .catch(() => {})
    }
    if (!hardwareRef.current) {
      api.getHardware()
        .then((h) => { if (!cancelled) { hardwareRef.current = h; setHardware(h) } })
        .catch(() => {})
    }
    return () => { cancelled = true }
  }, [ready, view])

  // poll status + jobs (local, cheap); refresh tags when the index size changes.
  // Deps are [ready] only: including `status` re-subscribed every tick and the
  // cleanup flag cancelled the in-flight tags/timeline fetch before it landed.
  useEffect(() => {
    if (!ready) return
    let cancelled = false
    const tick = async () => {
      try {
        const [s, j] = await Promise.all([api.getStatus(), api.getJobs()])
        if (cancelled) return
        setStatus(s)
        setJobs(j)
        setFatal(null)
        if (s.num_images !== lastCountRef.current) {
          try {
            const [t, tl] = await Promise.all([api.getTags(), api.getTimeline()])
            if (cancelled) return
            setTags(t)
            setMonths(tl.map((b) => b.ym))
            lastCountRef.current = s.num_images // only mark as loaded on success
          } catch { /* leave lastCountRef unchanged so the next tick retries */ }
        }
      } catch (e) {
        if (!cancelled && !statusRef.current) setFatal(e)
      }
    }
    tick()
    const iv = setInterval(tick, 2500)
    return () => { cancelled = true; clearInterval(iv) }
  }, [ready])

  // ------------------------------------------------------------------ search

  const runSearch = useCallback(async (query, opts = {}) => {
    abortRef.current?.abort()
    const ac = new AbortController()
    abortRef.current = ac
    queryRef.current = query
    const hybrid = opts.hybrid ?? useHybrid
    const folder = opts.folder !== undefined ? opts.folder : folderRef.current
    const f = opts.filters || filtersRef.current
    // pushState (not location.hash) so this doesn't re-trigger the hashchange handler
    const params = filtersToParams(query, folder, f)
    window.history.pushState(null, '', `#/search${params.toString() ? `?${params}` : ''}`)
    setView('search')
    setSearch((s) => ({ ...s, query, loading: true, error: null }))
    try {
      let results = await api.search(query, {
        topK: settingsRef.current?.search_top_k ?? 300,
        useHybrid: hybrid,
        folderPaths: folder ? [folder] : null,
        signal: ac.signal,
      })
      results = applyFilters(results, f)
      setSearch({ query, results, loading: false, error: null })
      setLiveMsg(`${results.length} result${results.length === 1 ? '' : 's'} for \u201C${query}\u201D`)
    } catch (e) {
      if (e.name === 'AbortError') return
      setSearch((s) => ({ ...s, loading: false, error: e }))
    }
  }, [useHybrid])

  // re-run the current search when filters or the folder scope change
  useEffect(() => {
    if (ready && view === 'search' && queryRef.current) runSearchRef.current?.(queryRef.current)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters, activeFolder, ready])

  useEffect(() => { runSearchRef.current = runSearch }, [runSearch])
  useEffect(() => { settingsRef.current = settings }, [settings])

  const handleVisualSearch = useCallback(async (file) => {
    queryRef.current = ''
    navigate('search')
    setSearch({ query: '', results: null, loading: true, error: null })
    try {
      const results = await api.searchImageFile(file, { topK: 100 })
      setSearch({ query: '', results, loading: false, error: null })
      setLiveMsg(`${results.length} visually similar images`)
      toast.success(`Found ${results.length} visually similar image${results.length === 1 ? '' : 's'}`)
    } catch (e) {
      setSearch({ query: '', results: null, loading: false, error: e })
      toast.error(`Visual search failed: ${e.message}`)
    }
  }, [navigate])

  const handleSimilar = useCallback(async (item) => {
    queryRef.current = ''
    navigate('search')
    setSearch((s) => ({ ...s, query: '', loading: true, error: null }))
    try {
      const results = await api.searchSimilar(item.image_path, { topK: 100 })
      setSearch({ query: '', results, loading: false, error: null })
      setLiveMsg(`${results.length} images similar to ${item.image_path}`)
    } catch (e) {
      setSearch((s) => ({ ...s, loading: false, error: e }))
      toast.error(`Similar search failed: ${e.message}`)
    }
  }, [navigate])

  // ------------------------------------------------------------------ library

  const libTag = activeTag || filters.tag || null
  const libFolder = activeFolder || null
  const libMonth = filters.month || null
  const libKind = filters.kind || null

  useEffect(() => {
    if (!ready || view !== 'library') return
    const ac = new AbortController()
    setLibrary((l) => ({ ...l, loading: true, error: null }))
    api.listFiles({ folder: libFolder, tag: libTag, month: libMonth, kind: libKind, limit: 200, offset: 0, signal: ac.signal })
      .then((r) => setLibrary({ files: r.files, total: r.total, loading: false, error: null }))
      .catch((e) => { if (e.name !== 'AbortError') setLibrary((l) => ({ ...l, loading: false, error: e })) })
    return () => ac.abort()
  }, [ready, view, libTag, libFolder, libMonth, libKind])

  const loadMore = useCallback(async () => {
    try {
      const r = await api.listFiles({ folder: libFolder, tag: libTag, month: libMonth, kind: libKind, limit: 200, offset: library.files.length })
      setLibrary((l) => ({ ...l, files: [...l.files, ...r.files], total: r.total }))
    } catch (e) {
      toast.error(`Could not load more: ${e.message}`)
    }
  }, [libTag, libFolder, libMonth, libKind, library.files.length])

  // ------------------------------------------------------------------ actions

  const handleAddFolder = useCallback(async (path, ocr = true) => {
    try {
      await api.indexFolder(path, ocr)
      setFolderInput('')
      toast.success('Indexing started in the background')
      // adding a folder completes the first-run setup
      api.updateSettings({ onboarded: true }).then(setSettings).catch(() => {})
    } catch (e) {
      toast.error(`Could not index folder: ${e.message}`)
    }
  }, [])

  const handleRemoveFolder = useCallback(async (folder) => {
    try {
      await api.removeFolder(folder)
      toast.success('Folder removed from the index')
    } catch (e) {
      toast.error(`Could not remove folder: ${e.message}`)
    }
  }, [])

  const handlePickFolder = useCallback(async () => {
    try {
      const picked = await api.pickFolder()
      if (picked) await handleAddFolder(picked)
    } catch (e) {
      toast.error(`Folder picker failed: ${e.message}`)
    }
  }, [handleAddFolder])

  const refreshJobs = useCallback(async () => {
    try {
      setJobs(await api.getJobs())
    } catch { /* next poll retries */ }
  }, [])

  // ------------------------------------------------------------------ model & onboarding

  const handleSwitchModel = useCallback(async (patch) => {
    try {
      const r = await api.setModel(patch)
      setSettings(r.settings)
      toast.success('Model switch queued — all folders will be re-indexed with the new model')
    } catch (e) {
      toast.error(`Could not switch model: ${e.message}`)
      throw e
    }
  }, [])

  const handleFinishOnboarding = useCallback(async (choice) => {
    try {
      if (choice && (choice.model !== settings?.model || choice.device !== settings?.device)) {
        const r = await api.setModel(choice)
        setSettings(r.settings)
      }
      setSettings(await api.updateSettings({ onboarded: true }))
    } catch (e) {
      toast.error(`Could not save setup: ${e.message}`)
    }
  }, [settings])

  const handlePauseJob = useCallback(async (id) => {
    try {
      await api.pauseJob(id)
      toast.success('Indexing paused')
      await refreshJobs()
    } catch (e) {
      toast.error(`Could not pause: ${e.message}`)
    }
  }, [refreshJobs])

  const handleResumeJob = useCallback(async (id) => {
    try {
      await api.resumeJob(id)
      toast.success('Indexing resumed')
      await refreshJobs()
    } catch (e) {
      toast.error(`Could not resume: ${e.message}`)
    }
  }, [refreshJobs])

  const handleCancelJob = useCallback(async (id) => {
    try {
      await api.cancelJob(id)
      toast.info('Indexing stopped')
      await refreshJobs()
    } catch (e) {
      toast.error(`Could not stop: ${e.message}`)
    }
  }, [refreshJobs])

  const handleStopAll = useCallback(async () => {
    try {
      await api.stopIndexing()
      toast.info('Stopping all indexing')
      await refreshJobs()
    } catch (e) {
      toast.error(e.message)
    }
  }, [refreshJobs])

  const handleReveal = useCallback(async (item) => {
    try {
      await api.revealInFolder(item.image_path)
    } catch (e) {
      toast.error(`Could not open folder: ${e.message}`)
    }
  }, [])

  const handleTrashDone = useCallback((n) => {
    toast.success(`Moved ${n} file${n === 1 ? '' : 's'} to the recycle bin`)
    setDupLive((x) => x + 1)
  }, [])

  const handleTagClick = useCallback((tag) => {
    setActiveTag(tag)
    if (tag) navigate('library')
  }, [navigate])

  const handleFolderClick = useCallback((folder) => {
    const next = folderRef.current === folder ? '' : folder
    setActiveFolder(next)
    navigate('library')
    // keep the scope in the URL so it survives reload and is shareable;
    // pushState after navigate — the queued hashchange then reads this URL
    const p = new URLSearchParams()
    if (next) p.set('folder', next)
    window.history.pushState(null, '', `#/library${p.toString() ? `?${p}` : ''}`)
  }, [navigate])

  const handleFiltersChange = useCallback((patch) => {
    setFilters((f) => {
      const next = { ...f, ...patch }
      // keep active filters in the URL for the current view (shareable/reload-safe)
      const params = filtersToParams(viewRef.current === 'search' ? queryRef.current : '', folderRef.current, next)
      window.history.pushState(null, '', `#/${viewRef.current}${params.toString() ? `?${params}` : ''}`)
      return next
    })
  }, [])

  // ------------------------------------------------------------------ settings

  const refreshStorage = useCallback(async () => {
    try {
      setStorage(await api.getStorage())
    } catch { /* keep the stale stats; the row stays usable */ }
  }, [])

  const handleSaveSettings = useCallback(async (patch) => {
    try {
      const merged = await api.updateSettings(patch)
      setSettings(merged)
      if ('ocr_default' in patch) setOcrOnIndex(merged.ocr_default)
      if ('search_hybrid_default' in patch) setUseHybrid(merged.search_hybrid_default)
      toast.success('Settings saved')
    } catch (e) {
      toast.error(`Could not save settings: ${e.message}`)
    }
  }, [])

  const handleThemeChange = useCallback((v) => {
    setThemePref(v)
    setThemePrefState(v)
  }, [])

  const handleCompact = useCallback(async () => {
    try {
      await api.compactIndex()
      toast.success('Compaction queued')
    } catch (e) {
      toast.error(`Could not queue compaction: ${e.message}`)
    }
  }, [])

  const handleReset = useCallback(async () => {
    try {
      await api.resetIndex()
      toast.success('Index cleared; registered folders are kept')
      await refreshStorage()
    } catch (e) {
      toast.error(`Could not clear the index: ${e.message}`)
    }
  }, [refreshStorage])

  const handleOpenDataDir = useCallback(async () => {
    if (!storage?.data_dir) return
    try {
      await api.showInFolder(storage.data_dir)
    } catch (e) {
      toast.error(`Could not open the data folder: ${e.message}`)
    }
  }, [storage])

  // ------------------------------------------------------------------ drag & drop

  const indexed = Boolean(status?.indexed)

  const onDragOver = (e) => {
    e.preventDefault()
    if (indexed) setIsDragging(true)
  }
  const onDrop = (e) => {
    e.preventDefault()
    setIsDragging(false)
    const file = e.dataTransfer.files?.[0]
    if (file && file.type.startsWith('image/')) handleVisualSearch(file)
    else if (file) toast.error('Drop an image file to search by image')
  }

  // ------------------------------------------------------------------ render

  if (fatal && !status) {
    return (
      <main className="main" style={{ display: 'grid', placeItems: 'center' }}>
        <BackendDown onRetry={connect} />
        <Toaster theme={resolveTheme(themePref)} richColors closeButton position="top-right" />
      </main>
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

  const openItem = (items, item) => {
    const kind = item.kind || 'image'
    if (kind === 'pdf' || kind === 'doc') {
      setDocViewer(item)
      return
    }
    const imgs = items.filter((x) => (x.kind || 'image') === 'image')
    setLightbox({ items: imgs, index: Math.max(0, imgs.indexOf(item)) })
  }

  const folderName = (f) => f.split(/[\\/]/).filter(Boolean).pop() || f

  const searchBody = () => {
    if (!indexed) {
      return settings && !settings.onboarded ? (
        <OnboardingFlow
          hardware={hardware}
          current={{ model: settings.model, device: settings.device }}
          onChooseFolders={handlePickFolder}
          onFinish={handleFinishOnboarding}
        />
      ) : <OnboardingEmpty onChooseFolders={handlePickFolder} />
    }
    return (
      <>
        <ErrorBanner error={search.error} onRetry={() => search.query && runSearch(search.query)} onDismiss={() => setSearch((s) => ({ ...s, error: null }))} />
        {search.loading && !search.results && <Gallery items={[]} loading skeletonCount={24} />}
        {!search.loading && search.results && search.results.length === 0 && (
          <NoResults query={search.query} onClear={() => {
            queryRef.current = ''
            window.history.pushState(null, '', '#/search')
            setSearch({ query: '', results: null, loading: false, error: null })
          }} />
        )}
        {search.results && search.results.length > 0 && (
          <Gallery
            items={search.results}
            loading={false}
            onOpen={(item) => openItem(search.results, item)}
            onSimilar={handleSimilar}
            onReveal={handleReveal}
            badgeFor={(r) => `${Math.round(r.score * 100)}%`}
          />
        )}
        {!search.loading && !search.results && <SearchIdle />}
      </>
    )
  }

  const libraryBody = () => (
    <>
      <div className="gallery-head">
        <h1 className="gallery-title">{activeTag ? `Tagged \u201C${activeTag}\u201D` : 'Library'}</h1>
        <span className="gallery-sub">
          {library.loading && library.files.length === 0 ? 'loading\u2026' : `${library.total.toLocaleString()} files`}
        </span>
        {activeFolder && (
          <Chip label={`Folder: ${folderName(activeFolder)}`} onClear={() => setActiveFolder('')} />
        )}
        {activeTag && (
          <Chip label={activeTag} onClear={() => setActiveTag(null)} />
        )}
        {filters.tag && !activeTag && <Chip label={filters.tag} onClear={() => handleFiltersChange({ tag: '' })} />}
        {filters.month && <Chip label={filters.month} onClear={() => handleFiltersChange({ month: '' })} />}
        {filters.kind && (
          <Chip label={filters.kind === 'doc' ? 'Documents' : 'Images'} onClear={() => handleFiltersChange({ kind: '' })} />
        )}
      </div>
      <ErrorBanner error={library.error} onRetry={() => setActiveTag(activeTag)} onDismiss={() => setLibrary((l) => ({ ...l, error: null }))} />
      {library.files.length === 0 && !library.loading && !library.error && (libTag || libFolder || libMonth || libKind) && (
        <EmptyState icon={<Search size={26} />} title="No files match these filters">
          Try removing a filter or choosing another folder.
        </EmptyState>
      )}
      {library.files.length === 0 && !library.loading && !library.error && !libTag && !libFolder && !libMonth && !libKind && (
        settings && !settings.onboarded ? (
          <OnboardingFlow
            hardware={hardware}
            current={{ model: settings.model, device: settings.device }}
            onChooseFolders={handlePickFolder}
            onFinish={handleFinishOnboarding}
          />
        ) : (
          <OnboardingEmpty onChooseFolders={handlePickFolder} />
        )
      )}
      <Gallery
        items={library.files}
        loading={library.loading && library.files.length === 0}
        skeletonCount={24}
        onOpen={(item) => openItem(library.files, item)}
        onSimilar={handleSimilar}
        onReveal={handleReveal}
      />
      {library.files.length > 0 && library.files.length < library.total && (
        <div className="load-more-row">
          <button type="button" className="btn" onClick={loadMore} disabled={library.loading}>
            {library.loading ? 'Loading\u2026' : `Load more (${library.files.length}/${library.total.toLocaleString()})`}
          </button>
        </div>
      )}
    </>
  )

  return (
    <div className="app" onDragOver={onDragOver} onDragLeave={() => setIsDragging(false)} onDrop={onDrop}>
      <a className="skip-link" href="#main">Skip to content</a>

      <Sidebar
        view={view}
        onNavigate={navigate}
        numImages={numImages}
        numFolders={folders.length}
        folders={folders}
        onAddFolder={handleAddFolder}
        onRemoveFolder={handleRemoveFolder}
        folderInput={folderInput}
        setFolderInput={setFolderInput}
        ocrOnIndex={ocrOnIndex}
        setOcrOnIndex={setOcrOnIndex}
        tags={tags}
        activeTag={activeTag}
        onTagClick={handleTagClick}
        activeJobs={activeJobs.length}
        activeFolder={activeFolder}
        onFolderClick={handleFolderClick}
      />

      <header className="topbar">
        <SearchBar
          initialQuery={search.query}
          disabled={!ready || !indexed}
          onSearch={runSearch}
        />
        <SearchFilters
          key={view} // reset popover state when switching views
          folders={folders}
          tags={tags}
          months={months}
          value={{ folder: activeFolder, ...filters }}
          onChange={(patch) => {
            const { folder, ...rest } = patch
            if ('folder' in patch) setActiveFolder(folder)
            if (Object.keys(rest).length > 0) handleFiltersChange(rest)
          }}
        />
        <div className="topbar-right">
          <label className="switch" title="Also match text found inside images (OCR)">
            <input
              type="checkbox"
              checked={useHybrid}
              onChange={(e) => {
                const v = e.target.checked
                setUseHybrid(v)
                if (search.query) runSearch(search.query, v)
              }}
            />
            <span className="switch-track" aria-hidden="true" />
            Text match
          </label>
          <div role="status">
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
      </header>

      <main className="main" id="main" tabIndex={-1}>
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
                  {search.loading ? 'searching\u2026' : `${search.results?.length ?? 0} results`}
                </span>
                {activeFolder && (
                  <Chip label={`Folder: ${folderName(activeFolder)}`} onClear={() => setActiveFolder('')} />
                )}
                {filters.tag && <Chip label={filters.tag} onClear={() => handleFiltersChange({ tag: '' })} />}
                {filters.month && <Chip label={filters.month} onClear={() => handleFiltersChange({ month: '' })} />}
                {filters.kind && (
                  <Chip label={filters.kind === 'doc' ? 'Documents' : 'Images'} onClear={() => handleFiltersChange({ kind: '' })} />
                )}
                {filters.min > 0 && <Chip label={`match >= ${filters.min}%`} onClear={() => handleFiltersChange({ min: 0 })} />}
                {filters.sort === 'date' && <Chip label="newest first" onClear={() => handleFiltersChange({ sort: 'relevance' })} />}
              </div>
            )}
            {searchBody()}
          </>
        )}
        {view === 'library' && libraryBody()}
        {view === 'timeline' && (
          <Timeline
            onOpen={(item) => openItem([item], item)}
            onSimilar={handleSimilar}
            onReveal={handleReveal}
          />
        )}
        {view === 'duplicates' && (
          <Duplicates
            live={dupLive}
            onOpen={(item) => openItem([item], item)}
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
            onStopAll={handleStopAll}
          />
        )}
        {view === 'settings' && (
          <Settings
            settings={settings}
            hardware={hardware}
            onSave={handleSaveSettings}
            onSwitchModel={handleSwitchModel}
            storage={storage}
            onRefreshStorage={refreshStorage}
            onReset={handleReset}
            onCompact={handleCompact}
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
          onNavigate={(i) => setLightbox((l) => ({ ...l, index: i }))}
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
