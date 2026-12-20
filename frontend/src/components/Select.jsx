import { useEffect, useRef, useState } from 'react'

import { Check, ChevronDown } from 'lucide-react'

/**
 * Custom dropdown that feels like a native desktop menu: a button showing the
 * current value, opening a listbox with checkmark + arrow-key navigation,
 * closing on outside click / Escape. Replaces raw <select> in Settings and
 * the filters popover.
 *
 * options: [{ value, label, hint? }] — label may contain a marker like
 * " — recommended"; pass plain strings.
 */
export default function Select({ value, onChange, options, ariaLabel, disabled, className = '' }) {
  const [open, setOpen] = useState(false)
  const [highlight, setHighlight] = useState(-1)
  const rootRef = useRef(null)
  const listRef = useRef(null)

  const current = options.find((o) => o.value === value)

  useEffect(() => {
    if (!open) return
    const onDoc = (e) => { if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false) }
    const onKey = (e) => { if (e.key === 'Escape') { setOpen(false); rootRef.current?.querySelector('button')?.focus() } }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  useEffect(() => {
    if (open && listRef.current && highlight >= 0) {
      listRef.current.querySelectorAll('[role="option"]')[highlight]?.scrollIntoView({ block: 'nearest' })
    }
  }, [open, highlight])

  const choose = (v) => {
    onChange(v)
    setOpen(false)
    rootRef.current?.querySelector('button')?.focus()
  }

  const onButtonKey = (e) => {
    if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      setOpen(true)
      setHighlight(Math.max(0, options.findIndex((o) => o.value === value)))
    }
  }

  const onListKey = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setHighlight((h) => Math.min(options.length - 1, h + 1)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setHighlight((h) => Math.max(0, h - 1)) }
    else if (e.key === 'Enter' && highlight >= 0) { e.preventDefault(); choose(options[highlight].value) }
    else if (e.key === 'Tab') { setOpen(false) }
  }

  return (
    <div className={`select ${className}`} ref={rootRef}>
      <button
        type="button"
        className="select-btn"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => { setOpen((o) => !o); setHighlight(Math.max(0, options.findIndex((o) => o.value === value))) }}
        onKeyDown={onButtonKey}
      >
        <span className="select-value">{current ? current.label : '—'}</span>
        <ChevronDown size={14} className={`select-chevron ${open ? 'open' : ''}`} aria-hidden="true" />
      </button>
      {open && (
        <ul className="select-list" role="listbox" aria-label={ariaLabel} ref={listRef} onKeyDown={onListKey} tabIndex={-1}>
          {options.map((o, i) => (
            <li
              key={o.value}
              role="option"
              aria-selected={o.value === value}
              className={`select-option ${o.value === value ? 'selected' : ''} ${i === highlight ? 'highlight' : ''}`}
              onMouseEnter={() => setHighlight(i)}
              onClick={() => choose(o.value)}
            >
              <span className="select-option-label">{o.label}</span>
              {o.value === value && <Check size={13} className="select-check" aria-hidden="true" />}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
