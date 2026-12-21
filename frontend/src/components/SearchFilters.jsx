import { useEffect, useRef, useState } from 'react'

import Select from './Select'

import { SlidersHorizontal } from 'lucide-react'

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December']

function monthLabel(ym) {
  const [y, m] = ym.split('-').map(Number)
  return `${MONTHS[m - 1] || m} ${y}`
}

/**
 * Search filter popover: folder scope, type, month, sort order, and a
 * minimum match threshold. The button shows how many filters are active.
 */
export default function SearchFilters({ folders, months, value, onChange }) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef(null)

  useEffect(() => {
    if (!open) return
    const onDoc = (e) => { if (wrapRef.current && !wrapRef.current.contains(e.target)) setOpen(false) }
    const onKey = (e) => {
      if (e.key === 'Escape') {
        setOpen(false)
        wrapRef.current?.querySelector('.filters-btn')?.focus()
      }
    }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const activeCount = [
    value.folder,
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
        aria-haspopup="dialog"
        onClick={() => setOpen((o) => !o)}
      >
        <SlidersHorizontal size={13} />
        Filters
        {activeCount > 0 && <span className="nav-count">{activeCount}</span>}
      </button>

      {open && (
        <div className="filters-pop" role="dialog" aria-label="Search filters">
          <div className="filter-field">
            <span className="filter-label">Folder</span>
            <Select
              ariaLabel="Folder"
              value={value.folder}
              options={[{ value: '', label: 'All folders' }, ...folders.map((f) => ({ value: f, label: f.split(/[\\/]/).filter(Boolean).pop() || f }))]}
              onChange={(v) => set({ folder: v })}
            />
          </div>

          <div className="filter-field">
            <span className="filter-label">Type</span>
            <Select
              ariaLabel="Type"
              value={value.kind}
              options={[{ value: '', label: 'All types' }, { value: 'image', label: 'Images' }, { value: 'doc', label: 'Documents' }]}
              onChange={(v) => set({ kind: v })}
            />
          </div>

          <div className="filter-field">
            <span className="filter-label">Month</span>
            <Select
              ariaLabel="Month"
              value={value.month}
              options={[{ value: '', label: 'All months' }, ...months.map((ym) => ({ value: ym, label: monthLabel(ym) }))]}
              onChange={(v) => set({ month: v })}
            />
          </div>

          <div className="filter-field">
            <span className="filter-label">Sort</span>
            <Select
              ariaLabel="Sort"
              value={value.sort}
              options={[{ value: 'relevance', label: 'Best match first' }, { value: 'date', label: 'Newest first' }]}
              onChange={(v) => set({ sort: v })}
            />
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
              onClick={() => set({ folder: '', month: '', kind: '', sort: 'relevance', min: 0 })}
            >
              Reset filters
            </button>
          )}
        </div>
      )}
    </div>
  )
}
