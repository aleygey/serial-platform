import type { MonitorIncident, TimelineEvent } from '../../shared/contracts'

/** Preserve the recorded byte offset even if the same text occurs twice. */
export function monitorEvidence(event: TimelineEvent, hit: MonitorIncident, projected?: string) {
  const span = hit.first_match_bytes
  if (!span || event.direction !== 'rx') return {raw:event.text}
  const bytes = event.rxBytes ?? new TextEncoder().encode(event.text)
  if (!span.every(Number.isSafeInteger) || span[0] < 0 || span[0] >= span[1] || span[1] > bytes.length) return {raw:event.text}
  const decoder = new TextDecoder('utf-8', {ignoreBOM:true})
  const before = decoder.decode(bytes.subarray(0,span[0]), {stream:true})
  const match = decoder.decode(bytes.subarray(span[0],span[1]), {stream:true})
  const after = decoder.decode(bytes.subarray(span[1]))
  const normalize = (s: string) => s.replaceAll('\r\n', '\n')
  const start = normalize(before).length
  const visibleMatch = normalize(match)
  const end = start + visibleMatch.length
  // Terminal control sequences and later carriage returns can overwrite raw
  // bytes. Only underline a projected range when the mapping is unambiguous.
  const range = projected === normalize(before) + visibleMatch + normalize(after) && end > start ? {start,end} : undefined
  return {raw:before + match + after, before, match, after, range}
}
