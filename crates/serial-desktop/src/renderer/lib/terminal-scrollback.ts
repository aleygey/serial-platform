import type { JournalPage, TimelineEvent } from '../../shared/contracts'
import { indexAtOrAfterSeq } from './terminal-find'

export interface JournalPosition { epoch: string; seq: number }
export interface Scrollback {
  events: TimelineEvent[]
  first: JournalPosition
  last: JournalPosition
  older: boolean
  newer: boolean
  catalogTruncated: boolean
}

// Leave room above the normal 12,000-event live buffer. At either end of a long
// reading session, discard the far end only. It remains reachable by scrolling back.
const MAX_EVENTS = 16_384

export function liveWindow(events: TimelineEvent[], fallback: JournalPosition): Scrollback {
  const first = events[0], last = events.at(-1)
  return {events, first:first ? {epoch:first.daemon_epoch, seq:first.seq} : fallback,
    last:last ? {epoch:last.daemon_epoch, seq:last.seq} : fallback, older:true, newer:false, catalogTruncated:false}
}

export function pageWindow(port: string, page: JournalPage): Scrollback {
  const entries = page.events.filter(e => !page.gaps.some(g => e.seq >= g.first && e.seq <= g.last))
  for (const gap of page.gaps) entries.push(gapEvent(port, page.epoch, gap.first, gap.last))
  if (page.gaps.length) entries.sort((a,b) => a.seq - b.seq)
  return {events:entries, first:{epoch:page.epoch, seq:page.first}, last:{epoch:page.epoch, seq:page.last},
    older:page.older, newer:page.newer, catalogTruncated:page.catalogTruncated}
}

function gapEvent(port: string, epoch: string, first: number, last: number): TimelineEvent {
  return {port, daemon_epoch:epoch, seq:first, generation:0, wall_time_ns:0,
    kind:'gap', direction:'none', text:'\n[原始日志缺失 #' + first + '–' + last + ']\n',
    metadata:{journal_gap_end:last}, durable:false}
}

export function appendLiveTail(base: Scrollback, live: TimelineEvent[], following = false): Scrollback {
  const first = live[0], last = live.at(-1), room = following ? MAX_EVENTS : MAX_EVENTS - base.events.length
  if (!room || !first || !last || base.last.epoch !== first.daemon_epoch || base.last.epoch !== last.daemon_epoch ||
      first.seq > base.last.seq + 1 || last.seq <= base.last.seq) return base
  const offset = indexAtOrAfterSeq(live, base.last.seq + 1)
  // A missing interval belongs to the journal reader, which can recover it from disk.
  if (live[offset]?.seq !== base.last.seq + 1) return base
  const extra = live.slice(offset, offset + room)
  for (let i = 1; i < extra.length; i++) if (extra[i].seq !== extra[i-1].seq + 1) { extra.length = i; break }
  const seq = extra.at(-1)!.seq
  const appended = base.events.concat(extra)
  const trimmed = appended.length > MAX_EVENTS
  const events = trimmed ? appended.slice(-MAX_EVENTS) : appended
  return {...base, events, first:trimmed ? {epoch:events[0].daemon_epoch, seq:events[0].seq} : base.first,
    last:{epoch:base.last.epoch, seq}, older:trimmed || base.older, newer:seq < last.seq}
}

export function extendScrollback(base: Scrollback, page: Scrollback, direction: 'older' | 'newer'): Scrollback {
  const older = direction === 'older'
  const before = older ? page : base, after = older ? base : page
  const overlap = before.last.epoch === after.first.epoch && before.last.seq >= after.first.seq
  const afterEvents = overlap ? after.events.filter(e => e.daemon_epoch !== before.last.epoch || e.seq > before.last.seq) : after.events
  const port = before.events[0]?.port ?? afterEvents[0]?.port
  const gap = port && before.last.epoch === after.first.epoch && before.last.seq + 1 < after.first.seq
    ? [gapEvent(port, before.last.epoch, before.last.seq + 1, after.first.seq - 1)] : []
  let events = before.events.concat(gap, afterEvents)
  let first = before.first, last = after.last
  let hasOlder = before.older, hasNewer = after.newer
  if (events.length > MAX_EVENTS) {
    events = older ? events.slice(0, MAX_EVENTS) : events.slice(-MAX_EVENTS)
    if (older) {
      const end = events.at(-1)!
      last = {epoch:end.daemon_epoch, seq:Number(end.metadata.journal_gap_end ?? end.seq)}
      hasNewer = true
    } else {
      first = {epoch:events[0].daemon_epoch, seq:events[0].seq}
      hasOlder = true
    }
  }
  return {events, first, last, older:hasOlder, newer:hasNewer, catalogTruncated:before.catalogTruncated}
}
