import { useCallback, useEffect, useState } from 'react'

import { ChevronDown, Copy, Trash2 } from 'lucide-react'
import Thumb from './Thumb'
import { ErrorBanner, NoDuplicates } from './States'
import { getDuplicates, trashFiles } from '../api'

/** Duplicates view: groups of exact and near-duplicate images with cleanup actions. */
export default function Duplicates({ onOpen, onReveal, onTrashDone, live }) {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [armed, setArmed] = useState(null) // group key awaiting confirm (two-step destructive action)
  const [expanded, setExpanded] = useState(() => new Set()) // group keys showing all files
  // render groups in batches: hundreds of groups at once would mount thousands
  // of thumbs and make arrow-key navigation query them all per keypress
  const PAGE = 12
  const [visible, setVisible] = useState(PAGE)

  const GROUP_CAP = 24 // don't render hundreds of thumbs for one huge near-group

  const askOrTrash = (group, key) => {
    if (armed !== key) {
      setArmed(key)
      setTimeout(() => setArmed((a) => (a === key ? null : a)), 3000)
      return
    }
    setArmed(null)
    void trashRest(group)
  }

  const load = useCallback(async (signal) => {
    setLoading(true)
    setError(null)
    try {
      const d = await getDuplicates(null, signal) // backend applies the near-duplicate sensitivity setting
      setData(d)
    } catch (e) {
      if (e.name !== 'AbortError') setError(e)
    } finally {
      // StrictMode aborts the first effect run; its finally must not flip
      // loading off while the second run's fetch is still in flight
      if (!signal?.aborted) setLoading(false)
    }
  }, [])

  useEffect(() => {
    const ac = new AbortController()
    load(ac.signal)
    return () => ac.abort()
  }, [load, live])

  const trashRest = async (group) => {
    setBusy(true)
    try {
      const rest = group.files.slice(1).map((f) => f.path)
      const res = await trashFiles(rest)
      if (res.failed.length > 0) {
        // partial failure: still reload so the trashed files disappear, and
        // surface what could not be moved
        setError(new Error(`Moved ${res.trashed.length}, but could not trash ${res.failed.length} ${res.failed.length === 1 ? 'file' : 'files'}`))
      } else {
        onTrashDone?.(res)
      }
      await load()
    } catch (e) {
      setError(e)
      await load()
    } finally {
      setBusy(false)
    }
  }

  const groups = data ? [...data.exact, ...data.near] : []
  // stable key from the group itself (hash or first member), not its position
  const gkey = (g, gi) => `${g.kind}-${g.hash || g.files[0]?.id || gi}`

  return (
    <div>
      <div className="gallery-head">
        <h1 className="gallery-title">Duplicates</h1>
        <span className="gallery-sub">
          {loading
            ? 'Checking\u2026'
            : `${groups.length} group${groups.length === 1 ? '' : 's'}${data.capped ? ` (first ${data.scanned_files.toLocaleString()} files scanned)` : ''}`}
        </span>
      </div>
      <ErrorBanner error={error} onRetry={() => load()} onDismiss={() => setError(null)} />
      {loading && !data && <div className="loading-inline"><div className="spinner" /> {'Comparing images\u2026'}</div>}
      {!loading && data && groups.length === 0 && <NoDuplicates />}
      {groups.slice(0, visible).map((g, gi) => (
        <section className="dup-group" key={`${gkey(g, gi)}`} aria-label={`${g.kind} duplicate group of ${g.count}`}>
          <div className="dup-head">
            <span className={`dup-kind ${g.kind}`}>{g.kind === 'exact' ? 'Exact' : 'Near'}</span>
            <span className="dup-count">{g.count} files</span>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={busy}
              aria-label={armed === `${gkey(g, gi)}` ? 'Confirm: trash all but the first file' : `Trash all but the first of ${g.count} files`}
              onClick={() => askOrTrash(g, `${gkey(g, gi)}`)}
            >
              <Trash2 size={13} /> {armed === `${gkey(g, gi)}` ? 'Click again to confirm' : 'Trash all but first'}
            </button>
          </div>
          <div className="dup-thumbs">
            {g.files.slice(0, expanded.has(`${gkey(g, gi)}`) ? undefined : GROUP_CAP).map((f, fi) => (
              <Thumb
                key={f.id ?? f.path}
                item={{ id: f.id, image_path: f.path }}
                onOpen={onOpen}
                onReveal={onReveal}
                badge={fi === 0 ? 'keep' : undefined}
              />
            ))}
          </div>
          {g.files.length > GROUP_CAP && (
            <button
              type="button"
              className="btn btn-sm dup-expand"
              aria-expanded={expanded.has(`${gkey(g, gi)}`)}
              onClick={() => setExpanded((s) => {
                const n = new Set(s)
                const k = `${gkey(g, gi)}`
                if (n.has(k)) n.delete(k); else n.add(k)
                return n
              })}
            >
              <ChevronDown size={13} className={expanded.has(`${gkey(g, gi)}`) ? 'rot' : ''} />
              {expanded.has(`${gkey(g, gi)}`) ? 'Show less' : `Show all ${g.count.toLocaleString()} files`}
            </button>
          )}
        </section>
      ))}
      {!loading && data && groups.length > visible && (
        <button type="button" className="btn btn-sm dup-expand" onClick={() => setVisible((v) => v + PAGE)}>
          Show {Math.min(PAGE, groups.length - visible)} more of {groups.length.toLocaleString()} groups
        </button>
      )}
      {!loading && data && groups.length > 0 && (
        <p style={{ color: 'var(--text-3)', fontSize: 12.5, display: 'flex', alignItems: 'center', gap: 6 }}>
          <Copy size={13} /> Exact groups match by file content; near groups are visually almost identical.
        </p>
      )}
    </div>
  )
}
