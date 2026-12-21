import { useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'

import { Check, ChevronDown } from 'lucide-react'

export interface SelectOption {
  value: string
  label: string
  hint?: string
}

interface SelectProps {
  value: string
  onChange: (value: string) => void
  options: SelectOption[]
  ariaLabel?: string
  describedBy?: string
  disabled?: boolean
  className?: string
}

/**
 * Custom dropdown that feels like a native desktop menu: a button showing the
 * current value, opening a listbox with full keyboard support (focus stays on
 * the button, ArrowUp/Down move the highlight via aria-activedescendant, Enter
 * chooses, Escape closes and returns focus is unnecessary since it never left),
 * closing on outside click / Tab.
 *
 * options: [{ value, label, hint? }]
 */

export default function Select({ value, onChange, options, ariaLabel, describedBy, disabled, className = '' }: SelectProps) {
  const [open, setOpen] = useState(false)
  const [dropUp, setDropUp] = useState(false)
  const [maxH, setMaxH] = useState(264)
  const [hClamp, setHClamp] = useState<{ left?: number; right?: number }>({})
  const [highlight, setHighlight] = useState(-1)
  const rootRef = useRef<HTMLDivElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
  const optId = (i: number) => `sel-${uid}-${i}`
  const listboxId = `sel-${uid}-list`

  const current = options.find((o) => o.value === value)
  const currentIndex = Math.max(0, options.findIndex((o) => o.value === value))

  // collision math shared by open + resize: pick the side with more room and
  // cap the list height so it always fits inside the window on that side
  const computePlacement = () => {
    const btn = rootRef.current?.querySelector('.select-btn')?.getBoundingClientRect()
    if (!btn) return
    const estH = Math.min(options.length * 36 + 8, 264)
    const below = window.innerHeight - 8 - btn.bottom
    const above = btn.top - 12
    const up = below < estH && above > below
    setDropUp(up)
    setMaxH(Math.max(120, Math.min(estH, up ? above : below)))
  }

  // horizontal collision: measure the open list and pull it inside the window
  useEffect(() => {
    if (!open) return
    const list = listRef.current
    const root = rootRef.current
    if (!list || !root) return
    const r = list.getBoundingClientRect()
    const rootR = root.getBoundingClientRect()
    const next: { left?: number; right?: number } = {}
    if (r.left < 8) next.left = 8 - rootR.left
    if (r.right > window.innerWidth - 8) next.right = window.innerWidth - 8 - rootR.right
    if (next.left !== undefined || next.right !== undefined) setHClamp(next)
  }, [open, options])

  useEffect(() => {
    if (!open) return
    computePlacement()
    window.addEventListener('resize', computePlacement)
    const onDoc = (e: MouseEvent) => { if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false) }
    const onKey = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); setOpen(false) } }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('resize', computePlacement)
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onKey, true)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  useEffect(() => {
    if (open && highlight >= 0) {
      // scroll only the list, never an ancestor: scrollIntoView would scroll
      // the whole settings page and shift every other element
      const list = listRef.current
      const el = list?.querySelectorAll('[role="option"]')[highlight]
      if (!list || !el) return
      const lr = list.getBoundingClientRect()
      const er = el.getBoundingClientRect()
      if (er.bottom > lr.bottom) list.scrollTop += er.bottom - lr.bottom
      else if (er.top < lr.top) list.scrollTop -= lr.top - er.top
    }
  }, [open, highlight])

  // Collision-aware open: if the list (estimated height, capped by its CSS
  // max-height) would run past the bottom of the window, open upwards instead.
  const openMenu = () => {
    setOpen(true)
    setHighlight(currentIndex)
  }

  const choose = (v: string) => {
    onChange(v)
    setOpen(false)
    setHighlight(-1)
  }

  // All keyboard interaction happens on the button: the listbox is never
  // focused, the highlighted option is exposed through aria-activedescendant.
  const onButtonKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault()
        if (!open) openMenu()
        else setHighlight((h) => Math.min(options.length - 1, (h < 0 ? currentIndex : h) + 1))
        break
      case 'ArrowUp':
        e.preventDefault()
        if (!open) openMenu()
        else setHighlight((h) => Math.max(0, (h < 0 ? currentIndex : h) - 1))
        break
      case 'Home':
        if (open) { e.preventDefault(); setHighlight(0) }
        break
      case 'End':
        if (open) { e.preventDefault(); setHighlight(options.length - 1) }
        break
      case 'Enter':
      case ' ':
        e.preventDefault()
        if (!open) openMenu()
        else if (highlight >= 0 && highlight < options.length) choose(options[highlight]!.value)
        break
      case 'Escape':
        if (open) { e.preventDefault(); e.stopPropagation(); setOpen(false); setHighlight(-1) }
        break
      case 'Tab':
        setOpen(false)
        setHighlight(-1)
        break
      default:
        break
    }
  }

  return (
    <div className={`select ${className}`} ref={rootRef}>
      <button
        type="button"
        className="select-btn"
        aria-label={ariaLabel ? `${ariaLabel}: ${current ? current.label : 'None'}` : undefined}
        aria-describedby={describedBy}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        aria-activedescendant={open && highlight >= 0 ? optId(highlight) : undefined}
        disabled={disabled}
        onClick={() => { if (open) { setOpen(false); setHighlight(-1) } else openMenu() }}
        onKeyDown={onButtonKey}
      >
        <span className="select-value">{current ? current.label : 'None'}</span>
        <ChevronDown size={14} className={`select-chevron ${open ? 'open' : ''}`} aria-hidden="true" />
      </button>
      {open && (
        <ul
          id={listboxId}
          className={`select-list${dropUp ? ' drop-up' : ''}`}
          role="listbox"
          aria-label={ariaLabel}
          ref={listRef}
          style={{ maxHeight: maxH, ...(hClamp.left !== undefined ? { left: hClamp.left, right: 'auto' as const } : {}), ...(hClamp.right !== undefined ? { right: hClamp.right } : {}) }}
        >
          {options.map((o, i) => (
            <li
              key={o.value}
              id={optId(i)}
              role="option"
              aria-selected={o.value === value}
              className={`select-option ${o.value === value ? 'selected' : ''} ${i === highlight ? 'highlight' : ''}`}
              onMouseEnter={() => setHighlight(i)}
              onClick={() => choose(o.value)}
            >
              <span className="select-option-label">{o.label}</span>
              {o.hint && <span className="select-option-hint">{o.hint}</span>}
              {o.value === value && <Check size={13} className="select-check" aria-hidden="true" />}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
