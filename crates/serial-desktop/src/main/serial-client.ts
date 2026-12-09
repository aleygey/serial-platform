import { EventEmitter } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { repeatedMacroWrite } from '../shared/history-events'
import { applyHistoryEntry, HISTORY_WINDOW } from '../shared/human-history'
import WebSocket from 'ws'
import { HUMAN_COMMAND_UNCERTAIN_MESSAGE } from '../shared/contracts'
import { setupChanges, type SetupBrief, type SetupRequest } from '../shared/first-setup'
import type {
  Actor,
  InputSendTiming,
  HumanCommandHistory,
  AgentHistoryResponse,
  PortMonitor,
  MonitorIncident,
  DesktopBridge,
  MacroListQuery,
  MacroListResponse,
  MacroSaveRequest,
  MacroDefinition,
  MacroExecution,
  MacroRunRequest,
  ControlLease,
  ModelFamily,
  ModelProfile,
  PendingRunStartApproval,
  PortDescriptor,
  RunStartDecision,
  ManualControlAction,
  SerialConfigurationDraft,
  PortSnapshot,
  TimelineEvent,
  TransportProfile
} from '../shared/contracts'
import {
  decodeFrame,
  encodeControl,
  normalizeTimelineEvent,
  SERIAL_PROTOCOL_VERSION,
  type WireControl
} from './protocol'
import { InputTraceTracker } from './input-traces'
import { readJournalPage } from './journal-page'
import { ReconnectLoop } from './reconnect-loop'
import { isApprovalActionable } from '../shared/run-start'

interface StatusResponse {
  guarded_run_takeover_supported?: boolean
  server_id: string
  daemon_epoch: string
  protocol_version: number
  config_revision: number
  ports: PortSnapshot[]
}

export interface SerialdHealthIdentity {
  serverId: string
  daemonEpoch: string
  protocolVersion: number
}

interface ProfileList<T> {
  profiles: T[]
  config_revision: number
}

interface FamilyList {
  families: ModelFamily[]
  config_revision: number
}

interface ConfigurationSnapshot {
  status: StatusResponse
  transport: ProfileList<TransportProfile>
  profiles: ProfileList<ModelProfile>
  families: FamilyList
}

const CONFIGURATION_SNAPSHOT_ATTEMPTS = 3
const SOCKET_HANDSHAKE_TIMEOUT_MS = 5_000

interface ConfigurePortsResponse {
  ports: PortSnapshot[]
  config_revision: number
}

interface EventQueryResponse {
  events: Record<string, unknown>[]
  truncated?: boolean
  next_cursor?: { epoch: string; after_seq: number } | null
  gaps?: unknown[]
}

interface PendingRequest {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  outcomeUncertainOnTransportLoss: boolean
  outcomeUncertainErrorCodes: readonly string[]
}

interface PendingWelcome {
  socket: WebSocket
  expectedServerId: string
  expectedDaemonEpoch: string
  resolve: (actor: Actor) => void
  reject: (reason: Error) => void
}

interface HumanCommandAccepted {
  type: 'human_command_accepted'
  event_seq: number
  mode: 'owned' | 'cooperative'
  interfered_run_id?: string
  context_revision?: number
}

export interface ServerData {
  status: StatusResponse
  actor?: Actor
  availablePorts: PortDescriptor[]
  transportProfiles: TransportProfile[]
  modelProfiles: ModelProfile[]
  modelFamilies: ModelFamily[]
  events: Record<string, TimelineEvent[]>
  humanHistory?: HumanCommandHistory
}

class SerialHttpError extends Error {
  constructor(readonly status: number, detail: string) {
    super(`后端返回 ${status}${detail ? `：${detail}` : ''}`)
  }
}

export class ConfigurationConflictError extends Error {}

export class SerialCommandError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly retryable = false
  ) {
    super(message)
  }
}

export class HumanCommandOutcomeUncertainError extends Error {
  constructor(detail?: string) {
    super(detail ? `${HUMAN_COMMAND_UNCERTAIN_MESSAGE}（${detail}）` : HUMAN_COMMAND_UNCERTAIN_MESSAGE)
    this.name = 'HumanCommandOutcomeUncertainError'
  }
}

export class SerialClient extends EventEmitter {
  private readonly inputTraces = new InputTraceTracker()
  readonly endpoint: string
  private status?: StatusResponse
  private availablePorts: PortDescriptor[] = []
  private transportProfiles: TransportProfile[] = []
  private modelProfiles: ModelProfile[] = []
  private modelFamilies: ModelFamily[] = []
  private readonly events = new Map<string, TimelineEvent[]>()
  private socket?: WebSocket
  private manualRenewals = new Map<string, { leaseId: string; timer: ReturnType<typeof setTimeout> }>()
  private readySocket?: WebSocket
  private stopped = false
  private connectionVersion = 0
  private actor?: Actor
  private humanHistory?: HumanCommandHistory
  private historyRead = new AbortController()
  private historyRefreshTimer?: ReturnType<typeof setTimeout>
  private activityTimer?: ReturnType<typeof setTimeout>
  private activityRequest?: WebSocket
  private activityRevision = 0
  private readonly macroSessions = new Map<string, { operationId: string; lease: ControlLease; execution: MacroExecution; release: boolean; timer?: ReturnType<typeof setTimeout>; renewedAt: number }>()
  private readonly macroStartingPorts = new Set<string>()
  private readonly pending = new Map<string, PendingRequest>()
  private pendingWelcome?: PendingWelcome
  private readonly reconnectLoop: ReconnectLoop

  constructor(endpoint: string) {
    super()
    const parsed = new URL(endpoint)
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('后端地址必须使用 http 或 https')
    this.endpoint = endpoint.replace(/\/$/, '')
    this.reconnectLoop = new ReconnectLoop(
      () => this.reconnectAttempt(),
      (error) => this.emit('error', error)
    )
  }

  async healthReachable(): Promise<boolean> {
    try {
      await this.healthIdentity()
      return true
    } catch {
      return false
    }
  }

  async healthIdentity(): Promise<SerialdHealthIdentity> {
    return parseSerialdHealth(
      await this.request('/api/v1/health', { timeout: 1_500 })
    )
  }

  async start(): Promise<ServerData> {
    this.stopped = false
    this.historyRead.abort()
    this.historyRead = new AbortController()
    this.connectionVersion += 1
    this.reconnectLoop.cancel()
    await this.refresh(false)
    const ports = [...this.status!.ports]
    const signal = this.historyRead.signal
    await this.openSocket(this.connectionVersion, true)
    // Open the live input path first. Slow disk history can catch up per port.
    void this.refreshHumanHistory(true)
    for (const port of ports) {
      if (port.head_seq > 0) void this.loadHistory(port, signal).catch(error => {
        if (!signal.aborted && this.status?.daemon_epoch === port.daemon_epoch) this.emit('notice', `${port.config.port} 历史读取失败：${asError(error).message}`)
      })
    }
    return this.data()
  }

  async refresh(includeHumanHistory = true): Promise<ServerData> {
    const [availablePorts, configuration] = await Promise.all([
      this.get<PortDescriptor[]>('/api/v1/ports'),
      this.loadConsistentConfiguration()
    ])
    this.acceptConfiguration(configuration)
    this.availablePorts = availablePorts
    if (includeHumanHistory) await this.refreshHumanHistory()
    return this.data()
  }

  private acceptConfiguration({ status, transport, profiles, families }: ConfigurationSnapshot): void {
    assertCompatibleProtocol(status.protocol_version)
    this.reconcileEventEpochs(status)
    this.status = status
    if (this.humanHistory?.server_id !== status.server_id) this.humanHistory = undefined
    this.transportProfiles = transport.profiles
    this.modelProfiles = profiles.profiles
    this.modelFamilies = families.families
  }

  data(): ServerData {
    if (!this.status) throw new Error('尚未连接后端')
    return {
      status: this.status,
      actor: this.actor ? structuredClone(this.actor) : undefined,
      availablePorts: [...this.availablePorts],
      transportProfiles: structuredClone(this.transportProfiles),
      modelProfiles: structuredClone(this.modelProfiles),
      modelFamilies: structuredClone(this.modelFamilies),
      humanHistory: this.humanHistory ? structuredClone(this.humanHistory) : undefined,
      events: Object.fromEntries([...this.events].map(([port, items]) => [port, [...items]]))
    }
  }

  async setPortOpen(port: string, open: boolean): Promise<void> {
    const status = await this.get<StatusResponse>('/api/v1/status')
    const ports = status.ports.map((configured) =>
      configured.config.port === port ? { ...configured.config, enabled: open } : configured.config
    )
    await this.put('/api/v1/config/ports', {
      ports,
      source: 'human:desktop',
      expected_revision: status.config_revision
    })
    await this.refresh()
    await this.reconnectSocket()
  }

  async setPortModel(port: string, family: string | null, name: string | null, expectedRevision: number): Promise<void> {
    const status = await this.get<StatusResponse>('/api/v1/status')
    if (status.config_revision !== expectedRevision) await this.raiseConfigurationConflict()
    if (!status.ports.some(item => item.config.port === port)) throw new Error('该串口尚未配置')
    const ports = status.ports.map(({ config }) => config.port === port
      ? { ...config, model_family: family, model_name: name } : config)
    try {
      await this.put('/api/v1/config/ports', { ports, source: 'human:desktop', expected_revision: expectedRevision })
    } catch (error) {
      return this.recoverConfigurationConflict(error)
    }
    // A model binding only changes configuration. Hardware discovery can block on USB drivers.
    this.acceptConfiguration(await this.loadConsistentConfiguration())
  }

  async saveSerialConfiguration(
    draft: SerialConfigurationDraft,
    expectedRevision: number
  ): Promise<void> {
    const { status, transport: catalog } = await this.loadConsistentConfiguration()
    if (status.config_revision !== expectedRevision) {
      await this.raiseConfigurationConflict()
    }
    const boundBefore = new Set(status.ports.map((configured) => configured.config.transport_profile).filter(Boolean))
    const stage = stageTransportCatalog(draft.port, draft.transportProfile, catalog.profiles, boundBefore)
    const existing = status.ports.find((configured) => configured.config.port === draft.port)?.config
    const next = configuredPortFromDraft(draft, stage.selected.name, existing)
    const ports = status.ports.some((configured) => configured.config.port === draft.port)
      ? status.ports.map((configured) => (configured.config.port === draft.port ? next : configured.config))
      : [...status.ports.map((configured) => configured.config), next]
    let switched: ConfigurePortsResponse
    try {
      const staged = sameProfileCatalog(stage.profiles, catalog.profiles)
        ? { config_revision: status.config_revision }
        : await this.put<ProfileList<TransportProfile>>('/api/v1/config/transport-profiles', {
            profiles: stage.profiles,
            expected_revision: status.config_revision
          })
      switched = await this.put<ConfigurePortsResponse>('/api/v1/config/ports', {
        ports,
        source: 'human:desktop',
        expected_revision: staged.config_revision
      })
    } catch (error) {
      return this.recoverConfigurationConflict(error)
    }
    const bound = new Set(switched.ports.map((configured) => configured.config.transport_profile).filter(Boolean))
    const prefix = transportCandidatePrefix(draft.port)
    const cleaned = stage.profiles.filter(
      (profile) => !profile.name.startsWith(prefix) || bound.has(profile.name)
    )
    if (cleaned.length !== stage.profiles.length) {
      try {
        await this.put('/api/v1/config/transport-profiles', {
          profiles: cleaned,
          expected_revision: switched.config_revision
        })
      } catch {}
    }
    await this.refresh()
    await this.reconnectSocket()
  }

  async saveModelProfiles(profiles: ModelProfile[], expectedRevision: number): Promise<void> {
    try {
      await this.put('/api/v1/config/model-profiles', {
        profiles,
        expected_revision: expectedRevision
      })
    } catch (error) {
      await this.recoverConfigurationConflict(error)
    }
    await this.refresh()
  }

  async saveModelFamilies(families: ModelFamily[], expectedRevision: number): Promise<void> {
    try {
      await this.put('/api/v1/config/model-families', {
        families,
        expected_revision: expectedRevision
      })
    } catch (error) {
      await this.recoverConfigurationConflict(error)
    }
    await this.refresh()
  }

  async sendCommand(port: string, command: string, traceId?: string): Promise<InputSendTiming | undefined> {
    const configured = this.status?.ports.find((item) => item.config.port === port)
    const eol = configured?.effective_write_eol ?? '\r'
    const data = command + eol || '\r'
    return this.sendHumanBytes(port, Buffer.from(data), { command }, traceId)
  }

  async sendSignal(port: string, signal: 'ctrl_c' | 'ctrl_d'): Promise<void> {
    if (signal !== 'ctrl_c' && signal !== 'ctrl_d') throw new Error('不支持的人工控制键')
    await this.sendHumanBytes(port, Buffer.from([signal === 'ctrl_d' ? 0x04 : 0x03]))
  }

  async queryHumanHistory(query = '', contains = false, limit = HISTORY_WINDOW): Promise<HumanCommandHistory> {
    const bounded = Number.isSafeInteger(limit) ? Math.max(1, Math.min(HISTORY_WINDOW, limit)) : HISTORY_WINDOW
    const parameters = new URLSearchParams({ limit: String(bounded) })
    if (query) parameters.set(contains ? 'contains' : 'prefix', query)
    return this.get<HumanCommandHistory>(`/api/v1/history/commands?${parameters}`)
  }

  async listPortMonitors(port: string): Promise<PortMonitor[]> {
    const query = new URLSearchParams({ port, status: 'running' })
    const { monitors } = await this.get<{ monitors: PortMonitor[] }>(`/api/v1/monitors?${query}`)
    return monitors.filter(monitor => monitor.spec.port === port && monitor.status === 'running')
  }

  async recentMonitorIncidents(port: string, monitorId: string): Promise<MonitorIncident[]> {
    const { incidents } = await this.get<{ incidents: MonitorIncident[] }>(
      `/api/v1/monitors/${encodeURIComponent(monitorId)}/incidents?include_acked=true&limit=10`
    )
    return incidents.filter(hit => hit.port === port && hit.monitor_id === monitorId).reverse()
  }

  readJournal(request: import('../shared/contracts').JournalRequest) {
    return readJournalPage(request, this.events.get(request.port) ?? [], this.status?.ports.find(p => p.config.port === request.port)?.daemon_epoch, path => this.get(path))
  }

  async agentHistory(port: string, ifNoneMatch?: string): ReturnType<DesktopBridge['agentHistory']> {
    const response = await fetch(`${this.endpoint}/api/v1/ports/${encodeURIComponent(port)}/agent-history`, {
      headers: ifNoneMatch ? { 'If-None-Match': ifNoneMatch } : undefined,
      signal: AbortSignal.timeout(8_000)
    })
    if (response.status === 304 && ifNoneMatch) return null
    if (!response.ok) throw new SerialHttpError(response.status, (await response.text()).trim())
    const history: AgentHistoryResponse = await response.json()
    return { ...history, etag: response.headers.get('etag') ?? undefined }
  }

  async commandEvidence(target: Parameters<import('../shared/contracts').DesktopBridge['commandEvidence']>[0]): Promise<TimelineEvent[]> {
    if (!Number.isSafeInteger(target.firstSeq) || !Number.isSafeInteger(target.throughSeq)
      || target.firstSeq < 1 || target.throughSeq < target.firstSeq || target.throughSeq - target.firstSeq >= 10000) {
      throw new Error('命令证据范围过大或无效，请使用 TUI 历史搜索查看；未显示不完整证据。')
    }
    const events: TimelineEvent[] = []
    let after = target.firstSeq - 1
    let bytes = 0
    while (after < target.throughSeq) {
      const query = new URLSearchParams({ epoch: target.epoch, after_seq: String(after), through_seq: String(target.throughSeq), limit_events: '1000', limit_bytes: String(1024 * 1024) })
      const page = await this.get<{ events: unknown[]; truncated: boolean; gaps: unknown[] }>(`/api/v1/ports/${encodeURIComponent(target.port)}/events?${query}`)
      if (page.gaps.length || !page.events.length) throw new Error('原始串口日志存在缺口，不能准确跳转到该命令。')
      for (const raw of page.events) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('命令证据格式无效')
        const event = normalizeTimelineEvent(raw as Record<string, unknown>)
        if (event.port !== target.port || event.daemon_epoch !== target.epoch || event.seq !== after + 1 || event.seq > target.throughSeq || event.kind === 'gap') {
          throw new Error('命令证据位置不连续，已停止跳转，未使用相似文本代替。')
        }
        bytes += Buffer.byteLength(JSON.stringify(raw), 'utf8')
        if (bytes > 16 * 1024 * 1024) throw new Error('该命令上下文超过读取上限，请使用 TUI 历史搜索；未显示部分证据。')
        events.push(event)
        after = event.seq
      }
      if (!page.truncated && after !== target.throughSeq) throw new Error('命令上下文尚未完整读取，未执行跳转。')
    }
    return events
  }

  async clearAgentHistory(port: string, ids?: string[]): Promise<import('../shared/contracts').AgentHistoryVisibility> {
    return await this.request(`/api/v1/ports/${encodeURIComponent(port)}/agent-history`, {
      method: 'POST', body: { run_ids: ids ?? null }
    }) as import('../shared/contracts').AgentHistoryVisibility
  }

  async agentRunEvents(record: import('../shared/contracts').AgentRunRecord): Promise<{ events: TimelineEvent[]; limited: boolean }> {
    const events: TimelineEvent[] = []
    const macroWrites = new Set<string>()
    let limited = false
    // Read non-RX events through a fixed snapshot boundary. This includes macro checkpoints,
    // capture receipts, BREAK and trigger lifecycle events without loading the whole terminal.
    const through = record.run.end_seq ?? record.through_seq
    for (const direction of ['tx', 'none']) {
      let after = Math.max(0, record.run.start_seq - 1)
      while (after < through) {
        const query = new URLSearchParams({ epoch: record.epoch, run_id: record.run.id, after_seq: String(after),
          through_seq: String(through), direction, limit_events: '1024', limit_bytes: String(2 * 1024 * 1024) })
        const page = await this.get<{ events: Record<string, unknown>[]; truncated: boolean; gaps: unknown[]; next_cursor?: { epoch: string; after_seq: number } }>(
          `/api/v1/ports/${encodeURIComponent(record.port)}/events?${query}`)
        limited ||= page.gaps.length > 0
        for (const raw of page.events) {
          const event = normalizeTimelineEvent(raw)
          if (!repeatedMacroWrite(event, macroWrites)) events.push(event)
        }
        if (!page.truncated) break
        const cursor = page.next_cursor
        if (!cursor || cursor.epoch !== record.epoch || !Number.isSafeInteger(cursor.after_seq) || cursor.after_seq <= after) { limited = true; break }
        after = cursor.after_seq
      }
    }
    return { events: events.sort((a, b) => a.seq - b.seq), limited }
  }

  private async refreshHumanHistory(publish = false): Promise<void> {
    try {
      if (this.humanHistory) {
        const page = await this.queryHumanHistory('', false, 1)
        if (this.stopped || this.status?.server_id !== page.server_id) return
        const prior = this.humanHistory
        if (prior?.server_id === page.server_id && (page.revision < prior.revision ||
            (page.revision === prior.revision && page.warning === prior.warning))) return
        const next = applyHistoryEntry(prior, page)
        if (next) {
          this.humanHistory = next
          if (publish) this.emit('human-history', page, true)
          return
        }
      }
      // Bootstrap, skipped revisions and index recovery need the authoritative window.
      const history = await this.queryHumanHistory()
      if (this.stopped || (this.status && history.server_id !== this.status.server_id)) return
      const previous = this.humanHistory
      if (previous?.server_id === history.server_id && (previous.revision > history.revision
        || (previous.revision === history.revision && previous.warning === history.warning))) return
      this.humanHistory = history
      if (publish) this.emit('human-history', history)
    } catch (error) {
      // An unavailable history must not disable the serial terminal itself.
      this.emit('notice', `人工历史暂不可用：${asError(error).message}`)
    }
  }

  async listMacros(query: MacroListQuery): Promise<MacroListResponse> {
    const parameters = new URLSearchParams()
    for (const [key, value] of Object.entries(query)) if (value !== undefined) parameters.set(key, String(value))
    return this.get<MacroListResponse>(`/api/v1/macros?${parameters}`)
  }

  async createSetup(brief: SetupBrief): Promise<SetupRequest> {
    return await this.request('/api/v1/setup/requests', { method: 'POST', body: brief }) as SetupRequest
  }

  readSetup(id: string): Promise<SetupRequest> {
    return this.get('/api/v1/setup/requests/' + encodeURIComponent(id))
  }

  async applySetup(id: string, revision: number): Promise<MacroDefinition> {
    const [task, { status, transport, profiles, families }] = await Promise.all([this.readSetup(id), this.loadConsistentConfiguration()])
    const changes = setupChanges(task, status.ports.map(p => p.config), profiles.profiles)
    if (!changes.alreadyBound && status.config_revision !== revision) return this.raiseConfigurationConflict()
    let existing: MacroDefinition | null | undefined
    try { existing = (await this.listMacros({ id: changes.macro.id, include_drafts: true })).definition }
    catch (error) { if (!(error instanceof SerialHttpError && error.status === 404)) throw error }
    if (existing && (existing.script !== changes.macro.script || existing.name !== changes.macro.name)) throw new Error('这个宏已经被编辑，请重新生成配置任务。')
    // A retry can resume an existing draft after a configuration revision conflict.
    const draft = existing ?? (await this.saveMacro({ ...changes.macro, shared: false })).definition
    if (!changes.alreadyBound) {
      try {
        await this.put('/api/v1/config/setup', { ports: changes.ports, transport_profiles: transport.profiles,
          model_profiles: changes.profiles, model_families: families.families, expected_revision: revision, source: 'human:desktop-setup' })
      } catch (error) { return this.recoverConfigurationConflict(error) }
    }
    const definition = draft.shared ? draft : (await this.saveMacro({ ...changes.macro, expected_revision: draft.revision })).definition
    await this.refresh()
    return definition
  }

  async saveMacro(definition: MacroSaveRequest): Promise<{ catalog_revision: number; definition: MacroDefinition }> {
    return await this.request('/api/v1/macros', { method: 'POST', body: definition }) as { catalog_revision: number; definition: MacroDefinition }
  }

  async runMacro(port: string, spec: MacroRunRequest): Promise<MacroExecution> {
    if (this.macroSessions.has(port) || this.macroStartingPorts.has(port)) throw new Error('该串口已有宏正在运行')
    const socket = this.readySocket
    if (!socket || socket !== this.socket) throw new Error('实时连接尚未建立')
    const configured = this.status?.ports.find((item) => item.config.port === port)
    if (!configured || configured.session_state !== 'online') throw new Error('串口尚未打开')
    if (configured.control && configured.control.owner.id !== this.actor?.id) {
      throw new Error('串口由其他人或 Agent 占用，请先在控制台结束当前任务并接管串口')
    }
    const owned = configured.control?.owner.id === this.actor?.id ? configured.control : undefined
    this.macroStartingPorts.add(port)
    const operationId = randomUUID()
    let lease: ControlLease | undefined
    let started = false
    try {
      const acquired = owned ? { lease: owned } : await this.control({
        type: 'acquire_control', request_id: randomUUID(), port, mode: 'queue', ttl_ms: 15_000
      }, socket) as { lease?: ControlLease }
      if (!acquired.lease) throw new Error('无法获得串口控制权，未运行宏')
      lease = acquired.lease
      let result: { type?: string; execution?: MacroExecution }
      try {
        result = await this.control({
          type: 'macro_start', request_id: randomUUID(), port, control_id: lease.id, fence: lease.fence,
          daemon_epoch: lease.epoch, generation: lease.generation, operation_id: operationId,
          expected_run_id: null, sequence_precondition: null, spec
        }, socket, { outcomeUncertainOnTransportLoss: true, outcomeUncertainErrorCodes: ['write_outcome_uncertain'] }) as typeof result
      } catch (error) {
        if (!(error instanceof HumanCommandOutcomeUncertainError)) throw error
        // The daemon execution id equals operation_id. Only observe that id;
        // never replay MacroStart when the acknowledgement may have been lost.
        const observed = await this.control({ type: 'macro_status', request_id: randomUUID(), port, execution_id: operationId }).catch(() => undefined) as { type?: string; execution?: MacroExecution } | undefined
        if (observed?.type !== 'macro_status' || observed.execution?.id !== operationId || observed.execution.daemon_epoch !== lease.epoch || observed.execution.generation !== lease.generation) {
          throw new Error(`宏启动结果无法确认（执行号 ${operationId}），未自动重试。请先查看串口记录并确认宏已停止。`)
        }
        result = { type: 'macro_started', execution: observed.execution }
      }
      if (result.type !== 'macro_started' || !result.execution) throw new Error('宏启动结果不明确，请查看串口记录，勿直接重试')
      started = true
      this.macroSessions.set(port, { operationId, lease, execution: result.execution, release: !owned, renewedAt: Date.now() })
      this.emit('macro', result.execution)
      this.scheduleMacroPoll(port)
      return result.execution
    } finally {
      this.macroStartingPorts.delete(port)
      if (!started && !owned && lease) await this.control({ type: 'release_control', request_id: randomUUID(), port, control_id: lease.id, fence: lease.fence }, socket).catch(() => undefined)
    }
  }

  async cancelMacro(port: string, executionId: string): Promise<MacroExecution> {
    const session = this.macroSessions.get(port)
    if (!session || session.execution.id !== executionId) throw new Error('该宏不属于当前 App 执行会话')
    const result = await this.control({
      type: 'macro_cancel', request_id: randomUUID(), port, execution_id: executionId,
      control_id: session.lease.id, fence: session.lease.fence
    }) as { type?: string; execution?: MacroExecution }
    if (result.type !== 'macro_cancelled' || !result.execution) throw new Error('后端未确认宏停止，请查看串口记录')
    session.execution = result.execution
    this.emit('macro', result.execution)
    return result.execution
  }

  private scheduleMacroPoll(port: string): void {
    const session = this.macroSessions.get(port)
    if (!session || this.stopped) return
    session.timer = setTimeout(() => { void this.pollMacro(port) }, 250)
  }

  private async pollMacro(port: string): Promise<void> {
    const session = this.macroSessions.get(port)
    if (!session || this.stopped) return
    try {
      const result = await this.control({ type: 'macro_status', request_id: randomUUID(), port, execution_id: session.execution.id }) as { type?: string; execution?: MacroExecution }
      if (result.type !== 'macro_status' || !result.execution) throw new Error('后端未返回宏执行状态')
      session.execution = result.execution
      this.emit('macro', result.execution)
      if (['running', 'stopping'].includes(result.execution.status) && Date.now() - session.renewedAt >= 3_000) {
        const renewed = await this.control({
          type: 'renew_control', request_id: randomUUID(), port, control_id: session.lease.id,
          fence: session.lease.fence, ttl_ms: session.release ? 15_000 : 60_000
        }) as { lease?: ControlLease }
        if (!renewed.lease) throw new Error('宏控制权续租失败')
        session.lease = renewed.lease
        session.renewedAt = Date.now()
      }
      if (['running', 'stopping'].includes(result.execution.status)) this.scheduleMacroPoll(port)
      else {
        this.macroSessions.delete(port)
        if (session.release && result.execution.status !== 'interrupted_by_user') await this.control({ type: 'release_control', request_id: randomUUID(), port, control_id: session.lease.id, fence: session.lease.fence }).catch(() => undefined)
      }
    } catch (error) {
      this.macroSessions.delete(port)
      this.emit('macro', { ...session.execution, outcome_uncertain: true, message: `无法确认最新执行结果：${asError(error).message}。请先查看串口，勿直接重跑。` })
    }
  }

  private async sendHumanBytes(port: string, data: Buffer, input?: { command: string }, traceId?: string): Promise<InputSendTiming | undefined> {
    const socket = this.readySocket
    if (!socket || this.socket !== socket || socket.readyState !== WebSocket.OPEN) {
      throw new Error('实时连接尚未建立')
    }
    const configured = this.status?.ports.find((item) => item.config.port === port)
    if (!configured) throw new Error(`未找到串口 ${port}`)
    const sentAt = traceId ? performance.timeOrigin + performance.now() : 0
    if (traceId) this.inputTraces.start(traceId, configured, sentAt)
    const result = await this.control(buildHumanCommandMessage({
      requestId: randomUUID(),
      operationId: traceId || randomUUID(),
      port,
      expectedGeneration: configured.generation,
      data: data.toString('base64'),
      input
    }), socket, {
      outcomeUncertainOnTransportLoss: true,
      outcomeUncertainErrorCodes: ['write_outcome_uncertain']
    }).catch(error => {
      if (traceId) this.inputTraces.cancel(traceId)
      throw error
    }) as HumanCommandAccepted
    const timing = traceId ? { sentAt, acceptedAt: performance.timeOrigin + performance.now() } : undefined
    if (result?.type !== 'human_command_accepted') {
      if (traceId) this.inputTraces.cancel(traceId)
      throw new HumanCommandOutcomeUncertainError('后端返回了未知的人工命令结果')
    }
    if (result.mode === 'cooperative') {
      this.emit('notice', '人工命令已介入 Agent Run；Agent 必须先读取最新串口输出后才能继续。')
    }
    return timing
  }

  async changeControl(port: string, action: ManualControlAction): Promise<void> {
    const socket = this.readySocket
    const slot = this.status?.ports.find(item => item.config.port === port)
    if (!socket || !this.actor || !slot || slot.session_state !== 'online') throw new Error('串口尚未连接')
    if (this.macroStartingPorts.has(port) || this.macroSessions.has(port)) throw new Error('请先结束本机正在运行的宏')
    const request = { port, request_id: randomUUID() }
    if (action.type === 'release') {
      const lease = slot.control
      if (!lease || lease.owner.id !== this.actor.id || lease.id !== action.control_id || lease.fence !== action.fence) {
        throw new Error('串口的控制权已变更，请查看最新状态')
      }
      await this.control({ ...request, type: 'release_control', control_id: lease.id, fence: lease.fence }, socket)
      if (this.manualRenewals.get(port)?.leaseId === lease.id) this.clearManualRenewal(port)
    } else {
      if (action.type !== 'acquire' && action.type !== 'takeover') throw new Error('未知的串口控制操作')
      if (action.type === 'takeover' && !this.status?.guarded_run_takeover_supported) throw new Error('请将串口后端 seriald 升级至 0.9.11 或更新版本后再接管')
      const message = action.type === 'acquire'
        ? { type: 'acquire_control', mode: 'queue' }
        : { type: 'takeover_run', expected: { run_id: action.run_id, control_id: action.control_id, fence: action.fence } }
      const result = await this.control({ ...request, ...message, ttl_ms: 60_000 }, socket) as { type: string; lease?: ControlLease }
      if (result.type !== 'control_granted' || !result.lease) throw new Error('未获得串口控制权，请刷新串口状态')
      if (this.readySocket === socket) this.scheduleManualRenewal(port, result.lease, socket)
    }
    this.activityRevision++
    this.scheduleActivityRefresh(0)
  }

  private clearManualRenewal(port: string): void {
    clearTimeout(this.manualRenewals.get(port)?.timer)
    this.manualRenewals.delete(port)
  }

  private scheduleManualRenewal(port: string, lease: ControlLease, socket: WebSocket): void {
    this.clearManualRenewal(port)
    const timer = setTimeout(async () => {
      try {
        await this.control({ type: 'renew_control', request_id: randomUUID(), port, control_id: lease.id, fence: lease.fence, ttl_ms: 60_000 }, socket)
        if (this.readySocket === socket && this.manualRenewals.get(port)?.timer === timer) this.scheduleManualRenewal(port, lease, socket)
      } catch {
        if (this.manualRenewals.get(port)?.timer === timer) this.clearManualRenewal(port)
        this.scheduleActivityRefresh(0)
      }
    }, 20_000)
    this.manualRenewals.set(port, { leaseId: lease.id, timer })
  }

  async decideRunStart(port: string, approvalId: string, decision: RunStartDecision): Promise<void> {
    const configured = this.status?.ports.find((item) => item.config.port === port)
    const approval = configured?.pending_run_start
    if (!configured || !approval || approval.id !== approvalId || !isApprovalActionable(configured, approval, this.actor)) {
      throw new Error('该 Run 启动审批已失效，请等待最新状态')
    }
    const result = await this.control(buildRunStartDecisionMessage(
      randomUUID(),
      port,
      approvalId,
      decision
    )) as { type?: string; approval_id?: string }
    if (![
      'run_start_granted',
      'run_start_denied',
      'run_start_timed_out',
      'run_start_cancelled'
    ].includes(String(result?.type))) throw new Error('后端返回了未知的 Run 启动审批结果')
    if (configured.pending_run_start?.id === approvalId) configured.pending_run_start = null
    this.emit('snapshot', configured)
  }

  async stop(): Promise<void> {
    for (const port of this.manualRenewals.keys()) this.clearManualRenewal(port)
    for (const session of this.macroSessions.values()) if (session.timer) clearTimeout(session.timer)
    this.macroSessions.clear()
    this.macroStartingPorts.clear()
    if (this.historyRefreshTimer) clearTimeout(this.historyRefreshTimer)
    this.historyRefreshTimer = undefined
    clearTimeout(this.activityTimer)
    this.stopped = true
    this.historyRead.abort()
    this.connectionVersion += 1
    this.reconnectLoop.cancel()
    const socket = this.socket
    this.socket = undefined
    this.readySocket = undefined
    if (socket?.readyState === WebSocket.OPEN) {
      socket.close()
    } else if (socket && socket.readyState !== WebSocket.CLOSED) {
      socket.terminate()
    }
    const error = new Error('实时连接已关闭')
    if (socket) this.rejectSocketHandshake(socket, error)
    this.rejectPending(error)
    this.inputTraces.clear()
    this.actor = undefined
  }

  private async loadHistory(configured: PortSnapshot, signal: AbortSignal): Promise<void> {
    let after = Math.max(0, configured.head_seq - 4_000)
    const query = new URLSearchParams({
      epoch: configured.daemon_epoch,
      after_seq: String(after),
      through_seq: String(configured.head_seq),
      limit_events: '4000',
      limit_bytes: String(2 * 1024 * 1024)
    })
    const port = configured.config.port
    const history: TimelineEvent[] = []
    let gaps = false
    while (after < configured.head_seq) {
      query.set('after_seq', String(after))
      const page = await this.request(`/api/v1/ports/${encodeURIComponent(port)}/events?${query}`, { signal }) as EventQueryResponse
      for (const raw of page.events) {
        const event = normalizeTimelineEvent(raw)
        if (event.port !== port || event.daemon_epoch !== configured.daemon_epoch || event.seq > configured.head_seq || event.seq <= after) {
          throw new Error(`串口 ${port} 的历史响应跨越了后端周期或查询边界`)
        }
        history.push(event)
      }
      gaps ||= !!page.gaps?.length
      if (!page.truncated) break
      const cursor = page.next_cursor
      if (!cursor || cursor.epoch !== configured.daemon_epoch || !Number.isSafeInteger(cursor.after_seq) || cursor.after_seq <= after) {
        throw new Error('历史分页没有返回有效的后续位置')
      }
      after = cursor.after_seq
    }
    if (signal.aborted || !this.status?.ports.some(item => item.config.port === port && item.daemon_epoch === configured.daemon_epoch)) return
    if (gaps) this.emit('notice', `${port} 的历史记录存在缺口`)
    const live = this.events.get(port) ?? []
    const known = new Set(live.map(event => event.seq))
    const missing = history.filter(event => !known.has(event.seq) && (live.length < 12_000 || event.seq >= live[0].seq))
    if (missing.length) {
      this.events.set(port, [...missing, ...live].sort((a,b) => a.seq - b.seq).slice(-12_000))
      this.emit('port-history', { type: 'port-history', port, epoch: configured.daemon_epoch, events: missing })
    }
  }

  private async openSocket(version = this.connectionVersion, initial = false): Promise<void> {
    if (!this.status || this.stopped) return
    const expectedStatus = this.status
    const socket = new WebSocket(this.endpoint.replace(/^http/, 'ws') + '/api/v1/ws')
    socket.binaryType = 'nodebuffer'
    this.socket = socket
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => finish(new Error('实时连接超时')), SOCKET_HANDSHAKE_TIMEOUT_MS)
        const onOpen = (): void => finish()
        const onError = (error: Error): void => finish(error)
        const onClose = (): void => finish(new Error('实时连接在握手前关闭'))
        const finish = (error?: Error): void => {
          clearTimeout(timer)
          socket.off('open', onOpen)
          socket.off('error', onError)
          socket.off('close', onClose)
          if (error) reject(error)
          else resolve()
        }
        socket.once('open', onOpen)
        socket.once('error', onError)
        socket.once('close', onClose)
      })

      if (this.stopped || version !== this.connectionVersion || this.socket !== socket) {
        throw new Error('实时连接握手已取消')
      }
      socket.on('message', (data) => this.onSocketMessage(socket, Buffer.from(data as Buffer)))
      socket.on('close', () => this.onSocketClose(socket))
      socket.on('error', (error) => {
        this.emit('error', error)
        if (this.readySocket !== socket) {
          const failure = asError(error)
          this.rejectSocketHandshake(socket, failure)
          this.rejectPending(failure)
        }
      })

      const helloRequestId = randomUUID()
      const welcome = this.waitForWelcome(socket, expectedStatus)
      const helloResult = this.control({
        type: 'hello',
        request_id: helloRequestId,
        protocol_version: SERIAL_PROTOCOL_VERSION,
        client_name: 'serial-platform-desktop',
        actor_kind: 'human'
      }, socket)
      const [actor, accepted] = await withTimeout(
        Promise.all([welcome, helloResult]),
        SOCKET_HANDSHAKE_TIMEOUT_MS,
        '后端未确认 Hello'
      )
      const acceptedActor = actorValue((accepted as Record<string, unknown>)?.actor)
      if ((accepted as Record<string, unknown>)?.type !== 'hello_accepted' || acceptedActor?.id !== actor.id) {
        throw new Error('后端返回了与 Welcome 不一致的 Hello 结果')
      }
      if (this.status !== expectedStatus) throw new Error('后端状态在实时握手期间发生变化')

      const subscriptions = expectedStatus.ports.map((configured) => ({
        port: configured.config.port,
        cursor: initial && !this.events.get(configured.config.port)?.length
          ? { epoch: configured.daemon_epoch, after_seq: Math.max(0, configured.head_seq - 1000, (configured.ring_oldest_seq ?? 1) - 1) }
          : this.authoritativeCursor(configured),
        tail_events: 1000
      }))
      const attachResult = await withTimeout(this.control({
        type: 'attach',
        request_id: randomUUID(),
        subscriptions
      }, socket), SOCKET_HANDSHAKE_TIMEOUT_MS, '后端未确认 Attach') as Record<string, unknown>
      const attached = Array.isArray(attachResult?.ports)
        ? attachResult.ports.map(String).sort()
        : undefined
      const expectedPorts = subscriptions.map((subscription) => subscription.port).sort()
      if (attachResult?.type !== 'attached' || !attached || !sameStrings(attached, expectedPorts)) {
        throw new Error('后端未确认完整的权威端口订阅')
      }
      if (
        this.stopped
        || version !== this.connectionVersion
        || this.socket !== socket
        || this.status !== expectedStatus
      ) {
        throw new Error('实时连接握手已取消')
      }
      this.actor = actor
      this.readySocket = socket
      this.scheduleActivityRefresh(50)
      this.emit('snapshot')
      this.emit('connected')
    } catch (error) {
      const failure = asError(error)
      if (this.socket === socket) this.socket = undefined
      if (this.readySocket === socket) this.readySocket = undefined
      this.actor = undefined
      this.rejectSocketHandshake(socket, failure)
      this.rejectPending(failure)
      socket.removeAllListeners()
      socket.on('error', () => undefined)
      if (socket.readyState !== WebSocket.CLOSED) socket.terminate()
      throw failure
    }
  }

  private onSocketMessage(socket: WebSocket, data: Buffer): void {
    if (this.socket !== socket) return
    try {
      const frame = decodeFrame(data)
      if (frame.kind === 'timeline') {
        this.appendEvent(frame.event)
        return
      }
      this.handleControl(socket, frame.message)
    } catch (error) {
      const failure = asError(error)
      this.emit('error', failure)
      if (this.readySocket === socket) socket.terminate()
      else {
        this.rejectSocketHandshake(socket, failure)
        this.rejectPending(failure)
        socket.terminate()
      }
    }
  }

  private handleControl(socket: WebSocket, message: WireControl): void {
    if (message.type === 'welcome') {
      const pending = this.pendingWelcome
      if (!pending || pending.socket !== socket) throw new Error('后端发送了非预期的 Welcome')
      const actor = actorValue(message.actor)
      if (
        message.protocol_version !== SERIAL_PROTOCOL_VERSION
        || message.server_id !== pending.expectedServerId
        || message.daemon_epoch !== pending.expectedDaemonEpoch
        || actor?.kind !== 'human'
      ) {
        throw new Error('WebSocket Welcome 与已验证的后端身份不一致')
      }
      this.pendingWelcome = undefined
      pending.resolve(actor)
      return
    }
    if (message.type === 'snapshot') {
      const configured = message.port as PortSnapshot
      this.assertSnapshotIdentity(configured)
      if (this.status) {
        const index = this.status.ports.findIndex((item) => item.config.port === configured.config.port)
        if (index >= 0) this.status.ports[index] = configured
      }
      this.emit('snapshot', configured)
      return
    }
    if (message.type === 'timeline') {
      const event = normalizeTimelineEvent({
        ...(message.event as Record<string, unknown>),
        replay: message.replay
      })
      this.assertTimelineIdentity(event)
      this.appendEvent(event)
      return
    }
    if (message.type === 'result') {
      const requestId = String(message.request_id ?? '')
      const result = message.result as Record<string, unknown>
      const pending = this.pending.get(requestId)
      this.pending.delete(requestId)
      pending?.resolve(result)
      return
    }
    if (message.type === 'error') {
      const requestId = message.request_id ? String(message.request_id) : undefined
      const code = message.code ? String(message.code) : undefined
      const error = new SerialCommandError(
        String(message.message ?? '后端拒绝请求'),
        code,
        Boolean(message.retryable)
      )
      if (requestId) {
        const pending = this.pending.get(requestId)
        this.pending.delete(requestId)
        if (pending) {
          pending.reject(code && pending.outcomeUncertainErrorCodes.includes(code)
            ? new HumanCommandOutcomeUncertainError(error.message)
            : error)
        }
        else throw error
      } else {
        throw error
      }
      return
    }
    if (message.type === 'gap' || message.type === 'lagged') {
      this.inputTraces.clear(typeof message.port === 'string' ? message.port : undefined)
      this.emit('notice', `${String(message.port)} 的实时记录存在缺口`)
    }
  }

  private appendEvent(event: TimelineEvent): void {
    this.assertTimelineIdentity(event)
    let items = this.events.get(event.port) ?? []
    if (items.length && items[0].daemon_epoch !== event.daemon_epoch) {
      items = []
    }
    const last = items.at(-1)
    if (last && last.seq >= event.seq) return
    if (last && last.seq + 1 < event.seq && !event.replay) this.inputTraces.clear(event.port)
    const observation = this.inputTraces.observe(event)
    // Only a complete, nonempty human line can change seriald's command history.
    const command = event.metadata.human_line_input
    if (!event.replay && event.kind === 'tx' && event.actor?.kind === 'human' && event.metadata.partial !== true
      && typeof command === 'string' && command.length > 0 && !this.historyRefreshTimer) {
      this.historyRefreshTimer = setTimeout(() => {
        this.historyRefreshTimer = undefined
        if (!this.stopped) void this.refreshHumanHistory(true)
      }, 150)
    }
    items.push(event)
    if (items.length > 12_000) items.splice(0, items.length - 12_000)
    this.events.set(event.port, items)
    if (!event.replay) this.observeTimelineState(event)
    this.emit('timeline', observation ? { ...event, inputObservation: observation } : event)
  }

  // Attach supplies a snapshot, then the live stream carries timeline events.
  // Read the authoritative lease/Run after a transition. A Human-read
  // acknowledgement can change the gate without adding another timeline event.
  private scheduleActivityRefresh(delay: number): void {
    const socket = this.readySocket
    if (!socket || this.activityRequest === socket || this.stopped) return
    clearTimeout(this.activityTimer)
    this.activityTimer = setTimeout(() => void this.refreshActivity(socket), delay)
  }

  private async refreshActivity(socket: WebSocket): Promise<void> {
    const status = this.status
    if (!status || this.readySocket !== socket || this.stopped) return
    this.activityRequest = socket
    const revision = this.activityRevision
    let retry = false
    try {
      const next = await this.get<StatusResponse>('/api/v1/status')
      if (this.readySocket !== socket || this.status !== status || revision !== this.activityRevision
        || next.server_id !== status.server_id || next.daemon_epoch !== status.daemon_epoch) return
      for (const port of next.ports) {
        const index = status.ports.findIndex((item) => item.config.port === port.config.port)
        const previous = status.ports[index]
        if (!previous || port.daemon_epoch !== previous.daemon_epoch || port.head_seq < previous.head_seq) continue
        const waiting = port.run_context && port.run_context.revision > port.run_context.acknowledged_revision
        retry ||= Boolean(waiting)
        if (isDeepStrictEqual(previous, port)) continue
        status.ports[index] = port
        this.emit('snapshot', port)
      }
    } catch { retry = true }
    finally {
      if (this.activityRequest === socket) this.activityRequest = undefined
      if (this.readySocket === socket) {
        if (revision !== this.activityRevision) this.scheduleActivityRefresh(0)
        else if (retry) this.scheduleActivityRefresh(1000)
      }
    }
  }

  private observeTimelineState(event: TimelineEvent): void {
    const configured = this.status?.ports.find((item) => item.config.port === event.port)
    if (!configured) return
    if (/^(control_|run_|serial_|port_)/.test(event.kind) || event.metadata.cooperative === true) {
      this.activityRevision++
      this.scheduleActivityRefresh(40)
    }
    if (event.kind === 'run_start_requested') {
      const approval = pendingRunStartApproval(event.metadata.approval)
      if (approval) {
        configured.pending_run_start = approval
        this.emit('snapshot', configured)
      }
      return
    }
    if ([
      'run_start_approved',
      'run_start_denied',
      'run_start_timed_out',
      'run_start_cancelled'
    ].includes(event.kind)) {
      const approvalId = typeof event.metadata.approval_id === 'string'
        ? event.metadata.approval_id
        : pendingRunStartApproval(event.metadata.approval)?.id
      if (!approvalId || configured.pending_run_start?.id === approvalId) {
        configured.pending_run_start = null
        this.emit('snapshot', configured)
      }
    }
  }

  private reconcileEventEpochs(next: StatusResponse): void {
    for (const configured of next.ports) {
      if (configured.daemon_epoch !== next.daemon_epoch) {
        throw new Error(`串口 ${configured.config.port} 的 snapshot 与后端周期不一致`)
      }
    }
    const previous = this.status
    if (
      previous
      && (previous.server_id !== next.server_id || previous.daemon_epoch !== next.daemon_epoch)
    ) {
      this.events.clear()
    }
    const configuredPorts = new Set(next.ports.map((configured) => configured.config.port))
    for (const port of this.events.keys()) {
      if (!configuredPorts.has(port)) this.events.delete(port)
    }
    for (const configured of next.ports) {
      const items = this.events.get(configured.config.port)
      if (items?.some((event) => event.daemon_epoch !== configured.daemon_epoch)) {
        this.events.delete(configured.config.port)
      }
    }
  }

  private authoritativeCursor(configured: PortSnapshot): { epoch: string; after_seq: number } {
    let items = this.events.get(configured.config.port)
    if (items?.some((event) => event.daemon_epoch !== configured.daemon_epoch)) {
      this.events.delete(configured.config.port)
      items = undefined
    }
    const seq = items?.at(-1)?.seq
    return {
      epoch: configured.daemon_epoch,
      after_seq: typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0 ? seq : 0
    }
  }

  private assertSnapshotIdentity(configured: PortSnapshot): void {
    if (!configured?.config?.port || !this.status) throw new Error('后端发送了无效的端口 snapshot')
    if (configured.daemon_epoch !== this.status.daemon_epoch) {
      throw new Error(`串口 ${configured.config.port} 的 snapshot 来自另一后端周期`)
    }
  }

  private assertTimelineIdentity(event: TimelineEvent): void {
    if (!this.status || event.daemon_epoch !== this.status.daemon_epoch) {
      throw new Error(`串口 ${event.port} 的 timeline 来自另一后端周期`)
    }
    const configured = this.status.ports.find((item) => item.config.port === event.port)
    if (configured && event.daemon_epoch !== configured.daemon_epoch) {
      throw new Error(`串口 ${event.port} 的 timeline 与权威 snapshot 周期不一致`)
    }
  }

  private waitForWelcome(socket: WebSocket, expected: StatusResponse): Promise<Actor> {
    if (this.pendingWelcome) throw new Error('已有未完成的 WebSocket Welcome')
    return new Promise((resolve, reject) => {
      this.pendingWelcome = {
        socket,
        expectedServerId: expected.server_id,
        expectedDaemonEpoch: expected.daemon_epoch,
        resolve,
        reject
      }
    })
  }

  private rejectSocketHandshake(socket: WebSocket, error: Error): void {
    if (this.pendingWelcome?.socket !== socket) return
    const pending = this.pendingWelcome
    this.pendingWelcome = undefined
    pending.reject(error)
  }

  private control(
    message: WireControl,
    socket = this.socket,
    options: {
      outcomeUncertainOnTransportLoss?: boolean
      outcomeUncertainErrorCodes?: readonly string[]
    } = {}
  ): Promise<unknown> {
    if (!socket || this.socket !== socket || socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('实时连接尚未建立'))
    }
    const requestId = String(message.request_id)
    return new Promise((resolve, reject) => {
      const outcomeUncertainOnTransportLoss = Boolean(options.outcomeUncertainOnTransportLoss)
      this.pending.set(requestId, {
        resolve,
        reject,
        outcomeUncertainOnTransportLoss,
        outcomeUncertainErrorCodes: options.outcomeUncertainErrorCodes ?? []
      })
      socket.send(encodeControl(message), (error) => {
        if (!error) return
        this.pending.delete(requestId)
        reject(outcomeUncertainOnTransportLoss
          ? new HumanCommandOutcomeUncertainError(asError(error).message)
          : error)
      })
    })
  }

  private async reconnectSocket(): Promise<void> {
    for (const port of this.manualRenewals.keys()) this.clearManualRenewal(port)
    this.connectionVersion += 1
    this.reconnectLoop.cancel()
    const socket = this.socket
    this.socket = undefined
    this.readySocket = undefined
    if (socket) socket.close()
    const error = new Error('配置已更新，正在重建实时连接')
    if (socket) this.rejectSocketHandshake(socket, error)
    this.rejectPending(error)
    this.inputTraces.clear()
    this.actor = undefined
    try {
      await this.openSocket(this.connectionVersion)
    } catch (error) {
      if (!this.stopped) this.reconnectLoop.schedule()
      throw error
    }
  }

  private onSocketClose(socket: WebSocket): void {
    if (this.stopped || this.socket !== socket) return
    for (const port of this.manualRenewals.keys()) this.clearManualRenewal(port)
    const wasReady = this.readySocket === socket
    this.socket = undefined
    if (wasReady) this.readySocket = undefined
    const error = new Error('实时连接中断')
    this.rejectSocketHandshake(socket, error)
    this.rejectPending(error)
    this.inputTraces.clear()
    this.actor = undefined
    if (wasReady) {
      this.emit('disconnected')
      this.emit('snapshot')
    }
    this.reconnectLoop.schedule()
  }

  private async reconnectAttempt(): Promise<void> {
    const version = this.connectionVersion
    await this.refresh()
    if (this.stopped || version !== this.connectionVersion) return
    await this.openSocket(version)
  }

  private rejectPending(error: Error): void {
    for (const pending of this.pending.values()) {
      pending.reject(pending.outcomeUncertainOnTransportLoss
        ? new HumanCommandOutcomeUncertainError(error.message)
        : error)
    }
    this.pending.clear()
  }

  private async loadConsistentConfiguration(): Promise<ConfigurationSnapshot> {
    for (let attempt = 0; attempt < CONFIGURATION_SNAPSHOT_ATTEMPTS; attempt += 1) {
      const [status, transport, profiles, families] = await Promise.all([
        this.get<StatusResponse>('/api/v1/status'),
        this.get<ProfileList<TransportProfile>>('/api/v1/config/transport-profiles'),
        this.get<ProfileList<ModelProfile>>('/api/v1/config/model-profiles'),
        this.get<FamilyList>('/api/v1/config/model-families')
      ])
      const revision = status.config_revision
      if (
        transport.config_revision === revision
        && profiles.config_revision === revision
        && families.config_revision === revision
      ) {
        return { status, transport, profiles, families }
      }
    }
    throw new Error('后端配置正在持续变化，无法获取一致快照，请重试')
  }

  private async recoverConfigurationConflict(error: unknown): Promise<never> {
    if (!(error instanceof SerialHttpError) || error.status !== 409) throw error
    return this.raiseConfigurationConflict()
  }

  private async raiseConfigurationConflict(): Promise<never> {
    try {
      await this.refresh()
    } catch (refreshError) {
      const detail = refreshError instanceof Error ? refreshError.message : String(refreshError)
      throw new ConfigurationConflictError(`配置已被其他操作更新，自动刷新失败：${detail}`)
    }
    throw new ConfigurationConflictError('配置已被其他操作更新，App 已刷新到最新内容，请重新确认后保存')
  }

  private async get<T>(path: string): Promise<T> {
    return this.request(path) as Promise<T>
  }

  private async put<T = unknown>(path: string, body: unknown): Promise<T> {
    return this.request(path, { method: 'PUT', body }) as Promise<T>
  }

  private async request(
    path: string,
    options: { method?: string; body?: unknown; timeout?: number; signal?: AbortSignal } = {}
  ): Promise<unknown> {
    const response = await fetch(`${this.endpoint}${path}`, {
      method: options.method ?? 'GET',
      headers: options.body ? { 'content-type': 'application/json' } : undefined,
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: options.signal ?? AbortSignal.timeout(options.timeout ?? 8_000)
    })
    if (!response.ok) {
      const detail = (await response.text()).trim()
      throw new SerialHttpError(response.status, detail)
    }
    return response.json()
  }
}

function pendingRunStartApproval(value: unknown): PendingRunStartApproval | undefined {
  if (!value || typeof value !== 'object') return undefined
  const approval = value as Record<string, unknown>
  const requester = actorValue(approval.requester)
  const requiredApprover = actorValue(approval.required_approver)
  if (
    typeof approval.id !== 'string'
    || typeof approval.port !== 'string'
    || typeof approval.label !== 'string'
    || typeof approval.daemon_epoch !== 'string'
    || typeof approval.expected_control_id !== 'string'
    || !requester
    || !requiredApprover
  ) return undefined
  return {
    id: approval.id,
    port: approval.port,
    requester,
    required_approver: requiredApprover,
    label: approval.label,
    metadata: approval.metadata && typeof approval.metadata === 'object'
      ? approval.metadata as Record<string, unknown>
      : {},
    control_ttl_ms: finiteNumber(approval.control_ttl_ms),
    daemon_epoch: approval.daemon_epoch,
    generation: finiteNumber(approval.generation),
    expected_control_id: approval.expected_control_id,
    expected_fence: finiteNumber(approval.expected_fence),
    requested_wall_time_ns: finiteNumber(approval.requested_wall_time_ns),
    expires_wall_time_ns: finiteNumber(approval.expires_wall_time_ns)
  }
}

function actorValue(value: unknown): Actor | undefined {
  if (!value || typeof value !== 'object') return undefined
  const actor = value as Record<string, unknown>
  if (
    typeof actor.id !== 'string'
    || typeof actor.label !== 'string'
    || !['human', 'agent', 'script', 'system'].includes(String(actor.kind))
  ) return undefined
  return { id: actor.id, label: actor.label, kind: actor.kind as Actor['kind'] }
}

function finiteNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs)
      })
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function sameStrings(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

export function buildHumanCommandMessage(value: {
  requestId: string
  operationId: string
  port: string
  expectedGeneration: number
  data: string
  input?: { command: string }
}): WireControl {
  return {
    type: 'send_human_command',
    request_id: value.requestId,
    port: value.port,
    expected_generation: value.expectedGeneration,
    data: value.data,
    operation_id: value.operationId,
    description: null,
    ...(value.input ? { input: value.input } : {})
  }
}

export function buildRunStartDecisionMessage(
  requestId: string,
  port: string,
  approvalId: string,
  decision: RunStartDecision
): WireControl {
  return {
    type: 'decide_run_start',
    request_id: requestId,
    port,
    approval_id: approvalId,
    decision
  }
}

export function assertCompatibleProtocol(actual: number): void {
  if (actual !== SERIAL_PROTOCOL_VERSION) {
    throw new Error(
      `组件协议不兼容：App 需要 v${SERIAL_PROTOCOL_VERSION}，后端提供 v${actual}。请使用同一版本的 serial 与 App。`
    )
  }
}

export function parseSerialdHealth(value: unknown): SerialdHealthIdentity {
  if (!value || typeof value !== 'object') throw new Error('后端健康响应格式无效')
  const health = value as Record<string, unknown>
  if (health.status !== 'ok') throw new Error(`后端健康状态无效：${String(health.status)}`)
  if (!validUuid(health.server_id) || !validUuid(health.daemon_epoch)) {
    throw new Error('后端健康响应缺少有效的服务身份')
  }
  if (typeof health.protocol_version !== 'number') {
    throw new Error('后端健康响应缺少组件协议版本')
  }
  assertCompatibleProtocol(health.protocol_version)
  return {
    serverId: health.server_id,
    daemonEpoch: health.daemon_epoch,
    protocolVersion: health.protocol_version
  }
}

export function serialdIdentityMatches(
  actual: SerialdHealthIdentity,
  expected: SerialdHealthIdentity
): boolean {
  return actual.protocolVersion === expected.protocolVersion
    && actual.serverId === expected.serverId
    && actual.daemonEpoch === expected.daemonEpoch
}

function validUuid(value: unknown): value is string {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
}

export function contentAddressedTransportProfile(port: string, profile: TransportProfile): TransportProfile {
  const settings = transportSettings(profile)
  const hash = createHash('sha256').update(JSON.stringify(settings)).digest('hex').slice(0, 10)
  return { ...profile, name: `${transportCandidatePrefix(port)}${hash}` }
}

export function stageTransportCatalog(
  port: string,
  profile: TransportProfile,
  catalog: TransportProfile[],
  bound: Set<string | null | undefined>
): { selected: TransportProfile; profiles: TransportProfile[] } {
  const prefix = transportCandidatePrefix(port)
  const retained = catalog.filter((item) => !item.name.startsWith(prefix) || bound.has(item.name))
  const candidate = contentAddressedTransportProfile(port, profile)
  const selected = retained.find((item) => sameTransportSettings(item, candidate)) ?? candidate
  const profiles = retained.some((item) => item.name === selected.name) ? retained : [...retained, selected]
  return { selected, profiles }
}

export function configuredPortFromDraft(
  draft: SerialConfigurationDraft,
  transportProfile: string,
  existing?: PortSnapshot['config']
): PortSnapshot['config'] {
  const modelProfile = draft.modelProfile ?? null
  const modelFamily = draft.modelFamily ?? null
  const modelName = modelFamily === null
    ? null
    : draft.modelName !== undefined
      ? draft.modelName
      : existing?.model_family === modelFamily
        ? existing.model_name ?? null
        : null
  return {
    port: draft.port,
    enabled: draft.enabled,
    transport_profile: transportProfile,
    model_profile: modelProfile,
    model_family: modelFamily,
    model_name: modelName
  }
}

function transportCandidatePrefix(port: string): string {
  const safePort = port.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'port'
  return `desktop-${safePort}-`
}

function sameTransportSettings(left: TransportProfile, right: TransportProfile): boolean {
  return JSON.stringify(transportSettings(left)) === JSON.stringify(transportSettings(right))
}

function sameProfileCatalog(left: TransportProfile[], right: TransportProfile[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function transportSettings(profile: TransportProfile): Omit<TransportProfile, 'name'> {
  const { name: _name, ...settings } = profile
  return settings
}
