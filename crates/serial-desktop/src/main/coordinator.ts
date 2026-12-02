import type {
  DesktopEvent,
  DesktopPreferences,
  DesktopSnapshot,
  HumanCommandHistory,
  HumanCommandSubmission,
  MacroListQuery,
  MacroSaveRequest,
  MacroRunRequest,
  MacroExecution,
  ModelFamily,
  ModelProfile,
  PortSnapshot,
  RunStartDecision,
  ManualControlAction,
  SerialConfigurationDraft,
  TimelineEvent
} from '../shared/contracts'
import { createQaSnapshot } from '../shared/qa-fixture'
import { createOfflineSnapshot } from '../shared/offline-snapshot'
import { LocalService } from './local-service'
import {
  ConfigurationConflictError,
  HumanCommandOutcomeUncertainError,
  SerialClient,
  serialdIdentityMatches,
  type ServerData
} from './serial-client'
import { canTryLocalStartup, selectLocalEndpoint, type DiscoveredSeriald } from './service-command'
import { SettingsStore } from './settings'
import {
  recoverConcurrentWinner,
  startAndVerifyService,
  waitForOwnedServiceIdentity
} from './service-startup'

export class DesktopCoordinator {
  private readonly emit: (event: DesktopEvent) => void
  private readonly settings = new SettingsStore()
  private readonly service: LocalService
  private preferences?: DesktopPreferences
  private initialSnapshot?: Promise<DesktopSnapshot>
  private client?: SerialClient
  private connection: DesktopSnapshot['connection'] = 'offline'
  private connectionMessage = '尚未连接'
  private qaMode: boolean
  private qaTheme?: 'dark' | 'light'

  constructor(emit: (event: DesktopEvent) => void, qaMode = false, qaTheme?: 'dark' | 'light') {
    let pending: TimelineEvent[] = []
    let timer: ReturnType<typeof setTimeout> | undefined
    let lastBatch = -Infinity
    const awaitingInput = new Set<string>()
    const flush = () => {
      clearTimeout(timer)
      timer = undefined
      if (!pending.length) return
      lastBatch = performance.now()
      emit({ type: 'timeline-batch', events: pending })
      pending = []
    }
    this.emit = event => {
      if (event.type === 'timeline') {
        const entry = event.event
        const humanWrite = !entry.replay && entry.direction === 'tx' && entry.actor?.kind === 'human'
        pending.push(entry)
        if (humanWrite) awaitingInput.add(entry.port)
        // The terminal displays RX. Give a short reply a chance to share its
        // input's batch, then deliver it immediately, even during a busy stream.
        const firstReply = !entry.replay && entry.direction === 'rx' && awaitingInput.delete(entry.port)
        const remaining = 8 - (performance.now() - lastBatch)
        if (firstReply || pending.length >= 256) flush()
        else if (humanWrite && pending.length === 1 && remaining <= 0) timer ??= setTimeout(flush, 8)
        else if (remaining <= 0) flush()
        else timer ??= setTimeout(flush, Math.ceil(remaining))
      } else {
        if (event.type === 'connection' || event.type === 'snapshot') awaitingInput.clear()
        flush()
        emit(event)
      }
    }
    this.qaMode = qaMode
    this.qaTheme = qaTheme
    this.service = new LocalService(
      service => this.emit({ type: 'service', service }),
      message => this.setConnection('starting', message)
    )
  }

  bootstrap(): Promise<DesktopSnapshot> {
    if (this.initialSnapshot) return this.initialSnapshot
    if (this.client && this.connection === 'connected') return Promise.resolve(this.toSnapshot(this.client.data()))
    this.initialSnapshot = this.initialize().finally(() => { this.initialSnapshot = undefined })
    return this.initialSnapshot
  }

  private async initialize(): Promise<DesktopSnapshot> {
    this.preferences = await this.settings.load()
    if (this.qaMode && this.qaTheme) this.preferences = { ...this.preferences, theme: this.qaTheme }
    this.emit({ type: 'startup-preferences', preferences: this.preferences })
    if (this.qaMode) return createQaSnapshot(this.preferences)
    return this.connectOrOffline(this.preferences.autoStartLocal)
  }

  async refresh(): Promise<DesktopSnapshot> {
    if (this.qaMode) return createQaSnapshot(this.preferences ?? (await this.settings.load()))
    if (!this.client) {
      const snapshot = await this.connectOrOffline(false)
      this.emit({ type: 'snapshot', snapshot })
      return snapshot
    }
    const data = await this.client.refresh()
    const snapshot = this.toSnapshot(data)
    this.emit({ type: 'snapshot', snapshot })
    return snapshot
  }

  async sendCommand(port: string, command: string, traceId?: string): Promise<HumanCommandSubmission> {
    if (this.qaMode) return { status: 'accepted' }
    const value = command.replace(/[\r\n]+$/, '')
    try {
      const timing = await this.requireClient().sendCommand(port, value, traceId)
      return timing ? { status: 'accepted', timing } : { status: 'accepted' }
    } catch (error) {
      const message = errorMessage(error)
      return error instanceof HumanCommandOutcomeUncertainError
        ? { status: 'uncertain', message }
        : { status: 'rejected', message }
    }
  }

  async changeControl(port: string, action: ManualControlAction): Promise<void> {
    await this.requireClient().changeControl(port, action)
    await this.publishSnapshot()
  }

  async decideRunStart(port: string, approvalId: string, decision: RunStartDecision): Promise<void> {
    if (this.qaMode) return
    await this.requireClient().decideRunStart(port, approvalId, decision)
    await this.publishSnapshot()
  }

  async sendSignal(port: string, signal: 'ctrl_c' | 'ctrl_d'): Promise<HumanCommandSubmission> {
    if (this.qaMode) return { status: 'accepted' }
    try {
      await this.requireClient().sendSignal(port, signal)
      return { status: 'accepted' }
    } catch (error) {
      const message = errorMessage(error)
      return error instanceof HumanCommandOutcomeUncertainError
        ? { status: 'uncertain', message } : { status: 'rejected', message }
    }
  }

  async queryHumanHistory(query: string, contains = false, limit?: number) {
    if (this.qaMode) return { server_id: 'qa', revision: 0, entries: [] }
    return this.requireClient().queryHumanHistory(query, contains, limit)
  }

  async agentHistory(port: string, ifNoneMatch?: string) {
    if (this.qaMode) return { server_id: 'qa-server', runs: [], visibility: { revision: 0, hidden: [] }, truncated: false, indexing: false }
    return this.requireClient().agentHistory(port, ifNoneMatch)
  }

  async clearAgentHistory(port: string, ids?: string[]) {
    return this.requireClient().clearAgentHistory(port, ids)
  }

  async agentRunEvents(record: import('../shared/contracts').AgentRunRecord) {
    return this.requireClient().agentRunEvents(record)
  }

  async commandEvidence(target: Parameters<import('../shared/contracts').DesktopBridge['commandEvidence']>[0]) {
    return this.requireClient().commandEvidence(target)
  }

  async listMacros(query: MacroListQuery) {
    return this.requireClient().listMacros(query)
  }

  createSetup(brief: import('../shared/first-setup').SetupBrief) { return this.requireClient().createSetup(brief) }
  readSetup(id: string) { return this.requireClient().readSetup(id) }
  async applySetup(id: string, revision: number) {
    try { return await this.requireClient().applySetup(id, revision) }
    finally { await this.publishSnapshot() }
  }

  async saveMacro(definition: MacroSaveRequest) {
    return this.requireClient().saveMacro(definition)
  }

  async runMacro(port: string, spec: MacroRunRequest) { return this.requireClient().runMacro(port, spec) }
  async cancelMacro(port: string, executionId: string) { return this.requireClient().cancelMacro(port, executionId) }

  async setPortOpen(port: string, open: boolean): Promise<void> {
    if (this.qaMode) return
    await this.requireClient().setPortOpen(port, open)
    await this.publishSnapshot()
  }

  async setPortModel(port: string, family: string | null, name: string | null, expectedRevision: number): Promise<void> {
    if (this.qaMode) return
    await this.saveConfiguration(() => this.requireClient().setPortModel(port, family, name, expectedRevision))
  }

  async saveSerialConfiguration(draft: SerialConfigurationDraft, expectedRevision: number): Promise<void> {
    if (this.qaMode) return
    await this.saveConfiguration(() => (
      this.requireClient().saveSerialConfiguration(draft, expectedRevision)
    ))
  }

  async saveModelProfiles(profiles: ModelProfile[], expectedRevision: number): Promise<void> {
    if (this.qaMode) return
    await this.saveConfiguration(() => this.requireClient().saveModelProfiles(profiles, expectedRevision))
  }

  async saveModelFamilies(families: ModelFamily[], expectedRevision: number): Promise<void> {
    if (this.qaMode) return
    await this.saveConfiguration(() => this.requireClient().saveModelFamilies(families, expectedRevision))
  }

  async savePreferences(patch: Partial<DesktopPreferences>): Promise<void> {
    const previous = this.preferences ?? (await this.settings.load())
    const preferences = { ...previous, ...patch }
    const endpointChanged = previous.endpoint !== preferences.endpoint
    this.preferences = preferences
    await this.settings.save(preferences)
    if (this.qaMode) return
    if (endpointChanged) {
      await this.client?.stop()
      this.client = undefined
      if (this.service.state().owned) await this.service.stop()
      const snapshot = await this.connectOrOffline(preferences.autoStartLocal)
      this.emit({ type: 'snapshot', snapshot })
    } else {
      this.emit({ type: 'preferences', preferences: this.preferences })
    }
  }

  async startLocalService(): Promise<void> {
    if (this.qaMode) return
    if (this.client && this.connection === 'connected') return
    // Share the verified client with bootstrap and concurrent clicks, including
    // the cancellable initial history read on a freshly started local service.
    if (!this.initialSnapshot) {
      this.initialSnapshot = (async () => {
        await this.client?.stop()
        this.client = undefined
        return this.connectOrOffline(true)
      })().finally(() => { this.initialSnapshot = undefined })
    }
    const snapshot = await this.initialSnapshot
    this.emit({ type: 'snapshot', snapshot })
    if (snapshot.connection !== 'connected') throw new Error(snapshot.connectionMessage)
  }

  async stopLocalService(): Promise<void> {
    if (this.qaMode) return
    if (!this.service.state().owned) {
      this.emit({ type: 'notice', message: '当前服务不是由 App 启动，未执行停止' })
      return
    }
    await this.client?.stop()
    this.client = undefined
    await this.service.stop()
    this.setConnection('offline', '本地服务已停止')
  }

  async shutdown(): Promise<void> {
    await this.client?.stop()
    if (this.service.state().owned) await this.service.stop()
  }

  private async connect(startLocal: boolean): Promise<DesktopSnapshot> {
    const preferences = this.preferences ?? (await this.settings.load())
    this.preferences = preferences
    this.setConnection('starting', '正在连接 Serial Platform…')
    let client: SerialClient | undefined
    try {
      client = await this.findExistingLocalClient(preferences.endpoint, startLocal)
      if (!client) {
        if (!startLocal) throw new Error(`无法连接后端 ${preferences.endpoint}`)
        client = await this.startServiceOrRecoverWinner(preferences.endpoint)
      }
      this.bindClient(client)
      this.client = client
      this.setConnection('starting', '正在读取最近的串口记录…')
      const data = await client.start()
      this.setConnection('connected', '实时连接已建立')
      return this.toSnapshot(data)
    } catch (error) {
      await client?.stop()
      this.client = undefined
      this.setConnection('offline', errorMessage(error))
      throw error
    }
  }

  private async connectOrOffline(startLocal: boolean): Promise<DesktopSnapshot> {
    try {
      return await this.connect(startLocal)
    } catch (error) {
      const message = errorMessage(error)
      if (this.connection !== 'offline' || this.connectionMessage !== message) {
        this.setConnection('offline', message)
      }
      return createOfflineSnapshot(this.preferences!, this.service.state(), message)
    }
  }

  private bindClient(client: SerialClient): void {
    client.on('macro', (execution: MacroExecution) => this.emit({ type: 'macro', execution }))
    client.on('timeline', (event: TimelineEvent) => this.emit({ type: 'timeline', event }))
    client.on('snapshot', (port?: PortSnapshot) => {
      if (client !== this.client) return
      if (port) this.emit({ type: 'port-status', port })
      else void this.publishSnapshot()
    })
    client.on('human-history', (history: HumanCommandHistory, singleEntry?: boolean) => {
      if (client === this.client) this.emit({ type: 'human-history', history, singleEntry })
    })
    client.on('port-history', (event: Extract<DesktopEvent, { type: 'port-history' }>) => {
      if (client === this.client) this.emit(event)
    })
    client.on('connected', () => this.setConnection('connected', '实时连接已建立'))
    client.on('disconnected', () => this.setConnection('reconnecting', '实时连接中断，正在重连…'))
    client.on('notice', (message: string) => this.emit({ type: 'notice', message }))
    client.on('error', (error: unknown) => this.emit({ type: 'error', message: errorMessage(error) }))
  }

  private async findExistingLocalClient(
    preferred: string,
    discoverActive: boolean
  ): Promise<SerialClient | undefined> {
    const clients = new Map<string, SerialClient>()
    let preferredError: unknown
    const reachable = async (endpoint: string, expected?: DiscoveredSeriald): Promise<boolean> => {
      try {
        const client = clients.get(endpoint) ?? new SerialClient(endpoint)
        clients.set(endpoint, client)
        const identity = await client.healthIdentity()
        if (expected && !serialdIdentityMatches(identity, expected)) {
          throw new Error(`发现记录与 ${endpoint} 的后端身份不一致`)
        }
        return true
      } catch (error) {
        if (endpoint !== preferred) throw error
        preferredError = error
        return false
      }
    }
    const selection = discoverActive
      ? await selectLocalEndpoint(preferred, reachable, () => this.service.discoverEndpoint())
      : (await reachable(preferred) ? { endpoint: preferred, discovered: false } : undefined)
    if (!selection) {
      if (preferredError && !(discoverActive && canTryLocalStartup(preferred, preferredError))) {
        throw preferredError
      }
      return undefined
    }
    if (selection.discovered) {
      this.preferences = { ...(this.preferences ?? (await this.settings.load())), endpoint: selection.endpoint }
      await this.settings.save(this.preferences)
      this.emit({
        type: 'notice',
        message: `发现当前数据目录的 seriald，已改用 ${selection.endpoint}`
      })
    }
    return clients.get(selection.endpoint)
  }

  private async startServiceOrRecoverWinner(preferred: string): Promise<SerialClient> {
    const probe = new SerialClient(preferred)
    try {
      await startAndVerifyService(this.service, preferred, () => this.waitUntilOwnedService(probe))
      return probe
    } catch (error) {
      const winner = await recoverConcurrentWinner(error, () => (
        this.findDiscoveredLocalClient(preferred)
      ))
      this.emit({
        type: 'notice',
        message: `另一启动器已先启动 seriald，App 已连接 ${winner.endpoint}`
      })
      return winner
    }
  }

  private async findDiscoveredLocalClient(preferred: string): Promise<SerialClient | undefined> {
    const discovered = await this.service.discoverEndpoint()
    if (!discovered) return undefined
    const client = new SerialClient(discovered.endpoint)
    const identity = await client.healthIdentity()
    if (!serialdIdentityMatches(identity, discovered)) {
      throw new Error(`发现记录与 ${discovered.endpoint} 的后端身份不一致`)
    }
    if (discovered.endpoint !== preferred) {
      this.preferences = {
        ...(this.preferences ?? (await this.settings.load())),
        endpoint: discovered.endpoint
      }
      await this.settings.save(this.preferences)
    }
    return client
  }

  private async waitUntilOwnedService(probe: SerialClient): Promise<void> {
    await waitForOwnedServiceIdentity(
      this.service,
      () => this.service.discoverEndpoint(),
      async (discovered) => {
        try {
          return serialdIdentityMatches(await probe.healthIdentity(), discovered)
        } catch {
          return false
        }
      }
    )
  }

  private setConnection(state: DesktopSnapshot['connection'], message: string): void {
    this.connection = state
    this.connectionMessage = message
    this.emit({ type: 'connection', state, message })
  }

  private async publishSnapshot(): Promise<void> {
    if (!this.client) return
    const snapshot = this.toSnapshot(this.client.data())
    this.emit({ type: 'snapshot', snapshot })
  }

  private async saveConfiguration(action: () => Promise<void>): Promise<void> {
    try {
      await action()
    } catch (error) {
      if (error instanceof ConfigurationConflictError) await this.publishSnapshot()
      throw error
    }
    await this.publishSnapshot()
  }

  private toSnapshot(data: ServerData): DesktopSnapshot {
    return {
      connection: this.connection,
      connectionMessage: this.connectionMessage,
      serverId: data.status.server_id,
      daemonEpoch: data.status.daemon_epoch,
      actor: data.actor,
      configRevision: data.status.config_revision,
      configuredPorts: data.status.ports,
      availablePorts: data.availablePorts,
      transportProfiles: data.transportProfiles,
      modelProfiles: data.modelProfiles,
      modelFamilies: data.modelFamilies,
      events: data.events,
      humanHistory: data.humanHistory,
      preferences: this.preferences!,
      service: this.service.state()
    }
  }

  private requireClient(): SerialClient {
    if (!this.client) throw new Error('尚未连接 Serial Platform 后端')
    return this.client
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
