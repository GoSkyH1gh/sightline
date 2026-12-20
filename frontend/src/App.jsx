import { useCallback, useEffect, useRef, useState } from 'react'
import { Toaster, toast } from 'sonner'
import Sidebar from './components/Sidebar'
import SearchBar from './components/SearchBar'
import Gallery from './components/Gallery'
import Lightbox from './components/Lightbox'
import Timeline from './components/Timeline'
import Duplicates from './components/Duplicates'

import Activity from './components/Activity'
import { OnboardingEmpty, NoResults, SearchIdle, BackendDown, ErrorBanner } from './components/States'
import * as api from './api'

const VIEWS = ['search', 'library', 'timeline', 'duplicates', 'activity']
const VIEW_TITLES = { search: 'Search', library: 'Library', timeline: 'Timeline', duplicates: 'Duplicates', activity: 'Activity' }

function parseHash() {
  const h = window.location.hash.replace(/^#\/?/, '')
  const [v, qs] = h.split('?')
  return {
    view: VIEWS.includes(v) ? v : 'search',
    q: new URLSearchParams(qs || '').get('q') || '',
  }
}

export default function App() {
  const [ready, setReady] = useState(false)
  const [fatal, setFatal] = useState(null)
  const [status, setStatus] = useState(null)
  const [jobs, setJobs] = useState(null)
  const [tags, setTags] = useState([])
  const [view, setView] = useState(() => parseHash().view)
  const [activeTag, setActiveTag] = useState(null)
  const [folderInput, setFolderInput] = useState('')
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

  const navigate = useCallback((v) => {
    if (VIEWS.includes(v)) window.location.hash = `#/${v}`
  }, [])

  useEffect(() => { readyRef.current = ready }, [ready])

  // hash routing; the search query lives in the hash so searches are
  // shareable and back/forward steps through them
  useEffect(() => {
    const onHash = () => {
      const { view: v, q } = parseHash()
      setView(v)
      if (v === 'search' && q && q !== queryRef.current && readyRef.current) {
        runSearchRef.current?.(q)
      }
    }
    window.addEventListener('hashchange', onHash)
    // initial deep link, once the API token is available
    const { q } = parseHash()
    if (q) {
      const iv = setInterval(() => {
        if (readyRef.current) {
          clearInterval(iv)
          runSearchRef.current?.(q)
        }
      }, 500)
    }
    return () => window.removeEventListener('hashchange', onHash)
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

  // poll status + jobs (local, cheap); refresh tags when the index size changes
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
          lastCountRef.current = s.num_images
          api.getTags().then((t) => { if (!cancelled) setTags(t) }).catch(() => {})
        }
      } catch (e) {
        if (!cancelled && !status) setFatal(e)
      }
    }
    tick()
    const iv = setInterval(tick, 2500)
    return () => { cancelled = true; clearInterval(iv) }
  }, [ready, status])

  // ------------------------------------------------------------------ search

  const runSearch = useCallback(async (query, hybrid = useHybrid) => {
    abortRef.current?.abort()
    const ac = new AbortController()
    abortRef.current = ac
    queryRef.current = query
    // pushState (not location.hash) so this doesn't re-trigger the hashchange handler
    window.history.pushState(null, '', `#/search${query ? `?q=${encodeURIComponent(query)}` : ''}`)
    setView('search')
    setSearch((s) => ({ ...s, query, loading: true, error: null }))
    try {
      const results = await api.search(query, {
        topK: 100,
        useHybrid: hybrid,
        signal: ac.signal,
      })
      setSearch({ query, results, loading: false, error: null })
      setLiveMsg(`${results.length} result${results.length === 1 ? '' : 's'} for \u201C${query}\u201D`)
    } catch (e) {
      if (e.name === 'AbortError') return
      setSearch((s) => ({ ...s, loading: false, error: e }))
    }
  }, [useHybrid])

  useEffect(() => { runSearchRef.current = runSearch }, [runSearch])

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

  useEffect(() => {
    if (!ready || view !== 'library') return
    const ac = new AbortController()
    setLibrary((l) => ({ ...l, loading: true, error: null }))
    api.listFiles({ tag: activeTag, limit: 200, offset: 0, signal: ac.signal })
      .then((r) => setLibrary({ files: r.files, total: r.total, loading: false, error: null }))
      .catch((e) => { if (e.name !== 'AbortError') setLibrary((l) => ({ ...l, loading: false, error: e })) })
    return () => ac.abort()
  }, [ready, view, activeTag])

  const loadMore = useCallback(async () => {
    try {
      const r = await api.listFiles({ tag: activeTag, limit: 200, offset: library.files.length })
      setLibrary((l) => ({ ...l, files: [...l.files, ...r.files], total: r.total }))
    } catch (e) {
      toast.error(`Could not load more: ${e.message}`)
    }
  }, [activeTag, library.files.length])

  // ------------------------------------------------------------------ actions

  const handleAddFolder = useCallback(async (path) => {
    try {
      await api.indexFolder(path)
      setFolderInput('')
      toast.success('Indexing started in the background')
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
        <Toaster theme="dark" richColors closeButton position="top-right" />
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

  const openLightbox = (items, index) => setLightbox({ items, index })

  const searchBody = () => {
    if (!indexed) return <OnboardingEmpty onChooseFolders={handlePickFolder} />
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
            onOpen={(item) => openLightbox(search.results, search.results.indexOf(item))}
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
          {library.loading && library.files.length === 0 ? 'loading\u2026' : `${library.total.toLocaleString()} images`}
        </span>
        {activeTag && (
          <span className="filter-chip">
            {activeTag}
            <button type="button" className="icon-btn" aria-label="Clear tag filter" onClick={() => setActiveTag(null)}>&times;</button>
          </span>
        )}
      </div>
      <ErrorBanner error={library.error} onRetry={() => setActiveTag(activeTag)} onDismiss={() => setLibrary((l) => ({ ...l, error: null }))} />
      {library.files.length === 0 && !library.loading && !library.error && (
        <OnboardingEmpty onChooseFolders={handlePickFolder} />
      )}
      <Gallery
        items={library.files}
        loading={library.loading && library.files.length === 0}
        skeletonCount={24}
        onOpen={(item) => openLightbox(library.files, library.files.indexOf(item))}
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
        tags={tags}
        activeTag={activeTag}
        onTagClick={handleTagClick}
        activeJobs={activeJobs.length}
      />

      <header className="topbar">
        <span className="view-title">{VIEW_TITLES[view]}</span>
        <SearchBar
          initialQuery={search.query}
          disabled={!ready || !indexed}
          onSearch={runSearch}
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
              </div>
            )}
            {searchBody()}
          </>
        )}
        {view === 'library' && libraryBody()}
        {view === 'timeline' && (
          <Timeline
            onOpen={(item) => openLightbox([item], 0)}
            onSimilar={handleSimilar}
            onReveal={handleReveal}
          />
        )}
        {view === 'duplicates' && (
          <Duplicates
            live={dupLive}
            onOpen={(item) => openLightbox([item], 0)}
            onReveal={handleReveal}
            onTrashDone={handleTrashDone}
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

      <Toaster theme="dark" richColors closeButton position="top-right" />
    </div>
  )
}
