import { useEffect, useId, useRef, useState } from 'react'
import type { ControlLease, ManualControlAction } from '../../shared/contracts'
import type { portActivity } from '../lib/console-workspace'

type Target = Extract<ManualControlAction, { type: 'takeover' }>
interface Props {
  port: string
  activity: ReturnType<typeof portActivity>
  lease?: ControlLease | null
  onError(error: unknown): void
}

export function ManualControl({ port, activity, lease, onError }: Props) {
  const [pending, setPending] = useState<{ target: Target; task: string; agent: string }>()
  const [busy, setBusy] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const heading = useId()
  useEffect(() => {
    if (pending) dialog.current?.showModal()
  }, [pending])

  async function change(action: ManualControlAction) {
    setBusy(true)
    try { await window.serial.changeControl(port, action) }
    catch (error) { onError(error) }
    finally { setBusy(false) }
  }
  const run = activity.run
  return <>
    {activity.phase === 'idle' && <button type="button" className="port-control" disabled={busy}
      onClick={() => void change({ type: 'acquire' })}>获取控制</button>}
    {activity.local && lease && <button type="button" className="port-control" disabled={busy}
      onClick={() => void change({ type: 'release', control_id: lease.id, fence: lease.fence })}>释放控制</button>}
    {run && lease && <button type="button" className="port-control" disabled={busy}
      onClick={() => setPending({ target: { type: 'takeover', run_id: run.id, control_id: lease.id, fence: lease.fence }, task: run.label, agent: run.owner.label })}>人工接管</button>}
    {pending && <dialog ref={dialog} className="approval-dialog takeover-dialog" aria-labelledby={heading} onClose={() => setPending(undefined)}>
      <div className="approval-heading"><h2 id={heading}>接管 {port}？</h2>
        <p>接管将中止当前 Run。串口会保持连接，释放控制后其他 Agent 可重新申请。</p></div>
      <dl className="approval-details">
        <div><dt>任务</dt><dd>{pending.task}</dd></div><div><dt>Agent</dt><dd>{pending.agent}</dd></div>
        <div><dt>Run ID</dt><dd><code>{pending.target.run_id}</code></dd></div>
      </dl>
      <div className="approval-actions">
        <button type="button" className="is-secondary" autoFocus onClick={() => dialog.current?.close()}>取消</button>
        <button type="button" className="is-primary" onClick={() => { dialog.current?.close(); void change(pending.target) }}>中止并接管</button>
      </div>
    </dialog>}
  </>
}
