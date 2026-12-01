import { ArrowDownToLine, RotateCw, Fullscreen, Minimize, Minus, X } from 'lucide-react'
import { useEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react'
import type { ReleaseUpdates } from '../lib/use-release-updates'

export function WindowTitleBar({ children, updates }: { children?: ReactNode; updates?: ReleaseUpdates }) {
  const bridge = typeof window !== 'undefined' ? window.desktopWindow : undefined
  const [fullScreen, setFullScreen] = useState(false)
  const press = useRef<{ id: number; x: number; y: number } | null>(null)
  const dragged = useRef(false)
  useEffect(() => {
    if (!bridge) return
    let useInitial = true
    const unsubscribe = bridge.onFullScreenChange(value => {
      useInitial = false
      setFullScreen(value)
    })
    void bridge.isFullScreen().then(value => { if (useInitial) setFullScreen(value) })
    const cancel = () => {
      if (press.current) bridge.drag?.('end')
      press.current = null
    }
    window.addEventListener('blur', cancel)
    return () => { useInitial = false; unsubscribe(); window.removeEventListener('blur', cancel); cancel() }
  }, [bridge])
  const screenLabel = fullScreen ? '退出全屏' : '进入全屏'
  const ScreenIcon = fullScreen ? Minimize : Fullscreen
  function beginDrag(event: PointerEvent<HTMLElement>) {
    if (!event.isPrimary || event.button !== 0) return
    dragged.current = false
    if (!bridge?.drag || fullScreen || !(event.target instanceof Element)) return
    const button = event.target.closest('button, a')
    if (button && !button.closest('nav')) return
    if (event.target.closest('.window-controls')) return
    press.current = { id: event.pointerId, x: event.screenX, y: event.screenY }
    // Keep a simple press targeted at its navigation button until it becomes a drag.
    const capture = button ?? event.currentTarget
    capture.setPointerCapture(event.pointerId)
    bridge.drag('begin')
  }
  function moveDrag(event: PointerEvent<HTMLElement>) {
    const start = press.current
    if (!start || start.id !== event.pointerId) return
    if (!dragged.current && Math.hypot(event.screenX - start.x, event.screenY - start.y) < 5) return
    dragged.current = true
    bridge?.drag?.('move')
  }
  function endDrag(event: PointerEvent<HTMLElement>) {
    if (press.current?.id !== event.pointerId) return
    press.current = null
    bridge?.drag?.('end')
  }
  const UpdateIcon = updates?.phase === 'failed' ? RotateCw : ArrowDownToLine
  return <header className="window-bar" onPointerDown={beginDrag} onPointerMove={moveDrag}
    onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag}
    onClickCapture={event => {
      if (dragged.current && event.detail > 0) { event.preventDefault(); event.stopPropagation() }
      dragged.current = false
    }}>
    {children}
    <div className="window-drag-region" aria-hidden="true" />
    {updates?.available && <button type="button" className="window-update" disabled={!updates.available.installable || updates.busy}
      onClick={updates.install} title={updates.status || '安装更新并重启'} aria-label={(updates.phase === 'failed' ? '重试更新至 ' : '更新并重启至 ') + updates.available.version}>
      <UpdateIcon size={14} aria-hidden />{updates.phase === 'installing' ? '正在更新…' : updates.phase === 'failed' ? '重试更新' : '更新至 ' + updates.available.version}</button>}
    {bridge && <div className="window-controls" role="group" aria-label="窗口控制">
      <button type="button" aria-label="最小化窗口" title="最小化窗口" onClick={() => bridge.act('minimize')}><Minus aria-hidden size={16} /></button>
      <button type="button" aria-label={screenLabel} title={screenLabel} onClick={() => bridge.act('toggle-fullscreen')}><ScreenIcon aria-hidden size={15} /></button>
      <button type="button" className="window-close" aria-label="关闭窗口" title="关闭窗口" onClick={() => bridge.act('close')}><X aria-hidden size={17} /></button>
    </div>}
  </header>
}
