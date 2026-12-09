import { Braces, SlidersHorizontal, Cable, LoaderCircle, Power, RefreshCw, Server, Settings2, Square, SquareTerminal, Wifi, WifiOff, X } from 'lucide-react'
import { Fragment, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { message, withToast, type ToastValue } from './lib/feedback'
export { submitHumanCommand } from './lib/feedback'
import type {
  DesktopEvent,
  DesktopSnapshot,
  MacroExecution,
  RunStartDecision
} from '../shared/contracts'
import { isApprovalActionable } from '../shared/run-start'
import { paletteId, palettes } from '../shared/appearance'
import { applyHistoryEntry, HISTORY_WINDOW } from '../shared/human-history'
import { Group, Panel, Separator, SeparatorOverlay, type GroupImperativeHandle, type Layout } from 'react-resizable-panels'
import { motion } from 'motion/react'
import { DockPreview, InsertionGap, usePortDrag } from './components/PortDrag'
import { PortConsole } from './components/PortConsole'
import { WindowTitleBar } from './components/WindowTitleBar'
import type { AgentHistoryView } from './components/AgentHistory'
import { PortInput } from './lib/port-input'
import { closePane, dockedWidths, insertPane, reorderPane, selectPane, type PaneLayout } from './lib/console-workspace'
import { MacroPage, type MacroDraftStore } from './components/MacroPage'
import { PortRail } from './components/PortRail'
import { GooeyNav } from './components/ui/gooey-nav'
import { SettingsPage } from './components/SettingsPage'
import { FirstUseSetup } from './components/FirstUseSetup'
import { RunStartApprovalModal } from './components/RunStartApprovalModal'
import { resolveBackendControl } from './lib/backend-control'
import { applyAppearance, useAppearanceMode, useDevicePixelRatio } from './lib/appearance'
import { useReleaseUpdates } from './lib/use-release-updates'
import type { ReleaseUpdates } from './lib/use-release-updates'

type Page = 'console' | 'settings' | 'macros'
type ConfirmedLine = { command: string; wall_time_ns: number }
type ConsoleSnapshot = DesktopSnapshot & { missingHistoryRevision?: number; recentLines?: ConfirmedLine[] }

// A confirmed TX can reach the editor before the coalesced history page.
// Retire that temporary ordering as soon as the index contains the same write.
function pendingHistoryLines(lines: ConfirmedLine[] | undefined, history: DesktopSnapshot['humanHistory']) {
  if (!lines?.length || !history) return lines
  const saved = new Map(history.entries.map(entry => [entry.command, entry.wall_time_ns]))
  const pending = lines.filter(line => (saved.get(line.command) ?? -Infinity) < line.wall_time_ns)
  return pending.length ? pending : undefined
}

export function App(): React.JSX.Element {
  const [snapshot, setSnapshot] = useState<ConsoleSnapshot>()
  const mode = useAppearanceMode(snapshot?.preferences.theme ?? 'system')
  const density = useDevicePixelRatio()
  const [startupUpdates, setStartupUpdates] = useState<boolean>()
  const updates = useReleaseUpdates(snapshot ? snapshot.preferences.autoCheckUpdates !== false : startupUpdates)
  const colors = palettes[paletteId(snapshot?.preferences.palette)][mode]
  const [page, setPage] = useState<Page>('console')
  const [windowVisible, setWindowVisible] = useState(true)
  useEffect(() => {
    const update = () => setWindowVisible(!document.hidden)
    update()
    document.addEventListener('visibilitychange', update)
    return () => document.removeEventListener('visibilitychange', update)
  }, [])
  const [setupOpen, setSetupOpen] = useState<boolean>()
  const [layout, setLayout] = useState<PaneLayout>({ ports: [] })
  const deckRef = useRef<HTMLDivElement>(null)
  const groupRef = useRef<GroupImperativeHandle>(null)
  const pendingWidths = useRef<Layout>(undefined)
  const keepEmpty = useRef(false)
  const selectedPort = layout.active
  const [toast, setToast] = useState<ToastValue>()
  const [expiredApprovals, setExpiredApprovals] = useState<Set<string>>(() => new Set())
  const [loadingMessage, setLoadingMessage] = useState('正在启动本地工作台…')
  const [macroExecution, setMacroExecution] = useState<MacroExecution>()
  const macroDrafts = useRef<MacroDraftStore>({ drafts: new Map() })
  const endpoint = snapshot?.preferences.endpoint
  const lastServer = useRef(new Map<string, string>())
  if (endpoint && snapshot?.serverId) lastServer.current.set(endpoint, snapshot.serverId)
  const scope = JSON.stringify([endpoint, endpoint ? lastServer.current.get(endpoint) : undefined])
  const layoutScope = useRef(scope)
  const sessions = useMemo(() => new Map<string, { input: PortInput; history: AgentHistoryView }>(), [scope])
  const knownPorts = useMemo(() => [...new Set([...(snapshot?.configuredPorts ?? []).map((port) => port.config.port), ...(snapshot?.availablePorts ?? []).map((port) => port.name)])], [snapshot?.configuredPorts, snapshot?.availablePorts])
  const humanHistory = useMemo(() => {
    const saved = snapshot?.humanHistory?.entries.map(entry => entry.command) ?? []
    return snapshot?.recentLines?.length
      ? [...new Set([...snapshot.recentLines.map(line => line.command), ...saved])].slice(0, HISTORY_WINDOW)
      : saved
  }, [snapshot?.humanHistory, snapshot?.recentLines])
  const [railOrder, setRailOrder] = useState<{ scope: string; ports: string[] }>()
  const railPorts = useMemo(() => railOrder?.scope === scope
    ? [...railOrder.ports.filter(port => knownPorts.includes(port)), ...knownPorts.filter(port => !railOrder.ports.includes(port))] : knownPorts, [railOrder, scope, knownPorts])
  const swapRailPorts = useCallback((port: string, target: string) => {
    const next = reorderPane({ ports: railPorts }, port, target)
    if (next.ports !== railPorts) setRailOrder({ scope, ports: next.ports })
  }, [railPorts, scope])
  const dropPort = useCallback((port: string, slot: number) => {
    if (!knownPorts.includes(port)) return
    keepEmpty.current = false
    const from = layout.ports.indexOf(port)
    const target = layout.ports[from < slot ? slot - 1 : slot]
    const next = from < 0 ? insertPane(layout, port, slot) : { ...reorderPane(layout, port, target), active: port }
    pendingWidths.current = dockedWidths(next.ports, groupRef.current?.getLayout() ?? {})
    setLayout(next)
  }, [knownPorts, layout])
  const drag = usePortDrag(deckRef, dropPort, swapRailPorts)
  useEffect(() => { drag.cancel() }, [page, scope, drag.cancel])

  useLayoutEffect(() => {
    const widths = pendingWidths.current
    if (!widths) return
    // A previously opened panel combination can have its own cached sizes.
    // Apply the drop geometry after the group has registered the new children.
    const frame = requestAnimationFrame(() => {
      const group = groupRef.current
      const actual = group?.getLayout()
      if (group && actual && Object.keys(actual).length === Object.keys(widths).length &&
          Object.keys(widths).every(port => Object.hasOwn(actual, port))) {
        group.setLayout(widths)
      }
      pendingWidths.current = undefined
    })
    return () => cancelAnimationFrame(frame)
  }, [layout.ports, page])

  useLayoutEffect(() => {
    const deck = deckRef.current
    if (!deck || !selectedPort || deck.clientWidth >= deck.scrollWidth) return
    const panel = document.getElementById(selectedPort)
    if (!panel || !deck.contains(panel)) return
    const bounds = deck.getBoundingClientRect()
    const view = panel.getBoundingClientRect()
    if (view.left < bounds.left) deck.scrollLeft += view.left - bounds.left
    else if (view.right > bounds.right) deck.scrollLeft += view.right - bounds.right
  }, [layout.ports, selectedPort, page])

  const applyEvent = useCallback((event: DesktopEvent): void => {
    if (event.type === 'macro') {
      setMacroExecution(event.execution)
    } else if (event.type === 'notice' || event.type === 'error') {
      setToast({ kind: event.type, message: event.message })
    } else {
      const apply = () => setSnapshot((current) => mergeDesktopSnapshotEvent(current, event))
      if (event.type === 'timeline-batch' && event.events.every(entry => entry.direction === 'rx')) startTransition(apply)
      else apply()
      if (event.type === 'connection') setLoadingMessage(event.message)
    }
  }, [])

  useEffect(() => {
    // Main subscribes to the live socket while the bootstrap IPC request is
    // still in flight. Buffer those events so a timeline/capture delivered in
    // that window cannot be discarded because React has no initial snapshot,
    // or overwritten by the slightly older bootstrap reply.
    let buffering = true
    let cancelled = false
    const buffered: DesktopEvent[] = []
    const unsubscribe = window.serial.onEvent((event) => {
      if (event.type === 'startup-preferences') {
        setStartupUpdates(event.preferences.autoCheckUpdates !== false)
        return
      }
      if (buffering) {
        if (event.type === 'connection') setLoadingMessage(event.message)
        buffered.push(event)
      }
      else applyEvent(event)
    })
    window.serial.bootstrap().then((value) => {
      if (cancelled) return
      const merged = buffered.reduce<ConsoleSnapshot>(
        (current, event) => mergeDesktopSnapshotEvent(current, event) ?? current,
        value
      )
      buffering = false
      setSnapshot(merged)
      for (const event of buffered) {
        if (event.type === 'connection') setLoadingMessage(event.message)
        else if (event.type === 'notice' || event.type === 'error') {
          setToast({ kind: event.type, message: event.message })
        }
      }
      buffered.length = 0
    }).catch((error) => {
      if (cancelled) return
      buffering = false
      buffered.length = 0
      setToast({ kind: 'error', message: message(error) })
    })
    return () => {
      cancelled = true
      unsubscribe()
    }
  }, [applyEvent])

  const missingHistoryRevision = snapshot?.missingHistoryRevision
  useEffect(() => {
    if (missingHistoryRevision === undefined || snapshot?.connection !== 'connected') return
    let active = true
    void window.serial.queryHumanHistory('').then(history => {
      if (active) applyEvent({ type: 'human-history', history })
    }).catch(() => { /* Keep the loaded suggestions. A later history update can retry. */ })
    return () => { active = false }
  }, [scope, missingHistoryRevision, snapshot?.connection, applyEvent])

  useEffect(() => {
    if (!snapshot) return
    const changedServer = layoutScope.current !== scope
    layoutScope.current = scope
    setLayout((current) => {
      if (!changedServer && snapshot.connection !== 'connected') return current
      const ports = changedServer ? [] : current.ports.filter((port) => knownPorts.includes(port))
      if (ports.length) {
        if (ports.length === current.ports.length) return current
        return { ports, active: current.active && ports.includes(current.active) ? current.active : ports[0] }
      }
      if (!knownPorts.length) return current.ports.length ? { ports: [] } : current
      const preferred = snapshot.preferences.selectedPort
      const active = preferred && knownPorts.includes(preferred) ? preferred : knownPorts[0]
      if (keepEmpty.current && !changedServer) return current.ports.length ? { ports: [] } : current
      keepEmpty.current = false
      return { ports: [active], active }
    })
  }, [scope, knownPorts, snapshot?.connection])

  useEffect(() => {
    const preferences = snapshot?.preferences
    if (!preferences || (setupOpen ?? preferences.firstUse === 'new') || !selectedPort || preferences.selectedPort === selectedPort || !knownPorts.includes(selectedPort)) return
    const timer = setTimeout(() => {
      void withToast(() => window.serial.savePreferences({ selectedPort }), setToast, false)
    }, 180)
    return () => clearTimeout(timer)
  }, [scope, selectedPort, setupOpen, snapshot?.preferences.selectedPort, snapshot?.preferences.firstUse])

  useLayoutEffect(() => {
    applyAppearance(mode, snapshot?.preferences.palette, snapshot?.preferences.terminalFontSize, snapshot?.preferences.interfaceFontSize, density)
  }, [mode, snapshot?.preferences.palette, snapshot?.preferences.terminalFontSize, snapshot?.preferences.interfaceFontSize, density])

  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(undefined), toast.kind === 'error' ? 6_000 : 3_000)
    return () => clearTimeout(timer)
  }, [toast])

  useEffect(() => {
    if (!snapshot) return
    const pending = new Set(snapshot.configuredPorts.flatMap((port) => port.pending_run_start?.id ?? []))
    setExpiredApprovals((current) => {
      const retained = new Set([...current].filter((id) => pending.has(id)))
      return retained.size === current.size ? current : retained
    })
  }, [snapshot?.configuredPorts])

  useEffect(() => {
    const handler = (event: KeyboardEvent): void => {
      if (event.isComposing || event.defaultPrevented || document.querySelector('[aria-modal="true"]')) return
      if ((event.metaKey || event.ctrlKey) && event.key === ',') {
        event.preventDefault()
        setPage('settings')
      }
      if ((event.metaKey || event.ctrlKey) && event.key === '1') {
        event.preventDefault()
        setPage('console')
      }
      if (event.key === 'Escape' && page === 'settings' && !(event.target as Element)?.closest('[data-slot="model-picker-panel"]') && !event.defaultPrevented) setPage('console')
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [page])

  const selectPort = useCallback((port: string): void => {
    if (selectedPort === port) return
    keepEmpty.current = false
    setLayout((current) => selectPane(current, port))
  }, [selectedPort])
  const closePortView = useCallback((port: string) => {
    if (layout.ports.length === 1) keepEmpty.current = true
    setLayout(current => closePane(current, port))
  }, [layout.ports.length])
  const reorderPortView = useCallback((port: string, target: string) => {
    setLayout(current => reorderPane(current, port, target))
  }, [])

  const startBackend = async (): Promise<void> => { await withToast(() => window.serial.startLocalService(), setToast, false) }
  const stopBackend = async (): Promise<void> => { await withToast(() => window.serial.stopLocalService(), setToast, false) }
  const savePreferences = async (patch: Partial<DesktopSnapshot['preferences']>): Promise<void> => {
    const previous = snapshot?.preferences
    setSnapshot(current => current ? { ...current, preferences: { ...current.preferences, ...patch } } : current)
    const saved = await withToast(() => window.serial.savePreferences(patch), setToast, false)
    if (!saved && previous) {
      setSnapshot(current => {
        if (!current) return current
        const restore = Object.fromEntries((Object.keys(patch) as (keyof typeof patch)[])
          .filter(key => current.preferences[key] === patch[key]).map(key => [key, previous[key]]))
        return { ...current, preferences: { ...current.preferences, ...restore } }
      })
    }
  }

  const pendingApproval = snapshot?.connection === 'connected'
    ? snapshot.configuredPorts
        .flatMap((port) => port.pending_run_start && !expiredApprovals.has(port.pending_run_start.id)
          && isApprovalActionable(port, port.pending_run_start, snapshot.actor)
          ? [port.pending_run_start]
          : [])
        .sort((left, right) => left.requested_wall_time_ns - right.requested_wall_time_ns)[0]
    : undefined

  const decideRunStart = async (decision: RunStartDecision): Promise<boolean> => {
    if (!pendingApproval) return false
    return withToast(
      () => window.serial.decideRunStart(pendingApproval.port, pendingApproval.id, decision),
      setToast,
      false
    )
  }

  if (!snapshot) {
    return (
      <div className="app-frame"><WindowTitleBar updates={updates} /><div className="startup-screen">
        <div className="startup-pulse"><span /><span /><span /></div>
        <strong>{loadingMessage}</strong>
        <small>后端、持久记录与实时通道正在就绪</small>
        {toast?.kind === 'error' && <button type="button" onClick={() => window.location.reload()}>重试连接</button>}
      </div></div>
    )
  }

  const slot = drag.drag?.index
  const from = drag.drag ? layout.ports.indexOf(drag.drag.port) : -1
  const inserting = slot != null && from < 0
  const swapTarget = slot != null && from >= 0 ? layout.ports[from < slot ? slot - 1 : slot] : undefined
  const draggedPort = drag.drag?.port
  const dockPreview = draggedPort ? {
    port: draggedPort,
    model: snapshot.configuredPorts.find(p => p.config.port === draggedPort)?.config.model_name
      ?? snapshot.availablePorts.find(p => p.name === draggedPort)?.product ?? undefined,
    lines: (snapshot.events[draggedPort] ?? []).slice(-12).filter(e => e.direction === 'rx' || e.direction === 'tx')
      .flatMap(e => e.text.slice(-240).split(/[\r\n]+/)).filter(Boolean).slice(-3),
  } : undefined
  const gap = (index: number) => <InsertionGap active={inserting && slot === index} />
  const split = layout.ports.length > 1
  const connected = snapshot.connection === 'connected'
  const preferences = snapshot.preferences
  const showSetup = setupOpen ?? preferences.firstUse === 'new'
  async function leaveSetup(complete: boolean, nextPage: Page = 'console') {
    await window.serial.savePreferences({ firstUse:complete || preferences.firstUse==='complete' ? 'complete' : 'dismissed',
      ...(complete && { setupTask:undefined }) })
    setSetupOpen(false); setPage(nextPage)
    if (complete && preferences.setupTask?.port && knownPorts.includes(preferences.setupTask.port)) {
      selectPort(preferences.setupTask.port)
    }
  }
  return (
    <div className="app-frame">
      <WindowBar page={page} updates={updates} onPage={next=>{ if(showSetup) void withToast(()=>leaveSetup(false,next),setToast,false); else setPage(next) }} />
      <div className="workspace-pages">
      {showSetup ? <FirstUseSetup key={scope} snapshot={snapshot} execution={macroExecution} onExecution={setMacroExecution} onLeave={leaveSetup} /> : page === 'settings' ? (
        <SettingsPage
          updates={updates}
          onOpenSetup={()=>setSetupOpen(true)}

          serviceControls={<BackendControls snapshot={snapshot} onStartBackend={startBackend} onStopBackend={stopBackend} />}
          configuredPorts={snapshot.configuredPorts}
          availablePorts={snapshot.availablePorts}
          transportProfiles={snapshot.transportProfiles}
          modelProfiles={snapshot.modelProfiles}
          modelFamilies={snapshot.modelFamilies}
          preferences={snapshot.preferences}
          backendConnected={connected}
          initialPort={selectedPort}
          onSaveSerial={async (draft) => withToast(
            () => window.serial.saveSerialConfiguration(draft, snapshot.configRevision),
            setToast, false
          )}
          onSaveModels={async (profiles) => withToast(() => window.serial.saveModelProfiles(profiles, snapshot.configRevision), setToast, false)}
          onSaveModelFamilies={async (families) => withToast(() => window.serial.saveModelFamilies(families, snapshot.configRevision), setToast, false)}
          onSavePreferences={savePreferences}
        />
      ) : page === 'macros' ? (
        <MacroPage events={snapshot.events} ports={snapshot.configuredPorts} modelFamilies={snapshot.modelFamilies} connected={snapshot.connection === 'connected'} selectedPort={selectedPort} drafts={macroDrafts.current} execution={macroExecution} onExecution={setMacroExecution} />
      ) : null}
        <div className="workspace-shell workspace-grid" aria-hidden={showSetup || page !== 'console'} inert={showSetup || page !== 'console'}>
          <PortRail ports={railPorts} onSwap={swapRailPorts} configuredPorts={snapshot.configuredPorts} availablePorts={snapshot.availablePorts} connected={connected}
            selectedPort={selectedPort} onSelect={selectPort} drag={drag}
            onToggle={(port, open) => void withToast(() => window.serial.setPortOpen(port, open), setToast, false)}
            onRefresh={() => void withToast(async () => { await window.serial.refresh() }, setToast, false)}
            endpoint={snapshot.preferences.endpoint} />
          <main className="console-workspace">
            <div ref={deckRef} className={`pane-deck ${split ? 'is-split' : ''}`}
              data-dragging={!!drag.drag || undefined}
              onScroll={({ currentTarget: deck }) => {
                // On a phone, a swipe selects the terminal that snaps into view.
                const width = deck.clientWidth
                if (drag.drag || !split || !width || Math.abs((deck.querySelector('[data-panel]')?.getBoundingClientRect().width ?? 0) - width) > 1) return
                const index = Math.round(deck.scrollLeft / width)
                const port = layout.ports[index]
                if (port && Math.abs(deck.scrollLeft - index * width) < 1) selectPort(port)
              }}>
              {layout.ports.length > 0 ? <Group className="workspace-panels" orientation="horizontal" aria-label="串口分栏" resizePreviewMode="separator"
                groupRef={groupRef} defaultLayout={pendingWidths.current} style={{ '--pane-count': layout.ports.length } as React.CSSProperties}>
              <SeparatorOverlay className="pane-divider-preview" />
              {layout.ports.map((port, index) => {
                let session = sessions.get(port)
                if (!session) { session = { input: new PortInput(), history: { rows: {} } }; sessions.set(port, session) }
                return <Fragment key={JSON.stringify([scope, port])}>
                  {gap(index)}
                  {index > 0 && <Separator className="pane-divider" aria-label={`调整 ${layout.ports[index - 1]} 与 ${port} 的宽度`}><span /></Separator>}
                  <Panel id={port} minSize="250px"><PortConsole selectedPort={port} colors={colors}
                  events={snapshot.events[port]} configuredPort={snapshot.configuredPorts.find(item => item.config.port === port)}
                  serverId={snapshot.serverId} actor={snapshot.actor} connected={connected} modelFamilies={snapshot.modelFamilies} configRevision={snapshot.configRevision}
                  visible={windowVisible && !showSetup && page === 'console'}
                  active={!showSetup && page === 'console' && selectedPort === port} split={split} dragController={drag} swapTarget={swapTarget === port && draggedPort !== port}
                  animateEntry={!!pendingWidths.current && selectedPort === port} session={session.input} historyView={session.history} humanHistory={humanHistory}
                  hasOlderHistory={!snapshot.humanHistory || snapshot.humanHistory.next_before_revision != null || snapshot.missingHistoryRevision !== undefined}
                  onReorder={reorderPortView} setToast={setToast} onFocus={selectPort} onClose={closePortView} /></Panel>
                </Fragment>
              })}
              {gap(layout.ports.length)}
              </Group> : <div className="workspace-empty" data-drop-preview={inserting || undefined}>
                {inserting && dockPreview ? <DockPreview preview={dockPreview} /> : knownPorts.length ? <p>选择串口，或将串口拖到此处</p>
                  : <><Cable size={28} /><h2>{connected ? '等待串口设备' : '等待后端连接'}</h2>
                    <button type="button" onClick={() => setPage('settings')}><Settings2 size={15} /> 打开配置</button></>}
              </div>}
            </div>
            {drag.drag && !drag.drag.keyboard && (layout.ports.length > 0 || !inserting) && dockPreview && <motion.div className="drag-port-label" aria-hidden style={{x:drag.x, y:drag.y}}><DockPreview preview={dockPreview} floating /></motion.div>}
            {drag.drag?.keyboard && <span className="sr-only" role="status">{`${drag.drag.port} · 插入位置 ${(slot ?? 0) + 1}，左右键调整，回车放置，Esc 取消`}</span>}
          </main>
        </div>
      </div>
      <div className="picker-layer" />
      <Toast value={toast} onClose={() => setToast(undefined)} />
      {pendingApproval && (
        <RunStartApprovalModal
          approval={pendingApproval}
          key={pendingApproval.id}
          onDecide={decideRunStart}
          onExpired={() => setExpiredApprovals((current) => new Set(current).add(pendingApproval.id))}
        />
      )}
    </div>
  )
}

export function mergeDesktopSnapshotEvent(
  current: ConsoleSnapshot | undefined,
  event: DesktopEvent
): ConsoleSnapshot | undefined {
  if (event.type === 'snapshot') {
    if (!current?.recentLines || current.serverId !== event.snapshot.serverId || current.daemonEpoch !== event.snapshot.daemonEpoch) return event.snapshot
    return { ...event.snapshot, recentLines: pendingHistoryLines(current.recentLines, event.snapshot.humanHistory) }
  }
  if (!current) return current
  if (event.type === 'preferences') return { ...current, preferences: event.preferences }
  if (event.type === 'connection') {
    return { ...current, connection: event.state, connectionMessage: event.message }
  }
  if (event.type === 'service') return { ...current, service: event.service }
  if (event.type === 'port-history') {
    if (!current.configuredPorts.some(port => port.config.port === event.port && port.daemon_epoch === event.epoch)) return current
    const live = current.events[event.port] ?? []
    const known = new Set(live.map(entry => entry.seq))
    const missing = event.events.filter(entry => !known.has(entry.seq))
    if (!missing.length) return current
    const merged = [...missing, ...live].sort((a, b) => a.seq - b.seq).slice(-12_000)
    return { ...current, events: { ...current.events, [event.port]: merged } }
  }
  if (event.type === 'human-history') {
    const history = event.history
    if (history.server_id !== current.serverId || (current.humanHistory && history.revision < current.humanHistory.revision)) return current
    if (event.singleEntry && history.revision === current.humanHistory?.revision) return current
    const next = event.singleEntry ? applyHistoryEntry(current.humanHistory, history) : history
    if (!next) return { ...current, missingHistoryRevision: Math.max(history.revision, current.missingHistoryRevision ?? 0) }
    return { ...current, humanHistory: next, recentLines: pendingHistoryLines(current.recentLines, next), missingHistoryRevision:
      (current.missingHistoryRevision ?? 0) > next.revision ? current.missingHistoryRevision : undefined }
  }
  if (event.type === 'port-status') {
    const port = event.port
    const index = current.configuredPorts.findIndex(item => item.config.port === port.config.port)
    if (index < 0 || port.daemon_epoch !== current.daemonEpoch || port.head_seq < current.configuredPorts[index].head_seq) return current
    const configuredPorts = [...current.configuredPorts]
    configuredPorts[index] = port
    return { ...current, configuredPorts }
  }
  if (event.type !== 'timeline' && event.type !== 'timeline-batch') return current

  const incoming = event.type === 'timeline' ? [event.event] : event.events
  const epochs = new Map(current.configuredPorts.map(port => [port.config.port, port.daemon_epoch]))
  const batches = new Map<string, typeof incoming>()
  let recentLines = current.recentLines
  for (const entry of incoming) {
    if (epochs.get(entry.port) !== entry.daemon_epoch) continue
    const pending = batches.get(entry.port)
    const last = pending?.at(-1) ?? current.events[entry.port]?.at(-1)
    if (last?.daemon_epoch === entry.daemon_epoch && last.seq >= entry.seq) continue
    const command = entry.metadata.human_line_input
    if (!entry.replay && entry.kind === 'tx' && entry.actor?.kind === 'human' && entry.operation_id
        && entry.metadata.partial !== true && typeof command === 'string' && command.length > 0
        && !/\p{Cc}/u.test(command) && new TextEncoder().encode(command).length <= 4096) {
      const line = { command, wall_time_ns: entry.wall_time_ns }
      if (!current.humanHistory?.entries.some(saved => saved.command === command && saved.wall_time_ns >= line.wall_time_ns)) {
        recentLines = [line, ...(recentLines ?? []).filter(previous => previous.command !== command)].slice(0, HISTORY_WINDOW)
      }
    }
    if (pending) pending.push(entry)
    else batches.set(entry.port, [entry])
  }
  if (!batches.size) return current
  const events = { ...current.events }
  for (const [port, entries] of batches) {
    const prior = events[port] ?? []
    const retained = prior[0]?.daemon_epoch === entries[0].daemon_epoch ? prior : []
    events[port] = retained.slice(Math.max(0, retained.length + entries.length - 12_000)).concat(entries.slice(-12_000))
  }
  return { ...current, events, recentLines }
}

const pages = ['console', 'macros', 'settings'] as const
const pageItems = [
  { label: '控制台', icon: <SquareTerminal size={14} aria-hidden /> },
  { label: '宏', icon: <Braces size={14} aria-hidden /> },
  { label: '配置', icon: <SlidersHorizontal size={14} aria-hidden /> },
]

export function WindowBar({ page, onPage, updates }: { page: Page; onPage: (page: Page) => void; updates?: ReleaseUpdates }): React.JSX.Element {
  return <WindowTitleBar updates={updates}>
    <GooeyNav aria-label="工作区" items={pageItems} value={pages.indexOf(page)} onChange={index => onPage(pages[index])}
      size="sm" activeColor="var(--run-bg)" activeLabelColor="var(--run-text)" separation={7} radius={8} />
  </WindowTitleBar>
}

interface BackendControlsProps {
  snapshot: DesktopSnapshot
  onStartBackend: () => Promise<void>
  onStopBackend: () => Promise<void>
}

export function BackendControls({ snapshot, onStartBackend, onStopBackend }: BackendControlsProps): React.JSX.Element {
  const connected = snapshot.connection === 'connected'
  const backend = resolveBackendControl(snapshot.service, snapshot.connection)
  const BackendIcon = backend.kind === 'start'
    ? Power
    : backend.kind === 'stop'
      ? Square
      : backend.kind === 'external'
        ? Server
        : LoaderCircle
  return (
      <div className="backend-settings" aria-label="后端服务">
        <span className={`connection-pill ${connected ? 'is-connected' : ''}`} role="status" title={snapshot.connectionMessage}>
          {connected ? <Wifi size={14} /> : <WifiOff size={14} />}
          <span>{connected ? '已连接' : snapshot.connection === 'reconnecting' ? '重连中' : '离线'}</span>
          {snapshot.service.owned && <small>PID {snapshot.service.pid}</small>}
        </span>
        <button
          aria-label={backend.label}
          className={`backend-control is-${backend.kind}`}
          disabled={backend.disabled}
          onClick={() => void (backend.kind === 'stop' ? onStopBackend() : onStartBackend())}
          title={backend.title}
          type="button"
        >
          <BackendIcon className={backend.kind === 'busy' ? 'is-spinning' : undefined} size={14} />
          <span>{backend.label}</span>
        </button>
        <button className="icon-button" type="button" aria-label="刷新后端状态" title="刷新后端状态" onClick={() => void window.serial.refresh()}><RefreshCw size={15} aria-hidden /></button>
      </div>
  )
}

function Toast({ value, onClose }: { value?: { kind: 'notice' | 'error'; message: string }; onClose: () => void }): React.JSX.Element | null {
  if (!value) return null
  return <div className={`toast is-${value.kind}`}><span>{value.message}</span><button type="button" aria-label="关闭提示" onClick={onClose}><X size={14} /></button></div>
}
