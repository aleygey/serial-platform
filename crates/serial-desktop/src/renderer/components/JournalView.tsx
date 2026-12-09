import { ArrowDown, ChevronLeft, ChevronRight } from 'lucide-react'
import { useLayoutEffect, useMemo, useRef } from 'react'
import type { JournalPage, JournalRequest, MonitorIncident, TimelineEvent } from '../../shared/contracts'

export interface JournalSelection {
  page: JournalPage
  request: JournalRequest
  hit?: MonitorIncident
}

const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
const date = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: '2-digit', day: '2-digit' })
const controls = (text: string) => text.replace(/\r\n/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g,
  c => c === '\x7f' ? '␡' : String.fromCharCode(0x2400 + c.charCodeAt(0)))

function journalText(event: TimelineEvent, decoder: TextDecoder, match?: [number, number]) {
  if (event.direction !== 'rx') return controls(event.text) || event.kind
  if (!match && !event.rxBytes) return controls(decoder.decode() + event.text)
  const bytes = event.rxBytes ?? new TextEncoder().encode(event.text)
  if (!match || !match.every(Number.isSafeInteger) || match[0] < 0 || match[1] <= match[0] || match[1] > bytes.length) {
    return controls(decoder.decode(bytes, {stream:true}))
  }
  const decode = (slice: Uint8Array) => controls(decoder.decode(slice, {stream:true}))
  return <>{decode(bytes.subarray(0, match[0]))}<mark className="journal-match">{decode(bytes.subarray(match[0], match[1]))}</mark>{decode(bytes.subarray(match[1]))}</>
}

export function JournalView({ selection, busy, onPage, onLive, onLocate }: {
  selection: JournalSelection; busy: boolean; onPage: (direction: 'older' | 'newer') => void; onLive: () => void; onLocate: (hit: MonitorIncident) => void
}) {
  const { page, request, hit } = selection
  const view = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = view.current
    if (!el) return
    if (request.direction === 'around') (el.querySelector('.journal-match') ?? el.querySelector('[data-hit]'))?.scrollIntoView({block: 'center'})
    else el.scrollTop = request.direction === 'older' ? el.scrollHeight : 0
    el.focus({preventScroll: true})
  }, [selection, request.direction])
  const overlaps = hit?.daemon_epoch === page.epoch && hit.seq_start <= page.last && hit.seq_end >= page.first
  const stamp = page.events[0]?.wall_time_ns
  const rows = useMemo(() => {
    const result: {seq: number; element: React.JSX.Element}[] = []
    let decoder = new TextDecoder('utf-8', {ignoreBOM:true})
    let previous: TimelineEvent | undefined
    for (const event of page.events) {
      if (page.gaps.some(g => g.first <= event.seq && event.seq <= g.last)) continue
      if (previous && (event.seq !== previous.seq + 1 || event.generation !== previous.generation)) decoder = new TextDecoder('utf-8', {ignoreBOM:true})
      previous = event
      const marked = overlaps && event.seq >= hit.seq_start && event.seq <= hit.seq_end
      result.push({seq: event.seq, element: <div key={event.seq} className="journal-row" data-event-key={page.epoch + ':' + event.seq} data-hit={marked || undefined}>
        <span className="journal-stamp"><time>{clock.format(event.wall_time_ns / 1e6)}</time><small>#{event.seq} · {event.direction === 'none' ? event.kind : event.direction.toUpperCase()}</small></span>
        <pre>{journalText(event, decoder, marked && event.seq === hit.seq_start ? hit.first_match_bytes : undefined)}</pre>
      </div>})
    }
    for (const g of page.gaps) result.push({seq: g.first, element: <p className="journal-gap" key={'gap:' + g.first}>#{g.first}–{g.last} 原始日志缺失</p>})
    return result.sort((a, b) => a.seq - b.seq).map(row => row.element)
  }, [page, hit, overlaps])
  return <section className="journal-view" aria-label="历史串口原文">
    <header className="journal-toolbar"><div><strong>{overlaps ? '监控命中原文' : '历史日志'}</strong>
      <small>{stamp ? date.format(stamp / 1e6) + ' · ' : ''}#{page.first}–{page.last}</small></div>
      <nav aria-label="历史日志翻页">
        <button type="button" disabled={busy || !page.older} onClick={() => onPage('older')} aria-label="上一页日志"><ChevronLeft size={14}/>较早</button>
        <button type="button" disabled={busy || !page.newer} onClick={() => onPage('newer')} aria-label="下一页日志">较新<ChevronRight size={14}/></button>
        <button type="button" onClick={onLive}><ArrowDown size={13}/>返回最新</button>
      </nav>
    </header>
    {hit && <div className="journal-range">{overlaps ? '命中范围 ' : <button type="button" onClick={() => onLocate(hit)}>回到命中</button>} #{hit.seq_start}{hit.seq_end !== hit.seq_start && '–' + hit.seq_end}</div>}
    <div className="journal-scroll" ref={view} tabIndex={0} onKeyDown={e => { if (e.key === 'Escape' || e.key === 'End' && e.ctrlKey) { e.preventDefault(); onLive() } }}>
      {!page.older && <p className="journal-boundary">{page.catalogTruncated ? '已到后端目录的返回上限' : '已到最早保留的日志'}</p>}
      {rows}
    </div>
  </section>
}
