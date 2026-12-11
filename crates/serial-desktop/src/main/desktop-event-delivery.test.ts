import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DesktopEvent, TimelineEvent } from '../shared/contracts'
import { DesktopEventDelivery } from './desktop-event-delivery'

function rx(port: string, seq: number): TimelineEvent {
  return { port, seq, generation: 1, daemon_epoch: 'epoch', wall_time_ns: 0, kind: 'rx',
    direction: 'rx', text: seq + '\n', metadata: {}, durable: true }
}

function recorder() {
  const sent: DesktopEvent[] = []
  const delivery = new DesktopEventDelivery(event => sent.push(event))
  const publish = (event: TimelineEvent) => delivery.publish({ type: 'timeline', event })
  const rows = () => sent.flatMap(event => event.type === 'timeline-batch' ? event.events : [])
  return { sent, delivery, publish, rows }
}

describe('desktop log delivery', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }) })
  afterEach(() => { vi.useRealTimers() })

  it('shares refreshes across two busy ports and delivers every event in arrival order', () => {
    const { sent, delivery, publish, rows } = recorder()
    const expected: TimelineEvent[] = []
    for (let seq = 1; seq <= 100; seq++) {
      for (const port of ['COM4', 'COM5']) {
        const event = rx(port, seq)
        expected.push(event)
        publish(event)
      }
      vi.advanceTimersByTime(10)
    }
    delivery.flush()
    expect(sent.length).toBeGreaterThanOrEqual(50)
    expect(sent.length).toBeLessThanOrEqual(65)
    expect(rows()).toEqual(expected)
  })

  it('shows lines spaced a display frame apart without collecting them into paragraphs', () => {
    const { sent, publish } = recorder()
    for (let seq = 1; seq <= 12; seq++) {
      publish(rx('A', seq))
      vi.advanceTimersByTime(25)
    }
    expect(sent).toHaveLength(12)
  })

  it('flushes interactive TX and its first live RX even with another port streaming', () => {
    const { delivery, publish, rows } = recorder()
    delivery.setBackgrounded(true)
    publish(rx('A', 1))
    const tx: TimelineEvent = { ...rx('B', 1), direction: 'tx', kind: 'tx', actor: { kind: 'human', id: 'h', label: 'H' } }
    publish(tx)
    expect(rows().at(-1)).toBe(tx)
    vi.advanceTimersByTime(300)
    publish(rx('A', 2))
    publish({ ...rx('B', 2), replay: true })
    expect(rows().at(-1)).toBe(tx)
    const reply = rx('B', 3)
    publish(reply)
    expect(rows().at(-1)).toBe(reply)
    expect(rows().map(event => event.port)).toEqual(['A', 'B', 'A', 'B', 'B'])
  })

  it('wakes a minimized stream periodically, on restore and before connection changes', () => {
    const { sent, delivery, publish, rows } = recorder()
    delivery.setBackgrounded(true)
    publish(rx('A', 1))
    publish(rx('A', 2))
    vi.advanceTimersByTime(900)
    expect(rows()).toHaveLength(1)
    vi.advanceTimersByTime(100)
    expect(rows()).toHaveLength(2)
    publish(rx('A', 3))
    delivery.setBackgrounded(false)
    expect(rows()).toHaveLength(2)
    vi.advanceTimersByTime(16)
    expect(rows()).toHaveLength(3)
    publish(rx('B', 4))
    delivery.publish({ type: 'connection', state: 'offline', message: 'closed' })
    vi.advanceTimersByTime(1000)
    expect(rows()).toHaveLength(4)
    expect(sent.at(-1)?.type).toBe('connection')
  })

  it('bounds pending traffic by both count and payload even while hidden', () => {
    const { delivery, publish, rows } = recorder()
    delivery.setBackgrounded(true)
    for (let seq = 1; seq <= 257; seq++) publish(rx('A', seq))
    expect(rows()).toHaveLength(257)
    publish({ ...rx('B', 1), text: '', rxBytes: new Uint8Array(512 * 1024) })
    expect(rows()).toHaveLength(258)
  })
})
