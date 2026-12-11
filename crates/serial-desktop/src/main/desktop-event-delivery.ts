import type { DesktopEvent, TimelineEvent } from '../shared/contracts'

const STREAM_INTERVAL_MS = 16
const BACKGROUND_INTERVAL_MS = 1000
const INPUT_INTERVAL_MS = 8
const MAX_BATCH_EVENTS = 256
const MAX_BATCH_BYTES = 512 * 1024

/** Batch display updates across ports while preserving wire order and interactive replies. */
export class DesktopEventDelivery {
  private pending: TimelineEvent[] = []
  private pendingBytes = 0
  private timer?: ReturnType<typeof setTimeout>
  private lastFlush = -Infinity
  private interactiveUntil = -Infinity
  private backgrounded = false
  private readonly awaitingReply = new Set<string>()

  constructor(private readonly send: (event: DesktopEvent) => void) {}

  setBackgrounded(value: boolean): void {
    if (this.backgrounded === value) return
    this.backgrounded = value
    if (!value && this.pending.length) {
      // Let the native focus/restore reach the editor before passive log IPC.
      // A write, its first reply or a state change can still flush immediately.
      clearTimeout(this.timer)
      this.timer = setTimeout(() => this.flush(), 16)
    }
  }

  publish(event: DesktopEvent): void {
    if (event.type !== 'timeline') {
      if (event.type === 'connection' || event.type === 'snapshot') this.awaitingReply.clear()
      this.flush()
      this.send(event)
      return
    }
    const entry = event.event
    const now = performance.now()
    this.pending.push(entry)
    this.pendingBytes += entry.text.length * 2 + (entry.rxBytes?.byteLength ?? 0)
    const humanWrite = !entry.replay && entry.direction === 'tx' && entry.actor?.kind === 'human'
    if (humanWrite) this.awaitingReply.add(entry.port)
    const firstReply = !entry.replay && entry.direction === 'rx' && this.awaitingReply.delete(entry.port)
    if (humanWrite || firstReply) this.interactiveUntil = now + 200

    // The first echo can follow a long silent command. Subsequent fragments
    // briefly use the input cadence, even when another port is streaming.
    if (firstReply || (!entry.replay && entry.direction !== 'rx')
        || this.pending.length >= MAX_BATCH_EVENTS || this.pendingBytes >= MAX_BATCH_BYTES) {
      this.flush()
      return
    }
    const interval = this.backgrounded ? BACKGROUND_INTERVAL_MS
      : now < this.interactiveUntil ? INPUT_INTERVAL_MS : STREAM_INTERVAL_MS
    const remaining = this.lastFlush + interval - now
    if (remaining <= 0) this.flush()
    else this.timer ??= setTimeout(() => this.flush(), Math.ceil(remaining))
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    if (!this.pending.length) return
    const events = this.pending
    this.pending = []
    this.pendingBytes = 0
    this.lastFlush = performance.now()
    this.send({ type: 'timeline-batch', events })
  }
}
