import { ChevronDown, ChevronRight, Crosshair } from 'lucide-react'
import { memo, useEffect, useState } from 'react'
import type { MonitorIncident, PortMonitor } from '../../shared/contracts'
import { message } from '../lib/feedback'
import { sanitizeTerminalText } from '../lib/terminal-find'

const hitTime = new Intl.DateTimeFormat(undefined, {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
})

type LocateHit = (hit: MonitorIncident) => void
export const PortMonitorPanel = memo(function PortMonitorPanel({ port, initialMonitor, onLocate }: { port: string; initialMonitor?: string; onLocate: LocateHit }) {
  const [monitors, setMonitors] = useState<PortMonitor[]>()
  const [error, setError] = useState<string>()
  const [expanded, setExpanded] = useState<string | null | undefined>(initialMonitor)
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    let disposed = false
    let pending = false
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      clearTimeout(timer)
      if (pending || document.hidden) return
      pending = true
      try {
        const jobs = await window.serial.listPortMonitors(port)
        if (!disposed) {
          setMonitors(jobs)
          setError(undefined)
          setExpanded(current => current === null || jobs.some(job => job.id === current) ? current : jobs.length === 1 ? jobs[0].id : undefined)
        }
      } catch (cause) {
        if (!disposed) setError(message(cause))
      } finally {
        pending = false
        if (!disposed && !document.hidden) timer = setTimeout(refresh, 5000)
      }
    }
    void refresh()
    document.addEventListener('visibilitychange', refresh)
    return () => {
      disposed = true
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [port, retry])

  return <section aria-label={port + ' 串口监控'}>
    <header className="monitor-heading"><strong>串口监控</strong><span>{port}</span></header>
    {error ? <p role="status">监控读取失败：{error} <button type="button" className="monitor-retry" onClick={() => setRetry(value => value + 1)}>重试</button></p>
      : !monitors ? <p role="status">正在读取监控…</p>
      : !monitors.length ? <p role="status">当前串口没有运行中的监控。</p>
      : <ul className="monitor-list">{monitors.map(monitor => {
        const open = expanded === monitor.id
        const label = monitor.spec.description?.trim() || (monitor.spec.matchers.length === 1 && monitor.spec.matchers[0].kind === 'contains' ? monitor.spec.matchers[0].value : '串口监控 ' + monitor.id.slice(0, 8))
        return <li key={monitor.id}>
          <button type="button" className="monitor-row" aria-expanded={open} onClick={() => setExpanded(open ? null : monitor.id)}>
            {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
            <span title={label}>{label}</span><small>{monitor.incident_count} 次命中</small>
          </button>
          {open && <div className="monitor-detail">
            <details className="monitor-rules"><summary>匹配条件（{monitor.spec.matchers.length}）</summary>
              <ol>{monitor.spec.matchers.map((rule, index) => <li key={index}>
                <small>{index + 1} · {rule.kind === 'regex' ? '正则' : '包含'}</small><code>{rule.value}</code>
              </li>)}</ol></details>
            <RecentHits port={port} monitorId={monitor.id} count={monitor.incident_count} onLocate={onLocate} />
          </div>}
        </li>
      })}</ul>}
  </section>
})

function RecentHits({ port, monitorId, count, onLocate }: { port: string; monitorId: string; count: number; onLocate: LocateHit }) {
  const [hits, setHits] = useState<MonitorIncident[]>()
  const [error, setError] = useState<string>()
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    if (!count) return
    let disposed = false
    void window.serial.recentMonitorIncidents(port, monitorId).then(result => {
      if (!disposed) { setHits(result); setError(undefined) }
    }, cause => {
      if (!disposed) setError(message(cause))
    })
    return () => { disposed = true }
  }, [port, monitorId, count, retry])

  if (!count) return <p>尚无命中记录。</p>
  if (error) return <p role="status">命中记录读取失败：{error} <button type="button" className="monitor-retry" onClick={() => setRetry(value => value + 1)}>重试</button></p>
  if (!hits) return <p role="status">正在读取命中记录…</p>
  if (!hits.length) return <p>没有保留的命中记录。</p>
  return <><h3>最近命中</h3><ol className="monitor-hits">{hits.map(hit =>
    <li key={hit.id}><button type="button" className="monitor-hit" onClick={() => onLocate(hit)}>
      <span className="hit-meta"><time>{hitTime.format(hit.wall_time_start_ns / 1e6)}</time>
        <small>条件 {hit.matches.map(match => match.index + 1).join('、')}</small></span>
      <span className="hit-excerpt"><HitExcerpt hit={hit} /></span>
      <span className="hit-locate"><Crosshair size={13} aria-hidden />定位原文</span></button>
    </li>
  )}</ol></>
}

function HitExcerpt({ hit }: { hit: MonitorIncident }) {
  const text = sanitizeTerminalText(hit.preview.replace(/�\[(?=[0-9;]*m)/g, '\x1b['))
  const rules = hit.matches.filter(m => m.matcher.kind === 'contains').map(m => m.matcher.value).filter(Boolean)
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  for (const line of lines) {
    const literal = rules.find(value => line.includes(value))
    if (!literal) continue
    const at = line.indexOf(literal)
    return <>{at > 64 ? '…' : ''}{line.slice(Math.max(0, at - 64), at)}<mark>{literal}</mark>{line.slice(at + literal.length)}</>
  }
  return <>{lines[0] || '查看原始串口数据'}</>
}
