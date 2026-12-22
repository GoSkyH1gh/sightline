import { useCallback, useEffect, useRef, useState } from 'react'

import { AlertTriangle, ChevronDown, Copy, Trash2, X } from 'lucide-react'

import Thumb from './Thumb'

import { EmptyState, ErrorBanner, NoDuplicates } from './States'

import { getDuplicates, trashFiles } from '../api'
import type { DupGroup, FileRow, TrashResult } from '../api'
import type { ItemHandler } from './PhotoGrid'

interface DuplicatesProps {
  onOpen?: (files: FileRow[], item: FileRow) => void
  onReveal?: ItemHandler
  onTrashDone?: (res: TrashResult) => void
  onClose?: () => void
  live?: number
}

/** Duplicates view: groups of exact and near-duplicate images with cleanup actions. */
export default function Duplicates({ onOpen, onReveal, onTrashDone, onClose, live }: DuplicatesProps) {
  const [data, setData] = useState<Awaited<ReturnType<typeof getDuplicates>> | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<Error | null>(null)
  // stays true after a failure (even once the banner is dismissed) so the header never claims "0 groups" for a load that failed
  const [loadFailed, setLoadFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [armed, setArmed] = useState<string | null>(null) // group key awaiting confirm (two-step destructive action)
  const armedAtRef = useRef(0)
  const armTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => { if (armTimerRef.current) clearTimeout(armTimerRef.current) }, [])
  const [expanded, setExpanded] = useState<Set<string>>(new Set()) // group keys showing all files
  // render groups in batches: hundreds of groups at once would mount thousands
  // of thumbs and make arrow-key navigation query them all per keypress
  const PAGE = 12
  const [visible, setVisible] = useState(PAGE)

  const GROUP_CAP = 24 // don't render hundreds of thumbs for one huge near-group

  const askOrTrash = (group: DupGroup, key: string) => {
    if (armed !== key) {
      setArmed(key)
      armedAtRef.current = Date.now()
      if (armTimerRef.current) clearTimeout(armTimerRef.current)
      armTimerRef.current = setTimeout(() => setArmed((a) => (a === key ? null : a)), 3000)
      return
    }
    // a double-click is two clicks ~200ms apart; only a later click confirms
    if (Date.now() - armedAtRef.current < 400) return
    setArmed(null)
    if (armTimerRef.current) clearTimeout(armTimerRef.current)
    void trashRest(group)
  }

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true)
    setError(null)
    setLoadFailed(false)
    try {
      const d = await getDuplicates(null, signal) // backend applies the near-duplicate sensitivity setting
      setData(d)
    } catch (e) {
      if ((e as Error).name !== 'AbortError') { setError(e as Error); setLoadFailed(true) }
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

  const trashRest = async (group: DupGroup) => {
    setBusy(true)
    try {
      const rest = group.files.slice(1).map((f) => f.path)
      const res = await trashFiles(rest)
      if (res.failed.length > 0) {
        // partial failure: still reload so the trashed files disappear, and
        // surface what could not be moved — set the error AFTER load(), which
        // clears it at its start
        await load()
        setError(new Error(`Moved ${res.trashed.length} ${res.trashed.length === 1 ? 'file' : 'files'} to the recycle bin, but ${res.failed.length} couldn't be moved.`))
      } else if (onTrashDone) {
        onTrashDone(res) // App bumps `live`, which re-runs the load effect
      } else {
        await load()
      }
    } catch (e) {
      await load()
      setError(e as Error)
    } finally {
      setBusy(false)
    }
  }

  const groups = data ? [...data.exact, ...data.near] : []
  // stable key from the group itself (hash or first member), not its position
  const gkey = (g: DupGroup, gi: number) => `${g.kind}-${g.hash || g.files[0]?.id || gi}`

  return (
    <div>
      <div className="gallery-head">
        <h1 className="gallery-title">Duplicates</h1>
        {onClose && (
          <button type="button" className="icon-btn overlay-close" aria-label="Close duplicates" onClick={onClose}>
            <X size={16} />
          </button>
        )}
        <span className="gallery-sub">
          {loading
            ? 'Checking\u2026'
            : loadFailed
              ? "Couldn't load"
            : `${groups.length} group${groups.length === 1 ? '' : 's'}${data?.capped ? ` (first ${data.scanned_files.toLocaleString()} files scanned)` : ''}`}
        </span>
      </div>
      <ErrorBanner error={error} onRetry={() => load()} onDismiss={() => setError(null)} />
      {loading && !data && <div className="loading-inline"><div className="spinner" /> {'Comparing images\u2026'}</div>}
      {!loading && loadFailed && (
        <EmptyState
          icon={<AlertTriangle size={26} />}
          title="Couldn't compare images"
          action={<button type="button" className="btn" onClick={() => load()}>Try again</button>}
        >
          {error?.message ?? "We couldn't finish comparing your photos."}
        </EmptyState>
      )}
      {!loading && data && groups.length === 0 && <NoDuplicates />}
      {groups.slice(0, visible).map((g, gi) => {
        const key = gkey(g, gi)
        return (
        <section className="dup-group" key={key} aria-label={`${g.kind} duplicate group of ${g.count}`}>
          <div className="dup-head">
            <span className={`dup-kind ${g.kind}`}>{g.kind === 'exact' ? 'Exact' : 'Near'}</span>
            <span className="dup-count">{g.count} files</span>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={busy}
              aria-live="polite"
              aria-label={armed === key ? 'Move duplicates to the recycle bin — click again to confirm' : `Move duplicates to the recycle bin (all but the first of ${g.count} files)`}
              onClick={() => askOrTrash(g, key)}
            >
              <Trash2 size={13} /> {armed === key ? 'Click again to confirm' : 'Move duplicates to the recycle bin'}
            </button>
          </div>
          <div className="dup-thumbs">
            {g.files.slice(0, expanded.has(key) ? undefined : GROUP_CAP).map((f, fi) => (
              <Thumb
                key={f.id}
                item={{ ...f, image_path: f.path }}
                onOpen={onOpen ? (item) => onOpen(g.files.map((x) => ({ ...x, image_path: x.path })), item) : undefined}
                onReveal={onReveal}
                badge={fi === 0 ? 'Keep' : undefined}
              />
            ))}
          </div>
          {g.files.length > GROUP_CAP && (
            <button
              type="button"
              className="btn btn-sm dup-expand"
              aria-expanded={expanded.has(key)}
              onClick={() => setExpanded((s) => {
                const n = new Set(s)
                if (n.has(key)) n.delete(key); else n.add(key)
                return n
              })}
            >
              <ChevronDown size={13} className={expanded.has(key) ? 'rot' : ''} />
              {expanded.has(key) ? 'Show less' : `Show all ${g.count.toLocaleString()} files`}
            </button>
          )}
        </section>
        )
      })}
      {!loading && data && groups.length > visible && (
        <button type="button" className="btn btn-sm dup-expand" onClick={() => setVisible((v) => v + PAGE)}>
          Show {Math.min(PAGE, groups.length - visible)} more of {groups.length.toLocaleString()} groups
        </button>
      )}
      {!loading && data && groups.length > 0 && (
        <p className="dup-note">
          <Copy size={13} /> Exact groups match by file content; near groups are visually almost identical.
        </p>
      )}
    </div>
  )
}
