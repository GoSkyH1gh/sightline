import { useEffect, useRef, useState } from 'react'

import { X, ChevronLeft, ChevronRight, FolderOpen, ScanSearch } from 'lucide-react'

import { imageUrl } from '../api'
import type { FileRow } from '../api'
import type { ItemHandler } from './PhotoGrid'

/** A lightbox item is a file row; search results additionally carry a score. */
export type LightboxItem = FileRow & { score?: number }

interface LightboxProps {
  items: LightboxItem[]
  index: number
  onClose: () => void
  onNavigate: (index: number) => void
  onSimilar?: ItemHandler
  onReveal?: ItemHandler
}

/**
 * Modal image viewer. Focus is moved into the dialog on open and returned to
 * the trigger on close; arrows navigate, Escape closes.
 */
export default function Lightbox({ items, index, onClose, onNavigate, onSimilar, onReveal }: LightboxProps) {
  const [src, setSrc] = useState<string | null>(null)
  const [loadedFor, setLoadedFor] = useState<string | null>(null)
  const [loadErrorFor, setLoadErrorFor] = useState<string | null>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const backdropRef = useRef<HTMLDivElement>(null)
  const item = items[index]
  const loadError = item && loadErrorFor === item.image_path

  // remember the trigger so focus can be returned to it on close
  const triggerRef = useRef<Element | null>(null)
  useEffect(() => {
    triggerRef.current = document.activeElement
    closeRef.current?.focus()
    return () => {
      const t = triggerRef.current
      if (t && document.contains(t)) (t as HTMLElement).focus()
    }
  }, [])

  useEffect(() => {
    if (!item || loadedFor === item.image_path) return
    let cancelled = false
    imageUrl(item.image_path)
      .then((u) => { if (!cancelled) { setSrc(u); setLoadedFor(item.image_path) } })
      .catch(() => { if (!cancelled) { setLoadErrorFor(item.image_path); setLoadedFor(item.image_path) } })
    return () => { cancelled = true }
  }, [item, index, loadedFor])

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose() }
      else if (e.key === 'ArrowRight') onNavigate(Math.min(items.length - 1, index + 1))
      else if (e.key === 'ArrowLeft') onNavigate(Math.max(0, index - 1))
      else if (e.key === 'Tab') {
        // keep focus inside the dialog
        const backdrop = backdropRef.current
        const focusables = backdrop?.querySelectorAll('button')
        if (!backdrop || !focusables || focusables.length === 0) return
        const first = focusables[0] as HTMLElement
        const last = focusables[focusables.length - 1] as HTMLElement
        // clicking the non-focusable stage drops focus on <body>; pull it back in
        if (!backdrop.contains(document.activeElement)) {
          e.preventDefault()
          ;(e.shiftKey ? last : first).focus()
        } else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
      }
    }
    document.addEventListener('keydown', onKey)
    document.body.style.overflow = 'hidden'
    // lock the page behind: body overflow alone doesn't stop an inner scroll
    // container (main.main) from scroll-chaining on wheel over the backdrop
    const backdrop = backdropRef.current
    const onWheel = (e: WheelEvent) => { e.preventDefault(); e.stopPropagation() }
    const onTouch = (e: TouchEvent) => { e.preventDefault() }
    backdrop?.addEventListener('wheel', onWheel, { passive: false })
    backdrop?.addEventListener('touchmove', onTouch, { passive: false })
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = ''
      backdrop?.removeEventListener('wheel', onWheel)
      backdrop?.removeEventListener('touchmove', onTouch)
    }
  }, [index, items.length, onClose, onNavigate])

  if (!item) return null
  const meta: string[] = []
  if (item.date_taken) meta.push(new Date(item.date_taken).toLocaleString())
  if (item.width && item.height) meta.push(`${item.width}\u00D7${item.height}`)
  if (item.score != null) meta.push(`${(item.score * 100).toFixed(0)}% match`)

  return (
    <div
      ref={backdropRef}
      className="lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Image viewer: ${item.image_path}`}
      onClick={onClose}
    >
      <div className="lightbox-top" onClick={(e) => e.stopPropagation()}>
        <span className="path" title={item.image_path}>{item.image_path}</span>
        <button type="button" className="icon-btn" aria-label="Find similar images" title="Find similar images"
          onClick={() => onSimilar?.(item)}>
          <ScanSearch size={15} />
        </button>
        <button type="button" className="icon-btn" aria-label="Show in folder" title="Show in folder"
          onClick={() => onReveal?.(item)}>
          <FolderOpen size={15} />
        </button>
        <button type="button" className="icon-btn" ref={closeRef} aria-label="Close viewer" onClick={onClose}>
          <X size={16} />
        </button>
      </div>
      <div className="lightbox-stage" onClick={(e) => e.stopPropagation()}>
        {loadedFor === item.image_path && src
          ? <img src={src} alt={item.image_path} draggable={false} />
          : loadError
            ? (
              <div className="lightbox-load-error" role="alert">
                <p>Couldn't load the full image.</p>
                <button type="button" className="btn btn-sm" onClick={() => { setLoadErrorFor(null); setLoadedFor(null); setSrc(null) }}>
                  Try again
                </button>
              </div>
            )
            : <div className="spinner" aria-label="Loading image" />}
        {index > 0 && (
          <button type="button" className="lightbox-nav prev" aria-label="Previous image"
            onClick={() => onNavigate(index - 1)}>
            <ChevronLeft size={20} />
          </button>
        )}
        {index < items.length - 1 && (
          <button type="button" className="lightbox-nav next" aria-label="Next image"
            onClick={() => onNavigate(index + 1)}>
            <ChevronRight size={20} />
          </button>
        )}
      </div>
      <div className="lightbox-meta">
        <span>{index + 1} of {items.length}</span>
        {meta.map((m) => <span key={m}>{m}</span>)}
      </div>
    </div>
  )
}
