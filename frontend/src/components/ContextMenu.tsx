import { useEffect, useRef } from 'react'

import { FolderOpen, Copy, ScanSearch, Trash2 } from 'lucide-react'

export interface ContextMenuItem {
  label: string
  icon?: 'folder' | 'copy' | 'similar' | 'remove'
  danger?: boolean
  onClick: () => void
}

interface ContextMenuProps {
  x: number
  y: number
  items: ContextMenuItem[]
  onClose: () => void
  label: string
}

const ICONS = { folder: FolderOpen, copy: Copy, similar: ScanSearch, remove: Trash2 } as const

/**
 * Custom right-click menu. Rendered in a portal at the cursor, clamped inside
 * the window, closes on Esc / outside click / scroll, traps Tab, and returns
 * focus to the element that opened it.
 */
export default function ContextMenu({ x, y, items, onClose, label }: ContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null)
  const returnFocusRef = useRef<Element | null>(null)

  useEffect(() => {
    returnFocusRef.current = document.activeElement
    const menu = menuRef.current
    // clamp inside the window whenever we know our size (open + resize)
    const clamp = () => {
      if (!menu) return
      const r = menu.getBoundingClientRect()
      const cx = Math.min(x, window.innerWidth - r.width - 8)
      const cy = Math.min(y, window.innerHeight - r.height - 8)
      menu.style.left = `${Math.max(8, cx)}px`
      menu.style.top = `${Math.max(8, cy)}px`
    }
    clamp()
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!menu) return
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); return }
      const focusables = Array.from(menu.querySelectorAll('button')) as HTMLElement[]
      if (!focusables.length) return
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const idx = focusables.indexOf(document.activeElement as HTMLElement)
      if (e.key === 'ArrowDown') { e.preventDefault(); focusables[Math.min(focusables.length - 1, idx + 1)]?.focus() }
      else if (e.key === 'ArrowUp') { e.preventDefault(); focusables[Math.max(0, idx - 1)]?.focus() }
      else if (e.key === 'Home') { e.preventDefault(); first.focus() }
      else if (e.key === 'End') { e.preventDefault(); last.focus() }
      else if (e.key === 'Tab') {
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
      }
    }
    const onDoc = (e: MouseEvent) => { if (menu && !menu.contains(e.target as Node)) onClose() }
    const onScroll = () => onClose()
    const onResize = () => clamp()
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('mousedown', onDoc)
    window.addEventListener('blur', onClose)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    menu?.querySelector('button')?.focus()
    return () => {
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('mousedown', onDoc)
      window.removeEventListener('blur', onClose)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
      const t = returnFocusRef.current
      if (t && document.contains(t)) (t as HTMLElement).focus()
    }
  }, [onClose, x, y])

  return (
    <div
      ref={menuRef}
      className="context-menu"
      role="menu"
      aria-label={label}
      style={{ left: x, top: y }}
    >
      {items.map((it) => {
        const Icon = it.icon ? ICONS[it.icon] : null
        return (
          <button
            key={it.label}
            type="button"
            role="menuitem"
            className={`context-menu-item${it.danger ? ' danger' : ''}`}
            onClick={() => { onClose(); it.onClick() }}
          >
            {Icon && <Icon size={14} aria-hidden="true" />}
            {it.label}
          </button>
        )
      })}
    </div>
  )
}
