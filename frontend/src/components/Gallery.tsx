import { memo, useRef } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'

import Thumb from './Thumb'
import type { FileRow } from '../api'

/** Opens the lightbox for `item`; `files` is the full list it navigates within. */
export type OpenHandler = (files: FileRow[], item: FileRow) => void
export type ItemHandler = (item: FileRow) => void

interface GalleryProps {
  items: FileRow[]
  loading?: boolean
  skeletonCount?: number
  onOpen?: (item: FileRow) => void
  onSimilar?: (item: FileRow) => void
  onReveal?: (item: FileRow) => void
  badgeFor?: (item: FileRow) => ReactNode
  label?: string
}

/**
 * Responsive thumbnail grid with arrow-key navigation.
 * While `loading` is true it renders skeleton cells in the same grid, so the
 * layout never jumps when results arrive. Memoized so the status poll doesn't
 * re-render hundreds of cells every few seconds.
 */
const Gallery = memo(function Gallery({ items, loading, skeletonCount = 24, onOpen, onSimilar, onReveal, badgeFor, label = 'Files' }: GalleryProps) {
  const gridRef = useRef<HTMLDivElement>(null)

  const columns = () => {
    const el = gridRef.current
    if (!el) return 1
    return getComputedStyle(el).gridTemplateColumns.split(' ').length
  }

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const grid = gridRef.current
    if (!grid) return
    const cells = Array.from(grid.querySelectorAll<HTMLButtonElement>('button.thumb'))
    const idx = cells.indexOf(document.activeElement as HTMLButtonElement)
    if (idx === -1) return
    const cols = columns()
    let next: number | null = null
    if (e.key === 'ArrowRight') next = idx + 1
    else if (e.key === 'ArrowLeft') next = idx - 1
    else if (e.key === 'ArrowDown') next = idx + cols
    else if (e.key === 'ArrowUp') next = idx - cols
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = cells.length - 1
    if (next !== null && cells[next]) {
      e.preventDefault()
      cells[next].focus()
    }
  }

  return (
    <div className="grid" ref={gridRef} onKeyDown={onKeyDown} role="list" aria-label={label}>
      {loading
        ? Array.from({ length: skeletonCount }, (_, i) => (
            <div key={i} className="skeleton" aria-hidden="true" />
          ))
        : items.map((item) => (
            <div role="listitem" key={item.id ?? item.image_path}>
              <Thumb
                item={item}
                onOpen={onOpen}
                onSimilar={onSimilar}
                onReveal={onReveal}
                badge={badgeFor ? badgeFor(item) : null}
              />
            </div>
          ))}
    </div>
  )
})

export default Gallery
