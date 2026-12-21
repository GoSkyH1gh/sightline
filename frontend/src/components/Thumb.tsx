import { memo, useEffect, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'

import { FolderOpen, ScanSearch } from 'lucide-react'

import { thumbUrl } from '../api'
import { baseName } from '../format'
import type { FileRow } from '../api'

interface ThumbProps {
  item: FileRow
  onOpen?: (item: FileRow) => void
  onSimilar?: (item: FileRow) => void
  onReveal?: (item: FileRow) => void
  onContextMenu?: (e: ReactMouseEvent) => void
  badge?: ReactNode
  /** roving tabindex for grid keyboard navigation */
  tabIndex?: number
  onCellFocus?: (item: FileRow) => void
}

/**
 * A fixed-aspect thumbnail cell. The image loads as a blob (the API requires
 * an auth header) and fades in; the cell box never changes size, so there is
 * no layout shift while scrolling. The cell is a <button>; the action icons
 * are sibling buttons overlaid on top (no nested interactive elements).
 * Fetches start only when the cell scrolls near the viewport (IntersectionObserver).
 */
const Thumb = memo(function Thumb({ item, onOpen, onSimilar, onReveal, onContextMenu, badge, tabIndex, onCellFocus }: ThumbProps) {
  // `loadedFor` tracks which path the current src belongs to, so switching
  // images never flashes the previous picture (and no sync setState in effects).
  const [src, setSrc] = useState<string | null>(null)
  const [loadedFor, setLoadedFor] = useState<string | null>(null)
  // decode failures (corrupt files) happen after the fetch succeeds, so the
  // <img> itself reports them
  const [decodeFailed, setDecodeFailed] = useState(false)
  const [visible, setVisible] = useState(() => typeof window === 'undefined' || !('IntersectionObserver' in window))
  const wrapRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = wrapRef.current
    if (!el || visible) return
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        setVisible(true)
        io.disconnect()
      }
    }, { rootMargin: '150px 0px' })
    io.observe(el)
    return () => io.disconnect()
  }, [visible])

  useEffect(() => {
    if (!visible || loadedFor === item.image_path) return
    let cancelled = false
    let attempts = 0
    let retryTimer: ReturnType<typeof setTimeout> | null = null
    const load = () => {
      setDecodeFailed(false)
      thumbUrl(item.image_path)
        .then((u) => { if (!cancelled) { setSrc(u); setLoadedFor(item.image_path) } })
        .catch(() => {
          if (cancelled) return
          attempts += 1
          // transient failures (e.g. backend restarted mid-session) get a
          // couple of retries before we give up and show the error badge
          if (attempts < 3) retryTimer = setTimeout(load, 800 * attempts)
          else setLoadedFor(item.image_path)
        })
    }
    load()
    return () => { cancelled = true; if (retryTimer) clearTimeout(retryTimer) }
  }, [item.image_path, loadedFor, visible])

  const ready = loadedFor === item.image_path
  const failed = (ready && !src) || (ready && decodeFailed)
  const kind = item.kind || 'image'
  const ext = kind === 'image' ? '' : (item.image_path.split('.').pop() || 'doc').toLowerCase()

  return (
    <div className="thumb-wrap" ref={wrapRef}>
      <button
        type="button"
        className="thumb"
        tabIndex={tabIndex ?? 0}
        onFocus={() => onCellFocus?.(item)}
        onClick={() => onOpen?.(item)}
        onContextMenu={onContextMenu}
        aria-label={`Open ${kind === 'image' ? 'image' : 'document'} ${baseName(item.image_path)}`}
        title={item.image_path}
      >
        {ready && src && !decodeFailed && (
          <img
            src={src}
            alt=""
            loading="lazy"
            decoding="async"
            className="loaded"
            draggable={false}
            onError={() => setDecodeFailed(true)}
          />
        )}
        {failed && <span className="thumb-badge">Couldn't load preview</span>}
        {badge != null && !failed && <span className="thumb-badge">{badge}</span>}
        {kind !== 'image' && <span className="thumb-kind">{ext}</span>}
      </button>
      {(onSimilar || onReveal) && (
        <span className="thumb-actions">
          {onSimilar && kind === 'image' && (
            <button
              type="button"
              className="icon-btn"
              aria-label={`Find similar images for ${baseName(item.image_path)}`}
              title="Find similar images"
              tabIndex={tabIndex ?? 0}
              onClick={() => onSimilar(item)}
            >
              <ScanSearch size={14} />
            </button>
          )}
          {onReveal && (
            <button
              type="button"
              className="icon-btn"
              aria-label={`Open ${baseName(item.image_path)} in folder`}
              title="Open in folder"
              tabIndex={tabIndex ?? 0}
              onClick={() => onReveal(item)}
            >
              <FolderOpen size={14} />
            </button>
          )}
        </span>
      )}
    </div>
  )
})

export default Thumb
