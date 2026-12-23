import { memo, useEffect, useRef, useState } from 'react'
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'

import { FolderOpen, ScanSearch } from 'lucide-react'

import { thumbUrl, blobUseStartKey, blobUseEndKey } from '../api'
import { baseName, extOf } from '../format'
import type { FileRow } from '../api'
import Tooltip from './Tooltip'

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

  const attemptsRef = useRef(0)
  const loadRef = useRef<() => void>(() => {})
  const runRef = useRef(0) // per-run token: a StrictMode double-mount must not double-start
  const heldRef = useRef<string | null>(null) // blob key we hold an in-use refcount for
  const release = () => { if (heldRef.current) { blobUseEndKey(heldRef.current); heldRef.current = null } }
  const loadedForRef = useRef<string | null>(loadedFor)
  useEffect(() => { loadedForRef.current = loadedFor }) // declared before the load effect so it reads fresh
  // one media controller per cell, aborted only on unmount: loadedFor leaves
  // the effect deps, so a re-run must not abort the <img> onError retry fetch
  const mediaAcRef = useRef<AbortController | null>(null)
  useEffect(() => {
    const ac = new AbortController()
    mediaAcRef.current = ac
    return () => ac.abort()
  }, [])
  useEffect(() => {
    const run = ++runRef.current
    if (!visible || loadedForRef.current === item.image_path) return
    let retryTimer: ReturnType<typeof setTimeout> | null = null
    const key = `/api/thumb|${item.image_path}`
    const load = () => {
      setDecodeFailed(false)
      // retries bypass the blob cache: the cached URL may have been revoked by
      // eviction, or hold bytes that failed to decode
      thumbUrl(item.image_path, mediaAcRef.current?.signal, attemptsRef.current > 0)
        .then((u) => {
          if (run !== runRef.current) return
          blobUseStartKey(key) // eviction must not revoke a loading <img>
          heldRef.current = key
          setSrc(u)
          setLoadedFor(item.image_path)
        })
        .catch(() => {
          if (run !== runRef.current) return
          attemptsRef.current += 1
          // transient failures (e.g. backend restarted mid-session) get a
          // couple of retries before we give up and show the error badge
          if (attemptsRef.current < 3) retryTimer = setTimeout(load, 800 * attemptsRef.current)
          else setLoadedFor(item.image_path)
        })
    }
    attemptsRef.current = 0
    loadRef.current = load
    load()
    return () => { release(); if (retryTimer) clearTimeout(retryTimer) }
  }, [item.image_path, visible])

  const ready = loadedFor === item.image_path
  const failed = (ready && !src) || (ready && decodeFailed)
  const kind = item.kind || 'image'
  const ext = kind === 'image' ? '' : (extOf(item.image_path) || 'doc')

  return (
    <div className="thumb-wrap" ref={wrapRef}>
      <Tooltip content={item.image_path} side="bottom">
      <button
        type="button"
        className="thumb"
        tabIndex={tabIndex ?? 0}
        onFocus={() => onCellFocus?.(item)}
        onClick={() => onOpen?.(item)}
        onContextMenu={onContextMenu}
        aria-label={`Open ${kind === 'image' ? 'image' : 'document'} ${baseName(item.image_path)}`}
      >
        {ready && src && !decodeFailed && (
          <img
            src={src}
            alt=""
            loading="lazy"
            decoding="async"
            className="loaded"
            draggable={false}
            onLoad={release}
            onError={() => {
              release()
              // the blob URL can be revoked by cache eviction before the <img>
              // loads, or the decode can fail transiently: refetch instead of
              // showing a permanent error badge
              if (loadedFor === item.image_path && attemptsRef.current < 3) {
                attemptsRef.current += 1
                loadRef.current()
              } else {
                setDecodeFailed(true)
              }
            }}
          />
        )}
        {failed && <span className="thumb-badge">Couldn't load preview</span>}
        {badge != null && !failed && <span className="thumb-badge">{badge}</span>}
        {kind !== 'image' && <span className="thumb-kind">{ext}</span>}
      </button>
      </Tooltip>
      {(onSimilar || onReveal) && (
        <span className="thumb-actions">
          {onSimilar && kind === 'image' && (
            <Tooltip content="Find similar images" side="bottom">
            <button
              type="button"
              className="icon-btn"
              aria-label={`Find similar images for ${baseName(item.image_path)}`}
              tabIndex={tabIndex ?? 0}
              onClick={() => onSimilar(item)}
            >
              <ScanSearch size={14} />
            </button>
            </Tooltip>
          )}
          {onReveal && (
            <Tooltip content="Open in folder" side="bottom">
            <button
              type="button"
              className="icon-btn"
              aria-label={`Open ${baseName(item.image_path)} in folder`}
              tabIndex={tabIndex ?? 0}
              onClick={() => onReveal(item)}
            >
              <FolderOpen size={14} />
            </button>
            </Tooltip>
          )}
        </span>
      )}
    </div>
  )
})

export default Thumb
