import { access } from 'node:fs/promises'
import { constants } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { app } from 'electron'
import type { RunIdlePolicy, ServiceState } from '../shared/contracts'
import { SERIAL_PROTOCOL_VERSION } from './protocol'
import {
  buildDiscoverArgs,
  buildSpawnArgs,
  type DiscoveredSeriald
} from './service-command'
import { stopManagedChild } from './managed-child'

const startupMessages: Record<string, string> = {
  'loading configuration': '正在读取串口配置…',
  'binding service address': '正在打开本地服务地址…',
  'recovering serial journals': '正在恢复串口日志…',
  'initializing port registry': '正在初始化串口…',
  'loading automation state': '正在读取自动化任务记录…',
  'starting HTTP service': '正在连接本地服务…'
}

interface Program {
  path: string
  args: string[]
}

export class LocalService {
  private child?: ChildProcess
  private current: ServiceState = { owned: false, status: 'stopped' }
  private stderrTail = ''
  private stage?: string
  private ownedEndpoint?: DiscoveredSeriald
  private startupFailureValue?: Error
  private readonly onState: (state: ServiceState) => void

  constructor(onState: (state: ServiceState) => void, private readonly onProgress?: (message: string) => void) {
    this.onState = onState
  }

  state(): ServiceState {
    return { ...this.current }
  }

  async start(endpoint: string): Promise<void> {
    if (this.child) return
    const program = await this.resolveProgram()
    this.stderrTail = ''
    this.stage = undefined
    this.ownedEndpoint = undefined
    this.startupFailureValue = undefined
    this.update({ owned: true, status: 'starting', program: program.path })
    const child = spawn(program.path, buildSpawnArgs(program.args, endpoint), {
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true,
      detached: false
    })
    this.child = child
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      if (this.child !== child) return
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-16 * 1024)
      if (this.current.status !== 'starting') return
      const endpoint = this.stderrTail.match(/^seriald endpoint: (\{[^\r\n]+\})\r?$/m)?.[1]
      if (endpoint && !this.ownedEndpoint) {
        try {
          const record = parseDiscoveredEndpoint(endpoint)
          if (record?.pid === child.pid) this.ownedEndpoint = record
        } catch { /* Older sidecars can still be discovered through their marker. */ }
      }
      const stage = Array.from(this.stderrTail.matchAll(/seriald startup: ([^\r\n(]+) \(\d+ ms\)/g)).at(-1)?.[1]
      if (stage && stage !== this.stage) {
        this.stage = stage
        if (startupMessages[stage]) this.onProgress?.(startupMessages[stage])
      }
    })
    child.once('exit', (code, signal) => {
      if (this.child !== child) return
      this.child = undefined
      const status = code === null ? `signal ${signal ?? 'unknown'}` : `exit code ${code}`
      const detail = this.stderrTail.trim()
      this.startupFailureValue = new Error(
        `seriald 启动失败（${status}）${detail ? `：${detail}` : ''}`
      )
      this.update({ owned: false, status: 'exited', program: program.path })
    })
    child.once('error', (error) => {
      if (this.child === child) this.child = undefined
      this.startupFailureValue = new Error(`无法启动 seriald：${error.message}`)
      this.update({ owned: false, status: 'exited', program: `${program.path}: ${error.message}` })
    })
  }

  async discoverEndpoint(): Promise<DiscoveredSeriald | undefined> {
    if (this.child && this.ownedEndpoint) return this.ownedEndpoint
    if (this.child && this.stage && this.stage !== 'starting HTTP service') return undefined
    const program = await this.resolveProgram()
    const output = await new Promise<string>((resolve, reject) => {
      execFile(
        program.path,
        buildDiscoverArgs(),
        { encoding: 'utf8', timeout: 3_000, windowsHide: true },
        (error, stdout, stderr) => {
          if (!error) {
            resolve(stdout)
            return
          }
          if (error.killed) { resolve(''); return }
          const detail = stderr.trim() || error.message
          reject(new Error(`无法发现当前 seriald：${detail}`))
        }
      )
    })
    return parseDiscoveredEndpoint(output)
  }

  startupFailure(): Error | undefined {
    return this.startupFailureValue
  }

  startupStage(): string | undefined {
    return this.stage
  }

  startingPid(): number | undefined {
    return this.child?.pid
  }

  markReady(): void {
    if (!this.child) return
    this.update({
      owned: true,
      status: 'running',
      pid: this.child.pid,
      program: this.current.program
    })
  }

  async stop(): Promise<void> {
    const child = this.child
    if (!child) {
      this.update({ owned: false, status: 'stopped' })
      return
    }
    this.child = undefined
    await stopManagedChild(child)
    this.update({ owned: false, status: 'stopped' })
  }

  private update(state: ServiceState): void {
    this.current = state
    this.onState({ ...state })
  }

  private async resolveProgram(): Promise<Program> {
    return { path: await findProgram(['seriald', 'serial']), args: ['serve', '--managed'] }
  }
}

async function findProgram(names: string[]): Promise<string> {
  const extension = process.platform === 'win32' ? '.exe' : ''
  const directories = [join(process.resourcesPath, 'bin'), dirname(app.getPath('exe'))]
  if (!app.isPackaged) directories.push(join(process.cwd(), 'target', 'debug'), join(app.getAppPath(), '..', '..', 'target', 'debug'))
  for (const dir of directories) {
    for (const name of names) {
      const candidate = join(dir, name + extension)
      try { await access(candidate, constants.X_OK); return candidate }
      catch { /* Check the next bundled or development binary. */ }
    }
  }
  throw new Error('未找到本地程序 ' + names.join(' / '))
}

export async function runIdlePolicy(seconds?: number): Promise<RunIdlePolicy> {
  if (seconds !== undefined && (!Number.isSafeInteger(seconds) || (seconds !== 0 && seconds < 300))) {
    throw new Error('空闲期限须为至少 300 的整数秒，0 表示不限时')
  }
  const path = await findProgram(['serial-mcp'])
  const args = seconds === undefined ? ['--print-idle-timeout'] : ['--set-idle-timeout', String(seconds)]
  const { stdout } = await promisify(execFile)(path, args, { windowsHide: true, timeout: 5000, maxBuffer: 16_384 })
  const result = JSON.parse(stdout)
  if (!Number.isSafeInteger(result.seconds) || typeof result.overridden !== 'boolean') throw new Error('无法读取本机 MCP 空闲期限')
  return result
}

export function parseDiscoveredEndpoint(output: string): DiscoveredSeriald | undefined {
  const value = output.trim()
  if (!value) return undefined
  const record = JSON.parse(value) as Record<string, unknown>
  const endpoint = validHttpOrigin(record.endpoint)
  if (
    record.schema_version !== 1
    || record.protocol_version !== SERIAL_PROTOCOL_VERSION
    || !endpoint
    || typeof record.address !== 'string'
    || !validUuid(record.server_id)
    || !validUuid(record.daemon_epoch)
    || !Number.isInteger(record.pid)
    || Number(record.pid) <= 0
  ) {
    throw new Error('seriald 返回了无效或不兼容的 endpoint marker')
  }
  return {
    endpoint,
    serverId: record.server_id,
    daemonEpoch: record.daemon_epoch,
    protocolVersion: record.protocol_version,
    pid: Number(record.pid)
  }
}

function validHttpOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const url = new URL(value)
    if (
      url.protocol !== 'http:'
      || url.username
      || url.password
      || url.pathname !== '/'
      || url.search
      || url.hash
    ) return undefined
    return value.replace(/\/$/, '')
  } catch {
    return undefined
  }
}

function validUuid(value: unknown): value is string {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
}
