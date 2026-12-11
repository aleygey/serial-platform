import type { JournalPage, JournalRequest, TimelineEvent } from '../shared/contracts'
import { normalizeTimelineEvent } from './protocol'

type Archive = { port: string; epoch: string; first_seq: number; last_seq: number }
type EventPage = {
  events: Record<string, unknown>[]
  gaps: { epoch: string; first_seq: number; last_seq: number }[]
  truncated: boolean
  next_cursor?: { epoch: string; after_seq: number }
}
const PAGE_SIZE = 128

/** Keep the original epoch and sequence even when seriald has restarted and reused sequence numbers. */
export async function readJournalPage(request: JournalRequest, live: TimelineEvent[], liveEpoch: string | undefined,
  get: <T>(path: string) => Promise<T>): Promise<JournalPage> {
  const { port, epoch, seq, direction } = request
  if (!port || !epoch || !Number.isSafeInteger(seq) || seq < 1 || !['older', 'newer', 'around'].includes(direction)) {
    throw Error('日志位置无效')
  }
  const catalog = await get<{ archives: Archive[]; truncated: boolean }>('/api/v1/archives?' + new URLSearchParams({ port }))
  const ranges = catalog.archives.filter(range => range.port === port)
  const head = live[0], tail = live.at(-1)
  if (head && tail && head.port === port && tail.port === port && head.daemon_epoch === liveEpoch && tail.daemon_epoch === liveEpoch) {
    const range = ranges.find(item => item.epoch === liveEpoch)
    if (range) {
      range.first_seq = Math.min(range.first_seq, head.seq)
      range.last_seq = Math.max(range.last_seq, tail.seq)
    } else ranges.unshift({ port, epoch: head.daemon_epoch, first_seq: head.seq, last_seq: tail.seq })
  }
  let index = ranges.findIndex(item => item.epoch === epoch)
  let anchor = seq
  if (direction === 'around') {
    if (index < 0 || seq < ranges[index].first_seq || seq > ranges[index].last_seq) throw Error('命中位置的原始日志已不在保留范围内')
  } else if (direction === 'older') {
    if (index >= 0 && seq > ranges[index].first_seq) anchor = Math.min(seq - 1, ranges[index].last_seq)
    else {
      if (index < 0 && epoch !== liveEpoch) throw Error('该后端周期的日志已不在保留范围内')
      index++
      if (!ranges[index]) return {epoch, first:seq, last:seq, events:[], gaps:[], older:false, newer:true, catalogTruncated:catalog.truncated, boundary:'oldest'}
      anchor = ranges[index].last_seq
    }
  } else {
    if (index < 0) throw Error('该后端周期的日志已不在保留范围内')
    if (seq < ranges[index].last_seq) anchor = Math.max(seq + 1, ranges[index].first_seq)
    else {
      if (--index < 0) return {epoch, first:seq, last:seq, events:[], gaps:[], older:true, newer:false, catalogTruncated:catalog.truncated, boundary:'latest'}
      anchor = ranges[index].first_seq
    }
  }
  const range = ranges[index]
  const first = Math.max(range.first_seq, direction === 'older' ? anchor - PAGE_SIZE + 1 : direction === 'around' ? anchor - 24 : anchor)
  const last = direction === 'older' ? anchor : Math.min(range.last_seq, first + PAGE_SIZE - 1)
  const cached = live.filter(e => e.port === port && e.daemon_epoch === range.epoch && e.seq >= first && e.seq <= last)
  const entries = new Map<number, TimelineEvent>()
  const missing = new Set<number>()
  if (cached.length !== last - first + 1 || cached.some((e, i) => e.seq !== first + i || e.kind === 'gap')) {
    let after = first - 1
    for (;;) {
      const query = new URLSearchParams({epoch: range.epoch, after_seq: String(after), through_seq: String(last),
        limit_events: String(PAGE_SIZE), limit_bytes: String(1024 * 1024)})
      const page = await get<EventPage>('/api/v1/ports/' + encodeURIComponent(port) + '/events?' + query)
      let previous = after
      for (const raw of page.events) {
        const e = normalizeTimelineEvent(raw)
        if (e.port !== port || e.daemon_epoch !== range.epoch || !Number.isSafeInteger(e.seq) || e.seq <= previous || e.seq > last) throw Error('后端返回的日志位置不一致')
        previous = e.seq
        entries.set(e.seq, e)
      }
      for (const gap of page.gaps) {
        if (gap.epoch !== range.epoch) throw Error('后端返回的日志缺口属于其他周期')
        for (let n = Math.max(first, gap.first_seq); n <= Math.min(last, gap.last_seq); n++) missing.add(n)
      }
      if (!page.truncated || previous === last) break
      const cursor = page.next_cursor
      if (!cursor || cursor.epoch !== range.epoch || !Number.isSafeInteger(cursor.after_seq) || cursor.after_seq <= after || cursor.after_seq < previous || cursor.after_seq > last) throw Error('历史日志分页位置无效')
      after = cursor.after_seq
      if (after === last) break
    }
  }
  for (const e of cached) {
    if (e.kind === 'gap') continue
    entries.set(e.seq, e)
    missing.delete(e.seq)
  }
  const gaps: JournalPage['gaps'] = []
  for (let n = first; n <= last; n++) {
    if (entries.has(n) && entries.get(n)!.kind !== 'gap' && !missing.has(n)) continue
    const previous = gaps.at(-1)
    if (previous?.last === n - 1) previous.last = n
    else gaps.push({first: n, last: n})
  }
  if (direction === 'around' && gaps.some(g => g.first <= seq && seq <= g.last)) throw Error('命中位置的原始日志存在缺口')
  return {epoch: range.epoch, first, last, events: [...entries.values()].sort((a, b) => a.seq - b.seq), gaps,
    older: first > range.first_seq || index < ranges.length - 1, newer: last < range.last_seq || index > 0, catalogTruncated: catalog.truncated}
}
