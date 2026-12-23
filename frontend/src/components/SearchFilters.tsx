import { useEffect, useRef, useState } from 'react'

import Select from './Select'
import { monthLabel } from '../format'

import { SlidersHorizontal } from 'lucide-react'

export interface SearchFilterValues {
  folder: string
  month: string
  kind: string
}

interface SearchFiltersProps {
  folders: string[]
  months: string[]
  value: SearchFilterValues
  onChange: (patch: Partial<SearchFilterValues>) => void
}

/**
 * Filter popover: folder scope, month (date), and file type — the filters
 * VISION.md lists for the search row. The button shows how many are active.
 */
export default function SearchFilters({ folders, months, value, onChange }: SearchFiltersProps) {
  const [open, setOpen] = useState(false)
  const [popLeft, setPopLeft] = useState<number | null>(null)
  const wrapRef = useRef<HTMLDivElement>(null)

  // keep the popover inside the window at every width: it is 300px wide and
  // right-aligned to the button, which overflows the left edge on narrow windows
  const clampLeft = () => {
    const wrap = wrapRef.current
    if (!wrap) return
    const r = wrap.getBoundingClientRect()
    const w = 300
    let left = r.right - w
    const vw = window.innerWidth
    if (left < 8) left = 8
    if (left + w > vw - 8) left = Math.max(8, vw - 8 - w)
    setPopLeft(left - r.left)
  }

  useEffect(() => {
    if (!open) return
    clampLeft()
    window.addEventListener('resize', clampLeft)
    const onDoc = (e: MouseEvent) => { if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false) }
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false)
        wrapRef.current?.querySelector<HTMLButtonElement>('.filters-btn')?.focus()
      }
    }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('resize', clampLeft)
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const activeCount = [value.folder, value.month, value.kind].filter(Boolean).length

  const set = (patch: Partial<SearchFilterValues>) => onChange(patch)

  return (
    <div
      className="filters-wrap"
      ref={wrapRef}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setOpen(false) }}
    >
      <button
        type="button"
        className={`btn btn-sm filters-btn ${activeCount > 0 ? 'has-active' : ''}`}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? 'filters-pop' : undefined}
        aria-label={activeCount > 0 ? `Filters, ${activeCount} active` : undefined}
        onClick={() => setOpen((o) => !o)}
      >
        <SlidersHorizontal size={13} />
        Filters
        {activeCount > 0 && <span className="nav-count">{activeCount}</span>}
      </button>

      {open && (
        <div
          id="filters-pop"
          className="filters-pop"
          role="dialog"
          aria-label="Search filters"
          style={popLeft === null ? undefined : { left: popLeft, right: 'auto' }}
          // keep focus on the trigger while clicking options (a non-focusable
          // target would otherwise blur the wrap and unmount before the click)
          onMouseDown={(e) => e.preventDefault()}
        >
          <div className="filter-field">
            <span className="filter-label">Folder</span>
            <Select
              ariaLabel="Folder"
              value={value.folder}
              options={[{ value: '', label: 'All folders' }, ...folders.map((f) => {
                const parts = f.split(/[\/]/).filter(Boolean)
                const base = parts.pop() || f
                const parent = parts.pop()
                return { value: f, label: parent ? `${base} (${parent})` : base }
              })]}
              onChange={(v) => set({ folder: v })}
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
            <span className="filter-label">Type</span>
            <Select
              ariaLabel="Type"
              value={value.kind}
              options={[{ value: '', label: 'All types' }, { value: 'image', label: 'Images' }, { value: 'doc', label: 'Documents' }]}
              onChange={(v) => set({ kind: v })}
            />
          </div>

          {activeCount > 0 && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => set({ folder: '', month: '', kind: '' })}
            >
              Reset filters
            </button>
          )}
        </div>
      )}
    </div>
  )
}
