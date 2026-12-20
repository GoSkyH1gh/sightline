import { useEffect, useRef, useState } from 'react'

import { X, ChevronLeft, ChevronRight, FolderOpen, FileText } from 'lucide-react'

import { renderUrl, thumbUrl } from '../api'

/**
 * Document viewer modal for PDFs and text documents. PDFs show rendered pages
 * with page navigation; both kinds show the extracted text next to the page.
 * Escape closes, arrows flip pages, focus is trapped inside the dialog.
 */
export default function DocumentView({ item, onClose, onReveal }) {
  const isPdf = item.kind === 'pdf'
  const pages = item.pages || 1
  const [page, setPage] = useState(1)
  const [src, setSrc] = useState(null)
  const [loadedFor, setLoadedFor] = useState(null)
  const closeRef = useRef(null)
  const backdropRef = useRef(null)

  useEffect(() => {
    closeRef.current?.focus()
    const key = `${item.image_path}|${page}`
    if (loadedFor === key) return
    let cancelled = false
    const load = isPdf ? renderUrl(item.image_path, page, 1400) : thumbUrl(item.image_path)
    load
      .then((u) => { if (!cancelled) { setSrc(u); setLoadedFor(key) } })
      .catch(() => { if (!cancelled) setLoadedFor(key) })
    return () => { cancelled = true }
  }, [item, page, isPdf, loadedFor])

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') onClose()
      else if (e.key === 'ArrowRight' && isPdf) setPage((p) => Math.min(pages, p + 1))
      else if (e.key === 'ArrowLeft' && isPdf) setPage((p) => Math.max(1, p - 1))
      else if (e.key === 'Tab') {
        const focusables = backdropRef.current?.querySelectorAll('button')
        if (!focusables || focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
      }
    }
    document.addEventListener('keydown', onKey)
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = ''
    }
  }, [page, pages, isPdf, onClose])

  const ext = (item.image_path.split('.').pop() || '').toLowerCase()
  const text = (item.ocr_text || '').trim()

  return (
    <div
      ref={backdropRef}
      className="lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Document viewer: ${item.image_path}`}
      onClick={onClose}
    >
      <div className="lightbox-top" onClick={(e) => e.stopPropagation()}>
        <span className="doc-ext">{ext}</span>
        <span className="path" title={item.image_path}>{item.image_path}</span>
        <button type="button" className="icon-btn" aria-label="Show in folder" title="Show in folder"
          onClick={() => onReveal?.(item)}>
          <FolderOpen size={15} />
        </button>
        <button type="button" className="icon-btn" ref={closeRef} aria-label="Close viewer" onClick={onClose}>
          <X size={16} />
        </button>
      </div>

      <div className="doc-body" onClick={(e) => e.stopPropagation()}>
        <div className="lightbox-stage doc-stage">
          {loadedFor === `${item.image_path}|${page}` && src
            ? <img src={src} alt={`${item.image_path} page ${page}`} />
            : <div className="spinner" aria-label="Loading page" />}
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
            {isPdf && <span className="doc-page">page {page} of {pages}</span>}
          </div>
          <div className="doc-text">
            {text ? text : <span className="doc-text-empty">No text could be extracted from this file.</span>}
          </div>
        </aside>
      </div>

      <div className="lightbox-meta">
        {isPdf ? `Page ${page} of ${pages}` : ext || 'document'}
        {item.date_taken && ` · ${new Date(item.date_taken).toLocaleString()}`}
      </div>
    </div>
  )
}
