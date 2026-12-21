import { Fragment, memo, useEffect, useMemo, useRef, useState } from 'react'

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
  | { type: 'head'; ym: string; count: number; h: number }
  | { type: 'item'; item: FileRow; h: number }

/**
 * The one grid. Flat (Relevance) or grouped under sticky month headers
 * (Date). Arrow-key navigation works across all mounted thumbnails,
 * including across month headers, by comparing visual rows (offsetTop).
 * Large grids are windowed: mounted cells stay bounded no matter how many
 * rows are loaded.
 */
const PhotoGrid = memo(function PhotoGrid({ items, loading, busy, skeletonCount = 24, groupByMonth = false, onOpen, onSimilar, onReveal, onContextMenu, badgeFor, label = 'Photos' }: PhotoGridProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  const [range, setRange] = useState<[number, number]>([0, Infinity])

  const cells = () => Array.from(rootRef.current?.querySelectorAll<HTMLButtonElement>('button.thumb') ?? [])

  // row model: headers (Date view) and item cells; each row carries its height
  const rows = useMemo<Row[]>(() => {
    if (!groupByMonth) return items.map((item) => ({ type: 'item', item, h: 0 }))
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
      out.push({ type: 'head', ym, count: group.length, h: 0 })
      for (const item of group) out.push({ type: 'item', item, h: 0 })
    }
    return out
  }, [items, groupByMonth])

  const windowed = rows.length > WINDOW_THRESHOLD

  // measure cell geometry (square cells: height == column width) and keep the
  // mounted slice in sync with scroll + resize
  useEffect(() => {
    if (!windowed) return
    const root = rootRef.current
    if (!root) return
    const scroller = (root.closest('.main') as HTMLElement | null) ?? null
    const measure = () => {
      const w = root.clientWidth
      const cols = Math.max(1, Math.floor((w + GAP) / (CELL_MIN + GAP)))
      const colW = (w - (cols - 1) * GAP) / cols
      const rowH = colW + GAP
      const headH = 44
      // fill in row heights
      let y = 0
      const offsets = new Array<number>(rows.length + 1)
      for (let i = 0; i < rows.length; i++) {
        offsets[i] = y
        y += rows[i].type === 'head' ? headH : rowH
      }
      offsets[rows.length] = y
      const st = scroller ? scroller.scrollTop : window.scrollY
      const vh = scroller ? scroller.clientHeight : window.innerHeight
      // first row whose bottom is below the scroll top, minus buffer
      let first = 0
      while (first < rows.length - 1 && offsets[first + 1] <= st) first++
      first = Math.max(0, first - BUFFER_ROWS)
      const budget = vh + 2 * BUFFER_ROWS * rowH
      let last = first
      while (last < rows.length && offsets[last] < st + budget) last++
      setRange((prev) => (prev[0] === first && prev[1] === last ? prev : [first, last]))
    }
    measure()
    const onScroll = () => measure()
    scroller?.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('scroll', onScroll, { passive: true })
    const ro = new ResizeObserver(measure)
    ro.observe(root)
    return () => {
      scroller?.removeEventListener('scroll', onScroll)
      window.removeEventListener('scroll', onScroll)
      ro.disconnect()
    }
  }, [windowed, rows])

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const cellsNow = cells()
    // focus may be on a cell's action button (find similar / show in folder);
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
      const curTop = cur.offsetTop
      const curX = cur.offsetLeft + cur.offsetWidth / 2
      const candidates = cellsNow.filter((c) => (dir === 1 ? c.offsetTop > curTop + 2 : c.offsetTop < curTop - 2))
      if (candidates.length > 0) {
        // same visual column: closest horizontal center, then nearest row
        next = candidates.reduce((best, c) => {
          const dBest = Math.abs(best.offsetLeft + best.offsetWidth / 2 - curX) + Math.abs(best.offsetTop - curTop) * 0.01
          const dC = Math.abs(c.offsetLeft + c.offsetWidth / 2 - curX) + Math.abs(c.offsetTop - curTop) * 0.01
          return dC < dBest ? c : best
        })
      }
    }
    if (next) {
      e.preventDefault()
      next.focus()
      next.scrollIntoView({ block: 'nearest' })
    }
  }

  const onCellContext = (item: FileRow) => (e: ReactMouseEvent) => {
    e.preventDefault()
    onContextMenu?.(item, e.clientX, e.clientY)
  }

  if (loading) {
    return (
      <div className="grid" role="list" aria-label={label} aria-busy="true">
        {Array.from({ length: skeletonCount }, (_, i) => (
          <div key={i} className="skeleton" aria-hidden="true" />
        ))}
      </div>
    )
  }

  const cell = (item: FileRow, key: string | number) => (
    <div role="listitem" key={key}>
      <Thumb item={item} onOpen={onOpen} onSimilar={onSimilar} onReveal={onReveal} badge={badgeFor ? badgeFor(item) : null} onContextMenu={onContextMenu ? onCellContext(item) : undefined} />
    </div>
  )

  if (!windowed) {
    if (!groupByMonth) {
      return (
        <div className="grid" ref={rootRef} role="list" aria-label={label} aria-busy={busy || undefined} onKeyDown={onKeyDown}>
          {items.map((item) => cell(item, item.id ?? item.image_path))}
        </div>
      )
    }
    const groups = new Map<string, FileRow[]>()
    for (const item of items) {
      const ym = ymOf(item) || 'unknown'
      if (!groups.has(ym)) groups.set(ym, [])
      groups.get(ym)!.push(item)
    }
    const months = [...groups.keys()].sort((a, b) => b.localeCompare(a))
    return (
      <div className="grid grid-months" ref={rootRef} role="list" aria-label={label} aria-busy={busy || undefined} onKeyDown={onKeyDown}>
        {months.map((ym) => {
          const group = groups.get(ym)!
          return (
            <Fragment key={`h-${ym}`}>
              <h2 className="month-head" aria-label={ym === 'unknown' ? 'No date' : monthLabel(ym)}>
                {ym === 'unknown' ? 'No date' : monthLabel(ym)}
                <span className="month-count">{group.length.toLocaleString()} {group.length === 1 ? 'file' : 'files'}</span>
              </h2>
              {group.map((item) => cell(item, item.id ?? item.image_path))}
            </Fragment>
          )
        })}
      </div>
    )
  }

  // windowed: spacer rows reserve the offscreen space so the scrollbar and
  // layout stay stable; sticky month headers keep working (no transforms)
  const [start, end] = range
  const root = rootRef.current
  const w = root?.clientWidth ?? 1280
  const cols = Math.max(1, Math.floor((w + GAP) / (CELL_MIN + GAP)))
  const rowH = (w - (cols - 1) * GAP) / cols + GAP
  let topH = 0
  let bottomH = 0
  {
    let y = 0
    const offsets = new Array<number>(rows.length + 1)
    for (let i = 0; i < rows.length; i++) { offsets[i] = y; y += rows[i].type === 'head' ? 44 : rowH }
    offsets[rows.length] = y
    topH = offsets[Math.min(start, rows.length)]
    bottomH = offsets[rows.length] - offsets[Math.min(end, rows.length)]
  }
  const s = Math.min(start, rows.length)
  const e = Math.min(end, rows.length)
  return (
    <div className={`grid${groupByMonth ? ' grid-months' : ''}`} ref={rootRef} role="list" aria-label={label} aria-busy={busy || undefined} onKeyDown={onKeyDown}>
      {s > 0 && <div aria-hidden="true" style={{ gridColumn: '1 / -1', height: topH }} />}
      {rows.slice(s, e).map((row, i) => {
        if (row.type === 'head') {
          return (
            <h2 key={`h-${row.ym}`} className="month-head" aria-label={row.ym === 'unknown' ? 'No date' : monthLabel(row.ym)}>
              {row.ym === 'unknown' ? 'No date' : monthLabel(row.ym)}
              <span className="month-count">{row.count.toLocaleString()} {row.count === 1 ? 'file' : 'files'}</span>
            </h2>
          )
        }
        return cell(row.item, row.item.id ?? row.item.image_path ?? `w-${s + i}`)
      })}
      {e < rows.length && <div aria-hidden="true" style={{ gridColumn: '1 / -1', height: bottomH }} />}
    </div>
  )
})

export default PhotoGrid
