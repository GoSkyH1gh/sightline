import { useEffect, useRef, useState } from 'react'

import { SlidersHorizontal } from 'lucide-react'

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December']

function monthLabel(ym) {
  const [y, m] = ym.split('-').map(Number)
  return `${MONTHS[m - 1] || m} ${y}`
}

/**
 * Search filter popover: folder scope, type, tag, month, sort order, and a
 * minimum match threshold. The button shows how many filters are active.
 */
export default function SearchFilters({ folders, tags, months, value, onChange }) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef(null)

  useEffect(() => {
    if (!open) return
    const onDoc = (e) => { if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false) }
    const onKey = (e) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const activeCount = [
    value.folder,
    value.tag,
    value.month,
    value.kind,
    value.sort !== 'relevance' ? 1 : 0,
    value.min > 0 ? 1 : 0,
  ].filter(Boolean).length

  const set = (patch) => onChange(patch)

  return (
    <div className="filters-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`btn btn-sm filters-btn ${activeCount > 0 ? 'has-active' : ''}`}
        aria-expanded={open}
        aria-haspopup="true"
        onClick={() => setOpen((o) => !o)}
      >
        <SlidersHorizontal size={13} />
        Filters
        {activeCount > 0 && <span className="nav-count">{activeCount}</span>}
      </button>

      {open && (
        <div className="filters-pop" role="dialog" aria-label="Search filters">
          <div className="filter-field">
            <label htmlFor="f-folder">Folder</label>
            <select id="f-folder" value={value.folder} onChange={(e) => set({ folder: e.target.value })}>
              <option value="">All folders</option>
              {folders.map((f) => (
                <option key={f} value={f}>{f.split(/[\\/]/).filter(Boolean).pop() || f}</option>
              ))}
            </select>
          </div>

          <div className="filter-field">
            <label htmlFor="f-kind">Type</label>
            <select id="f-kind" value={value.kind} onChange={(e) => set({ kind: e.target.value })}>
              <option value="">All types</option>
              <option value="image">Images</option>
              <option value="doc">Documents</option>
            </select>
          </div>

          <div className="filter-field">
            <label htmlFor="f-tag">Tag</label>
            <select id="f-tag" value={value.tag} onChange={(e) => set({ tag: e.target.value })}>
              <option value="">All tags</option>
              {tags.map((t) => <option key={t.name} value={t.name}>{t.name} ({t.count})</option>)}
            </select>
          </div>

          <div className="filter-field">
            <label htmlFor="f-month">Month</label>
            <select id="f-month" value={value.month} onChange={(e) => set({ month: e.target.value })}>
              <option value="">All months</option>
              {months.map((ym) => <option key={ym} value={ym}>{monthLabel(ym)}</option>)}
            </select>
          </div>

          <div className="filter-field">
            <label htmlFor="f-sort">Sort</label>
            <select id="f-sort" value={value.sort} onChange={(e) => set({ sort: e.target.value })}>
              <option value="relevance">Best match first</option>
              <option value="date">Newest first</option>
            </select>
          </div>

          <div className="filter-field">
            <label htmlFor="f-min">Minimum match: {value.min}%</label>
            <input
              id="f-min"
              type="range"
              min={0}
              max={90}
              step={5}
              value={value.min}
              onChange={(e) => set({ min: Number(e.target.value) })}
            />
          </div>

          {activeCount > 0 && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => set({ folder: '', tag: '', month: '', kind: '', sort: 'relevance', min: 0 })}
            >
              Reset filters
            </button>
          )}
        </div>
      )}
    </div>
  )
}
