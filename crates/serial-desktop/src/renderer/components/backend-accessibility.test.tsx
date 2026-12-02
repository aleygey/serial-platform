import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { createOfflineSnapshot } from '../../shared/offline-snapshot'
import { createQaSnapshot } from '../../shared/qa-fixture'
import { HUMAN_COMMAND_UNCERTAIN_MESSAGE } from '../../shared/contracts'
import { mergeDesktopSnapshotEvent, submitHumanCommand, BackendControls } from '../App'
import { resolveBackendControl } from '../lib/backend-control'
import {
  ModelEditor,
  ModelFamilyEditor,
  resolveModelProfilePolicy,
  selectModelFamily,
  selectModelProfile,
  SettingsPage,
  validateModelFamilyCatalog,
  validateModelProfileCatalog
} from './SettingsPage'
import { PortRail } from './PortRail'
import { CommandStatusHint, resolveCommandSubmission } from './CommandBar'
import { TerminalFindWidget, TerminalPane } from './TerminalPane'

const action = async (): Promise<void> => undefined
const saveAction = async (): Promise<boolean> => true

describe('desktop backend controls', () => {
  it('isolates an outcome-uncertain Human command but preserves a definitely rejected draft', async () => {
    const setToast = vi.fn()
    const rejected = await submitHumanCommand(
      async () => ({ status: 'rejected', message: 'daemon rejected' }),
      setToast
    )
    expect(resolveCommandSubmission('version', rejected)).toEqual({
      draft: 'version',
      commitToHistory: false
    })

    const uncertain = await submitHumanCommand(
      async () => { throw new Error('IPC channel closed') },
      setToast
    )
    expect(uncertain).toEqual({
      status: 'uncertain',
      message: HUMAN_COMMAND_UNCERTAIN_MESSAGE
    })
    expect(resolveCommandSubmission('version', uncertain)).toEqual({
      draft: '',
      commitToHistory: false,
      uncertainty: HUMAN_COMMAND_UNCERTAIN_MESSAGE
    })
    expect(setToast).toHaveBeenLastCalledWith({
      kind: 'error',
      message: HUMAN_COMMAND_UNCERTAIN_MESSAGE
    })

    const warning = renderToStaticMarkup(
      <CommandStatusHint sending={false} uncertainty={HUMAN_COMMAND_UNCERTAIN_MESSAGE} />
    )
    expect(warning).toContain('role="alert"')
    expect(warning).toContain('先查看串口时间线，勿直接重发')
  })

  it('merges a live timeline event buffered before bootstrap resolves without crossing epochs', () => {
    const snapshot = createQaSnapshot()
    const port = snapshot.configuredPorts[0]
    const event = {
      ...snapshot.events.COM6.at(-1)!,
      seq: snapshot.events.COM6.at(-1)!.seq + 1,
      text: 'late bootstrap output\n'
    }
    const merged = mergeDesktopSnapshotEvent(snapshot, { type: 'timeline', event })
    expect(merged?.events.COM6.at(-1)).toMatchObject({ seq: event.seq, text: event.text })

    const wrongEpoch = { ...event, daemon_epoch: 'restarted-daemon', seq: 1 }
    expect(mergeDesktopSnapshotEvent(snapshot, { type: 'timeline', event: wrongEpoch }))
      .toBe(snapshot)
  })

  it('merges mixed-port batches once, keeping cursor order and rejecting stale epochs', () => {
    const snapshot = createQaSnapshot()
    const a = snapshot.events.COM6.at(-1)!, b = snapshot.events.COM7.at(-1)!
    const next = { ...a, seq:a.seq + 1 }, other = { ...b, seq:b.seq + 1 }
    const batch = { type:'timeline-batch' as const, events:[next, other, a, next, { ...next, daemon_epoch:'old' }] }
    const result = mergeDesktopSnapshotEvent(snapshot, batch)!
    expect(result.events.COM6).toEqual([...snapshot.events.COM6, next])
    expect(result.events.COM7).toEqual([...snapshot.events.COM7, other])
    expect(mergeDesktopSnapshotEvent(result, batch)).toBe(result)
  })

  it('recalls fresh confirmed Human lines while the history index catches up', () => {
    const snapshot = createQaSnapshot()
    const previous = snapshot.events.COM6.at(-1)!
    const entry = snapshot.humanHistory!.entries.at(-1)!
    const tx = { ...previous, seq: previous.seq + 1, direction: 'tx' as const, kind: 'tx', actor: { id: 'desk', label: 'Desktop', kind: 'human' as const },
      operation_id: 'resubmit', wall_time_ns: entry.wall_time_ns + 1_000_000, metadata: { human_line_input: entry.command } }
    const sent = mergeDesktopSnapshotEvent(snapshot, { type: 'timeline', event: tx })!
    expect(sent.recentLines?.map(line => line.command)).toEqual([entry.command])
    const stale = mergeDesktopSnapshotEvent(sent, { type: 'snapshot', snapshot })!
    expect(stale.recentLines).toEqual(sent.recentLines)
    const history = { ...snapshot.humanHistory!, revision: 5, entries: [{ ...entry, revision: 5, wall_time_ns: tx.wall_time_ns }] }
    expect(mergeDesktopSnapshotEvent(stale, { type: 'human-history', history, singleEntry: true })?.recentLines).toBeUndefined()
    for (const invalid of [{ ...tx, replay: true }, { ...tx, metadata: { ...tx.metadata, partial: true } }]) {
      expect(mergeDesktopSnapshotEvent(snapshot, { type: 'timeline', event: invalid })?.recentLines).toBeUndefined()
    }
  })

  it('applies port and history updates without rebuilding the serial output or accepting stale state', () => {
    const base = createQaSnapshot()
    const preferences = { ...base.preferences, selectedPort: 'COM7' }
    const switched = mergeDesktopSnapshotEvent(base, { type: 'preferences', preferences })!
    expect(switched.preferences).toBe(preferences)
    expect(switched.events).toBe(base.events)
    const port = { ...base.configuredPorts[0], head_seq: base.configuredPorts[0].head_seq + 1 }
    const next = mergeDesktopSnapshotEvent(base, { type: 'port-status', port })!
    expect(next.configuredPorts[0]).toBe(port)
    expect(next.events).toBe(base.events)
    expect(mergeDesktopSnapshotEvent(next, { type: 'port-status', port: base.configuredPorts[0] })).toBe(next)
    expect(mergeDesktopSnapshotEvent(next, { type: 'port-status', port: { ...port, daemon_epoch: 'stale' } })).toBe(next)
    const history = { server_id: base.serverId!, revision: 100, entries: [] }
    const updated = mergeDesktopSnapshotEvent(next, { type: 'human-history', history })!
    expect(updated.humanHistory).toBe(history)
    expect(updated.events).toBe(base.events)
    expect(mergeDesktopSnapshotEvent(updated, { type: 'human-history', history: { ...history, revision: 99 } })).toBe(updated)
    expect(mergeDesktopSnapshotEvent(updated, { type: 'human-history', history: { ...history, server_id: 'another' } })).toBe(updated)
    const entry = { id: '1', command: 'status', port: 'COM6', wall_time_ns: 1, revision: 101, uses: 1 }
    const delta = { type: 'human-history' as const, singleEntry: true, history: { ...history, revision: 101, entries: [entry] } }
    const applied = mergeDesktopSnapshotEvent(updated, delta)!
    expect(applied.humanHistory?.entries).toEqual([entry])
    expect(mergeDesktopSnapshotEvent(applied, delta)).toBe(applied)
    const skipped = { ...delta.history, revision: 103, entries: [{ ...entry, revision: 103, uses: 3 }] }
    const missing = mergeDesktopSnapshotEvent(applied, { ...delta, history: skipped })!
    expect(missing.missingHistoryRevision).toBe(103)
    expect(missing.humanHistory).toBe(applied.humanHistory)
    const recovered = mergeDesktopSnapshotEvent(missing, { type: 'human-history', history: skipped })!
    expect(recovered.humanHistory).toBe(skipped)
    expect(recovered.missingHistoryRevision).toBeUndefined()
  })

  it('exposes a reachable stop action only for an App-owned backend', () => {
    const owned = createQaSnapshot()
    const ownedMarkup = renderToStaticMarkup(
      <BackendControls snapshot={owned} onStartBackend={action} onStopBackend={action} />
    )
    expect(ownedMarkup).toContain('aria-label="停止后端"')
    expect(ownedMarkup).not.toContain('aria-label="停止后端" disabled=""')

    const external = { ...owned, service: { owned: false, status: 'stopped' as const } }
    const externalMarkup = renderToStaticMarkup(
      <BackendControls snapshot={external} onStartBackend={action} onStopBackend={action} />
    )
    expect(externalMarkup).toContain('aria-label="外部后端"')
    expect(externalMarkup).toContain('disabled=""')
  })

  it('renders the persisted auto-start preference as an accessible switch', () => {
    const snapshot = createQaSnapshot()
    const markup = renderToStaticMarkup(
      <SettingsPage
        configuredPorts={snapshot.configuredPorts}
        availablePorts={snapshot.availablePorts}
        transportProfiles={snapshot.transportProfiles}
        modelProfiles={snapshot.modelProfiles}
        modelFamilies={snapshot.modelFamilies}
        preferences={snapshot.preferences}
        initialPort="COM6"
        onSaveSerial={saveAction}
        onSaveModels={saveAction}
        onSaveModelFamilies={saveAction}
        onSavePreferences={action}
      />
    )
    expect(markup).toContain('aria-label="自动启动本地后端"')
    expect(markup).toMatch(/aria-label="自动启动本地后端"[^>]*checked=""/)
    expect(markup).toContain('TL-AS7230-W 1.0')
  })

  it('keeps configuration and manual backend start reachable after an invalid endpoint with auto-start disabled', () => {
    const snapshot = createOfflineSnapshot(
      { endpoint: 'not a valid endpoint', autoStartLocal: false, theme: 'dark' },
      { owned: false, status: 'stopped' },
      'Invalid URL'
    )
    expect(resolveBackendControl(snapshot.service, snapshot.connection).kind).toBe('start')

    const windowMarkup = renderToStaticMarkup(
      <BackendControls snapshot={snapshot} onStartBackend={action} onStopBackend={action} />
    )
    const settingsMarkup = renderToStaticMarkup(
      <SettingsPage
        configuredPorts={snapshot.configuredPorts}
        availablePorts={snapshot.availablePorts}
        transportProfiles={snapshot.transportProfiles}
        modelProfiles={snapshot.modelProfiles}
        modelFamilies={snapshot.modelFamilies}
        preferences={snapshot.preferences}
        onSaveSerial={saveAction}
        onSaveModels={saveAction}
        onSaveModelFamilies={saveAction}
        onSavePreferences={action}
      />
    )
    expect(windowMarkup).toContain('aria-label="启动后端"')
    expect(settingsMarkup).toContain('value="not a valid endpoint"')
    expect(settingsMarkup).toMatch(/aria-label="自动启动本地后端"(?![^>]*checked="")/)
  })

  it('treats existing profile and family names as stable IDs and protects bound entries', () => {
    expect(resolveModelProfilePolicy(false, [])).toEqual({ nameReadOnly: false, deleteDisabled: false })
    expect(resolveModelProfilePolicy(true, [])).toEqual({ nameReadOnly: true, deleteDisabled: false })
    expect(resolveModelProfilePolicy(true, ['COM6'])).toEqual({ nameReadOnly: true, deleteDisabled: true })

    const snapshot = createQaSnapshot()
    const profileMarkup = renderToStaticMarkup(
      <ModelEditor profiles={snapshot.modelProfiles} configuredPorts={snapshot.configuredPorts} onSave={action} />
    )
    expect(profileMarkup).toContain('title="已有 Profile 名称是稳定标识"')
    expect(profileMarkup).toContain('readOnly=""')
    expect(profileMarkup).toMatch(/aria-label="删除机型 Profile TL-AS7230 Shell"[^>]*disabled=""/)
    expect(profileMarkup).toContain('title="请先在串口配置中改绑或解绑"')
    expect(profileMarkup).toContain('<code>COM6</code>')

    const familyMarkup = renderToStaticMarkup(
      <ModelFamilyEditor families={snapshot.modelFamilies} configuredPorts={snapshot.configuredPorts} onSave={action} />
    )
    expect(familyMarkup).toMatch(/aria-label="删除机型系列 TL-AS7230"[^>]*disabled=""/)
    expect(familyMarkup).toMatch(/aria-label="具体型号 1"[^>]*readOnly=""/)
    expect(familyMarkup).toMatch(/aria-label="删除具体型号 TL-AS7230-W 1.0"[^>]*disabled=""/)
    expect(familyMarkup).toMatch(/class="model-port-bindings">关联串口\s+COM6</)
  })

  it('rejects silently removing a concrete model that is still bound to a port', () => {
    const snapshot = createQaSnapshot()
    const removed = snapshot.modelFamilies.map((family) => ({ ...family, model_names: ['TL-AS7230-F4GE 2.0'] }))
    expect(validateModelFamilyCatalog(removed, snapshot.configuredPorts)).toContain('端口 COM6 正在使用机型“TL-AS7230-W 1.0”')
    expect(validateModelFamilyCatalog(snapshot.modelFamilies, snapshot.configuredPorts)).toBeUndefined()
    expect(validateModelProfileCatalog(snapshot.modelProfiles, snapshot.configuredPorts)).toBeUndefined()
  })

  it('keeps behavior profile and two-level model identity independent', () => {
    const snapshot = createQaSnapshot()
    const draft = {
      port: 'COM6', enabled: true, transportProfile: snapshot.transportProfiles[0],
      modelProfile: 'TL-AS7230 Shell', modelFamily: 'TL-AS7230', modelName: 'TL-AS7230-W 1.0'
    }
    expect(selectModelProfile(draft, null, snapshot.modelProfiles)).toMatchObject({
      modelProfile: null, modelFamily: 'TL-AS7230', modelName: 'TL-AS7230-W 1.0'
    })
    expect(selectModelFamily(draft, 'TL-AS7230', snapshot.modelFamilies).modelName).toBe('TL-AS7230-W 1.0')
    expect(selectModelFamily(draft, null, snapshot.modelFamilies)).toMatchObject({ modelFamily: null, modelName: null })
  })

  it('uses the exact concrete model name in the port rail and terminal title', () => {
    const snapshot = createQaSnapshot()
    const rail = renderToStaticMarkup(
      <PortRail
        configuredPorts={snapshot.configuredPorts}
        availablePorts={snapshot.availablePorts}
        selectedPort="COM6"
        onSelect={vi.fn()}
        onToggle={vi.fn()}
      />
    )
    const terminal = renderToStaticMarkup(
      <TerminalPane
        configuredPort={snapshot.configuredPorts[0]}
        events={[]}
        onClearCommand={vi.fn()}
      />
    )
    expect(rail).toContain('TL-AS7230-W 1.0')
    expect(terminal).toContain('TL-AS7230-W 1.0')
    expect(terminal).not.toContain('TL-AS7230 Shell</strong>')

    const withoutIdentity = {
      ...snapshot.configuredPorts[0],
      config: {
        ...snapshot.configuredPorts[0].config,
        model_family: null,
        model_name: null
      }
    }
    const unboundTerminal = renderToStaticMarkup(
      <TerminalPane configuredPort={withoutIdentity} events={[]} onClearCommand={vi.fn()} />
    )
    expect(unboundTerminal).toContain('未配置机型')
    expect(unboundTerminal).not.toContain('TL-AS7230 Shell</strong>')
  })

  it('keeps find hidden until explicitly opened and exposes accessible navigation', () => {
    const snapshot = createQaSnapshot()
    const terminal = renderToStaticMarkup(
      <TerminalPane configuredPort={snapshot.configuredPorts[0]} events={snapshot.events.COM6} onClearCommand={vi.fn()} />
    )
    expect(terminal).toContain('aria-label="在串口输出中查找"')
    expect(terminal).not.toContain('aria-label="查找串口输出"')

    const widget = renderToStaticMarkup(
      <TerminalFindWidget
        current={2}
        total={5}
        query="ready"
        onQuery={vi.fn()}
        onPrevious={vi.fn()}
        onNext={vi.fn()}
        onClose={vi.fn()}
      />
    )
    expect(widget).toContain('role="search"')
    expect(widget).toContain('2/5')
    expect(widget).toContain('aria-label="上一个匹配项 (Shift+Enter)"')
    expect(widget).toContain('aria-label="下一个匹配项 (Enter)"')
    expect(widget).toContain('aria-label="关闭查找 (Escape)"')

    const denseWidget = renderToStaticMarkup(
      <TerminalFindWidget
        current={960_000}
        total={960_000}
        highlighted={256}
        query="a"
        onQuery={vi.fn()}
        onPrevious={vi.fn()}
        onNext={vi.fn()}
        onClose={vi.fn()}
      />
    )
    expect(denseWidget).toContain('960000/960000')
    expect(denseWidget).not.toContain('960000/960000+')
    expect(denseWidget).toContain('共 960000 项；所有匹配均可导航，当前仅高亮附近 256 项以保持流畅')
  })
})
