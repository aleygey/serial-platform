import { describe, expect, it } from 'vitest'
import type { JournalPage, TimelineEvent } from '../../shared/contracts'
import { appendLiveTail, extendScrollback, liveWindow, pageWindow } from './terminal-scrollback'
import { TerminalDocumentIndex } from './terminal-find'

function rows(epoch: string, first: number, count: number): TimelineEvent[] {
  return Array.from({length:count}, (_,i) => ({port:'P', daemon_epoch:epoch, seq:first+i, generation:1, wall_time_ns:0,
    kind:'rx', direction:'rx', text:epoch+' '+(first+i)+'\n', metadata:{}, durable:true}))
}
function page(epoch: string, first: number, count: number): JournalPage {
  return {epoch, first, last:first+count-1, events:rows(epoch, first, count), gaps:[], older:true, newer:true, catalogTruncated:false}
}

describe('inline serial scrollback', () => {
  it('joins live and disk exactly once, including a gap and a restart with reused sequence numbers', () => {
    const base = liveWindow(rows('now',4,4), {epoch:'now', seq:1})
    const earlier = page('now',1,4)
    earlier.gaps = [{first:2,last:3}]
    const joined = extendScrollback(base, pageWindow('P', earlier), 'older')
    const older = extendScrollback(joined, pageWindow('P',page('past',1,9)), 'older')
    const index = new TerminalDocumentIndex()
    index.sync(older.events)
    expect(index.chunks.map(c=>c.key)).toEqual([...rows('past',1,9).map(e=>'past:'+e.seq), 'now:1','now:2','now:4','now:5','now:6','now:7'])
    expect(index.textFor('now:2')).toContain('缺失 #2–3')
    expect(index.indexForKey('now:4')).toBeGreaterThan(index.indexForKey('past:4'))
    expect(appendLiveTail(older, rows('now',5,5)).last).toEqual({epoch:'now',seq:9})
    expect(appendLiveTail(older, rows('now',12,6))).toBe(older)
  })

  it('caps memory on a long read and makes the removed far boundary scrollable again', () => {
    const base = liveWindow(rows('now',1001,16_384), {epoch:'now',seq:1})
    const back = extendScrollback(base,pageWindow('P',page('now',873,128)),'older')
    expect(back.events).toHaveLength(16_384)
    expect(back.first.seq).toBe(873)
    expect(back.newer).toBe(true)
    const forward = extendScrollback(back,pageWindow('P',page('now',back.last.seq+1,128)),'newer')
    expect(forward.first).toEqual(base.first)
    expect(forward.last).toEqual(base.last)
    expect(forward.older).toBe(true)
    const attached = appendLiveTail(forward, rows('now',forward.last.seq+1,3), true)
    expect(attached.events).toHaveLength(16_384)
    expect(attached.last.seq).toBe(forward.last.seq+3)
    expect(attached.first.seq).toBe(forward.first.seq+3)
  })
})
