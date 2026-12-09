import { Activity, ArrowDown, ChevronDown, ChevronUp, Radar, Search, X } from 'lucide-react'
import { Fragment, memo, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { JournalRequest, MonitorIncident, PortSnapshot, TimelineEvent } from '../../shared/contracts'
import { JournalView, type JournalSelection } from './JournalView'
import { message } from '../lib/feedback'
import type { InputDiagnostics } from '../lib/input-diagnostics'
import type { AgentCommand, MatchRange } from '../lib/history'
import { commandEchoStyles, type EchoStyle } from '../lib/command-echo'
import { InlineTextEffect } from './ui/text-effect'
import { useReducedMotion } from '../lib/use-reduced-motion'
import { displayCommand } from '../lib/history'
import {
  indexAtOrAfterSeq,
  TerminalDocumentIndex,
  terminalDecorations,
  type TerminalDocumentChunk,
  type TerminalFindHit
} from '../lib/terminal-find'

export interface TerminalPaneHandle { returnToLive(): void }

interface Props {
  ref?: React.Ref<TerminalPaneHandle>
  diagnostics?: InputDiagnostics
  diagnosticPanel?: React.ReactNode
  onToggleDiagnostics?: () => void
  monitorPanel?: (locate: (hit: MonitorIncident) => void, initialMonitor?: string) => React.ReactNode
  commands?: AgentCommand[]
  currentCommand?: AgentCommand
  heading?: React.ReactNode
  actions?: React.ReactNode
  paused?: boolean
  active?: boolean
  configuredPort?: PortSnapshot
  events: TimelineEvent[]
  selectedCommand?: AgentCommand
  match?: MatchRange
  onClearCommand: () => void
}

const WINDOW_CHUNKS = 320
const TEXT_BLOCK = 128
const DETAIL_BLOCK = 16
const LIVE_WINDOW_EVENTS = 2048

const NO_COMMANDS: AgentCommand[] = []
const NO_FIND_HITS: readonly TerminalFindHit[] = Object.freeze([])

export const TerminalPane = memo(function TerminalPane({ ref, diagnostics, diagnosticPanel, onToggleDiagnostics, monitorPanel, commands = NO_COMMANDS, currentCommand, heading, actions, paused, active = true, configuredPort, events, selectedCommand, match, onClearCommand }: Props): React.JSX.Element {
  const reduced = useReducedMotion()
  const scrollRef = useRef<HTMLDivElement>(null)
  const findInputRef = useRef<HTMLInputElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const documentRef = useRef<TerminalDocumentIndex | null>(null)
  if (!documentRef.current) documentRef.current = new TerminalDocumentIndex()
  const terminalDocument = documentRef.current

  const [follow, setFollow] = useState(true)
  const scrollMode = useRef<'live' | 'reading' | 'inspecting'>('live')
  const lastLiveTop = useRef(0)
  const [tool, setTool] = useState<'find' | 'monitor'>()
  const findOpen = tool === 'find'
  const monitorOpen = tool === 'monitor'
  const monitorId = useId()
  const monitorTrigger = useRef<HTMLButtonElement>(null)
  const [journal, setJournal] = useState<JournalSelection>()
  const [journalBusy, setJournalBusy] = useState(false)
  const [journalError, setJournalError] = useState('')
  const journalLoad = useRef(0)
  const clearJournal = useCallback(() => {
    journalLoad.current++
    setJournal(undefined)
    setJournalBusy(false)
    setJournalError('')
  }, [])
  const closeMonitor = useCallback(() => {
    journalLoad.current++
    setJournalBusy(false)
    setJournalError('')
    setTool(undefined)
  }, [])
  useEffect(() => { clearJournal(); return () => { journalLoad.current++ } }, [configuredPort?.config.port, configuredPort?.daemon_epoch, clearJournal])
  async function openJournal(request: JournalRequest, hit?: MonitorIncident) {
    const load = ++journalLoad.current
    setJournalBusy(true)
    setJournalError('')
    try {
      const page = await window.serial.readJournal(request)
      if (load !== journalLoad.current) return
      onClearCommand()
      setJournal({page, request, hit})
      setTool(undefined)
    } catch (error) {
      if (load === journalLoad.current) setJournalError(message(error))
    } finally {
      if (load === journalLoad.current) setJournalBusy(false)
    }
  }
  function locateHit(hit: MonitorIncident) {
    if (!configuredPort || hit.port !== configuredPort.config.port || !hit.daemon_epoch || !Number.isSafeInteger(hit.seq_start)
        || !Number.isSafeInteger(hit.seq_end) || hit.seq_start < 1 || hit.seq_start > hit.seq_end) {
      setJournalError('这条命中缺少有效的原文位置')
      return
    }
    void openJournal({port: hit.port, epoch: hit.daemon_epoch, seq: hit.seq_start, direction: 'around'}, hit)
  }
  const [search, setSearch] = useState('')
  const [anchor, setAnchor] = useState<{ seq?: number; target: string }>()
  const floor = events[Math.max(0, events.length - LIVE_WINDOW_EVENTS)]?.seq ?? 1
  const firstVisible = findOpen || selectedCommand ? 0 :
    Math.floor(Math.min(floor, (anchor?.seq ?? Infinity) - WINDOW_CHUNKS) / TEXT_BLOCK) * TEXT_BLOCK
  const liveWindow = useMemo(() => {
    const offset = indexAtOrAfterSeq(events, firstVisible)
    return offset ? events.slice(offset) : events
  }, [events, firstVisible])
  const lastPresented = useRef(liveWindow)
  if (!journal) lastPresented.current = liveWindow
  const documentEvents = lastPresented.current
  terminalDocument.search(findOpen ? search : '')
  terminalDocument.sync(documentEvents)
  const [, setNavigationRevision] = useState(0)
  const initialStream = useRef({ epoch: configuredPort?.daemon_epoch, seq: events.at(-1)?.seq ?? 0 })
  if (initialStream.current.epoch !== configuredPort?.daemon_epoch) initialStream.current = { epoch: configuredPort?.daemon_epoch, seq: events.at(-1)?.seq ?? 0 }
  const chunks = terminalDocument.chunks
  const echoes = useMemo(() => commandEchoStyles(documentEvents, key => terminalDocument.textFor(key), commands, currentCommand), [documentEvents, terminalDocument, commands, currentCommand])
  const echoBlocks = useMemo(() => new Set([...echoes.keys()].map(key => Math.floor(Number(key.slice(key.lastIndexOf(':') + 1)) / DETAIL_BLOCK))), [echoes])
  const renderedBlocks = useRef(new WeakMap<TerminalDocumentChunk, { last: TerminalDocumentChunk; className?: string; element: React.ReactElement }>())
  const total = terminalDocument.matchCount
  const highlighted = terminalDocument.highlightedMatchCount
  const current = terminalDocument.activeIndex < 0 ? 0 : terminalDocument.activeIndex + 1
  const activeId = terminalDocument.activeId

  const target = findOpen && activeId ? activeId : selectedCommand ? selectedCommand.daemonEpoch + ':' + selectedCommand.firstSeq : ''
  const scrollAnchor = useRef<{ seq: number; offset: number; top: number } | null>(null)
  const pinTail = useCallback(() => {
    const view = scrollRef.current
    if (!view || scrollMode.current !== 'live') return
    // scrollHeight and clientHeight are rounded CSS pixels. Let Chromium clamp
    // to the real maximum, which can fall between them at fractional zoom.
    view.scrollTop = view.scrollHeight
    lastLiveTop.current = view.scrollTop
  }, [])
  const returnToLive = useCallback(() => {
    clearJournal()
    if (scrollMode.current === 'live' && !selectedCommand && !findOpen && !journal) return
    scrollMode.current = 'live'
    scrollAnchor.current = null
    setAnchor(undefined)
    if (findOpen) setTool(undefined)
    if (selectedCommand) onClearCommand()
    setFollow(true)
    // The pending manual scroll and this return can share a React commit.
    requestAnimationFrame(pinTail)
  }, [selectedCommand, findOpen, onClearCommand, pinTail, journal, clearJournal])
  const inspect = useCallback(() => {
    scrollMode.current = 'inspecting'
    scrollAnchor.current = null
    setFollow(false)
  }, [])
  useImperativeHandle(ref, () => ({ returnToLive }), [returnToLive])
  useLayoutEffect(() => {
    diagnostics?.committed(events, [configuredPort?.effective_shell_prompt, configuredPort?.effective_uboot_prompt], key => terminalDocument.textFor(key))
  }, [events, diagnostics, terminalDocument, configuredPort?.effective_shell_prompt, configuredPort?.effective_uboot_prompt])
  const textCache = useRef(new WeakMap<TerminalDocumentChunk, { last: TerminalDocumentChunk; className?: string; element: React.ReactElement }>())
  const pinned = anchor?.target === target
  const range = pinned ? undefined : findOpen && activeId ? terminalDocument.activeChunkRange : selectedCommand
    ? { first: match?.fromSeq ?? selectedCommand.firstSeq, last: match?.fromSeq ?? selectedCommand.firstSeq } : undefined
  const tailStart = Math.max(0, chunks.length - WINDOW_CHUNKS)
  const start = pinned && anchor.seq !== undefined ? Math.max(0, Math.min(tailStart, indexAtOrAfterSeq(chunks, anchor.seq) - Math.floor(WINDOW_CHUNKS / 2))) :
    range ? Math.max(0, Math.min(tailStart, indexAtOrAfterSeq(chunks, range.first) - Math.floor(WINDOW_CHUNKS / 2))) : tailStart
  const end = Math.min(chunks.length, Math.max(start + WINDOW_CHUNKS, range ? indexAtOrAfterSeq(chunks, range.last) + 1 : 0))
  // Preserve the browser's exact wrapping, selection and native scrollbar over
  // the whole retained document. Only the viewport needs per-event markup.
  function renderText(from: number, until: number, detailed = false) {
    const blocks: React.ReactNode[] = []
    const width = detailed ? DETAIL_BLOCK : TEXT_BLOCK
    for (let i = from; i < until;) {
      const first = chunks[i]
      const nextBucket = (Math.floor(first.seq / width) + 1) * width
      const stop = Math.min(until, indexAtOrAfterSeq(chunks, nextBucket))
      const last = chunks[stop - 1]
      // Isolate complete lines so updating one percentage does not lay out the
      // entire scrollback. Partial lines must keep wrapping into their neighbor.
      const completeLines = (i === 0 || chunks[i - 1].text.endsWith('\n')) && last.text.endsWith('\n')
      const className = completeLines ? 'terminal-lines' : undefined
      if (detailed) {
        const reusable = !findOpen && !selectedCommand && !echoBlocks.has(Math.floor(first.seq / width))
        const cached = reusable ? renderedBlocks.current.get(first) : undefined
        if (cached && cached.last === last && cached.className === className) {
          blocks.push(cached.element)
          i = stop
          continue
        }
        const element = <span key={'detail:' + first.key} className={className}>{chunks.slice(i, stop).map(chunk => (
          <TerminalChunkText
            reveal={echoes.has(chunk.key) && !paused && !reduced && follow && !selectedCommand && !findOpen && chunk.daemonEpoch === initialStream.current.epoch && chunk.seq > initialStream.current.seq}
            commandMatched={commandRangeIncludes(match, chunk)}
            echoLength={echoes.get(chunk.key)?.length ?? 0} echoTone={echoes.get(chunk.key)?.tone}
            chunk={chunk}
            hits={findOpen ? terminalDocument.hitsFor(chunk) : NO_FIND_HITS}
            key={chunk.key}
          />
        ))}</span>
        if (reusable) renderedBlocks.current.set(first, { last, className, element })
        blocks.push(element)
      } else {
        let block = textCache.current.get(first)
        if (block?.last !== last || block.className !== className) {
          const text = chunks.slice(i, stop).map(chunk => chunk.text).join('')
          const element = <span key={'text:' + first.key} data-first-seq={first.seq} className={className}>{text}</span>
          block = { last, className, element }
          textCache.current.set(first, block)
        }
        blocks.push(block.element)
      }
      i = stop
    }
    return blocks
  }

  function rememberViewport(view: HTMLElement) {
    const box = view.getBoundingClientRect()
    // Use a real text position: one compact span can wrap across many screens.
    const range = document.caretRangeFromPoint(box.left + view.clientWidth / 2, box.top + 4)
    const node = range?.startContainer
    const span = node?.parentElement?.closest<HTMLElement>('[data-seq], [data-first-seq]')
    if (!range || !span || !view.contains(span)) return
    const first = Number(span.dataset.seq ?? span.dataset.firstSeq)
    let index = indexAtOrAfterSeq(chunks, first)
    const prefix = range.cloneRange()
    prefix.selectNodeContents(span)
    prefix.setEnd(range.startContainer, range.startOffset)
    let offset = prefix.toString().length
    while (index + 1 < chunks.length && offset >= chunks[index].text.length) offset -= chunks[index++].text.length
    const seq = chunks[index]?.seq
    if (seq === undefined) return
    // The detailed window is grown around the new position after a thumb drag.
    if (!pinned || index < start + TEXT_BLOCK / 2 || index >= end - TEXT_BLOCK / 2) setAnchor({ seq, target })
    scrollAnchor.current = { seq, offset, top: range.getBoundingClientRect().top - box.top }
  }
  const firstKey = chunks[0]?.key
  useLayoutEffect(() => {
    const saved = scrollAnchor.current
    const view = scrollRef.current
    if (!view || !saved || scrollMode.current !== 'reading') return
    const row = view.querySelector<HTMLElement>(`[data-seq="${saved.seq}"]`)
    if (!row) {
      if (chunks[0] && saved.seq < chunks[0].seq) view.scrollTop = 0
      return
    }
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT)
    let remaining = saved.offset
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const length = node.textContent?.length ?? 0
      if (remaining <= length) {
        const range = document.createRange()
        range.setStart(node, remaining)
        range.collapse(true)
        view.scrollTop += range.getBoundingClientRect().top - view.getBoundingClientRect().top - saved.top
        break
      }
      remaining -= length
    }
  }, [firstKey])

  const openFind = useCallback((): void => {
    clearJournal()
    if (!findOpen) {
      const active = document.activeElement
      previousFocusRef.current = active instanceof HTMLElement ? active : null
      setTool('find')
    }
    if (terminalDocument.activeId) inspect()
    requestAnimationFrame(() => {
      findInputRef.current?.focus()
      findInputRef.current?.select()
    })
  }, [findOpen, terminalDocument, inspect, clearJournal])

  const closeFind = useCallback((): void => {
    setTool(undefined)
    if (scrollMode.current === 'inspecting' && !selectedCommand) scrollMode.current = 'reading'
    const previous = previousFocusRef.current
    requestAnimationFrame(() => {
      if (previous?.isConnected && !('disabled' in previous && Boolean(previous.disabled))) previous.focus()
      else scrollRef.current?.focus()
    })
  }, [selectedCommand])

  const navigate = useCallback((direction: 1 | -1): void => {
    if (!terminalDocument.move(direction)) return
    inspect()
    setNavigationRevision((value) => value + 1)
  }, [terminalDocument, inspect])

  const updateSearch = (value: string): void => {
    terminalDocument.search(value)
    setSearch(value)
    if (terminalDocument.activeId) inspect()
    setNavigationRevision((revision) => revision + 1)
  }

  const commandAnchor = selectedCommand ? `${selectedCommand.daemonEpoch}:${selectedCommand.firstSeq}:${match?.fromSeq}:${match?.hasVisibleOutput}:${events[0]?.daemon_epoch}:${events[0]?.seq}` : ''
  useLayoutEffect(() => {
    if (!selectedCommand) {
      if (scrollMode.current === 'inspecting' && !findOpen) scrollMode.current = 'reading'
      return
    }
    clearJournal()
    inspect()
    if (match?.hasVisibleOutput) {
      scrollRef.current?.querySelector(`[data-event-key="${match.daemonEpoch}:${match.fromSeq}"]`)?.scrollIntoView({ block: 'center' })
    } else {
      scrollRef.current?.querySelector(`[data-event-key="${selectedCommand.daemonEpoch}:${selectedCommand.firstSeq}"]`)?.scrollIntoView({ block: 'center' })
    }
  }, [commandAnchor, inspect, clearJournal, !!journal])

  useLayoutEffect(() => {
    if (follow) pinTail()
  }, [follow, target, pinTail])

  const hasOutput = chunks.length > 0
  useLayoutEffect(() => {
    const view = scrollRef.current
    const output = view?.querySelector('pre')
    if (!view || !output) return
    // Both arriving lines and the history drawer change the visible tail.
    // Same-line progress updates do not need to read the layout.
    let previousViewport: DOMRectReadOnly | undefined
    let readingBottom: number | undefined
    let restoredTop: number | undefined
    const observer = new ResizeObserver(entries => {
      const size = entries.find(entry => entry.target === view)?.contentRect
      if (scrollMode.current === 'live') {
        readingBottom = undefined
        pinTail()
      } else if (size && previousViewport && size.width === previousViewport.width && size.height !== previousViewport.height) {
        // Keep one absolute bottom edge through the animation. Adding each
        // fractional height delta to a rounded scrollTop accumulates drift.
        if (readingBottom === undefined || view.scrollTop !== restoredTop) readingBottom = view.scrollTop + previousViewport.height
        view.scrollTop = readingBottom - size.height
        restoredTop = view.scrollTop
      } else if (size && size.width !== previousViewport?.width) readingBottom = undefined
      if (size) previousViewport = size
    })
    observer.observe(view)
    observer.observe(output)
    return () => observer.disconnect()
  }, [hasOutput, pinTail, !!journal])

  function browseInspection(view: HTMLElement, towardEnd = false) {
    if (!target || scrollMode.current === 'live') return
    scrollMode.current = 'reading'
    if (towardEnd && view.scrollHeight - view.scrollTop - view.clientHeight <= 3) returnToLive()
  }

  useEffect(() => {
    if (findOpen && activeId) {
      scrollRef.current?.querySelector('.term-search-hit.is-current')?.scrollIntoView({ block: 'center' })
    }
  }, [activeId, findOpen, search])

  useEffect(() => {
    if (!active) return
    const handler = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return
      if (document.querySelector('[aria-modal="true"]')) {
        if (((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') || event.key === 'F3') {
          event.preventDefault()
        }
        return
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        openFind()
        return
      }
      if (event.key === 'F3') {
        event.preventDefault()
        openFind()
        if (search) navigate(event.shiftKey ? -1 : 1)
        return
      }
      if (event.key === 'Escape' && findOpen) {
        event.preventDefault()
        closeFind()
      } else if (event.key === 'Escape' && monitorOpen) {
        event.preventDefault()
        closeMonitor()
        monitorTrigger.current?.focus({ preventScroll: true })
      }
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [active, closeFind, closeMonitor, findOpen, monitorOpen, navigate, openFind, search])

  return (
    <section className="terminal-pane">
      <header className="channel-heading terminal-header">
        {heading ?? <strong>{configuredPort?.config.model_name || '未配置机型'}</strong>}
        <div className="channel-tools">
          <button className="terminal-find-trigger" type="button" aria-label="在串口输出中查找" aria-keyshortcuts="Control+f Meta+f" title="查找 (⌘/Ctrl+F)" onClick={openFind}><Search size={15} /></button>
          {onToggleDiagnostics && <button className="terminal-find-trigger diagnostic-trigger" type="button" aria-label="输入诊断" title="输入诊断"
            aria-expanded={!!diagnostics && !monitorOpen} onClick={() => {
              if (monitorOpen) closeMonitor()
              if (!monitorOpen || !diagnostics) onToggleDiagnostics()
            }}><Activity size={15} aria-hidden /></button>}
          {monitorPanel && <button className="terminal-find-trigger" type="button" ref={monitorTrigger} aria-label="串口监控" title="查看当前串口的监控"
            aria-expanded={monitorOpen} aria-controls={monitorOpen ? monitorId : undefined} onClick={() => {
              if (findOpen && scrollMode.current === 'inspecting' && !selectedCommand) scrollMode.current = 'reading'
              if (monitorOpen) closeMonitor()
              else setTool('monitor')
            }}><Radar size={15} aria-hidden /></button>}
          {actions}
        </div>
      </header>
      {monitorOpen ? <div className="port-monitors" id={monitorId}>{monitorPanel?.(locateHit, journal?.hit?.monitor_id)}</div> : diagnosticPanel}
      {(journalError || journalBusy) && <div className="journal-status" role="status">{journalError || '正在读取原始日志…'}
        {journalError && <button type="button" aria-label="关闭日志提示" onClick={() => setJournalError('')}><X size={13} /></button>}</div>}
      {findOpen && (
        <TerminalFindWidget
          current={current}
          inputRef={findInputRef}
          onClose={closeFind}
          onNext={() => navigate(1)}
          onPrevious={() => navigate(-1)}
          onQuery={updateSearch}
          query={search}
          total={total}
          highlighted={highlighted}
        />
      )}
      {selectedCommand && !match && (
        <div className="command-overlay">
          <span>尚未找到这条命令的完整回显</span>
          <code>{displayCommand(selectedCommand.text)}</code>
          <button type="button" aria-label="关闭命令定位" onClick={onClearCommand}><X size={14} /></button>
        </div>
      )}
      {selectedCommand && match && !match.hasVisibleOutput && (
        <div className="command-overlay">
          <span>这段记录中没有设备输出</span>
          <code>{displayCommand(selectedCommand.text)}</code>
          <button type="button" aria-label="关闭命令定位" onClick={onClearCommand}><X size={14} /></button>
        </div>
      )}
      {selectedCommand && match?.inferred && (
        <div className="command-overlay is-inferred">
          <span>旧记录的输出范围为推断值</span>
          <code>{displayCommand(selectedCommand.text)}</code>
          <button type="button" aria-label="关闭命令定位" onClick={onClearCommand}><X size={14} /></button>
        </div>
      )}
      {journal ? <JournalView selection={journal} busy={journalBusy} onLive={returnToLive} onLocate={locateHit}
        onPage={direction => void openJournal({port: journal.request.port, epoch: journal.page.epoch, direction,
          seq: direction === 'older' ? journal.page.first : journal.page.last}, journal.hit)} /> : <div
        className="terminal-scroll"
        ref={scrollRef}
        tabIndex={0}
        onPointerDown={event => { if (event.nativeEvent.offsetX >= event.currentTarget.clientWidth) browseInspection(event.currentTarget) }}
        onTouchMove={event => browseInspection(event.currentTarget)}
        onKeyDown={event => {
          if (event.key === 'End' && !event.shiftKey) {
            returnToLive()
          } else if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', ' '].includes(event.key)) {
            browseInspection(event.currentTarget, ['PageDown', 'ArrowDown'].includes(event.key))
          }
        }}
        onWheel={event => { if (event.deltaY && !event.ctrlKey) browseInspection(event.currentTarget, event.deltaY > 0) }}
        onScroll={(event) => {
          if (scrollMode.current === 'inspecting') return
          const element = event.currentTarget
          const top = element.scrollTop
          const atEnd = element.scrollHeight - top - element.clientHeight <= 3
          if (atEnd) {
            if (scrollMode.current === 'reading' && target) returnToLive()
            scrollMode.current = 'live'
            lastLiveTop.current = top
            scrollAnchor.current = null
            if (anchor?.seq !== undefined) setAnchor(undefined)
            setFollow(true)
          } else {
            // A queued scroll event may arrive after new lines or a smaller
            // viewport. Only actual movement away from the tail pauses it.
            if (scrollMode.current === 'live' && top >= lastLiveTop.current - 1) return
            scrollMode.current = 'reading'
            setFollow(false)
            rememberViewport(element)
          }
        }}
      >
        {configuredPort && <button type="button" className="journal-older" disabled={journalBusy}
          onClick={() => void openJournal({port: configuredPort.config.port, epoch: configuredPort.daemon_epoch,
            seq: documentEvents[0]?.seq ?? 1, direction: 'older'})}><ChevronUp size={13} />查看更早的日志</button>}
        {chunks.length === 0 ? (
          <div className="empty-state terminal-empty">
            <strong>{configuredPort?.session_state === 'online' ? '等待设备输出' : configuredPort?.session_state === 'opening' ? '正在打开串口' : configuredPort?.session_state === 'waiting_for_port' ? '等待设备接入' : '串口未打开'}</strong>
          </div>
        ) : (
          <pre className="terminal-output" aria-label="串口输出" onDoubleClick={selectTerminalWord}>
            {renderText(0, start)}
            {renderText(start, end, true)}
            {renderText(end, chunks.length)}
          </pre>
        )}
      </div>}
      {!journal && (!follow || selectedCommand) && (
        <button className="return-live" type="button" onClick={returnToLive}>
          <ArrowDown size={14} /> 返回最新
        </button>
      )}
    </section>
  )
})

interface FindWidgetProps {
  query: string
  current: number
  total: number
  highlighted?: number
  inputRef?: React.RefObject<HTMLInputElement | null>
  onQuery: (value: string) => void
  onPrevious: () => void
  onNext: () => void
  onClose: () => void
}

export function TerminalFindWidget({
  query,
  current,
  total,
  highlighted = total,
  inputRef,
  onQuery,
  onPrevious,
  onNext,
  onClose
}: FindWidgetProps): React.JSX.Element {
  const boundedHighlightMessage = total > highlighted
    ? `共 ${total} 项；所有匹配均可导航，当前仅高亮附近 ${highlighted} 项以保持流畅`
    : undefined
  const navigate = (event: React.KeyboardEvent<HTMLInputElement>, direction: 1 | -1): void => {
    event.preventDefault()
    event.stopPropagation()
    if (direction > 0) onNext()
    else onPrevious()
  }
  return (
    <aside aria-label="查找串口输出" className="terminal-find-widget" role="search">
      <Search aria-hidden="true" size={14} />
      <input
        aria-label="查找"
        autoComplete="off"
        onChange={(event) => onQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === 'F3') navigate(event, event.shiftKey ? -1 : 1)
          else if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            onClose()
          }
        }}
        placeholder="查找"
        ref={inputRef}
        spellCheck={false}
        value={query}
      />
      <output
        aria-label={boundedHighlightMessage}
        aria-live="polite"
        className="terminal-find-count"
        title={boundedHighlightMessage}
      >{current}/{total}</output>
      <button aria-label="上一个匹配项 (Shift+Enter)" disabled={!total} onClick={onPrevious} type="button"><ChevronUp size={14} /></button>
      <button aria-label="下一个匹配项 (Enter)" disabled={!total} onClick={onNext} type="button"><ChevronDown size={14} /></button>
      <button aria-label="关闭查找 (Escape)" onClick={onClose} type="button"><X size={14} /></button>
    </aside>
  )
}

const TerminalChunkText = memo(function TerminalChunkText({
  chunk,
  hits,
  commandMatched,
  echoLength, echoTone,
  reveal
}: {
  reveal: boolean
  echoLength: number
  echoTone?: EchoStyle['tone']
  chunk: TerminalDocumentChunk
  hits: readonly TerminalFindHit[]
  commandMatched: boolean
}): React.JSX.Element {
  const [animateArrival] = useState(reveal)
  const decorations = useMemo(() => terminalDecorations(chunk.text), [chunk])
  const boundaries = new Set([0, echoLength, chunk.text.length])
  for (const hit of hits) {
    boundaries.add(hit.start)
    boundaries.add(hit.end)
  }
  for (const decoration of decorations) {
    boundaries.add(decoration.start)
    boundaries.add(decoration.end)
  }
  const points = [...boundaries].sort((a, b) => a - b)
  const parts: React.ReactNode[] = []
  let hitIndex = 0
  let decorationIndex = 0
  for (let index = 0; index < points.length - 1; index += 1) {
    const start = points[index]
    const end = points[index + 1]
    if (end <= start) continue
    const value = chunk.text.slice(start, end)
    while (hits[hitIndex] && hits[hitIndex].end <= start) hitIndex += 1
    const candidateHit = hits[hitIndex]
    const hit = candidateHit?.start <= start && candidateHit.end >= end ? candidateHit : undefined
    if (hit) {
      parts.push(
        <mark
          aria-current={hit.current ? 'true' : undefined}
          className={`term-search-hit ${hit.current ? 'is-current' : 'is-other'}`}
          data-find-id={hit.id}
          key={`${start}:${end}:find`}
        >{value}</mark>
      )
      continue
    }
    if (echoTone && end <= echoLength) {
      parts.push(<span className="command-ink echo-command" data-tone={echoTone} key={start + ':echo'}>{value}</span>)
      continue
    }
    while (decorations[decorationIndex] && decorations[decorationIndex].end <= start) decorationIndex += 1
    const candidateDecoration = decorations[decorationIndex]
    const decoration = candidateDecoration?.start <= start && candidateDecoration.end >= end
      ? candidateDecoration
      : undefined
    parts.push(decoration
      ? <mark className={decoration.className} key={`${start}:${end}:semantic`}>{value}</mark>
      : <Fragment key={`${start}:${end}:text`}>{value}</Fragment>)
  }
  const attributes = { className: commandMatched ? 'matched-output' : undefined, 'data-event-key': chunk.key, 'data-seq': chunk.seq }
  return animateArrival ? <InlineTextEffect {...attributes}>{parts}</InlineTextEffect> : <span {...attributes}>{parts}</span>
})

function commandRangeIncludes(match: MatchRange | undefined, chunk: TerminalDocumentChunk): boolean {
  if (
    !match
    || chunk.daemonEpoch !== match.daemonEpoch
    || chunk.generation !== match.generation
    || chunk.seq < match.fromSeq
    || chunk.seq > match.throughSeq
  ) return false
  if (
    match.fromStreamOffset !== undefined
    && chunk.streamOffsetEnd !== undefined
    && chunk.streamOffsetEnd <= match.fromStreamOffset
  ) return false
  if (
    match.throughStreamOffset !== undefined
    && chunk.streamOffsetStart !== undefined
    && chunk.streamOffsetStart >= match.throughStreamOffset
  ) return false
  return true
}


function selectTerminalWord(event: React.MouseEvent<HTMLElement>): void {
  const selection = window.getSelection()
  const token = (event.target as HTMLElement).closest('mark')
  if (token && selection) {
    const range = document.createRange()
    range.selectNodeContents(token)
    selection.removeAllRanges()
    selection.addRange(range)
    return
  }
  if (selection?.toString()) return
  const range = document.caretRangeFromPoint?.(event.clientX, event.clientY)
  const node = range?.startContainer
  if (!range || !node || node.nodeType !== Node.TEXT_NODE || !selection) return
  const text = node.textContent ?? ''
  const tokenCharacter = /[\p{L}\p{N}_./:@-]/u
  let start = range.startOffset
  let end = range.startOffset
  while (start > 0 && tokenCharacter.test(text[start - 1])) start -= 1
  while (end < text.length && tokenCharacter.test(text[end])) end += 1
  range.setStart(node, start)
  range.setEnd(node, end)
  selection.removeAllRanges()
  selection.addRange(range)
}
