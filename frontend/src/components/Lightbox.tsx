import { useEffect, useRef, useState } from 'react'

import { X, ChevronLeft, ChevronRight, FolderOpen, ScanSearch, Copy, Trash2, ZoomIn } from 'lucide-react'

import { imageUrl, blobUseStartKey, blobUseEndKey, getFile } from '../api'

import type { FileRow, FileDetail } from '../api'

import type { ItemHandler } from './PhotoGrid'

import Tooltip from './Tooltip'

import { fmtBytes } from '../format'

/** A lightbox item is a file row; search results additionally carry a score. */
export type LightboxItem = FileRow & { score?: number }

interface LightboxProps {
  items: LightboxItem[]
  index: number
  onClose: () => void
  onNavigate: (index: number) => void
  onSimilar?: ItemHandler
  onReveal?: ItemHandler
  onCopyImage?: (item: LightboxItem, src: string | null) => void
  onRemoveFromIndex?: ItemHandler
}

/**
 * Modal image viewer. The image always fits the window; Z or a click toggles
 * 100% zoom where panning is contained in the stage. Arrows navigate, Esc
 * closes and focus returns to the thumbnail that opened it. The details bar
 * shows name (top), date, dimensions, folder and file size.
 */
export default function Lightbox({ items, index, onClose, onNavigate, onSimilar, onReveal, onCopyImage, onRemoveFromIndex }: LightboxProps) {
  const [src, setSrc] = useState<string | null>(null)
  const [loadedFor, setLoadedFor] = useState<string | null>(null)
  const [loadErrorFor, setLoadErrorFor] = useState<string | null>(null)
  const attemptsRef = useRef(0)
  const loadRef = useRef<() => void>(() => {})
  const reloadRef = useRef<() => void>(() => {})
  // keyed by path so switching images resets zoom/details without setState in effects
  const [detail, setDetail] = useState<{ path: string; data: FileDetail } | null>(null)
  const [zoomedPath, setZoomedPath] = useState<string | null>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const backdropRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const item = items[index]
  const zoomed = item ? zoomedPath === item.image_path : false
  const loadError = item && loadErrorFor === item.image_path

  // remember the trigger so focus can be returned to it on close
  const triggerRef = useRef<Element | null>(null)
  useEffect(() => {
    triggerRef.current = document.activeElement
    closeRef.current?.focus()
    return () => {
      const t = triggerRef.current
      if (t && document.contains(t)) (t as HTMLElement).focus()
      else document.getElementById('main')?.focus() // trigger unmounted (e.g. removed from index)
    }
  }, [])

  const runRef = useRef(0) // per-run token: a StrictMode double-mount must not double-start
  const heldRef = useRef<string | null>(null)
  const release = () => { if (heldRef.current) { blobUseEndKey(heldRef.current); heldRef.current = null } }
  const loadedForRef = useRef<string | null>(loadedFor)
  useEffect(() => { loadedForRef.current = loadedFor }) // declared before the load effect so it reads fresh
  // one media controller per viewer, aborted only on unmount: loadedFor leaves
  // the effect deps, so a re-run must not abort the <img> onError retry fetch
  const mediaAcRef = useRef<AbortController | null>(null)
  useEffect(() => {
    const ac = new AbortController()
    mediaAcRef.current = ac
    return () => ac.abort()
  }, [])
  useEffect(() => {
    const run = ++runRef.current
    if (!item || loadedForRef.current === item.image_path) return
    attemptsRef.current = 0
    const key = `/image|${item.image_path}`
    const load = () => {
      // retries bypass the blob cache (force): the cached URL may have been
      // revoked by LRU eviction during rapid navigation, or hold bad bytes
      imageUrl(item.image_path, mediaAcRef.current?.signal, attemptsRef.current > 0)
        .then((u) => {
          if (run !== runRef.current) return
          blobUseStartKey(key)
          heldRef.current = key
          setSrc(u)
          setLoadedFor(item.image_path)
        })
        .catch(() => { if (run === runRef.current) { setLoadErrorFor(item.image_path); setLoadedFor(item.image_path) } })
    }
    loadRef.current = load
    reloadRef.current = () => { attemptsRef.current = 0; setLoadErrorFor(null); setSrc(null); setLoadedFor(null); load() }
    load()
    getFile(item.image_path, mediaAcRef.current?.signal)
      .then((d) => { if (run === runRef.current) setDetail({ path: item.image_path, data: d }) })
      .catch(() => { /* details are best-effort; the image itself matters more */ })
    return () => { release() }
  }, [item, index])

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose() }
      else if (e.key === 'ArrowRight') onNavigate(Math.min(items.length - 1, index + 1))
      else if (e.key === 'ArrowLeft') onNavigate(Math.max(0, index - 1))
      else if ((e.key === 'z' || e.key === 'Z') && item && !e.ctrlKey && !e.metaKey && !e.altKey) setZoomedPath((p) => (p === item.image_path ? null : item.image_path))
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
    const prevOverflow = document.body.style.overflow // restore on close, don't clobber a parent overlay's lock
    document.body.style.overflow = 'hidden'
    // lock the page behind: body overflow alone doesn't stop an inner scroll
    // container (main.main) from scroll-chaining on wheel over the backdrop.
    // When zoomed, the wheel pans the stage instead — that stays inside.
    const backdrop = backdropRef.current
    const onWheel = (e: WheelEvent) => {
      if (zoomed && stageRef.current && stageRef.current.contains(e.target as Node)) return
      e.preventDefault()
      e.stopPropagation()
    }
    const onTouch = (e: TouchEvent) => {
      if (zoomed && stageRef.current && stageRef.current.contains(e.target as Node)) return
      e.preventDefault()
    }
    backdrop?.addEventListener('wheel', onWheel, { passive: false })
    backdrop?.addEventListener('touchmove', onTouch, { passive: false })
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = prevOverflow
      backdrop?.removeEventListener('wheel', onWheel)
      backdrop?.removeEventListener('touchmove', onTouch)
    }
  }, [index, items.length, onClose, onNavigate, zoomed, item])

  if (!item) return null
  const detailData = detail && detail.path === item.image_path ? detail.data : null
  const meta: string[] = []
  if (item.date_taken) meta.push(new Date(item.date_taken).toLocaleString())
  if (item.width && item.height) meta.push(`${item.width}\u00D7${item.height}`)
  const folder = detailData?.folder || item.image_path.split(/[\\/]/).slice(0, -1).join('/')
  if (folder) meta.push(folder.split(/[\\/]/).filter(Boolean).pop() || folder)
  if (detailData?.size_bytes) meta.push(fmtBytes(detailData.size_bytes))
  if (item.score != null) meta.push(`${(item.score * 100).toFixed(0)}% match`)

  return (
    <div
      ref={backdropRef}
      className="lightbox-backdrop overlay-full"
      role="dialog"
      aria-modal="true"
      aria-label={`Image viewer: ${item.image_path}`}
      onClick={onClose}
    >
      <div className="lightbox-top" onClick={(e) => e.stopPropagation()}>
        <Tooltip content={item.image_path} side="bottom">
          <span className="path">{item.image_path}</span>
        </Tooltip>
        <Tooltip content={zoomed ? 'Zoom to fit (Z)' : 'Zoom to 100% (Z)'} side="bottom">
        <button
          type="button"
          className={`icon-btn${zoomed ? ' active' : ''}`}
          aria-label={zoomed ? 'Zoom to fit' : 'Zoom to 100%'}
          aria-pressed={zoomed}
          onClick={() => setZoomedPath((p) => (p === item.image_path ? null : item.image_path))}
        >
          <ZoomIn size={15} />
        </button>
        </Tooltip>
        <Tooltip content="Copy picture to the clipboard" side="bottom">
        <button type="button" className="icon-btn" aria-label="Copy picture"
          onClick={() => onCopyImage?.(item, src)}>
          <Copy size={15} />
        </button>
        </Tooltip>
        <Tooltip content="Find similar images" side="bottom">
        <button type="button" className="icon-btn" aria-label="Find similar images"
          onClick={() => onSimilar?.(item)}>
          <ScanSearch size={15} />
        </button>
        </Tooltip>
        <Tooltip content="Open in folder" side="bottom">
        <button type="button" className="icon-btn" aria-label="Open in folder"
          onClick={() => onReveal?.(item)}>
          <FolderOpen size={15} />
        </button>
        </Tooltip>
        <Tooltip content="Remove from index (the file itself is kept)" side="bottom">
        <button type="button" className="icon-btn danger" aria-label="Remove from index"
          onClick={() => onRemoveFromIndex?.(item)}>
          <Trash2 size={15} />
        </button>
        </Tooltip>
        <Tooltip content="Close viewer (Esc)" side="bottom">
        <button type="button" className="icon-btn" ref={closeRef} aria-label="Close viewer" onClick={onClose}>
          <X size={16} />
        </button>
        </Tooltip>
      </div>
      <div
        ref={stageRef}
        className={`lightbox-stage${zoomed ? ' zoomed' : ''}`}
        onClick={(e) => e.stopPropagation()}
      >
        {loadedFor === item.image_path && src && !loadError
          ? (
            <img
              src={src}
              alt={item.image_path}
              draggable={false}
              className={zoomed ? 'zoomed' : undefined}
              onClick={() => setZoomedPath((p) => (p === item.image_path ? null : item.image_path))}
              onLoad={release}
              onError={() => {
                release()
                if (attemptsRef.current < 3) { attemptsRef.current += 1; loadRef.current() }
                else setLoadErrorFor(item.image_path)
              }}
            />
          )
          : loadError
            ? (
              <div className="lightbox-load-error" role="alert">
                <p>Couldn't load the full image.</p>
                <button type="button" className="btn btn-sm" onClick={() => reloadRef.current()}>
                  Try again
                </button>
              </div>
            )
            : <div className="viewer-loading" role="status"><div className="spinner" aria-hidden="true" /> Loading image</div>}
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
        <span aria-live="polite">{index + 1} of {items.length}</span>
        {meta.map((m) => <span key={m}>{m}</span>)}
      </div>
    </div>
  )
}
