import { motion, useMotionValue, useReducedMotion, type HTMLMotionProps } from 'motion/react'
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject, type PointerEvent as ReactPointerEvent, type MouseEvent as ReactMouseEvent } from 'react'

type Point = { x: number; y: number }
const railTargetAt = (point: Point) => document.elementFromPoint(point.x, point.y)?.closest<HTMLElement>('[data-device-port]')?.dataset.devicePort
interface Drag {
  port: string
  index: number | null
  railTarget?: string
  keyboard: boolean
}

export function usePortDrag(deck: RefObject<HTMLDivElement | null>, onDrop: (port: string, index: number) => void, onRailDrop: (port: string, target: string) => void) {
  const [drag, setDrag] = useState<Drag | null>(null)
  const moveFrame = useRef<number>(undefined)
  const live = useRef<Drag | null>(null)
  const centers = useRef<number[]>([])
  const rightEdges = useRef<number[]>([])
  const sourceIndex = useRef(-1)
  const pointer = useRef<Point | null>(null)
  const x = useMotionValue(0)
  const y = useMotionValue(0)
  const update = useCallback((next: Drag | null) => {
    live.current = next
    setDrag(next)
  }, [])
  const cancel = useCallback(() => {
    if (moveFrame.current !== undefined) cancelAnimationFrame(moveFrame.current)
    moveFrame.current = undefined
    pointer.current = null
    update(null)
  }, [update])
  const pointIndex = useCallback((point: Point): number | null => {
    const area = deck.current
    if (!area) return null
    const rect = area.getBoundingClientRect()
    const clientX = point.x
    const clientY = point.y
    x.set(clientX + 206 < window.innerWidth ? clientX + 12 : Math.max(6, clientX - 190))
    y.set(Math.max(5, Math.min(window.innerHeight - 100, clientY + 13)))
    if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) return null
    const offset = clientX - rect.left + area.scrollLeft
    if (sourceIndex.current >= 0) {
      const hit = rightEdges.current.findIndex(right => offset <= right)
      const target = hit < 0 ? rightEdges.current.length - 1 : hit
      return target > sourceIndex.current ? target + 1 : target
    }
    const index = centers.current.findIndex(center => offset < center)
    return index === -1 ? centers.current.length : index
  }, [deck, x, y])
  const begin = useCallback((port: string, point?: Point) => {
    const area = deck.current
    if (!area || document.querySelector('[aria-modal="true"]')) return
    pointer.current = point ?? null
    const left = area.getBoundingClientRect().left - area.scrollLeft
    const panels = Array.from(area.querySelectorAll<HTMLElement>('[data-panel]'))
    const boxes = panels.map(panel => panel.getBoundingClientRect())
    rightEdges.current = boxes.map(box => box.right - left)
    sourceIndex.current = panels.findIndex(panel => panel.id === port)
    centers.current = boxes.map(box => box.left - left + box.width / 2)
    update({port, keyboard: !point, index: point ? pointIndex(point) : panels.length})
  }, [deck, pointIndex, update])
  const move = useCallback((point: Point) => {
    if (!live.current) return
    pointer.current = point
    if (moveFrame.current !== undefined) return
    moveFrame.current = requestAnimationFrame(() => {
      moveFrame.current = undefined
      const current = live.current
      const latest = pointer.current
      if (!current || !latest) return
      const index = pointIndex(latest)
      const railTarget = index === null ? railTargetAt(latest) : undefined
      if (current.index !== index || current.railTarget !== railTarget) update({ ...current, index, railTarget })
    })
  }, [pointIndex, update])
  const finish = useCallback((point?: Point) => {
    const current = live.current
    if (!current) return
    const index = point ? pointIndex(point) : current.index
    if (index === null) {
      const target = point && railTargetAt(point)
      if (target && target !== current.port) onRailDrop(current.port, target)
      return cancel()
    }
    cancel()
    onDrop(current.port, index)
  }, [cancel, onDrop, onRailDrop, pointIndex])
  const step = useCallback((direction: number) => {
    const current = live.current
    if (current?.keyboard) update({ ...current, index: Math.min(centers.current.length, Math.max(0, (current.index ?? 0) + direction)) })
  }, [update])
  const dragging = !!drag
  const pointerDragging = dragging && !drag.keyboard
  useEffect(() => {
    const area = deck.current
    if (!pointerDragging || !area || area.scrollWidth <= area.clientWidth) return
    let frame: number
    let previous = performance.now()
    const scrollNearEdge = (now: number) => {
      const current = live.current
      const point = pointer.current
      if (!current || !point) return
      const elapsed = Math.min(32, now - previous)
      previous = now
      if (current.index !== null) {
        const rect = area.getBoundingClientRect()
        const offset = point.x - rect.left
        const edge = 32
        const speed = offset < edge ? (offset - edge) / edge : Math.max(0, (offset - rect.width + edge) / edge)
        if (speed) {
          area.scrollLeft += speed * elapsed * 0.65
          const index = pointIndex(point)
          if (current.index !== index) update({ ...current, index })
        }
      }
      frame = requestAnimationFrame(scrollNearEdge)
    }
    frame = requestAnimationFrame(scrollNearEdge)
    return () => cancelAnimationFrame(frame)
  }, [deck, pointerDragging, pointIndex, update])
  useEffect(() => () => { if (moveFrame.current !== undefined) cancelAnimationFrame(moveFrame.current) }, [])
  useEffect(() => {
    if (!dragging) return
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); cancel() } }
    window.addEventListener('keydown', key, true)
    window.addEventListener('pointercancel', cancel)
    window.addEventListener('blur', cancel)
    return () => {
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('blur', cancel)
    }
  }, [dragging, cancel])
  return useMemo(() => ({ drag, x, y, begin, move, finish, cancel, step }),
    [drag, x, y, begin, move, finish, cancel, step])
}

export type PortDragController = ReturnType<typeof usePortDrag>
type HandleProps = Omit<HTMLMotionProps<'button'>, 'port' | 'onPan' | 'onPanStart' | 'onPanEnd'> & {
  port: string; controller?: PortDragController; keyboardOnly?: boolean
}

export function usePortPointerDrag(port: string, controller?: PortDragController) {
  const pointer = useRef<{ id: number; origin: Point } | null>(null)
  const panned = useRef(false)
  const point = (event: ReactPointerEvent) => ({ x: event.clientX, y: event.clientY })
  return {
    onPointerDown(event: ReactPointerEvent<HTMLElement>) {
      // React portals bubble through the heading, but list options are outside the drag handle.
      if (!controller || event.button !== 0 || !event.isPrimary || pointer.current || !event.currentTarget.contains(event.target as Node)) return
      pointer.current = { id: event.pointerId, origin: point(event) }
      panned.current = false
      // Keep normal clicks on the model picker and capture a drag beyond its bounds.
      const handle = (event.target as Element).closest('button') ?? event.currentTarget
      handle.setPointerCapture(event.pointerId)
    },
    onPointerMove(event: ReactPointerEvent<HTMLElement>) {
      const start = pointer.current
      if (!controller || start?.id !== event.pointerId) return
      const here = point(event)
      if (!panned.current) {
        if (Math.hypot(here.x - start.origin.x, here.y - start.origin.y) < 5) return
        panned.current = true
        controller.begin(port, start.origin)
      }
      controller.move(here)
    },
    onPointerUp(event: ReactPointerEvent<HTMLElement>) {
      if (pointer.current?.id !== event.pointerId) return
      pointer.current = null
      if (panned.current) controller?.finish(point(event))
    },
    onLostPointerCapture(event: ReactPointerEvent<HTMLElement>) {
      if (pointer.current?.id !== event.pointerId) return
      pointer.current = null
      if (panned.current) controller?.cancel()
    },
    onClickCapture(event: ReactMouseEvent<HTMLElement>) {
      if (event.detail && panned.current) {
        panned.current = false
        event.preventDefault()
        event.stopPropagation()
      }
    },
  }
}

export function PortDragHandle({ port, controller, keyboardOnly, onKeyDown, children, ...props }: HandleProps) {
  const pointer = usePortPointerDrag(port, keyboardOnly ? undefined : controller)
  const keyboard = controller?.drag?.keyboard && controller.drag.port === port
  return <motion.button {...props} {...(keyboardOnly ? {} : pointer)} type="button"
    onKeyDown={event => {
      if (controller && event.key === ' ' && !event.repeat) {
        event.preventDefault()
        if (keyboard) controller.finish(); else controller.begin(port)
      } else if (keyboard && event.key === 'Enter') {
        event.preventDefault(); controller?.finish()
      } else if (keyboard && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
        event.preventDefault(); controller?.step(event.key === 'ArrowLeft' ? -1 : 1)
      } else if (keyboard && event.key === 'Tab') controller?.cancel()
      else onKeyDown?.(event)
    }}>{children}</motion.button>
}

export interface PortPreview { port: string; model?: string; lines: string[] }

export function DockPreview({ preview, floating = false }: { preview: PortPreview; floating?: boolean }) {
  const reduced = useReducedMotion()
  return <motion.div className={`dock-preview ${floating ? 'is-floating' : 'is-docked'}`} aria-hidden
    initial={reduced ? false : { scale: floating ? 0.84 : 0.90, opacity: 0.45, y: floating ? 3 : 8 }}
    animate={{scale:1, opacity:1, y:0}} transition={reduced ? {duration:0} : {type:'spring', stiffness:370, damping:26}}>
    <div className="dock-preview-heading">{preview.model && <strong>{preview.model}</strong>}<code>{preview.port}</code></div>
    {preview.lines.length > 0 && <pre>{preview.lines.join('\n')}</pre>}
  </motion.div>
}

export function InsertionGap({ active }: { active: boolean }) {
  return <div className="insertion-gap" data-drop-preview={active || undefined} aria-hidden />
}
