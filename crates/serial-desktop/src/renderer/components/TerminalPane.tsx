import { Activity, ArrowDown, ChevronDown, ChevronUp, Radar, Search, X } from 'lucide-react'
import { Fragment, memo, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { MonitorIncident, PortSnapshot, TimelineEvent } from '../../shared/contracts'
import { appendLiveTail, extendScrollback, liveWindow, pageWindow, type Scrollback } from '../lib/terminal-scrollback'
import { monitorEvidence } from '../lib/monitor-evidence'
import { message } from '../lib/feedback'
import type { InputDiagnostics } from '../lib/input-diagnostics'
import type { AgentCommand, MatchRange } from '../lib/history'
import { commandEchoStyles, type EchoStyle } from '../lib/command-echo'
import { InlineTextEffect } from './ui/text-effect'
import { useReducedMotion } from '../lib/use-reduced-motion'
import { displayCommand } from '../lib/history'
import {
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

const NO_COMMANDS: AgentCommand[] = []
const NO_FIND_HITS: readonly TerminalFindHit[] = Object.freeze([])

// The first and last fragments can share a wrapped line with adjacent packets.
// Everything between two line breaks can be laid out independently.
function interiorLines(text: string): { start: number; end: number } | undefined {
  const start = text.indexOf('\n') + 1
  if (!start || start === text.length) return
  const end = text.lastIndexOf('\n') + 1
  if (end > start) return { start, end }
}

function containLines(content: string | React.ReactNode[], start: number, end: number) {
  return <>{content.slice(0, start)}<span className="terminal-lines">{content.slice(start, end)}</span>{content.slice(end)}</>
}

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
  const touchY = useRef(0)
  const [tool, setTool] = useState<'find' | 'monitor'>()
  const findOpen = tool === 'find'
  const monitorOpen = tool === 'monitor'
  const monitorId = useId()
  const monitorTrigger = useRef<HTMLButtonElement>(null)
  const [history, setHistory] = useState<Scrollback>()
  const [hit, setHit] = useState<MonitorIncident>()
  const [oldest, setOldest] = useState('')
  const [journalBusy, setJournalBusy] = useState(false)
  const [journalError, setJournalError] = useState('')
  const journalLoad = useRef(0)
  const pending = useRef<'older' | 'newer' | 'around'>(undefined)
  const clearJournal = useCallback(() => {
    journalLoad.current++
    pending.current = undefined
    setHistory(undefined)
    setHit(undefined)
    setJournalBusy(false)
    setJournalError('')
  }, [])
  const closeMonitor = useCallback(() => {
    if (pending.current === 'around') {
      journalLoad.current++
      pending.current = undefined
      setJournalBusy(false)
    }
    setJournalError('')
    setTool(undefined)
  }, [])
  useLayoutEffect(() => {
    clearJournal()
    setOldest('')
    setAnchor(undefined)
    setFollow(true)
    scrollMode.current = 'live'
    scrollAnchor.current = null
    prependPosition.current = undefined
    return () => { journalLoad.current++ }
  }, [configuredPort?.config.port, configuredPort?.daemon_epoch, clearJournal])
  const [search, setSearch] = useState('')
  const [anchor, setAnchor] = useState<{ key: string; target: string }>()
  const documentEvents = history?.events ?? events
  useEffect(() => {
    if (!history || pending.current) return
    if (follow && events[0]?.daemon_epoch === history.last.epoch && events[0].seq > history.last.seq + 1) {
      clearJournal()
      return
    }
    const next = appendLiveTail(history, events, follow)
    if (next !== history) setHistory(current => current === history ? next : current)
  }, [history, events, follow, clearJournal])
  terminalDocument.search(findOpen ? search : '')
  terminalDocument.sync(documentEvents)
  const [, setNavigationRevision] = useState(0)
  const initialStream = useRef({ epoch: configuredPort?.daemon_epoch, seq: events.at(-1)?.seq ?? 0 })
  if (initialStream.current.epoch !== configuredPort?.daemon_epoch) initialStream.current = { epoch: configuredPort?.daemon_epoch, seq: events.at(-1)?.seq ?? 0 }
  const chunks = terminalDocument.chunks
  const tail = chunks.at(-1)
  const lastTail = useRef(tail)
  const [revealed, setRevealed] = useState<{ key:string; end:number }>()
  const paceTail = follow && !paused && !reduced && !selectedCommand && !findOpen
  useLayoutEffect(() => {
    const previous = lastTail.current
    lastTail.current = tail
    if (!paceTail || !tail || !previous || tail === previous || previous.daemonEpoch !== tail.daemonEpoch ||
        tail.seq <= previous.seq || tail.seq - previous.seq > 16 || tail.text.length > 65_536 ||
        events.at(-1)?.replay || events.at(-1)?.inputObservation) return
    const firstBreak = tail.text.indexOf('\n')
    if (firstBreak < 0 || firstBreak === tail.text.length - 1) return
    // Some TCP servers deliver several complete lines in one RX packet. Paint
    // them in order over at most four frames without splitting its journal ID.
    const ends: number[] = [firstBreak + 1]
    for (let i = tail.text.indexOf('\n', firstBreak + 1); i >= 0; i = tail.text.indexOf('\n', i + 1)) ends.push(i + 1)
    if (ends.at(-1) !== tail.text.length) ends.push(tail.text.length)
    const group = Math.ceil(ends.length / 4)
    const key = tail.key
    let shown = 0, frame = 0
    function reveal() {
      shown = Math.min(shown + group, ends.length)
      setRevealed(shown < ends.length ? {key, end:ends[shown - 1]} : undefined)
      if (shown < ends.length) frame = requestAnimationFrame(reveal)
    }
    reveal()
    return () => { cancelAnimationFrame(frame); setRevealed(undefined) }
  }, [tail, paceTail])
  const partialTail = paceTail && tail && revealed?.key === tail.key && revealed.end < tail.text.length
    ? {...tail, text:tail.text.slice(0, revealed.end)} : undefined
  const echoes = useMemo(() => commandEchoStyles(documentEvents, key => terminalDocument.textFor(key), commands, currentCommand), [documentEvents, terminalDocument, commands, currentCommand])
  const echoBlocks = useMemo(() => new Set([...echoes.keys()].map(key => Math.floor(Number(key.slice(key.lastIndexOf(':') + 1)) / DETAIL_BLOCK))), [echoes])
  const renderedBlocks = useRef(new WeakMap<TerminalDocumentChunk, { last: TerminalDocumentChunk; className?: string; element: React.ReactElement }>())
  const total = terminalDocument.matchCount
  const highlighted = terminalDocument.highlightedMatchCount
  const current = terminalDocument.activeIndex < 0 ? 0 : terminalDocument.activeIndex + 1
  const activeId = terminalDocument.activeId

  const hitKey = hit ? hit.daemon_epoch + ':' + hit.seq_start : ''
  const hitEvent = useMemo(() => hit && documentEvents.find(e => e.daemon_epoch === hit.daemon_epoch && e.seq === hit.seq_start), [hit, documentEvents])
  const evidence = hit && hitEvent ? monitorEvidence(hitEvent, hit, terminalDocument.textFor(hitKey)) : undefined
  const target = findOpen && activeId ? activeId : selectedCommand ? selectedCommand.daemonEpoch + ':' + selectedCommand.firstSeq : hitKey
  const scrollAnchor = useRef<{ key: string; offset: number; top: number } | null>(null)
  const prependPosition = useRef<{top:number; height:number}>(undefined)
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
    if (scrollMode.current === 'live' && !selectedCommand && !findOpen && !history) return
    scrollMode.current = 'live'
    scrollAnchor.current = null
    prependPosition.current = undefined
    setAnchor(undefined)
    if (findOpen) setTool(undefined)
    if (selectedCommand) onClearCommand()
    setFollow(true)
    // The pending manual scroll and this return can share a React commit.
    requestAnimationFrame(pinTail)
  }, [selectedCommand, findOpen, onClearCommand, pinTail, history, clearJournal])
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
  const selectedIndex = pinned || !target ? -1 : terminalDocument.indexForKey(selectedCommand && match?.fromSeq
    ? selectedCommand.daemonEpoch + ':' + match.fromSeq : target)
  const range = pinned ? undefined : findOpen && activeId ? terminalDocument.activeChunkIndices : selectedIndex >= 0
    ? {first:selectedIndex, last:selectedIndex} : undefined
  const tailStart = Math.max(0, chunks.length - WINDOW_CHUNKS)
  const center = pinned ? terminalDocument.indexForKey(anchor.key) : range?.first
  const start = center === undefined ? tailStart : Math.max(0, Math.min(tailStart, center - Math.floor(WINDOW_CHUNKS / 2)))
  const end = Math.min(chunks.length, Math.max(start + WINDOW_CHUNKS, (range?.last ?? -1) + 1))
  // Preserve the browser's exact wrapping, selection and native scrollbar over
  // the whole retained document. Only the viewport needs per-event markup.
  function renderText(from: number, until: number, detailed = false) {
    const blocks: React.ReactNode[] = []
    const width = detailed ? DETAIL_BLOCK : TEXT_BLOCK
    for (let i = from; i < until;) {
      const first = chunks[i]
      const nextBucket = (Math.floor(first.seq / width) + 1) * width
      let stop = Math.min(until, i + nextBucket - first.seq)
      if (chunks[stop - 1].daemonEpoch !== first.daemonEpoch || chunks[stop - 1].seq >= nextBucket) {
        stop = i + 1
        while (stop < until && chunks[stop].daemonEpoch === first.daemonEpoch && chunks[stop].seq < nextBucket) stop++
      }
      const last = chunks[stop - 1]
      // Isolate complete lines so updating one percentage does not lay out the
      // entire scrollback. Partial lines must keep wrapping into their neighbor.
      const completeLines = (i === 0 || chunks[i - 1].text.endsWith('\n')) && last.text.endsWith('\n')
      const className = completeLines ? 'terminal-lines' : undefined
      if (detailed) {
        const reusable = !(partialTail && last === tail) && !hit && !findOpen && !selectedCommand && !echoBlocks.has(Math.floor(first.seq / width))
        const cached = reusable ? renderedBlocks.current.get(first) : undefined
        if (cached && cached.last === last && cached.className === className) {
          blocks.push(cached.element)
          i = stop
          continue
        }
        const element = <span key={'detail:' + first.key} className={className}>{chunks.slice(i, stop).map(chunk => (
          <TerminalChunkText
            isolateInterior={!completeLines}
            reveal={echoes.has(chunk.key) && !paused && !reduced && follow && !selectedCommand && !findOpen && chunk.daemonEpoch === initialStream.current.epoch && chunk.seq > initialStream.current.seq}
            commandMatched={commandRangeIncludes(match, chunk)}
            monitorHit={!!hit && chunk.daemonEpoch === hit.daemon_epoch && chunk.seq >= hit.seq_start && chunk.seq <= hit.seq_end}
            monitorRange={chunk.key === hitKey ? evidence?.range : undefined}
            echoLength={echoes.get(chunk.key)?.length ?? 0} echoTone={echoes.get(chunk.key)?.tone}
            chunk={partialTail && chunk === tail ? partialTail : chunk}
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
          const lines = completeLines ? undefined : interiorLines(text)
          const element = <span key={'text:' + first.key} data-first-key={first.key} data-first-seq={first.seq} className={className}>
            {lines ? containLines(text, lines.start, lines.end) : text}
          </span>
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
    let range = document.caretRangeFromPoint(box.left + view.clientWidth / 2, box.top + 4)
    let span = range?.startContainer.parentElement?.closest<HTMLElement>('[data-event-key], [data-first-key]')
    if ((!span || !view.contains(span)) && view.scrollTop <= 2) {
      span = view.querySelector<HTMLElement>('[data-event-key], [data-first-key]')
      const text = span && document.createTreeWalker(span, NodeFilter.SHOW_TEXT).nextNode()
      if (text) { range = document.createRange(); range.setStart(text, 0); range.collapse(true) }
    }
    if (!range || !span || !view.contains(span)) return
    let index = terminalDocument.indexForKey(span.dataset.eventKey ?? span.dataset.firstKey ?? '')
    if (index < 0) return
    const prefix = range.cloneRange()
    prefix.selectNodeContents(span)
    prefix.setEnd(range.startContainer, range.startOffset)
    let offset = prefix.toString().length
    while (index + 1 < chunks.length && offset >= chunks[index].text.length) offset -= chunks[index++].text.length
    const key = chunks[index].key
    // The detailed window is grown around the new position after a thumb drag.
    if (!pinned || index < start + TEXT_BLOCK / 2 || index >= end - TEXT_BLOCK / 2) setAnchor({ key, target })
    scrollAnchor.current = { key, offset, top: range.getBoundingClientRect().top - box.top }
  }
  const firstKey = chunks[0]?.key
  useLayoutEffect(() => {
    const saved = scrollAnchor.current
    const view = scrollRef.current
    const prepend = prependPosition.current
    prependPosition.current = undefined
    if (!view || scrollMode.current !== 'reading') return
    const row = saved && view.querySelector<HTMLElement>(`[data-event-key="${CSS.escape(saved.key)}"]`)
    if (!saved || !row) {
      if (prepend) view.scrollTop = prepend.top + view.scrollHeight - prepend.height
      else if (saved && terminalDocument.indexForKey(saved.key) < 0) view.scrollTop = 0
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
  }, [firstKey, history?.first.epoch, history?.first.seq])

  const openFind = useCallback((): void => {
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
  }, [findOpen, terminalDocument, inspect])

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
  }, [commandAnchor, inspect, clearJournal])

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
  }, [hasOutput, pinTail])

  async function loadEdge(direction: 'older' | 'newer', view: HTMLElement) {
    if (!configuredPort || pending.current || selectedCommand || (direction === 'newer' && !history)) return
    const base = history ?? liveWindow(events, {epoch:configuredPort.daemon_epoch, seq:1})
    const cursor = direction === 'older' ? base.first : base.last
    const cursorKey = cursor.epoch + ':' + cursor.seq
    if (direction === 'older' && (!base.older || oldest === cursorKey)) return
    const latest = events.at(-1)
    if (direction === 'newer' && !base.newer && (!latest || latest.daemon_epoch === cursor.epoch && latest.seq <= cursor.seq)) {
      scrollMode.current = 'live'
      scrollAnchor.current = null
      setAnchor(undefined)
      setHit(undefined)
      setFollow(true)
      pinTail()
      return
    }
    scrollMode.current = 'reading'
    setFollow(false)
    const ticket = ++journalLoad.current
    pending.current = direction
    setJournalBusy(true)
    setJournalError('')
    try {
      const port = configuredPort.config.port
      const page = await window.serial.readJournal({port, ...cursor, direction})
      if (ticket !== journalLoad.current) return
      if (page.boundary) {
        if (direction === 'older') {
          setOldest(cursorKey)
          if (page.catalogTruncated) setJournalError('已到后端历史目录的返回上限')
        } else returnToLive()
        return
      }
      rememberViewport(view)
      if (direction === 'older') prependPosition.current = {top:view.scrollTop, height:view.scrollHeight}
      const added = pageWindow(port, page)
      setHistory(base.events.length ? extendScrollback(base, added, direction) : added)
    } catch (error) {
      if (ticket === journalLoad.current) setJournalError(message(error))
    } finally {
      if (ticket === journalLoad.current) { pending.current = undefined; setJournalBusy(false) }
    }
  }

  async function locateHit(incident: MonitorIncident) {
    if (!configuredPort || incident.port !== configuredPort.config.port || !incident.daemon_epoch || !Number.isSafeInteger(incident.seq_start)
        || !Number.isSafeInteger(incident.seq_end) || incident.seq_start < 1 || incident.seq_start > incident.seq_end) {
      setJournalError('这条命中缺少有效的原文位置')
      return
    }
    const ticket = ++journalLoad.current
    pending.current = 'around'
    setJournalBusy(true)
    setJournalError('')
    try {
      const page = await window.serial.readJournal({port:incident.port, epoch:incident.daemon_epoch, seq:incident.seq_start, direction:'around'})
      if (ticket !== journalLoad.current) return
      const inView = documentEvents.some(e => e.daemon_epoch === incident.daemon_epoch && e.seq === incident.seq_start && e.kind !== 'gap')
      const current = history ?? liveWindow(events, {epoch:page.epoch, seq:page.first})
      setHistory(inView ? current : pageWindow(incident.port, page))
      onClearCommand()
      setAnchor(undefined)
      inspect()
      setHit({...incident})
      setTool(undefined)
    } catch (error) {
      if (ticket === journalLoad.current) { returnToLive(); setJournalError(message(error)) }
    } finally {
      if (ticket === journalLoad.current) { pending.current = undefined; setJournalBusy(false) }
    }
  }

  useLayoutEffect(() => {
    if (!hit) return
    const view = scrollRef.current
    const row = view?.querySelector('.journal-match') ?? view?.querySelector('[data-hit]')
    row?.scrollIntoView({block:'center'})
    view?.focus({preventScroll:true})
  }, [hit])

  function browseInspection(view: HTMLElement, direction?: 'older' | 'newer') {
    if (scrollMode.current === 'inspecting') scrollMode.current = 'reading'
    if (direction === 'older' && view.scrollTop <= 12) void loadEdge('older', view)
    else if (direction === 'newer' && view.scrollHeight - view.scrollTop - view.clientHeight <= 3) {
      if (history) void loadEdge('newer', view)
      else if (target && scrollMode.current !== 'live') returnToLive()
    }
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
      {monitorOpen ? <div className="port-monitors" id={monitorId}>{monitorPanel?.(locateHit, hit?.monitor_id)}</div> : diagnosticPanel}
      {(journalError || journalBusy) && <div className="journal-status" role="status">{journalError || '正在读取日志…'}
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
      {hit && evidence && !evidence.range && (hit.first_match_bytes || !terminalDocument.textFor(hitKey)) && (
        <div className="monitor-raw"><small>命中原始数据 #{hit.seq_start}</small>
          <pre>{evidence.match ? <>{evidence.before}<mark className="journal-match">{evidence.match}</mark>{evidence.after}</> : evidence.raw}</pre>
        </div>
      )}
      <div
        className="terminal-scroll"
        ref={scrollRef}
        tabIndex={0}
        onPointerDown={event => { if (event.nativeEvent.offsetX >= event.currentTarget.clientWidth) browseInspection(event.currentTarget) }}
        onTouchStart={event => { touchY.current = event.touches[0].clientY }}
        onTouchMove={event => {
          const y = event.touches[0].clientY
          if (y !== touchY.current) browseInspection(event.currentTarget, y > touchY.current ? 'older' : 'newer')
          touchY.current = y
        }}
        onKeyDown={event => {
          if (event.key === 'End' && !event.shiftKey) {
            returnToLive()
          } else if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', ' '].includes(event.key)) {
            browseInspection(event.currentTarget, ['PageDown', 'ArrowDown', ' '].includes(event.key) && !event.shiftKey ? 'newer' : 'older')
          }
        }}
        onWheel={event => { if (event.deltaY && !event.ctrlKey) browseInspection(event.currentTarget, event.deltaY > 0 ? 'newer' : 'older') }}
        onScroll={(event) => {
          if (scrollMode.current === 'inspecting') return
          const element = event.currentTarget
          const top = element.scrollTop
          const atEnd = element.scrollHeight - top - element.clientHeight <= 3
          if (atEnd) {
            if (history) {
              if (scrollMode.current !== 'live' && pending.current !== 'older') void loadEdge('newer', element)
              else lastLiveTop.current = top
              return
            }
            if (scrollMode.current === 'reading' && target) returnToLive()
            if (pending.current === 'older') clearJournal()
            scrollMode.current = 'live'
            lastLiveTop.current = top
            scrollAnchor.current = null
            if (anchor) setAnchor(undefined)
            setFollow(true)
          } else {
            // A queued scroll event may arrive after new lines or a smaller
            // viewport. Only actual movement away from the tail pauses it.
            if (scrollMode.current === 'live' && top >= lastLiveTop.current - 1) return
            scrollMode.current = 'reading'
            setFollow(false)
            rememberViewport(element)
            if (top <= 12 && !journalError) void loadEdge('older', element)
          }
        }}
      >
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
      </div>
      {(!follow || selectedCommand) && (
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
  isolateInterior,
  commandMatched,
  monitorHit, monitorRange,
  echoLength, echoTone,
  reveal
}: {
  reveal: boolean
  isolateInterior: boolean
  echoLength: number
  echoTone?: EchoStyle['tone']
  chunk: TerminalDocumentChunk
  hits: readonly TerminalFindHit[]
  commandMatched: boolean
  monitorHit: boolean
  monitorRange?: {start:number; end:number}
}): React.JSX.Element {
  const [animateArrival] = useState(reveal)
  const decorations = useMemo(() => terminalDecorations(chunk.text), [chunk])
  const boundaries = new Set([0, echoLength, chunk.text.length])
  // Keep exact search, monitor and command spans intact for selection and navigation.
  const lines = isolateInterior && !hits.length && !monitorRange && !echoLength ? interiorLines(chunk.text) : undefined
  if (lines) { boundaries.add(lines.start); boundaries.add(lines.end) }
  if (monitorRange) { boundaries.add(monitorRange.start); boundaries.add(monitorRange.end) }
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
    if (monitorRange && start >= monitorRange.start && end <= monitorRange.end) {
      parts.push(<mark className="journal-match" key={start + ':monitor'}>{value}</mark>)
      continue
    }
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
  const attributes = { className: chunk.missing ? 'journal-gap' : commandMatched ? 'matched-output' : undefined,
    'data-hit':monitorHit || undefined, 'data-event-key': chunk.key, 'data-seq': chunk.seq }
  const content = lines ? containLines(parts, points.indexOf(lines.start), points.indexOf(lines.end)) : parts
  return animateArrival ? <InlineTextEffect {...attributes}>{content}</InlineTextEffect> : <span {...attributes}>{content}</span>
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
