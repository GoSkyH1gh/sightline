import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react'

import Thumb from './Thumb'

import { monthLabel } from '../format'

import type { FileRow } from '../api'

interface PhotoGridProps {
  items: FileRow[]
  loading?: boolean
  /** marks the grid busy (e.g. re-searching over stale results) without replacing it with skeletons */
  busy?: boolean
  skeletonCount?: number
  /** group items under sticky month headers, newest first (the Date view) */
  groupByMonth?: boolean
  onOpen?: (item: FileRow) => void
  onSimilar?: (item: FileRow) => void
  onReveal?: (item: FileRow) => void
  onContextMenu?: (item: FileRow, x: number, y: number) => void
  badgeFor?: (item: FileRow) => ReactNode
  label?: string
}

/** Opens the viewer for `item`; `files` is the full list it navigates within. */
export type OpenHandler = (files: FileRow[], item: FileRow) => void
export type ItemHandler = (item: FileRow) => void

const ymOf = (r: FileRow) => (r.date_taken || r.indexed_at || '').slice(0, 7)

// Windowing: below this many rows everything is mounted (small libraries render
// exactly as before); above it only a slice around the scroll position is
// mounted, with spacer rows reserving the rest so the scrollbar never jumps.
const WINDOW_THRESHOLD = 600
const CELL_MIN = 168
const GAP = 10
const BUFFER_ROWS = 5

type Row =
  | { type: 'head'; ym: string; count: number }
  | { type: 'item'; item: FileRow }

/** first index with offsets[i] >= v (offsets is sorted ascending) */
const lowerBound = (offsets: ArrayLike<number>, v: number): number => {
  let lo = 0
  let hi = offsets.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (offsets[mid] < v) lo = mid + 1
    else hi = mid
  }
  return lo
}

interface CellProps {
  item: FileRow
  tabIndex: number
  onOpen?: (item: FileRow) => void
  onSimilar?: (item: FileRow) => void
  onReveal?: (item: FileRow) => void
  onContextMenu?: (item: FileRow, x: number, y: number) => void
  onCellFocus: (item: FileRow) => void
  badge: ReactNode
}

// Memoized per cell so a scroll-driven range change doesn't re-render every
// mounted Thumb (the context-menu closure is stable per item).
const Cell = memo(function Cell({ item, tabIndex, onOpen, onSimilar, onReveal, onContextMenu, onCellFocus, badge }: CellProps) {
  const onCtx = useCallback(
    (e: ReactMouseEvent) => {
      e.preventDefault()
      // keyboard-triggered contextmenu reports clientX/Y = 0; use the cell rect
      const r = e.currentTarget.getBoundingClientRect()
      onContextMenu?.(item, e.clientX || r.left + r.width / 2, e.clientY || r.top + r.height / 2)
    },
    [item, onContextMenu],
  )
  return (
    <div role="listitem">
      <Thumb
        item={item}
        onOpen={onOpen}
        onSimilar={onSimilar}
        onReveal={onReveal}
        badge={badge}
        tabIndex={tabIndex}
        onCellFocus={onCellFocus}
        onContextMenu={onContextMenu ? onCtx : undefined}
      />
    </div>
  )
})

/**
 * The one grid. Flat (Relevance) or grouped under sticky month headers
 * (Date). Arrow-key navigation works across all mounted thumbnails,
 * including across month headers, by comparing visual rows (offsetTop).
 * Large grids are windowed: mounted cells stay bounded no matter how many
 * rows are loaded, and the visible range is found by binary search over a
 * memoized offset table, so scrolling stays O(log n) instead of O(rows).
 */
const PhotoGrid = memo(function PhotoGrid({ items, loading, busy, skeletonCount = 24, groupByMonth = false, onOpen, onSimilar, onReveal, onContextMenu, badgeFor, label = 'Photos' }: PhotoGridProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  // bounded until the first measure: rendering every row for one frame on a
  // huge list is a jank spike exactly when rapid "load more" clicks pile up
  const [range, setRange] = useState<[number, number]>([0, 60])
  const [width, setWidth] = useState(1280)
  const [headH, setHeadH] = useState(44)
  // roving tabindex: exactly one cell is in the tab order at a time
  const [rovingKey, setRovingKey] = useState<string | null>(null)

  const keyOf = (item: FileRow) => String(item.id ?? item.image_path)

  // row model: headers (Date view) and item cells
  const rows = useMemo<Row[]>(() => {
    if (!groupByMonth) return items.map((item) => ({ type: 'item', item }))
    const groups = new Map<string, FileRow[]>()
    for (const item of items) {
      const ym = ymOf(item) || 'unknown'
      if (!groups.has(ym)) groups.set(ym, [])
      groups.get(ym)!.push(item)
    }
    const months = [...groups.keys()].sort((a, b) => b.localeCompare(a))
    const out: Row[] = []
    for (const ym of months) {
      const group = groups.get(ym)!
      out.push({ type: 'head', ym, count: group.length })
      for (const item of group) out.push({ type: 'item', item })
    }
    return out
  }, [items, groupByMonth])

  const windowed = rows.length > WINDOW_THRESHOLD

  // geometry: offset table memoized per rows/width/header-height, so scroll
  // handling and render never rebuild an O(rows) structure per event
  const geo = useMemo(() => {
    const cols = Math.max(1, Math.floor((width + GAP) / (CELL_MIN + GAP)))
    const rowH = (width - (cols - 1) * GAP) / cols + GAP
    const offsets = new Array<number>(rows.length + 1)
    let y = 0
    for (let i = 0; i < rows.length; i++) {
      offsets[i] = y
      y += rows[i].type === 'head' ? headH : rowH
    }
    offsets[rows.length] = y
    return { cols, rowH, offsets, total: y }
  }, [rows, width, headH])

  const cells = () => Array.from(rootRef.current?.querySelectorAll<HTMLButtonElement>('button.thumb') ?? [])

  // keep the mounted slice in sync with scroll + resize (rAF-throttled)
  useEffect(() => {
    if (!windowed) return
    const root = rootRef.current
    if (!root) return
    const scroller = (root.closest('.main') as HTMLElement | null) ?? null
    let raf = 0
    const measure = () => {
      raf = 0
      // measure a real month header once it's rendered (margins included)
      const h = root.querySelector('.month-head') as HTMLElement | null
      if (h) {
        const cs = getComputedStyle(h)
        const mh = h.offsetHeight + parseFloat(cs.marginTop) + parseFloat(cs.marginBottom)
        if (Math.abs(mh - headH) > 0.5) setHeadH(mh)
      }
      const st = scroller ? scroller.scrollTop : window.scrollY
      const vh = scroller ? scroller.clientHeight : window.innerHeight
      const { offsets, rowH } = geo
      const budget = vh + 2 * BUFFER_ROWS * rowH
      const first = Math.max(0, lowerBound(offsets, st) - 1 - BUFFER_ROWS)
      const last = Math.min(offsets.length - 1, lowerBound(offsets, st + budget) + BUFFER_ROWS)
      setRange((prev) => (prev[0] === first && prev[1] === last ? prev : [first, last]))
    }
    const onScroll = () => { if (!raf) raf = requestAnimationFrame(measure) }
    const onResize = () => {
      setWidth(root.clientWidth)
      if (!raf) raf = requestAnimationFrame(measure)
    }
    measure()
    scroller?.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('scroll', onScroll, { passive: true })
    const ro = new ResizeObserver(onResize)
    ro.observe(root)
    return () => {
      if (raf) cancelAnimationFrame(raf)
      scroller?.removeEventListener('scroll', onScroll)
      window.removeEventListener('scroll', onScroll)
      ro.disconnect()
    }
  }, [windowed, headH, geo])

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const cellsNow = cells()
    // focus may be on a cell's action button (find similar / open in folder);
    // arrow math still works from there by resolving the cell's thumb
    const active = document.activeElement as HTMLElement | null
    const owner = active?.closest('[role="listitem"]')?.querySelector('button.thumb') as HTMLButtonElement | null
    const idx = cellsNow.indexOf((owner ?? active) as HTMLButtonElement)
    if (idx === -1) return
    const cur = cellsNow[idx]
    let next: HTMLButtonElement | null = null
    if (e.key === 'ArrowRight') next = cellsNow[idx + 1] ?? null
    else if (e.key === 'ArrowLeft') next = cellsNow[idx - 1] ?? null
    else if (e.key === 'Home') next = cellsNow[0] ?? null
    else if (e.key === 'End') next = cellsNow[cellsNow.length - 1] ?? null
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const dir = e.key === 'ArrowDown' ? 1 : -1
      // cells are position:relative, so offsetTop reads ~0; use visual rects
      const curRect = cur.getBoundingClientRect()
      const curTop = curRect.top
      const curX = curRect.left + curRect.width / 2
      const candidates = cellsNow.filter((c) => {
        const r = c.getBoundingClientRect()
        return dir === 1 ? r.top > curTop + 2 : r.bottom < curTop - 2
      })
      if (candidates.length > 0) {
        // same visual column: closest horizontal center, then nearest row
        next = candidates.reduce((best, c) => {
          const rb = best.getBoundingClientRect()
          const rc = c.getBoundingClientRect()
          const dBest = Math.abs(rb.left + rb.width / 2 - curX) + Math.abs(rb.top - curTop) * 0.01
          const dC = Math.abs(rc.left + rc.width / 2 - curX) + Math.abs(rc.top - curTop) * 0.01
          return dC < dBest ? c : best
        })
      }
    }
    if (next) {
      e.preventDefault()
      next.focus()
      next.scrollIntoView({ block: 'nearest' })
      return
    }
    // at the edge of the mounted window: slide the window towards the target
    // row and move the roving stop there, so arrows keep walking a windowed list
    if (windowed) {
      const [s0, e0] = range
      let abs = -1
      let seen = 0
      for (let i = s0; i < e0 && i < rows.length; i++) {
        if (rows[i].type === 'item') {
          if (seen++ === idx) { abs = i; break }
        }
      }
      if (abs === -1) return
      let target = abs
      if (e.key === 'ArrowRight') target = abs + 1
      else if (e.key === 'ArrowLeft') target = abs - 1
      else if (e.key === 'ArrowDown') target = abs + geo.cols
      else if (e.key === 'ArrowUp') target = abs - geo.cols
      else if (e.key === 'Home') target = 0
      else if (e.key === 'End') target = rows.length - 1
      else return
      target = Math.max(0, Math.min(rows.length - 1, target))
      const tRow = rows[target]
      if (tRow.type !== 'item') return
      e.preventDefault()
      setRovingKey(keyOf(tRow.item))
      const root = rootRef.current
      const scroller = (root?.closest('.main') as HTMLElement | null) ?? null
      const vh = scroller ? scroller.clientHeight : window.innerHeight
      const down = e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'End'
      const want = Math.max(0, Math.min(geo.total - vh, geo.offsets[target] - (down ? Math.max(0, vh - 3 * geo.rowH) : 2 * geo.rowH)))
      if (scroller) scroller.scrollTop = want
      else window.scrollTo(0, want)
      // measure() runs on the scroll event and slides the mounted window
    }
  }

  const onCellFocus = useCallback((item: FileRow) => setRovingKey(keyOf(item)), [])
  // windowed grids unmount cells outside the visible range; clamp the roving
  // tab stop into the mounted window so exactly one mounted cell always has
  // tabindex=0 — otherwise scrolling past the focused cell drops focus to
  // <body> and the whole grid becomes unreachable by Tab
  const activeKey = useMemo(() => {
    const k = rovingKey ?? (items.length > 0 ? keyOf(items[0]) : null)
    if (!windowed || !k) return k
    const [s, e] = range
    for (let i = s; i < e && i < rows.length; i++) {
      const r = rows[i]
      if (r.type === 'item' && keyOf(r.item) === k) return k
    }
    const firstItem = rows.slice(s, e).find((r): r is Extract<Row, { type: 'item' }> => r.type === 'item')
    return firstItem ? keyOf(firstItem.item) : k
  }, [windowed, range, rows, rovingKey, items])
  const cellTab = (item: FileRow) => (keyOf(item) === activeKey ? 0 : -1)

  // did focus enter the grid and not leave it since?
  const hadFocusRef = useRef(false)
  // when the window slides past the focused cell, that cell unmounts and focus
  // silently drops to <body> (no blur event fires on removal): reclaim it onto
  // the current tab-stop cell so the grid stays keyboard-reachable
  useEffect(() => {
    if (!windowed || !hadFocusRef.current) return
    const root = rootRef.current
    if (!root || root.contains(document.activeElement)) return
    root.querySelector<HTMLButtonElement>('button.thumb[tabindex="0"]')?.focus()
  }, [windowed, range, rovingKey, activeKey])

  const renderCell = (item: FileRow) => (
    <Cell
      key={keyOf(item)}
      item={item}
      tabIndex={cellTab(item)}
      onOpen={onOpen}
      onSimilar={onSimilar}
      onReveal={onReveal}
      onContextMenu={onContextMenu}
      onCellFocus={onCellFocus}
      badge={badgeFor ? badgeFor(item) : null}
    />
  )

  if (loading) {
    return (
      <div className="grid" role="list" aria-label={label} aria-busy="true">
        <span className="visually-hidden" role="status">Loading…</span>
        {Array.from({ length: skeletonCount }, (_, i) => (
          <div key={i} className="skeleton" aria-hidden="true" />
        ))}
      </div>
    )
  }

  if (!windowed) {
    if (!groupByMonth) {
      return (
        <div className="grid" ref={rootRef} role="list" aria-label={label} aria-busy={busy || undefined} onKeyDown={onKeyDown}>
          {items.map(renderCell)}
        </div>
      )
    }
    // grouped non-windowed path reuses the memoized rows (no re-grouping)
    return (
      <div className="grid grid-months" ref={rootRef} role="list" aria-label={label} aria-busy={busy || undefined} onKeyDown={onKeyDown}>
        {rows.map((row) =>
          row.type === 'head' ? (
            <h2 key={`h-${row.ym}`} className="month-head" aria-label={row.ym === 'unknown' ? 'No date' : monthLabel(row.ym)}>
              {row.ym === 'unknown' ? 'No date' : monthLabel(row.ym)}
              <span className="month-count">{row.count.toLocaleString()} {row.count === 1 ? 'file' : 'files'}</span>
            </h2>
          ) : (
            renderCell(row.item)
          ),
        )}
      </div>
    )
  }

  // windowed: spacer rows reserve the offscreen space so the scrollbar and
  // layout stay stable; sticky month headers keep working (no transforms)
  const [start, end] = range
  const { offsets } = geo
  const s = Math.min(start, rows.length)
  const e = Math.min(end, rows.length)
  const topH = offsets[s]
  const bottomH = geo.total - offsets[e]
  return (
    <div className={`grid${groupByMonth ? ' grid-months' : ''}`} ref={rootRef} role="list" aria-label={label} aria-busy={busy || undefined} onKeyDown={onKeyDown}
      onFocusCapture={() => { hadFocusRef.current = true }}
      onBlurCapture={(e) => {
        const rt = e.relatedTarget as Node | null
        if (!rt || !e.currentTarget.contains(rt)) hadFocusRef.current = false
      }}>
      {s > 0 && <div aria-hidden="true" style={{ gridColumn: '1 / -1', height: topH }} />}
      {rows.slice(s, e).map((row) =>
        row.type === 'head' ? (
          <h2 key={`h-${row.ym}`} className="month-head" aria-label={row.ym === 'unknown' ? 'No date' : monthLabel(row.ym)}>
            {row.ym === 'unknown' ? 'No date' : monthLabel(row.ym)}
            <span className="month-count">{row.count.toLocaleString()} {row.count === 1 ? 'file' : 'files'}</span>
          </h2>
        ) : (
          renderCell(row.item)
        ),
      )}
      {e < rows.length && <div aria-hidden="true" style={{ gridColumn: '1 / -1', height: bottomH }} />}
    </div>
  )
})

export default PhotoGrid
