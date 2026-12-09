import fs from "node:fs"
import { isPidAlive, killProcessTree } from "./spawn"
import { readChunkFrom, readTailBytes, type Limits } from "./truncate"

export type JobStatus = "running" | "exited" | "killed"

export type JobRecord = {
  id: string
  pid: number | null
  command: string
  workdir: string
  sessionID: string
  startedAt: number
  lastOutputAt: number
  status: JobStatus
  exitCode: number | null
  completedAt: number | null
  bytes: number
  filePath: string | null
}

export type RegistryOptions = {
  logRetain: number
  stallAfterMs: number
}

export type ReadOutcome = {
  record: JobRecord
  text: string
  nextOffset: number
  running: boolean
  stalled: boolean
  silentForMs: number
}

export type KillOutcome = {
  record: JobRecord
  priorStatus: JobStatus
  killed: boolean
  reason?: "already_finished" | "no_pid"
}

export type ShellCreatedInfo = {
  id: string
  status: "running" | "exited" | "timeout" | "killed"
  command: string
  cwd: string
  file: string
  pid?: number
  exit?: number
  metadata?: Record<string, unknown>
  time?: { started?: number; completed?: number }
}

export type ShellExitedInfo = {
  id: string
  exit?: number
  status: "running" | "exited" | "timeout" | "killed"
}

function statSize(filePath: string | null): number {
  if (!filePath) return 0
  try {
    return fs.statSync(filePath).size
  } catch {
    return 0
  }
}

function mapStatus(status: ShellCreatedInfo["status"] | string | undefined): JobStatus {
  if (status === "running") return "running"
  if (status === "killed") return "killed"
  return "exited"
}

export class JobRegistry {
  private readonly records = new Map<string, JobRecord>()
  private readonly cursors = new Map<string, number>()
  private readonly exitWaiters = new Map<string, Set<() => void>>()
  private readonly opts: RegistryOptions

  constructor(opts: RegistryOptions) {
    this.opts = opts
  }

  private cursorKey(sessionID: string, jobID: string): string {
    return `${sessionID}:${jobID}`
  }

  private refreshFileSize(record: JobRecord): number {
    const size = statSize(record.filePath)
    if (size > record.bytes) {
      record.bytes = size
      record.lastOutputAt = Date.now()
    }
    return size
  }

  private wakeExitWaiters(id: string): void {
    const waiters = this.exitWaiters.get(id)
    if (!waiters) return
    this.exitWaiters.delete(id)
    for (const wake of waiters) wake()
  }

  private pruneCompleted(): void {
    const completed = [...this.records.values()]
      .filter((record) => record.status !== "running")
      .sort((a, b) => (a.completedAt ?? a.startedAt) - (b.completedAt ?? b.startedAt))
    const excess = completed.length - this.opts.logRetain
    if (excess <= 0) return
    for (let i = 0; i < excess; i++) {
      const target = completed[i]
      this.records.delete(target.id)
      this.cursors.delete(this.cursorKey(target.sessionID, target.id))
    }
  }

  trackCreated(info: ShellCreatedInfo): void {
    const sessionID = typeof info.metadata?.sessionID === "string" ? info.metadata.sessionID : undefined
    if (!sessionID) return
    const now = Date.now()
    const startedAt = typeof info.time?.started === "number" ? info.time.started : now
    const status = mapStatus(info.status)
    const filePath = info.file || null
    const existing = this.records.get(info.id)
    if (existing) {
      if (typeof info.pid === "number") existing.pid = info.pid
      if (filePath) existing.filePath = filePath
      if (info.command) existing.command = info.command
      if (info.cwd) existing.workdir = info.cwd
      if (status !== "running") {
        existing.status = status
        existing.completedAt = info.time?.completed ?? existing.completedAt ?? now
      }
      if (typeof info.exit === "number") existing.exitCode = info.exit
      this.refreshFileSize(existing)
      if (existing.status !== "running") {
        this.wakeExitWaiters(info.id)
        this.pruneCompleted()
      }
      return
    }

    const record: JobRecord = {
      id: info.id,
      pid: typeof info.pid === "number" ? info.pid : null,
      command: info.command,
      workdir: info.cwd,
      sessionID,
      startedAt,
      lastOutputAt: startedAt,
      status,
      exitCode: typeof info.exit === "number" ? info.exit : null,
      completedAt: status === "running" ? null : (info.time?.completed ?? now),
      bytes: statSize(filePath),
      filePath,
    }
    this.records.set(record.id, record)
    if (record.status !== "running") this.pruneCompleted()
  }

  trackToolResult(input: {
    sessionID: string
    shellID: string
    command: string
    workdir?: string
    filePath?: string
    pid?: number
    status?: string
    exitCode?: number | null
  }): void {
    const now = Date.now()
    const status = mapStatus(input.status)
    const existing = this.records.get(input.shellID)
    if (existing) {
      if (typeof input.pid === "number") existing.pid = input.pid
      if (input.filePath) existing.filePath = input.filePath
      if (input.status !== undefined && existing.status === "running" && status !== "running") {
        existing.status = status
        existing.completedAt = existing.completedAt ?? now
      }
      if (typeof input.exitCode === "number") existing.exitCode = input.exitCode
      this.refreshFileSize(existing)
      if (existing.status !== "running") {
        this.wakeExitWaiters(input.shellID)
        this.pruneCompleted()
      }
      return
    }

    const filePath = input.filePath ?? null
    const record: JobRecord = {
      id: input.shellID,
      pid: typeof input.pid === "number" ? input.pid : null,
      command: input.command,
      workdir: input.workdir ?? "",
      sessionID: input.sessionID,
      startedAt: now,
      lastOutputAt: now,
      status,
      exitCode: typeof input.exitCode === "number" ? input.exitCode : null,
      completedAt: status === "running" ? null : now,
      bytes: statSize(filePath),
      filePath,
    }
    this.records.set(record.id, record)
    if (record.status !== "running") this.pruneCompleted()
  }

  trackExited(info: ShellExitedInfo): void {
    const record = this.records.get(info.id)
    if (!record) return
    record.status = mapStatus(info.status)
    if (typeof info.exit === "number") record.exitCode = info.exit
    record.completedAt ??= Date.now()
    this.refreshFileSize(record)
    this.wakeExitWaiters(info.id)
    this.pruneCompleted()
  }

  trackDeleted(id: string): void {
    const record = this.records.get(id)
    if (!record) return
    if (record.status === "running") {
      record.status = "killed"
      record.completedAt ??= Date.now()
    }
    this.wakeExitWaiters(id)
    this.pruneCompleted()
  }

  get(id: string): JobRecord | undefined {
    return this.records.get(id)
  }

  list(sessionID: string): { entries: JobRecord[]; running: number } {
    const entries = [...this.records.values()]
      .filter((record) => record.sessionID === sessionID)
      .sort((a, b) => a.startedAt - b.startedAt)
    const running = entries.filter((record) => record.status === "running").length
    return { entries, running }
  }

  jobTail(record: JobRecord, maxLines: number, maxBytes: number): string {
    if (!record.filePath) return ""
    const { text } = readTailBytes(record.filePath, maxBytes)
    if (!text) return ""
    const lines = text.split("\n")
    if (lines.length <= maxLines) return text
    return lines.slice(-maxLines).join("\n")
  }

  private readFromRecord(
    sessionID: string,
    record: JobRecord,
    offset: number | undefined,
    limits: Limits,
  ): { text: string; nextOffset: number; startOffset: number } {
    const key = this.cursorKey(sessionID, record.id)
    const startOffset = offset !== undefined ? Math.max(0, offset) : (this.cursors.get(key) ?? 0)
    this.refreshFileSize(record)
    if (!record.filePath) {
      return { text: "", nextOffset: startOffset, startOffset }
    }
    const chunk = readChunkFrom(record.filePath, startOffset, limits.maxBytes, limits.maxLines)
    this.cursors.set(key, chunk.nextOffset)
    return { text: chunk.text, nextOffset: chunk.nextOffset, startOffset }
  }

  async read(
    sessionID: string,
    id: string,
    offset: number | undefined,
    waitMs: number,
    limits: Limits,
    options?: { waitForExit?: boolean; abort?: AbortSignal },
  ): Promise<ReadOutcome | undefined> {
    const record = this.records.get(id)
    if (!record || record.sessionID !== sessionID) return undefined

    const waitForExit = options?.waitForExit === true
    let result = this.readFromRecord(sessionID, record, offset, limits)

    const shouldWait =
      record.status === "running" &&
      waitMs > 0 &&
      !options?.abort?.aborted &&
      (waitForExit || result.text.length === 0)

    if (shouldWait) {
      await this.waitForChange(record, result.nextOffset, waitMs, waitForExit, options?.abort)
      result = this.readFromRecord(sessionID, record, offset !== undefined ? result.nextOffset : undefined, limits)
    }

    const silentForMs = Math.max(0, Date.now() - record.lastOutputAt)
    const running = record.status === "running"
    const stalled = running && silentForMs >= this.opts.stallAfterMs

    return {
      record,
      text: result.text,
      nextOffset: result.nextOffset,
      running,
      stalled,
      silentForMs,
    }
  }

  private waitForChange(
    record: JobRecord,
    cursor: number,
    waitMs: number,
    waitForExit: boolean,
    abort?: AbortSignal,
  ): Promise<void> {
    if (record.status !== "running" || abort?.aborted) return Promise.resolve()
    return new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(deadline)
        clearInterval(poller)
        abort?.removeEventListener("abort", finish)
        const waiters = this.exitWaiters.get(record.id)
        if (waiters) {
          waiters.delete(onExit)
          if (waiters.size === 0) this.exitWaiters.delete(record.id)
        }
        resolve()
      }
      const onExit = () => finish()

      let waiters = this.exitWaiters.get(record.id)
      if (!waiters) {
        waiters = new Set()
        this.exitWaiters.set(record.id, waiters)
      }
      waiters.add(onExit)

      const deadline = setTimeout(finish, waitMs)
      const poller = setInterval(() => {
        if (record.status !== "running") {
          finish()
          return
        }
        const size = this.refreshFileSize(record)
        if (!waitForExit && size > cursor) {
          finish()
        }
      }, 100)
      abort?.addEventListener("abort", finish, { once: true })
    })
  }

  async kill(id: string): Promise<KillOutcome | undefined> {
    const record = this.records.get(id)
    if (!record) return undefined
    const priorStatus = record.status
    if (priorStatus !== "running") {
      return { record, priorStatus, killed: false, reason: "already_finished" }
    }
    if (!record.pid) {
      return { record, priorStatus, killed: false, reason: "no_pid" }
    }
    await killProcessTree(record.pid, () => isPidAlive(record.pid!))
    return { record, priorStatus, killed: true }
  }

  async killSessionJobs(sessionID: string): Promise<void> {
    const targets = [...this.records.values()].filter(
      (record) => record.sessionID === sessionID && record.status === "running" && record.pid,
    )
    await Promise.all(targets.map((record) => this.kill(record.id)))
  }

  dispose(): void {
    for (const waiters of this.exitWaiters.values()) {
      for (const wake of waiters) wake()
    }
    this.exitWaiters.clear()
    this.records.clear()
    this.cursors.clear()
  }
}
