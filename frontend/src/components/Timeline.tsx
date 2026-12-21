import { useEffect, useRef, useState } from 'react'

import Gallery from './Gallery'
import type { ItemHandler, OpenHandler } from './Gallery'

import { ErrorBanner, EmptyState } from './States'

import { CalendarDays } from 'lucide-react'

import { getTimeline, listFiles } from '../api'
import type { FileRow, TimelineBucket } from '../api'
import { monthLabel } from '../format'

interface TimelineSectionProps {
  bucket: TimelineBucket
  onOpen: OpenHandler
  onSimilar?: ItemHandler
  onReveal?: ItemHandler
}

/** One month section; its preview loads when the section scrolls near view. */
function TimelineSection({ bucket, onOpen, onSimilar, onReveal }: TimelineSectionProps) {
  const [files, setFiles] = useState<FileRow[] | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const ref = useRef<HTMLElement>(null)

  useEffect(() => {
    const el = ref.current
    if (!el || files || error) return
    // load previews lazily: older months would otherwise shimmer forever
    // (or all load at once)
    const io = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return
      io.disconnect()
      const ac = new AbortController()
      listFiles({ month: bucket.ym, limit: 8, signal: ac.signal })
        .then((r) => setFiles(r.files))
        .catch((e: Error) => { if (e.name !== 'AbortError') setError(e) })
      return () => ac.abort()
    }, { rootMargin: '600px 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [bucket.ym, files, error])

  return (
    <section className="timeline-group" key={bucket.ym} aria-label={monthLabel(bucket.ym)} ref={ref}>
      <div className="timeline-head">
        <h3>{monthLabel(bucket.ym)}</h3>
        <span className="count">{bucket.c.toLocaleString()} {bucket.c === 1 ? 'file' : 'files'}</span>
      </div>
      {error ? (
        <ErrorBanner error={error} onRetry={() => { setError(null); setFiles(null) }} />
      ) : (
        <Gallery
          items={files || []}
          loading={!files}
          skeletonCount={8}
          onOpen={(item) => onOpen(files || [], item)}
          onSimilar={onSimilar}
          onReveal={onReveal}
        />
      )}
    </section>
  )
}

interface TimelineProps {
  onOpen: OpenHandler
  onSimilar?: ItemHandler
  onReveal?: ItemHandler
}

/** Timeline view: one section per month with a preview grid of that month. */
export default function Timeline({ onOpen, onSimilar, onReveal }: TimelineProps) {
  const [buckets, setBuckets] = useState<TimelineBucket[] | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [loading, setLoading] = useState(true)
  const [reload, setReload] = useState(0)

  useEffect(() => {
    let cancelled = false
    const ac = new AbortController()
    ;(async () => {
      try {
        const b = await getTimeline(ac.signal)
        if (!cancelled) {
          setBuckets(b)
          setLoading(false)
        }
      } catch (e) {
        if (!cancelled && (e as Error).name !== 'AbortError') { setError(e as Error); setLoading(false) }
      }
    })()
    return () => { cancelled = true; ac.abort() }
  }, [reload])

  if (error) {
    return (
      <div>
        <div className="gallery-head"><h1 className="gallery-title">Timeline</h1></div>
        <ErrorBanner error={error} onRetry={() => { setError(null); setLoading(true); setBuckets(null); setReload((x) => x + 1) }} />
      </div>
    )
  }

  if (loading || !buckets) {
    return (
      <div>
        <div className="gallery-head"><h1 className="gallery-title">Timeline</h1></div>
        <Gallery items={[]} loading skeletonCount={12} />
      </div>
    )
  }

  if (buckets.length === 0) {
    return (
      <EmptyState icon={<CalendarDays size={26} />} title="Nothing on the timeline yet">
        Once images are indexed, they are grouped here by the date they were taken.
      </EmptyState>
    )
  }

  return (
    <div>
      <div className="gallery-head">
        <h1 className="gallery-title">Timeline</h1>
        <span className="gallery-sub">{buckets.reduce((a, b) => a + b.c, 0).toLocaleString()} files</span>
      </div>
      {buckets.map((b) => (
        <TimelineSection key={b.ym} bucket={b} onOpen={onOpen} onSimilar={onSimilar} onReveal={onReveal} />
      ))}
    </div>
  )
}
