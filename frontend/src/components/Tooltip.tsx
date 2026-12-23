import { cloneElement, isValidElement, useEffect, useId, useRef, useState } from 'react'

import type { ReactElement, ReactNode, Ref } from 'react'

import { createPortal } from 'react-dom'

interface TooltipProps {
  content: ReactNode
  children: ReactElement
  /** preferred side; the bubble moves to another side when there is no room */
  side?: 'top' | 'bottom' | 'left' | 'right'
  delay?: number
}

const MARGIN = 8
const GAP = 6

/**
 * Shared tooltip primitive, replacing native title= attributes (which are not
 * keyboard-focusable and not styled). Use it on icon-only buttons and on
 * truncated text — never on controls whose label is already visible text.
 *
 * Wrap one element: hover shows the bubble after a short delay, keyboard focus
 * shows it immediately; Esc / scroll / resize / blur / mouse-leave hides it.
 * The bubble is portaled to <body> with position:fixed and placed so it NEVER
 * covers its anchor (top, then bottom, then right, then left; clamped as a
 * last resort in tiny windows) and has pointer-events:none, so it can never
 * intercept a click. The wrapped element gets aria-describedby while open.
 */
export default function Tooltip({ content, children, side = 'top', delay = 350 }: TooltipProps) {
  const [open, setOpen] = useState(false)
  const anchorRef = useRef<HTMLElement | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '')
  const tipId = `tip-${uid}`

  const hide = () => {
    if (timerRef.current) clearTimeout(timerRef.current)
    setOpen(false)
  }

  const show = (immediate: boolean) => {
    if (!anchorRef.current) return
    if (timerRef.current) clearTimeout(timerRef.current)
    if (immediate) setOpen(true)
    else timerRef.current = setTimeout(() => setOpen(true), delay)
  }

  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current) }, [])

  useEffect(() => {
    if (!open) return
    // a tooltip is not a modal layer: Esc hides it and still propagates, so an
    // open dialog/viewer behind it closes too
    const onKey = (e: globalThis.KeyboardEvent) => { if (e.key === 'Escape') hide() }
    const onScroll = () => hide() // fixed-position bubble would detach on scroll
    const onResize = () => hide()
    document.addEventListener('keydown', onKey, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
    }
  }, [open])

  if (!isValidElement(children)) return children as ReactNode
  const child = children as ReactElement<Record<string, unknown> & { ref?: Ref<HTMLElement> }>

  // compose with the child's own ref (e.g. the lightbox close button)
  const setAnchor = (node: HTMLElement | null) => {
    anchorRef.current = node
    const childRef: Ref<HTMLElement> | undefined = (child as unknown as { ref?: Ref<HTMLElement> }).ref
    if (typeof childRef === 'function') childRef(node)
    else if (childRef) {
      // eslint-disable-next-line react-hooks/immutability -- writing the child's ref object is the standard ref-merging pattern
      ;(childRef as { current: HTMLElement | null }).current = node
    }
  }

  const composed = (name: string, fn: () => void) => () => {
    const orig = child.props[name] as (() => void) | undefined
    if (orig) orig()
    fn()
  }

  const el = cloneElement(child, {
    ref: setAnchor,
    'aria-describedby': open ? [child.props['aria-describedby'], tipId].filter(Boolean).join(' ') : child.props['aria-describedby'],
    onMouseEnter: composed('onMouseEnter', () => show(false)),
    onMouseLeave: composed('onMouseLeave', hide),
    // only keyboard focus (:focus-visible) pops the bubble — programmatic
    // focus (e.g. a modal focusing its close button on open) must not
    onFocus: composed('onFocus', () => { if (anchorRef.current?.matches(':focus-visible')) show(true) }),
    onBlur: composed('onBlur', hide),
  } as Record<string, unknown>)

  return (
    <>
      {el}
      {open && createPortal(
        <div
          id={tipId}
          role="tooltip"
          className="tooltip"
          ref={(n) => {
            if (!n) return
            const r = anchorRef.current?.getBoundingClientRect()
            if (!r) return
            // measure, then pick the first side that fits fully inside the
            // window WITHOUT overlapping the anchor; clamp only as a fallback
            const tw = n.offsetWidth
            const th = n.offsetHeight
            const vw = window.innerWidth
            const vh = window.innerHeight
            const fits = (x: number, y: number) =>
              x >= MARGIN && y >= MARGIN && x + tw <= vw - MARGIN && y + th <= vh - MARGIN
            const cx = r.left + r.width / 2
            const cy = r.top + r.height / 2
            const candidates: [number, number][] = side === 'top' || side === 'bottom'
              ? [
                  [cx - tw / 2, side === 'top' ? r.top - th - GAP : r.bottom + GAP],
                  [cx - tw / 2, side === 'top' ? r.bottom + GAP : r.top - th - GAP],
                  [r.right + GAP, cy - th / 2],
                  [r.left - tw - GAP, cy - th / 2],
                ]
              : [
                  [side === 'left' ? r.left - tw - GAP : r.right + GAP, cy - th / 2],
                  [side === 'left' ? r.right + GAP : r.left - tw - GAP, cy - th / 2],
                  [cx - tw / 2, r.top - th - GAP],
                  [cx - tw / 2, r.bottom + GAP],
                ]
            const [x, y] = candidates.find(([cx2, cy2]) => fits(cx2, cy2))
              ?? [
                  Math.min(Math.max(MARGIN, cx - tw / 2), Math.max(MARGIN, vw - tw - MARGIN)),
                  Math.min(Math.max(MARGIN, r.top - th - GAP), Math.max(MARGIN, vh - th - MARGIN)),
                ]
            n.style.left = `${x}px`
            n.style.top = `${y}px`
          }}
        >
          {content}
        </div>,
        document.body,
      )}
    </>
  )
}
