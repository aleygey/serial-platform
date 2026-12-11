import { describe, expect, it, vi } from 'vitest'
import { readJournalPage } from './journal-page'
import { normalizeTimelineEvent } from './protocol'

const reader = (get: (path: string) => Promise<unknown>) => <T>(path: string) => get(path) as Promise<T>

const port = 'tcp:host:10001'
const catalog = { archives: [
  {port, epoch: 'live', first_seq: 1, last_seq: 18_000},
  {port, epoch: 'past', first_seq: 43, last_seq: 150}
], truncated: false }
const raw = (epoch: string, seq: number) => ({port, daemon_epoch: epoch, seq, direction:'rx', kind:'rx', data:'YQ=='})
const rows = (epoch: string, from: number, to: number) => Array.from({length: to - from + 1}, (_, index) => raw(epoch, from + index))
const request = {port, epoch:'live', seq:6001, direction:'older' as const}

describe('retained terminal pages', () => {
  it('continues before the live buffer, including across server pages capped by bytes', async () => {
    const get = vi.fn(async (path: string) => {
      const url = new URL(path, 'http://localhost')
      if (url.pathname.endsWith('/archives')) {
        expect(url.searchParams.get('port')).toBe(port)
        return catalog
      }
      expect(url.pathname).toContain(encodeURIComponent(port))
      const after = Number(url.searchParams.get('after_seq')), last = Number(url.searchParams.get('through_seq'))
      expect(last).toBe(6000)
      const end = Math.min(after + 70, last)
      return {events: rows('live', after + 1, end), gaps: [], truncated: end < last, next_cursor:{epoch:'live', after_seq:end}}
    })
    const result = await readJournalPage(request, [], 'live', reader(get))
    expect([result.first, result.last, result.events.length, result.older, result.newer]).toEqual([5873,6000,128,true,true])
    expect(get).toHaveBeenCalledTimes(3)
  })
  it('crosses to the previous epoch even when the sequence number also exists in live memory', async () => {
    const get = vi.fn(async (path: string) => path.startsWith('/api/v1/archives') ? catalog
      : {events: rows('past',43,150), gaps:[], truncated:false})
    const live = rows('live',43,150).map(e => normalizeTimelineEvent(e))
    const result = await readJournalPage({...request, seq:1}, live, 'live', reader(get))
    expect([result.epoch,result.older,result.newer,result.events[0].daemon_epoch]).toEqual(['past',false,true,'past'])
  })
  it('uses complete cached raw events before the journal writer has flushed them', async () => {
    const live = rows('live',1,128).map(e => normalizeTimelineEvent(e))
    const get = vi.fn(async () => ({archives:[], truncated:false}))
    const page = await readJournalPage({...request,seq:5,direction:'around'},live,'live',reader(get))
    expect(page.events[4]).toBe(live[4])
    expect(get).toHaveBeenCalledTimes(1)
  })
  it('identifies the retained limits without treating a normal scroll to an edge as an error', async () => {
    const get = vi.fn(async () => catalog)
    const oldest = await readJournalPage({...request,epoch:'past',seq:43}, [], 'live', reader(get))
    const latest = await readJournalPage({...request,seq:18_000,direction:'newer'}, [], 'live', reader(get))
    expect([oldest.boundary, latest.boundary]).toEqual(['oldest','latest'])
    expect(get).toHaveBeenCalledTimes(2)
  })
  it('reports retention gaps and refuses an incident anchor missing from the original epoch', async () => {
    const get = vi.fn(async (path: string) => path.includes('/archives') ? catalog
      : {events:rows('past',43,150).filter(e => e.seq !== 67), gaps:[{epoch:'past',first_seq:67,last_seq:67}], truncated:false})
    const page = await readJournalPage({...request,epoch:'past',seq:150+1},[], 'live',reader(get))
    expect(page.gaps).toEqual([{first:67,last:67}])
    await expect(readJournalPage({...request,epoch:'past',seq:67,direction:'around'},[], 'live',reader(get))).rejects.toThrow('缺口')
  })
  it('rejects a different port or epoch even when it contains matching text', async () => {
    for (const event of [{...raw('past',43),port:'COM9'},raw('live',43)]) {
      const get = vi.fn(async (path: string) => path.includes('/archives') ? catalog : {events:[event],gaps:[],truncated:false})
      await expect(readJournalPage({...request,epoch:'past',seq:43,direction:'around'},[], 'live',reader(get))).rejects.toThrow('位置')
    }
  })
})
