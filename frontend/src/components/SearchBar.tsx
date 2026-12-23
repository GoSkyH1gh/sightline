import { useEffect, useRef, useState } from 'react'
import type { ChangeEvent, RefObject } from 'react'

import { Search, X } from 'lucide-react'

interface SearchBarProps {
  initialQuery?: string
  disabled?: boolean
  /** Shown instead of "Index a folder first" when disabled for another reason (e.g. no model). */
  disabledPlaceholder?: string
  onSearch: (query: string) => void
  onClear?: () => void
  inputRef?: RefObject<HTMLInputElement | null>
}

/** Search field with 300 ms debounce; '/' and Ctrl+K focus it from anywhere. */
export default function SearchBar({ initialQuery = '', disabled, disabledPlaceholder, onSearch, onClear, inputRef: externalRef }: SearchBarProps) {
  const [value, setValue] = useState(initialQuery)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const localRef = useRef<HTMLInputElement>(null)
  const inputRef = externalRef ?? localRef

  useEffect(() => { setValue(initialQuery) }, [initialQuery])

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === '/' && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '')) {
        // don't steal focus from an open modal (viewer, overlays, context menu)
        if (document.querySelector('.lightbox-backdrop, .overlay-full, .context-menu, .doc-view')) return
        if (inputRef.current?.disabled) return // search off (empty library): dead key, don't swallow it
        e.preventDefault()
        inputRef.current?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [inputRef])

  const submit = (q: string) => {
    const query = q.trim()
    if (query) onSearch(query)
    else onClear?.() // empty field = back to the whole library
  }

  const onChange = (e: ChangeEvent<HTMLInputElement>) => {
    const q = e.target.value
    setValue(q)
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => submit(q), 300)
  }

  return (
    <div className="search-wrap">
      <form
        className={`search-form ${value ? 'has-clear' : ''}`}
        role="search"
        onSubmit={(e) => { e.preventDefault(); if (timerRef.current) clearTimeout(timerRef.current); submit(value) }}
      >
        <span className="search-icon" aria-hidden="true"><Search size={15} /></span>
        <input
          ref={inputRef}
          type="search"
          className="search-input"
          value={value}
          onChange={onChange}
          placeholder={disabled ? (disabledPlaceholder ?? 'Index a folder first') : 'Describe what you are looking for\u2026'}
          aria-label="Search your files"
          disabled={disabled}
        />
        {value ? (
          <button
            type="button"
            className="search-clear"
            aria-label="Clear search"
            onClick={() => { setValue(''); if (timerRef.current) clearTimeout(timerRef.current); onClear?.(); inputRef.current?.focus() }}
          >
            <X size={14} />
          </button>
        ) : (
          <kbd className="search-kbd" aria-hidden="true">/</kbd>
        )}
      </form>
    </div>
  )
}
