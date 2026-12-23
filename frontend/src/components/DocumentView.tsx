import { useEffect, useRef, useState } from 'react'

import { X, ChevronLeft, ChevronRight, FolderOpen, FileText } from 'lucide-react'

import { getFile, renderUrl, thumbUrl, blobUseStartKey, blobUseEndKey } from '../api'
import { extOf } from '../format'
import type { FileRow } from '../api'
import type { ItemHandler } from './PhotoGrid'
import Tooltip from './Tooltip'

/** A document item may carry OCR text (or not, if it came from a list payload). */
export type DocumentItem = FileRow & { ocr_text?: string | null }

interface DocumentViewProps {
  item: DocumentItem
  onClose: () => void
  onReveal?: ItemHandler
}

/**
 * Document viewer modal for PDFs and text documents. PDFs show rendered pages
 * with page navigation; both kinds show the extracted text next to the page.
 * Escape closes, arrows flip pages, focus is trapped inside the dialog.
 */
export default function DocumentView({ item, onClose, onReveal }: DocumentViewProps) {
  const isPdf = item.kind === 'pdf'
  const pages = item.pages || 1
  const [page, setPage] = useState(1)
  const [src, setSrc] = useState<string | null>(null)
  const [loadedFor, setLoadedFor] = useState<string | null>(null)
  const [loadErrorFor, setLoadErrorFor] = useState<string | null>(null)
  const attemptsRef = useRef(0)
  const loadRef = useRef<() => void>(() => {})
  const reloadRef = useRef<() => void>(() => {})
  const closeRef = useRef<HTMLButtonElement>(null)
  const backdropRef = useRef<HTMLDivElement>(null)

  // remember the trigger so focus can be returned to it on close
  const triggerRef = useRef<Element | null>(null)
  useEffect(() => {
    triggerRef.current = document.activeElement
    return () => {
      const t = triggerRef.current
      if (t && document.contains(t)) (t as HTMLElement).focus()
    }
  }, [])

  const runRef = useRef(0)
  const heldRef = useRef<string | null>(null)
  const release = () => { if (heldRef.current) { blobUseEndKey(heldRef.current); heldRef.current = null } }
  const loadedForRef = useRef<string | null>(loadedFor)
  useEffect(() => { loadedForRef.current = loadedFor }) // declared before the load effect so it reads fresh
  // one media controller per viewer, aborted only on unmount (see Lightbox)
  const mediaAcRef = useRef<AbortController | null>(null)
  useEffect(() => {
    const ac = new AbortController()
    mediaAcRef.current = ac
    return () => ac.abort()
  }, [])
  useEffect(() => {
    closeRef.current?.focus()
    const key = `${item.image_path}|${page}`
    const run = ++runRef.current
    if (loadedForRef.current === key) return
    attemptsRef.current = 0
    // must match the blob-cache key exactly: /api/render|path|page|width
    const blobKey = isPdf ? `/api/render|${item.image_path}|${page}|1400` : `/api/thumb|${item.image_path}`
    const load = () => {
      const force = attemptsRef.current > 0
      const p = isPdf ? renderUrl(item.image_path, page, 1400, mediaAcRef.current?.signal, force) : thumbUrl(item.image_path, mediaAcRef.current?.signal, force)
      p.then((u) => {
        if (run !== runRef.current) return
        blobUseStartKey(blobKey)
        heldRef.current = blobKey
        setSrc(u)
        setLoadedFor(key)
      }).catch(() => { if (run === runRef.current) { setLoadErrorFor(key); setLoadedFor(key) } })
    }
    loadRef.current = load
    reloadRef.current = () => { attemptsRef.current = 0; setLoadErrorFor(null); setSrc(null); setLoadedFor(null); load() }
    load()
    return () => { release() }
  }, [item, page, isPdf])

  const loadError = loadErrorFor === `${item.image_path}|${page}`

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose() }
      else if (e.key === 'ArrowRight' && isPdf) setPage((p) => Math.min(pages, p + 1))
      else if (e.key === 'ArrowLeft' && isPdf) setPage((p) => Math.max(1, p - 1))
      else if (e.key === 'Tab') {
        const backdrop = backdropRef.current
        const focusables = backdrop?.querySelectorAll('button, .doc-text[tabindex]')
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
    const prevOverflow = document.body.style.overflow // restore on close, don't clobber a parent overlay's lock
    document.body.style.overflow = 'hidden'
    // same scroll lock as the photo viewer: the page behind never scrolls
    const backdrop = backdropRef.current
    const onWheel = (e: WheelEvent) => {
      // the extracted-text panel scrolls itself; everything else stays locked
      const panel = backdrop?.querySelector('.doc-text')
      if (panel && panel.contains(e.target as Node)) return
      e.preventDefault()
      e.stopPropagation()
    }
    const onTouch = (e: TouchEvent) => { e.preventDefault() }
    backdrop?.addEventListener('wheel', onWheel, { passive: false })
    backdrop?.addEventListener('touchmove', onTouch, { passive: false })
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = prevOverflow
      backdrop?.removeEventListener('wheel', onWheel)
      backdrop?.removeEventListener('touchmove', onTouch)
    }
  }, [page, pages, isPdf, onClose])

  const ext = extOf(item.image_path)
  // list/search payloads omit OCR text (they can be huge), so fetch the full
  // row on demand when the item didn't carry it
  const [fullText, setFullText] = useState<string | null>(item.ocr_text ?? null)
  const [textError, setTextError] = useState(false)
  const [textReq, setTextReq] = useState(0)
  useEffect(() => {
    if (fullText !== null) return // already have the text
    let cancelled = false
    const ac = new AbortController()
    getFile(item.image_path, ac.signal)
      .then((f) => { if (!cancelled) { setFullText(f.ocr_text || ''); setTextError(false) } })
      .catch(() => { if (!cancelled) setTextError(true) })
    return () => { cancelled = true; ac.abort() }
  }, [item.image_path, fullText, textReq])
  const text = (fullText || '').trim()

  return (
    <div
      ref={backdropRef}
      className="lightbox-backdrop overlay-full"
      role="dialog"
      aria-modal="true"
      aria-label={`Document viewer: ${item.image_path}`}
      onClick={onClose}
    >
      <div className="lightbox-top" onClick={(e) => e.stopPropagation()}>
        <span className="doc-ext">{ext}</span>
        <Tooltip content={item.image_path} side="bottom">
          <span className="path">{item.image_path}</span>
        </Tooltip>
        <Tooltip content="Open in folder" side="bottom">
        <button type="button" className="icon-btn" aria-label="Open in folder"
          onClick={() => onReveal?.(item)}>
          <FolderOpen size={15} />
        </button>
        </Tooltip>
        <Tooltip content="Close viewer (Esc)" side="bottom">
        <button type="button" className="icon-btn" ref={closeRef} aria-label="Close viewer" onClick={onClose}>
          <X size={16} />
        </button>
        </Tooltip>
      </div>

      <div className="doc-body" onClick={(e) => e.stopPropagation()}>
        <div className="lightbox-stage doc-stage">
          {loadedFor === `${item.image_path}|${page}` && src
            ? <img src={src} alt={`${item.image_path} page ${page}`} draggable={false}
                onLoad={release}
                onError={() => {
                  release()
                  if (attemptsRef.current < 3) { attemptsRef.current += 1; loadRef.current() }
                  else { setLoadErrorFor(`${item.image_path}|${page}`); setSrc(null) }
                }} />
            : loadError
              ? (
                <div className="lightbox-load-error" role="alert">
                  <p>Couldn't render this page.</p>
                  <button type="button" className="btn btn-sm" onClick={() => reloadRef.current()}>
                    Try again
                  </button>
                </div>
              )
              : <div className="viewer-loading" role="status"><div className="spinner" aria-hidden="true" /> Loading page</div>}
          {isPdf && page > 1 && (
            <button type="button" className="lightbox-nav prev" aria-label="Previous page"
              onClick={() => setPage((p) => Math.max(1, p - 1))}>
              <ChevronLeft size={20} />
            </button>
          )}
          {isPdf && page < pages && (
            <button type="button" className="lightbox-nav next" aria-label="Next page"
              onClick={() => setPage((p) => Math.min(pages, p + 1))}>
              <ChevronRight size={20} />
            </button>
          )}
        </div>

        <aside className="doc-text-panel" aria-label="Extracted text">
          <div className="doc-text-head">
            <FileText size={14} />
            <span>{isPdf ? `Extracted text (${pages} page${pages === 1 ? '' : 's'})` : 'File contents'}</span>
          </div>
          <div
            className="doc-text"
            tabIndex={0}
            role="region"
            aria-label="Extracted text"
            onKeyDown={(e) => {
              // global handlers may otherwise eat these keys; the focused
              // panel scrolls itself so keyboard-only users can read long OCR text
              const el = e.currentTarget
              const step = el.clientHeight * 0.9
              if (e.key === 'PageDown') { e.preventDefault(); e.stopPropagation(); el.scrollBy({ top: step }) }
              else if (e.key === 'PageUp') { e.preventDefault(); e.stopPropagation(); el.scrollBy({ top: -step }) }
              else if (e.key === 'ArrowDown') { e.preventDefault(); e.stopPropagation(); el.scrollBy({ top: 40 }) }
              else if (e.key === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); el.scrollBy({ top: -40 }) }
              else if (e.key === 'Home') { e.preventDefault(); e.stopPropagation(); el.scrollTop = 0 }
              else if (e.key === 'End') { e.preventDefault(); e.stopPropagation(); el.scrollTop = el.scrollHeight }
            }}
          >
            {textError
              ? (
                <div className="doc-text-empty" role="alert">
                  <p>Couldn't load the extracted text.</p>
                  <button type="button" className="btn btn-sm" onClick={() => setTextReq((n) => n + 1)}>Try again</button>
                </div>
              )
              : text
                ? text
                : <span className="doc-text-empty">No text could be extracted from this file.</span>}
          </div>
        </aside>
      </div>

      <div className="lightbox-meta">
        <span aria-live="polite">{isPdf ? `Page ${page} of ${pages}` : ext || 'document'}</span>
        {item.date_taken && `, ${new Date(item.date_taken).toLocaleString()}`}
      </div>
    </div>
  )
}
