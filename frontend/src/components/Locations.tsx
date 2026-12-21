import { useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'

import { MapPin } from 'lucide-react'

import Gallery from './Gallery'
import type { ItemHandler, OpenHandler } from './Gallery'

import { EmptyState, ErrorBanner } from './States'

import { getLocations, listFiles, thumbUrl } from '../api'
import type { FileRow, LocationCluster } from '../api'

interface Bounds { minLat: number; maxLat: number; minLon: number; maxLon: number }

interface LocationsProps {
  onOpen: OpenHandler
  onSimilar?: ItemHandler
  onReveal?: ItemHandler
}

/**
 * Locations view: GPS clusters as an offline scatter map (no tiles, no
 * network) plus a ranked cluster list. Clicking a cluster loads its photos.
 */
export default function Locations({ onOpen, onSimilar, onReveal }: LocationsProps) {
  const [clusters, setClusters] = useState<LocationCluster[] | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [reload, setReload] = useState(0)
  const [selected, setSelected] = useState<string | null>(null) // cluster key
  const [files, setFiles] = useState<FileRow[] | null>(null)
  const [filesLoading, setFilesLoading] = useState(false)
  const [filesError, setFilesError] = useState<Error | null>(null)
  const [thumbs, setThumbs] = useState<Record<string, string>>({}) // sample path -> object URL
  const selectAbortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    const ac = new AbortController()
    getLocations(ac.signal)
      .then((c) => { setClusters(c); setError(null) })
      .catch((e: Error) => { if (e.name !== 'AbortError') setError(e) })
    return () => ac.abort()
  }, [reload])

  // load sample thumbnails for the cluster list
  useEffect(() => {
    if (!clusters) return
    let cancelled = false
    const paths = clusters.map((c) => c.sample_path).filter((p): p is string => Boolean(p)).slice(0, 60)
    Promise.all(paths.map((p) => thumbUrl(p).then((u) => [p, u] as [string, string]).catch(() => null)))
      .then((entries) => {
        if (!cancelled) setThumbs(Object.fromEntries(entries.filter((e): e is [string, string] => e !== null)))
      })
    return () => { cancelled = true }
  }, [clusters])

  const select = async (cluster: LocationCluster) => {
    selectAbortRef.current?.abort()
    const ac = new AbortController()
    selectAbortRef.current = ac
    setSelected(cluster.key)
    setFiles(null)
    setFilesError(null)
    setFilesLoading(true)
    try {
      const r = await listFiles({ cluster: cluster.key, limit: 400, signal: ac.signal })
      setFiles(r.files)
    } catch (e) {
      if ((e as Error).name !== 'AbortError') setFilesError(e as Error)
    } finally {
      if (!ac.signal.aborted) setFilesLoading(false)
    }
  }

  const bounds = useMemo<Bounds | null>(() => {
    if (!clusters || clusters.length === 0) return null
    const lats = clusters.map((c) => c.mean_lat)
    const lons = clusters.map((c) => c.mean_lon)
    return {
      minLat: Math.min(...lats), maxLat: Math.max(...lats),
      minLon: Math.min(...lons), maxLon: Math.max(...lons),
    }
  }, [clusters])

  const project = (lat: number, lon: number): { x: number; y: number } => {
    if (!bounds) return { x: 0, y: 0 }
    const pad = 24
    const w = 600 - pad * 2
    const h = 380 - pad * 2
    const x = pad + (bounds.maxLon === bounds.minLon ? w / 2 : ((lon - bounds.minLon) / (bounds.maxLon - bounds.minLon)) * w)
    const y = pad + (bounds.maxLat === bounds.minLat ? h / 2 : (1 - (lat - bounds.minLat) / (bounds.maxLat - bounds.minLat)) * h)
    return { x, y }
  }

  if (error && !clusters) {
    return (
      <div>
        <div className="gallery-head"><h1 className="gallery-title">Locations</h1></div>
        <ErrorBanner error={error} onRetry={() => { setError(null); setClusters(null); setReload((x) => x + 1) }} />
      </div>
    )
  }

  if (!clusters) {
    return (
      <div>
        <div className="gallery-head"><h1 className="gallery-title">Locations</h1></div>
        <Gallery items={[]} loading skeletonCount={12} />
      </div>
    )
  }

  if (clusters.length === 0) {
    return (
      <EmptyState icon={<MapPin size={26} />} title="No locations yet">
        Photos with GPS data in their metadata show up here, grouped by place.
        Index a camera folder to see your map.
      </EmptyState>
    )
  }

  const selectedCluster = clusters.find((c) => c.key === selected)

  return (
    <div>
      <div className="gallery-head">
        <h1 className="gallery-title">Locations</h1>
        <span className="gallery-sub">
          {clusters.reduce((a, c) => a + c.c, 0).toLocaleString()} photos in {clusters.length} place{clusters.length === 1 ? '' : 's'}
        </span>
      </div>

      <div className="loc-layout">
        <div className="loc-map">
          <svg viewBox="0 0 600 380" preserveAspectRatio="xMidYMid meet" role="group" aria-label="Scatter map of photo locations">
            {clusters.map((c) => {
              const { x, y } = project(c.mean_lat, c.mean_lon)
              // cap the radius so one huge cluster doesn't swallow the map
              const r = 4 + Math.min(Math.sqrt(c.c), 26) * 2.2
              const active = c.key === selected
              return (
                <circle
                  key={c.key}
                  cx={x}
                  cy={y}
                  r={active ? r + 3 : r}
                  className={`loc-dot ${active ? 'active' : ''}`}
                  tabIndex={0}
                  role="button"
                  aria-label={`${c.c} photos near ${Number(c.mean_lat).toFixed(4)}, ${Number(c.mean_lon).toFixed(4)}`}
                  onClick={() => select(c)}
                  onKeyDown={(e: ReactKeyboardEvent) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(c) } }}
                >
                  <title>{c.c} photos near {Number(c.mean_lat).toFixed(4)}, {Number(c.mean_lon).toFixed(4)}</title>
                </circle>
              )
            })}
          </svg>
        </div>

        <div className="loc-list" aria-label="Places">
          {clusters.map((c) => (
            <button
              key={c.key}
              type="button"
              className={`loc-row ${c.key === selected ? 'active' : ''}`}
              onClick={() => select(c)}
              aria-pressed={c.key === selected}
            >
              <span className="loc-thumb">
                {c.sample_path && thumbs[c.sample_path]
                  ? <img src={thumbs[c.sample_path]} alt="" loading="lazy" draggable={false} />
                  : <MapPin size={16} />}
              </span>
              <span className="loc-info">
                <span className="loc-coords">{Number(c.mean_lat).toFixed(4)}, {Number(c.mean_lon).toFixed(4)}</span>
                <span className="loc-count">{c.c.toLocaleString()} photo{c.c === 1 ? '' : 's'}</span>
              </span>
            </button>
          ))}
        </div>
      </div>

      {selectedCluster && (
        <section className="loc-detail" aria-label="Photos at this place">
          <div className="gallery-head">
            <h2 className="gallery-title">
              {Number(selectedCluster.mean_lat).toFixed(4)}, {Number(selectedCluster.mean_lon).toFixed(4)}
            </h2>
            <span className="gallery-sub">{files ? `${files.length} shown` : filesError ? '' : 'Loading\u2026'}</span>
            <button type="button" className="btn btn-sm" style={{ marginLeft: 'auto' }} onClick={() => { setSelected(null); setFiles(null); setFilesError(null) }}>
              Clear selection
            </button>
          </div>
          {filesError && <ErrorBanner error={filesError} onRetry={() => selectedCluster && select(selectedCluster)} onDismiss={() => setFilesError(null)} />}
          {filesLoading && <Gallery items={[]} loading skeletonCount={12} />}
          {files && files.length === 0 && !filesLoading && (
            <EmptyState icon={<MapPin size={26} />} title="No photos at this place">
              They may have been moved or removed since indexing.
            </EmptyState>
          )}
          {files && files.length > 0 && (
            <Gallery
              items={files}
              loading={false}
              onOpen={(item) => onOpen(files, item)}
              onSimilar={onSimilar}
              onReveal={onReveal}
            />
          )}
        </section>
      )}
    </div>
  )
}
