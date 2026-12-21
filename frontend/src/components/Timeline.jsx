import { useEffect, useState } from 'react'
import Gallery from './Gallery'
import { ErrorBanner, EmptyState } from './States'
import { CalendarDays } from 'lucide-react'
import { getTimeline, listFiles } from '../api'

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December']

function monthLabel(ym) {
  const [y, m] = ym.split('-').map(Number)
  return `${MONTHS[m - 1] || m} ${y}`
}

/** Timeline view: one section per month with a preview grid of that month. */
export default function Timeline({ onOpen, onSimilar, onReveal }) {
  const [buckets, setBuckets] = useState(null)
  const [previews, setPreviews] = useState({}) // ym -> files
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(true)
  const [reload, setReload] = useState(0)

  useEffect(() => {
    let cancelled = false
    const ac = new AbortController()
    ;(async () => {
      try {
        const b = await getTimeline(ac.signal)
        if (cancelled) return
        setBuckets(b)
        setLoading(false)
        // fetch a small preview for each of the most recent months
        const recent = b.slice(0, 12)
        const entries = await Promise.all(recent.map(async (bucket) => {
          const res = await listFiles({ month: bucket.ym, limit: 8, signal: ac.signal })
          return [bucket.ym, res.files]
        }))
        if (!cancelled) setPreviews(Object.fromEntries(entries))
      } catch (e) {
        if (!cancelled && e.name !== 'AbortError') { setError(e); setLoading(false) }
      }
    })()
    return () => { cancelled = true; ac.abort() }
  }, [reload])

  if (error) {
    return (
      <div>
        <div className="gallery-head"><h1 className="gallery-title">Timeline</h1></div>
        <ErrorBanner error={error} onRetry={() => { setError(null); setLoading(true); setBuckets(null); setPreviews({}); setReload((x) => x + 1) }} />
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
        <section className="timeline-group" key={b.ym} aria-label={monthLabel(b.ym)}>
          <div className="timeline-head">
            <h3>{monthLabel(b.ym)}</h3>
            <span className="count">{b.c.toLocaleString()} {b.c === 1 ? 'file' : 'files'}</span>
          </div>
          <Gallery
            items={previews[b.ym] || []}
            loading={!previews[b.ym]}
            skeletonCount={8}
            onOpen={(item) => onOpen(previews[b.ym] || [], item)}
            onSimilar={onSimilar}
            onReveal={onReveal}
          />
        </section>
      ))}
    </div>
  )
}
