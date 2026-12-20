import { useEffect, useState } from 'react'
import { FolderOpen, Copy } from 'lucide-react'
import { thumbUrl } from '../api'

/**
 * A fixed-aspect thumbnail cell. The image loads as a blob (the API requires
 * an auth header) and fades in; the cell box never changes size, so there is
 * no layout shift while scrolling. The cell is a <button>; the action icons
 * are sibling buttons overlaid on top (no nested interactive elements).
 */
export default function Thumb({ item, onOpen, onSimilar, onReveal, badge }) {
  // `loadedFor` tracks which path the current src belongs to, so switching
  // images never flashes the previous picture (and no sync setState in effects).
  const [src, setSrc] = useState(null)
  const [loadedFor, setLoadedFor] = useState(null)

  useEffect(() => {
    if (loadedFor === item.image_path) return
    let cancelled = false
    thumbUrl(item.image_path)
      .then((u) => { if (!cancelled) { setSrc(u); setLoadedFor(item.image_path) } })
      .catch(() => { if (!cancelled) setLoadedFor(item.image_path) })
    return () => { cancelled = true }
  }, [item.image_path, loadedFor])

  const ready = loadedFor === item.image_path
  const failed = ready && !src

  return (
    <div className="thumb-wrap">
      <button
        type="button"
        className="thumb"
        onClick={() => onOpen?.(item)}
        aria-label={`Open ${item.image_path}`}
        title={item.image_path}
      >
        {ready && src && (
          <img src={src} alt="" loading="lazy" decoding="async" className="loaded" />
        )}
        {failed && <span className="thumb-badge">unavailable</span>}
        {badge != null && <span className="thumb-badge">{badge}</span>}
      </button>
      {(onSimilar || onReveal) && (
        <span className="thumb-actions">
          {onSimilar && (
            <button
              type="button"
              className="icon-btn"
              aria-label="Find similar images"
              title="Find similar images"
              onClick={() => onSimilar(item)}
            >
              <Copy size={14} />
            </button>
          )}
          {onReveal && (
            <button
              type="button"
              className="icon-btn"
              aria-label="Show in folder"
              title="Show in folder"
              onClick={() => onReveal(item)}
            >
              <FolderOpen size={14} />
            </button>
          )}
        </span>
      )}
    </div>
  )
}
