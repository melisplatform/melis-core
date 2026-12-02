import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react'

/**
 * Reorder the top tabs by dragging them with the mouse, like the classic back-office's sortable
 * tab bar (Mantis #11689).
 *
 * The dragged tab follows the pointer along the strip (transform only, the layout never moves
 * while dragging) and its neighbours slide aside to show where it will land; the order is saved
 * on release. A press that moves less than a few pixels stays a plain click (activate / close).
 * Mouse and pen only: on touch the strip keeps scrolling horizontally.
 *
 * Usage: the scroll container is `scrollRef`; each tab gets `data-tab-id`, `onPointerDown` from
 * `pointerDown(tab.id)` and `style={tabStyle(index)}`.
 */
interface DragState {
  id: string
  from: number
  /** Index the tab will take once dropped (position among the other tabs). */
  to: number
  /** Horizontal offset of the dragged tab from its slot, in px. */
  delta: number
  width: number
}

const THRESHOLD = 5   // px moved before a press becomes a drag
const EDGE = 40       // px from the strip's edge that scrolls it while dragging
const EDGE_STEP = 14

export function useTabDrag(
  ids: string[],
  scrollRef: RefObject<HTMLDivElement | null>,
  onDrop: (fromIndex: number, toIndex: number) => void,
) {
  const [drag, setDrag] = useState<DragState | null>(null)
  // Latest tabs and callback, read by the window listeners of a drag in progress.
  const idsRef = useRef(ids)
  const onDropRef = useRef(onDrop)
  useLayoutEffect(() => {
    idsRef.current = ids
    onDropRef.current = onDrop
  })
  const cleanupRef = useRef<(() => void) | null>(null)

  useEffect(() => () => cleanupRef.current?.(), [])

  const pointerDown = useCallback((id: string) => (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0 || e.pointerType === 'touch') return
    const container = scrollRef.current
    const el = e.currentTarget
    const from = idsRef.current.indexOf(id)
    if (!container || from < 0 || idsRef.current.length < 2) return
    cleanupRef.current?.()

    // Slots in the strip's content coordinates, read once: only transforms change while dragging.
    const box = container.getBoundingClientRect()
    const scroll0 = container.scrollLeft
    // Measured before the drag: a translated tab would widen the scrollable area as it moves.
    const contentWidth = container.scrollWidth
    const slots = Array.from(container.querySelectorAll<HTMLElement>('[data-tab-id]')).map((n) => {
      const r = n.getBoundingClientRect()
      return { id: n.dataset.tabId ?? '', left: r.left - box.left + scroll0, width: r.width }
    })
    const self = slots.find((s) => s.id === id)
    if (!self) return
    const others = slots.filter((s) => s.id !== id)
    const downX = e.clientX
    const startX = downX - box.left + scroll0
    const pointerId = e.pointerId
    let started = false
    let last: DragState | null = null

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return
      if (!started) {
        if (Math.abs(ev.clientX - downX) < THRESHOLD) return
        started = true
        // Keep receiving the moves when the pointer leaves the header (e.g. over a tool's iframe).
        try { el.setPointerCapture(pointerId) } catch { /* pointer already released */ }
      }
      ev.preventDefault()
      const b = container.getBoundingClientRect()
      if (ev.clientX < b.left + EDGE) container.scrollLeft -= EDGE_STEP
      else if (ev.clientX > b.right - EDGE) container.scrollLeft += EDGE_STEP
      const x = ev.clientX - b.left + container.scrollLeft
      // Stay inside the strip (first slot … last slot).
      const delta = Math.min(Math.max(x - startX, -self.left), contentWidth - self.left - self.width)
      // The tab passes a neighbour once its leading edge crosses the neighbour's middle (by its
      // left edge going left, its right edge going right): reachable at both ends, whatever the widths.
      const left = self.left + delta
      const right = left + self.width
      const to = others.filter((s) => {
        const mid = s.left + s.width / 2
        return s.left < self.left ? left > mid : right > mid
      }).length
      last = { id, from, to, delta, width: self.width }
      setDrag(last)
    }

    const finish = (commit: boolean) => {
      cleanup()
      if (!started) return
      // The release would also "click" the tab (activate it, or close it from its ×): swallow it.
      const swallow = (c: MouseEvent) => { c.stopPropagation(); c.preventDefault() }
      window.addEventListener('click', swallow, { capture: true, once: true })
      setTimeout(() => window.removeEventListener('click', swallow, true), 0)
      setDrag(null)
      if (!commit || !last) return
      // Re-read the index: a tab may have been opened or closed meanwhile.
      const cur = idsRef.current.indexOf(id)
      const to = Math.min(last.to, idsRef.current.length - 1)
      if (cur >= 0 && cur !== to) onDropRef.current(cur, to)
    }
    const onUp = (ev: PointerEvent) => { if (ev.pointerId === pointerId) finish(true) }
    const onCancel = (ev: PointerEvent) => { if (ev.pointerId === pointerId) finish(false) }
    const onKey = (ev: KeyboardEvent) => { if (ev.key === 'Escape' && started) { ev.preventDefault(); finish(false) } }

    function cleanup() {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('keydown', onKey, true)
      try { if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId) } catch { /* gone */ }
      cleanupRef.current = null
    }
    cleanupRef.current = cleanup
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('keydown', onKey, true)
  }, [scrollRef])

  /** Style of the tab at `index`: the dragged one follows the pointer, the others make room. */
  const tabStyle = useCallback((index: number): CSSProperties => {
    if (!drag) return {}
    if (index === drag.from) {
      return {
        transform: `translateX(${drag.delta}px)`, zIndex: 10, cursor: 'grabbing',
        background: 'var(--color-background)', boxShadow: '0 2px 10px rgb(0 0 0 / 0.18)',
      }
    }
    const j = index < drag.from ? index : index - 1
    const shift = index > drag.from && j < drag.to ? -drag.width : index < drag.from && j >= drag.to ? drag.width : 0
    return { transform: shift ? `translateX(${shift}px)` : undefined, transition: 'transform 150ms ease' }
  }, [drag])

  return { draggingId: drag?.id ?? null, pointerDown, tabStyle }
}
