import { Fragment, memo, useRef } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode } from 'react'

import Thumb from './Thumb'
import { monthLabel } from '../format'
import type { FileRow } from '../api'

interface PhotoGridProps {
  items: FileRow[]
  loading?: boolean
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

/**
 * The one grid. Flat (Relevance) or grouped under sticky month headers
 * (Date). Arrow-key navigation works across all thumbnails, including
 * across month headers, by comparing visual rows (offsetTop), not indexes.
 */
const PhotoGrid = memo(function PhotoGrid({ items, loading, skeletonCount = 24, groupByMonth = false, onOpen, onSimilar, onReveal, onContextMenu, badgeFor, label = 'Photos' }: PhotoGridProps) {
  const rootRef = useRef<HTMLDivElement>(null)

  const cells = () => Array.from(rootRef.current?.querySelectorAll<HTMLButtonElement>('button.thumb') ?? [])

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

  if (!groupByMonth) {
    return (
      <div className="grid" ref={rootRef} role="list" aria-label={label} onKeyDown={onKeyDown}>
        {items.map((item) => (
          <div role="listitem" key={item.id ?? item.image_path}>
            <Thumb item={item} onOpen={onOpen} onSimilar={onSimilar} onReveal={onReveal} badge={badgeFor ? badgeFor(item) : null} onContextMenu={onContextMenu ? onCellContext(item) : undefined} />
          </div>
        ))}
      </div>
    )
  }

  // Date view: group by month, newest first; month headers are sticky and
  // span the full grid width, thumbnails flow after them in the same grid.
  const groups = new Map<string, FileRow[]>()
  for (const item of items) {
    const ym = ymOf(item) || 'unknown'
    if (!groups.has(ym)) groups.set(ym, [])
    groups.get(ym)!.push(item)
  }
  const months = [...groups.keys()].sort((a, b) => b.localeCompare(a))
  let key = 0
  return (
    <div className="grid grid-months" ref={rootRef} role="list" aria-label={label} onKeyDown={onKeyDown}>
      {months.map((ym) => {
        const group = groups.get(ym)!
        const headKey = `h-${ym}`
        return (
          <Fragment key={headKey}>
            <h2 className="month-head" aria-label={ym === 'unknown' ? 'No date' : monthLabel(ym)}>
              {ym === 'unknown' ? 'No date' : monthLabel(ym)}
              <span className="month-count">{group.length.toLocaleString()} {group.length === 1 ? 'file' : 'files'}</span>
            </h2>
            {group.map((item) => (
              <div role="listitem" key={item.id ?? item.image_path ?? key++}>
                <Thumb item={item} onOpen={onOpen} onSimilar={onSimilar} onReveal={onReveal} badge={badgeFor ? badgeFor(item) : null} onContextMenu={onContextMenu ? onCellContext(item) : undefined} />
              </div>
            ))}
          </Fragment>
        )
      })}
    </div>
  )
})

export default PhotoGrid
