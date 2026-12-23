import { useEffect, useRef } from 'react'

import type { RefObject } from 'react'

/**
 * True modal behavior for an overlay: on open, remember the trigger, move
 * focus into the overlay and trap Tab inside it; on close, return focus to the
 * trigger. Esc routing stays with the owner (App closes the topmost layer).
 */
export function useModal(ref: RefObject<HTMLElement | null>, active: boolean, onEsc: () => void): void {
  const triggerRef = useRef<Element | null>(null)
  const escRef = useRef(onEsc)
  useEffect(() => { escRef.current = onEsc }, [onEsc])

  useEffect(() => {
    if (!active) return
    triggerRef.current = document.activeElement
    const root = ref.current
    if (!root) return
    // modal means modal: freeze the page behind the overlay
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const focusables = () => Array.from(
      root.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])'),
    ).filter((el) => !el.hasAttribute('disabled') && el.getClientRects().length > 0)
    // focus the overlay root (tabIndex=-1), not the close button, so Tab
    // starts from the top of the dialog in visual order
    ;(root as HTMLElement).focus()
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        // an open Select listbox consumes Esc itself (its listener is registered
        // later on the same node, so it still runs) — don't close the overlay too
        if (document.querySelector('.select-list')) return
        // only the topmost overlay reacts: stacked overlays all listen on
        // document, and stopPropagation does not stop same-node listeners
        const overlays = document.querySelectorAll('.overlay-full')
        const top = overlays[overlays.length - 1]
        if (top !== root) return
        e.stopPropagation()
        escRef.current()
        return
      }
      if (e.key !== 'Tab') return
      const f = focusables()
      if (!f.length) { e.preventDefault(); return }
      const firstEl = f[0]
      const lastEl = f[f.length - 1]
      const active = document.activeElement
      if (!root.contains(active)) {
        e.preventDefault()
        ;(e.shiftKey ? lastEl : firstEl).focus()
      } else if (e.shiftKey && (active === firstEl || active === root)) { e.preventDefault(); lastEl.focus() } else if (!e.shiftKey && (active === lastEl || active === root)) { e.preventDefault(); firstEl.focus() }
    }
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      document.body.style.overflow = prevOverflow
      const t = triggerRef.current
      if (t && document.contains(t)) (t as HTMLElement).focus()
    }
  }, [active, ref])
}
