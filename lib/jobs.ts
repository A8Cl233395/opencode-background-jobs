import fs from "node:fs"
import type { ChildProcess } from "node:child_process"
import { StringDecoder } from "node:string_decoder"
import { ensureDir, newTruncationFilePath, truncationDir } from "./paths"
import { isGroupAlive, isPidAlive, killProcessTree, sleep, spawnCommand } from "./spawn"
import {
  preview,
  readChunkFrom,
  readChunkFromBuffer,
  readTailBytes,
  readTailRange,
  tail,
  truncateMiddle,
  type ByteSource,
  type Limits,
} from "./truncate"

export type JobOrigin = "auto" | "explicit"
export type JobStatus = "running" | "exited" | "killed"

export type JobRecord = {
  id: string
  pid: number
  pgid: number | null
  command: string
  workdir: string
  sessionID: string
  shell: string
  startedAt: number
  updatedAt: number
  lastOutputAt: number
  status: JobStatus
  exitCode: number | null
  signal: string | null
  completedAt: number | null
  origin: JobOrigin
  daemon: boolean
  notificationTimeoutMs: number
  bytes: number
  newlines: number
  spilled: boolean
  filePath: string | null
  killReason: "user" | null
  spawnError: string | null
  notified: boolean
  buffer: Buffer[]
}

type Live = {
  child: ChildProcess
  record: JobRecord
  exited: boolean
  exitCode: number | null
  signal: string | null
  settle: Promise<void>
  resolveSettle: () => void
  closed: Promise<void>
  resolveClosed: () => void
  promoted: boolean
  previewActive: boolean
  fd: number | null
  outDecoder: StringDecoder
  errDecoder: StringDecoder
  last: string
  handlers: { out: (chunk: Buffer) => void; err: (chunk: Buffer) => void }
  notifyTimer: ReturnType<typeof setTimeout> | null
  stallTimer: ReturnType<typeof setTimeout> | null
  stallNotified: boolean
}

export type WatchdogReason = "timeout" | "stalled"

export type RegistryOptions = {
  maxJobs: number
  logRetain: number
  stallAfterMs: number
  exitSettleMs: number
  spillBytes: number
  spillLines: number
  onComplete?: (record: JobRecord) => void | Promise<void>
  onWatchdog?: (record: JobRecord, reason: WatchdogReason) => void | Promise<void>
}

export type StartInput = {
  command: string
  cwd: string
  env: NodeJS.ProcessEnv
  shell: string
  sessionID: string
  waitMs: number
  origin: JobOrigin
  daemon?: boolean
  notificationTimeoutMs?: number
  abort?: AbortSignal
  onPreview?: (last: string) => void
}

export type StartOutcome =
  | {
      kind: "completed"
      record: JobRecord
      last: string
      groupSurvivors: boolean | null
    }
  | {
      kind: "job"
      record: JobRecord
      elapsedMs: number
      origin: JobOrigin
      groupSurvivors: boolean | null
    }
  | {
      kind: "aborted"
    }

export type ReadOutcome = {
  record: JobRecord
  text: string
  nextOffset: number
  running: boolean
  silentForMs: number
  stalled: boolean
  skippedStart: number
  skippedEnd: number
  skippedBytes: number
  pendingBytes: number
  truncated: boolean
  filePath?: string
}

export type ListOutcome = {
  entries: JobRecord[]
  running: number
  max: number
}

export class JobLimitError extends Error {
  constructor(running: number, max: number) {
    super(
      `Background job limit reached (${running}/${max}). Use manage_job with action "list" and "kill" to stop a running job first.`,
    )
    this.name = "JobLimitError"
  }
}

function countNewlines(buf: Buffer): number {
  let count = 0
  for (let i = 0; i < buf.length; i++) if (buf[i] === 0x0a) count++
  return count
}

function abortError(): Error {
  const error = new Error("Command aborted")
  error.name = "AbortError"
  return error
}

export class JobRegistry {
  private records = new Map<string, JobRecord>()
  private live = new Map<string, Live>()
  private pending = new Set<Live>()
  private cursors = new Map<string, number>()
  private activeWaiters = new Map<string, number>()
  private nextId = 1
  private onComplete?: (record: JobRecord) => void | Promise<void>
  private onWatchdog?: (record: JobRecord, reason: WatchdogReason) => void | Promise<void>

  constructor(private opts: RegistryOptions) {
    this.onComplete = opts.onComplete
    this.onWatchdog = opts.onWatchdog
  }

  setOnComplete(handler: (record: JobRecord) => void | Promise<void>): void {
    this.onComplete = handler
  }

  setOnWatchdog(handler: (record: JobRecord, reason: WatchdogReason) => void | Promise<void>): void {
    this.onWatchdog = handler
  }

  runningCount(sessionID?: string): number {
    let count = 0
    for (const live of this.pending) {
      if (sessionID === undefined || live.record.sessionID === sessionID) count++
    }
    for (const record of this.records.values()) {
      if (record.status !== "running") continue
      if (sessionID !== undefined && record.sessionID !== sessionID) continue
      count++
    }
    return count
  }

  get(id: string): JobRecord | undefined {
    return this.records.get(id)
  }

  private isAlive(record: JobRecord): boolean {
    const live = this.live.get(record.id)
    return !!live && !live.exited
  }

  private markExited(live: Live): void {
    const record = live.record
    if (record.status === "running") {
      record.status = "exited"
      record.completedAt = record.completedAt ?? Date.now()
    }
    record.exitCode = live.exitCode
    record.signal = live.signal
    record.updatedAt = Date.now()
  }

  private async waitPipeDrain(live: Live): Promise<void> {
    if (this.opts.exitSettleMs <= 0) return
    await Promise.race([live.closed, sleep(this.opts.exitSettleMs)])
  }

  async start(input: StartInput): Promise<StartOutcome> {
    if (input.abort?.aborted) return { kind: "aborted" }
    const running = this.runningCount(input.sessionID)
    if (running >= this.opts.maxJobs) throw new JobLimitError(running, this.opts.maxJobs)

    const now = Date.now()
    const record: JobRecord = {
      id: String(this.nextId++),
      pid: 0,
      pgid: null,
      command: input.command,
      workdir: input.cwd,
      sessionID: input.sessionID,
      shell: input.shell,
      startedAt: now,
      updatedAt: now,
      lastOutputAt: now,
      status: "running",
      exitCode: null,
      signal: null,
      completedAt: null,
      origin: input.origin,
      daemon: Boolean(input.daemon),
      notificationTimeoutMs: input.daemon ? 0 : Math.max(0, input.notificationTimeoutMs ?? 0),
      bytes: 0,
      newlines: 0,
      spilled: false,
      filePath: null,
      killReason: null,
      spawnError: null,
      notified: false,
      buffer: [],
    }

    const child = spawnCommand({
      shell: input.shell,
      command: input.command,
      cwd: input.cwd,
      env: input.env,
    })
    // Prevent unhandled EPIPE if the child closes stdin or exits early.
    child.stdin?.on("error", () => {})

    record.pid = child.pid ?? 0
    record.pgid = process.platform === "win32" ? null : record.pid

    let resolveSettle: () => void = () => {}
    const settle = new Promise<void>((resolve) => {
      resolveSettle = resolve
    })
    let resolveClosed: () => void = () => {}
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve
    })

    const live: Live = {
      child,
      record,
      exited: false,
      exitCode: null,
      signal: null,
      settle,
      resolveSettle,
      closed,
      resolveClosed,
      promoted: false,
      previewActive: true,
      fd: null,
      outDecoder: new StringDecoder("utf8"),
      errDecoder: new StringDecoder("utf8"),
      last: "",
      handlers: { out: () => {}, err: () => {} },
      notifyTimer: null,
      stallTimer: null,
      stallNotified: false,
    }
    live.handlers.out = (chunk) => this.onChunk(live, "out", chunk, input.onPreview)
    live.handlers.err = (chunk) => this.onChunk(live, "err", chunk, input.onPreview)
    child.stdout?.on("data", live.handlers.out)
    child.stderr?.on("data", live.handlers.err)
    child.once("exit", (code, signal) => {
      live.exited = true
      live.exitCode = code
      live.signal = signal
      this.markExited(live)
      resolveSettle()
    })
    child.once("close", () => {
      resolveClosed()
    })
    child.once("error", (error) => {
      live.exited = true
      live.exitCode = null
      live.signal = null
      record.spawnError = error instanceof Error ? error.message : String(error)
      this.markExited(live)
      resolveSettle()
      resolveClosed()
    })

    this.pending.add(live)

    if (input.waitMs <= 0) {
      const promoted = this.promote(live, input.origin)
      return {
        kind: "job",
        record: promoted,
        elapsedMs: Date.now() - promoted.startedAt,
        origin: input.origin,
        groupSurvivors: null,
      }
    }

    let outcome: "exit" | "timeout" | "abort" = await new Promise((resolve) => {
      let settled = false
      const done = (value: "exit" | "timeout" | "abort") => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        input.abort?.removeEventListener("abort", onAbort)
        resolve(value)
      }
      const timer = setTimeout(() => done("timeout"), Math.max(0, input.waitMs))
      const onAbort = () => done("abort")
      live.settle.then(() => done("exit"))
      if (input.abort?.aborted) onAbort()
      else input.abort?.addEventListener("abort", onAbort, { once: true })
    })
    if (live.exited) outcome = "exit"
    else if (input.abort?.aborted) outcome = "abort"

    if (outcome === "exit") {
      await this.waitPipeDrain(live)
      this.cleanupLive(live)
      this.pending.delete(live)
      record.status = "exited"
      record.exitCode = live.exitCode
      record.signal = live.signal
      record.completedAt = record.completedAt ?? Date.now()
      record.updatedAt = Date.now()
      record.notified = true
      return {
        kind: "completed",
        record,
        last: live.last,
        groupSurvivors: this.completedGroupState(record),
      }
    }

    if (outcome === "abort") {
      // Aborting the tool call must stop the command it started: never leave an
      // untracked process behind when the user presses Ctrl+C.
      live.previewActive = false
      record.status = "killed"
      record.killReason = "user"
      record.notified = true
      record.updatedAt = Date.now()
      await killProcessTree(record.pid, () => isPidAlive(record.pid))
      await Promise.race([live.settle, sleep(3000)])
      this.cleanupLive(live)
      this.pending.delete(live)
      record.exitCode = live.exitCode
      record.signal = live.signal
      record.completedAt = record.completedAt ?? Date.now()
      record.updatedAt = Date.now()
      return { kind: "aborted" }
    }

    const promoted = this.promote(live, input.origin)
    return {
      kind: "job",
      record: promoted,
      elapsedMs: Date.now() - record.startedAt,
      origin: input.origin,
      groupSurvivors: null,
    }
  }

  private onChunk(live: Live, stream: "out" | "err", chunk: Buffer, onPreview?: (last: string) => void): void {
    const record = live.record
    record.bytes += chunk.length
    record.lastOutputAt = Date.now()
    if (live.promoted && !record.daemon) {
      live.stallNotified = false
      this.armStallTimer(live)
    }
    const text = (stream === "out" ? live.outDecoder : live.errDecoder).write(chunk)
    if (text) live.last = preview(live.last + text)
    if (live.previewActive) onPreview?.(live.last)

    record.newlines += countNewlines(chunk)
    if (!record.spilled) {
      record.buffer.push(chunk)
      if (
        record.bytes > this.opts.spillBytes ||
        (this.opts.spillLines > 0 && record.newlines > this.opts.spillLines)
      ) {
        this.spill(live)
      }
    } else if (live.fd !== null) {
      try {
        fs.writeSync(live.fd, chunk)
      } catch {}
    }
  }

  private spill(live: Live): void {
    const record = live.record
    if (record.spilled) return
    let fd: number | null = null
    try {
      ensureDir(truncationDir())
      const file = newTruncationFilePath()
      fd = fs.openSync(file, "w")
      for (const chunk of record.buffer) fs.writeSync(fd, chunk)
      record.buffer = []
      record.spilled = true
      record.filePath = file
      live.fd = fd
    } catch {
      if (fd !== null) {
        try {
          fs.closeSync(fd)
        } catch {}
      }
    }
  }

  ensureSpilled(record: JobRecord): string | null {
    if (record.spilled && record.filePath) return record.filePath
    const live = this.live.get(record.id)
    if (live) {
      this.spill(live)
      return record.filePath
    }
    let fd: number | null = null
    try {
      ensureDir(truncationDir())
      const file = newTruncationFilePath()
      fd = fs.openSync(file, "w")
      for (const chunk of record.buffer) fs.writeSync(fd, chunk)
      record.buffer = []
      record.spilled = true
      record.filePath = file
      return file
    } catch {
      return null
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd)
        } catch {}
      }
    }
  }

  private sourceFor(record: JobRecord): ByteSource {
    if (record.spilled && record.filePath) {
      let size = record.bytes
      try {
        size = fs.statSync(record.filePath).size
      } catch {}
      return { kind: "file", filePath: record.filePath, size }
    }
    return { kind: "buffer", chunks: record.buffer, size: record.bytes }
  }

  formatCompleted(
    record: JobRecord,
    limits: Limits,
    startOffset = 0,
  ): { text: string; truncated: boolean; filePath?: string } {
    const source = this.sourceFor(record)
    return truncateMiddle({
      source,
      start: startOffset,
      end: source.size,
      maxBytes: limits.maxBytes,
      maxLines: limits.maxLines,
      filePath: record.filePath ?? undefined,
      knownNewlines: startOffset === 0 ? record.newlines : undefined,
      ensureFile: () => this.ensureSpilled(record),
    })
  }

  consumeForNotification(
    record: JobRecord,
    limits: Limits,
  ): { text: string; truncated: boolean; filePath?: string; hadUnread: boolean } {
    const cursor = this.cursors.get(this.cursorKey(record.sessionID, record.id)) ?? 0
    const source = this.sourceFor(record)
    const start = Math.min(cursor, source.size)
    const hadUnread = source.size > start
    if (!hadUnread) {
      return { text: "", truncated: false, filePath: record.filePath ?? undefined, hadUnread: false }
    }
    const formatted = this.formatCompleted(record, limits, start)
    this.advanceCursor(record.sessionID, record.id, source.size)
    return { ...formatted, hadUnread: true }
  }

  private clearWatchdogs(live: Live): void {
    if (live.notifyTimer !== null) {
      clearTimeout(live.notifyTimer)
      live.notifyTimer = null
    }
    if (live.stallTimer !== null) {
      clearTimeout(live.stallTimer)
      live.stallTimer = null
    }
  }

  private armStallTimer(live: Live): void {
    if (live.stallTimer !== null) {
      clearTimeout(live.stallTimer)
      live.stallTimer = null
    }
    const record = live.record
    if (record.daemon || live.exited || record.status !== "running") return
    if (!this.onWatchdog || this.opts.stallAfterMs <= 0) return
    live.stallTimer = setTimeout(() => {
      live.stallTimer = null
      if (live.exited || record.status !== "running" || record.daemon || live.stallNotified) return
      if ((this.activeWaiters.get(record.id) ?? 0) > 0) return
      live.stallNotified = true
      void Promise.resolve(this.onWatchdog?.(record, "stalled")).catch(() => {})
    }, this.opts.stallAfterMs)
    live.stallTimer.unref?.()
  }

  private armNotifyTimer(live: Live): void {
    if (live.notifyTimer !== null) {
      clearTimeout(live.notifyTimer)
      live.notifyTimer = null
    }
    const record = live.record
    if (record.daemon || live.exited || record.status !== "running") return
    if (!this.onWatchdog || record.notificationTimeoutMs <= 0) return
    live.notifyTimer = setTimeout(() => {
      live.notifyTimer = null
      if (live.exited || record.status !== "running" || record.daemon) return
      if ((this.activeWaiters.get(record.id) ?? 0) > 0) return
      void Promise.resolve(this.onWatchdog?.(record, "timeout")).catch(() => {})
    }, record.notificationTimeoutMs)
    live.notifyTimer.unref?.()
  }

  private cleanupLive(live: Live): void {
    this.clearWatchdogs(live)
    const child = live.child
    try {
      child.stdout?.off("data", live.handlers.out)
      child.stderr?.off("data", live.handlers.err)
      const outTail = live.outDecoder.end()
      const errTail = live.errDecoder.end()
      if (outTail) live.last = preview(live.last + outTail)
      if (errTail) live.last = preview(live.last + errTail)
      child.stdin?.destroy()
      child.stdout?.destroy()
      child.stderr?.destroy()
    } catch {}
    if (live.fd !== null) {
      try {
        fs.closeSync(live.fd)
      } catch {}
      live.fd = null
    }
  }

  private promote(live: Live, origin: JobOrigin): JobRecord {
    const record = live.record
    record.origin = origin
    record.updatedAt = Date.now()
    live.promoted = true
    live.previewActive = false
    this.pending.delete(live)
    this.live.set(record.id, live)
    this.records.set(record.id, record)
    if (!record.daemon) {
      this.armNotifyTimer(live)
      this.armStallTimer(live)
    }
    live.settle.then(() => {
      void this.finalize(live)
    })
    return record
  }

  private async finalize(live: Live): Promise<void> {
    await this.waitPipeDrain(live)
    this.cleanupLive(live)
    const record = live.record
    if (record.status === "running") record.status = "exited"
    record.exitCode = live.exitCode
    record.signal = live.signal
    record.completedAt = record.completedAt ?? Date.now()
    record.updatedAt = Date.now()
    this.live.delete(record.id)

    if (!record.daemon && !record.notified && (this.activeWaiters.get(record.id) ?? 0) === 0 && this.onComplete) {
      record.notified = true
      try {
        await this.onComplete(record)
      } catch {}
    }

    this.prune()
  }

  private prune(): void {
    const finished = Array.from(this.records.values())
      .filter((record) => record.status !== "running")
      .sort((a, b) => b.startedAt - a.startedAt)
    const keep = new Set(finished.slice(0, this.opts.logRetain).map((record) => record.id))
    for (const record of finished) {
      if (keep.has(record.id)) continue
      this.records.delete(record.id)
    }
    this.pruneCursors()
  }

  private pruneCursors(): void {
    if (this.cursors.size === 0) return
    for (const key of Array.from(this.cursors.keys())) {
      const id = key.slice(key.lastIndexOf("\n") + 1)
      if (!this.records.has(id)) this.cursors.delete(key)
    }
  }

  jobTail(record: JobRecord, maxLines = 40, maxBytes = 8192): string {
    if (record.spilled && record.filePath) {
      const data = readTailBytes(record.filePath, Math.max(maxBytes, 8192))
      return tail(data.text, maxLines, maxBytes).text
    }
    const raw = record.buffer.length > 0 ? Buffer.concat(record.buffer).toString("utf-8") : ""
    return tail(raw, maxLines, maxBytes).text
  }

  // Full-output view for the /jobs dialog. Reads an explicit byte window
  // without touching the per-session read cursors that manage_job owns, so
  // opening the viewer never consumes output the model has not read yet.
  jobOutput(record: JobRecord, maxBytes: number): { text: string; bytes: number; truncated: boolean } {
    const start = Math.max(0, record.bytes - maxBytes)
    if (record.spilled && record.filePath) {
      return { text: readTailBytes(record.filePath, maxBytes).text, bytes: record.bytes, truncated: start > 0 }
    }
    return {
      text: readChunkFromBuffer(record.buffer, record.bytes, start, maxBytes, 0).text,
      bytes: record.bytes,
      truncated: start > 0,
    }
  }

  groupSurvivors(id: string): boolean | null {
    const record = this.records.get(id)
    if (!record) return null
    if (process.platform === "win32") return null
    if (record.status === "running") return null
    return isGroupAlive(record.pgid ?? undefined)
  }

  private completedGroupState(record: JobRecord): boolean | null {
    if (process.platform === "win32") return null
    return isGroupAlive(record.pgid ?? undefined)
  }

  private cursorKey(sessionID: string, id: string): string {
    return `${sessionID}\n${id}`
  }

  private advanceCursor(sessionID: string, id: string, offset: number): void {
    this.cursors.set(this.cursorKey(sessionID, id), Math.max(0, offset))
  }

  async sendInput(sessionID: string, id: string, input: string): Promise<{ bytesWritten: number }> {
    const record = this.records.get(id)
    if (!record || record.sessionID !== sessionID) {
      throw new Error(`Unknown job ID: ${id}. Use manage_job with action "list" to see tracked jobs.`)
    }
    const live = this.live.get(id)
    if (!live || live.exited || record.status !== "running") {
      throw new Error(`Job ${id} is not running (status: ${record.status}).`)
    }
    const stdin = live.child.stdin
    if (!stdin || stdin.destroyed || !stdin.writable) {
      throw new Error(`Job ${id} stdin is closed and cannot accept input.`)
    }
    await new Promise<void>((resolve, reject) => {
      stdin.write(input, "utf8", (error) => {
        if (error) reject(new Error(`Failed to write to job ${id} stdin: ${error.message}`))
        else resolve()
      })
    })
    if (!record.daemon && live.promoted && !live.exited) {
      live.stallNotified = false
      this.armStallTimer(live)
    }
    return { bytesWritten: Buffer.byteLength(input, "utf8") }
  }

  async read(
    sessionID: string,
    id: string,
    offset: number | undefined,
    waitMs: number,
    limits: Limits,
    options?: { abort?: AbortSignal },
  ): Promise<ReadOutcome | undefined> {
    const record = this.records.get(id)
    if (!record) return undefined
    const abort = options?.abort
    if (abort?.aborted) throw abortError()

    const live = this.live.get(id)
    if (live && !live.exited && waitMs > 0) {
      this.activeWaiters.set(id, (this.activeWaiters.get(id) ?? 0) + 1)
      try {
        const waited: "exit" | "timeout" | "abort" = await new Promise((resolve) => {
          let settled = false
          const done = (value: "exit" | "timeout" | "abort") => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            abort?.removeEventListener("abort", onAbort)
            resolve(value)
          }
          const timer = setTimeout(() => done("timeout"), waitMs)
          const onAbort = () => done("abort")
          live.settle.then(() => done("exit"))
          if (abort?.aborted) onAbort()
          else abort?.addEventListener("abort", onAbort, { once: true })
        })
        if (waited === "abort" || abort?.aborted) throw abortError()
        if (!this.isAlive(record)) record.notified = true
      } finally {
        const remaining = (this.activeWaiters.get(id) ?? 1) - 1
        if (remaining <= 0) this.activeWaiters.delete(id)
        else this.activeWaiters.set(id, remaining)
      }
    }

    const alive = this.isAlive(record)
    if (!alive) {
      // Suppress duplicate completion notification because this read is
      // delivering the exit status directly.
      record.notified = true
      const draining = this.live.get(id)
      if (draining) await this.waitPipeDrain(draining)
    }

    const cursor = this.cursorKey(sessionID, id)
    const start = Math.max(0, offset ?? this.cursors.get(cursor) ?? 0)
    const chunkMaxBytes = Math.max(1024, limits.maxBytes - 4096)
    const chunkMaxLines = Math.max(4, limits.maxLines - 16)
    const silentForMs = Math.max(0, Date.now() - record.lastOutputAt)

    if (offset !== undefined) {
      const chunk =
        record.spilled && record.filePath
          ? readChunkFrom(record.filePath, start, chunkMaxBytes, chunkMaxLines)
          : readChunkFromBuffer(record.buffer, record.bytes, start, chunkMaxBytes, chunkMaxLines)
      if (chunk.text.length > 0) this.advanceCursor(sessionID, id, chunk.nextOffset)
      const sourceSize = this.sourceFor(record).size
      const pendingBytes = Math.max(0, sourceSize - chunk.nextOffset)
      const truncated = !chunk.eof
      const filePath = truncated ? (this.ensureSpilled(record) ?? undefined) : (record.filePath ?? undefined)
      const running = this.isAlive(record)
      if (!running) record.notified = true
      return {
        record,
        text: chunk.text,
        nextOffset: chunk.text.length > 0 ? chunk.nextOffset : start,
        running,
        silentForMs,
        stalled: running && silentForMs >= this.opts.stallAfterMs,
        skippedStart: start,
        skippedEnd: start,
        skippedBytes: 0,
        pendingBytes,
        truncated,
        filePath,
      }
    }

    const source = this.sourceFor(record)
    const range = readTailRange({
      source,
      start,
      end: source.size,
      maxBytes: chunkMaxBytes,
      maxLines: chunkMaxLines,
    })
    if (source.size > start) this.advanceCursor(sessionID, id, range.nextOffset)
    const filePath = range.truncated ? (this.ensureSpilled(record) ?? undefined) : (record.filePath ?? undefined)
    const running = this.isAlive(record)
    if (!running) record.notified = true
    return {
      record,
      text: range.text,
      nextOffset: range.nextOffset,
      running,
      silentForMs,
      stalled: running && silentForMs >= this.opts.stallAfterMs,
      skippedStart: range.skippedStart,
      skippedEnd: range.skippedEnd,
      skippedBytes: range.skippedBytes,
      pendingBytes: 0,
      truncated: range.truncated,
      filePath,
    }
  }

  async kill(id: string): Promise<JobRecord | undefined> {
    const record = this.records.get(id)
    if (!record) return undefined
    record.notified = true
    const live = this.live.get(id)
    if (record.status !== "running") return record
    if (live?.exited) {
      await this.finalize(live)
      return record
    }
    if (!live && !isPidAlive(record.pid)) {
      record.status = "exited"
      record.completedAt = record.completedAt ?? Date.now()
      record.updatedAt = Date.now()
      return record
    }
    record.status = "killed"
    record.killReason = "user"
    record.updatedAt = Date.now()
    await killProcessTree(record.pid, () => isPidAlive(record.pid))
    if (live) {
      await Promise.race([live.settle, sleep(3000)])
      await this.waitPipeDrain(live)
      this.cleanupLive(live)
      record.exitCode = live.exitCode
      record.signal = live.signal
      this.live.delete(id)
    }
    record.completedAt = record.completedAt ?? Date.now()
    this.prune()
    return record
  }

  list(sessionID?: string): ListOutcome {
    const entries: JobRecord[] = []
    let running = 0
    for (const record of this.records.values()) {
      if (sessionID && record.sessionID !== sessionID) continue
      if (record.status === "running") running++
      entries.push(record)
    }
    entries.sort((a, b) => a.startedAt - b.startedAt)
    return { entries, running, max: this.opts.maxJobs }
  }

  async killSessionJobs(sessionID: string): Promise<void> {
    for (const record of Array.from(this.records.values())) {
      if (record.sessionID !== sessionID) continue
      record.notified = true
      if (record.status === "running") await this.kill(record.id)
    }
  }

  async dispose(): Promise<void> {
    for (const record of this.records.values()) record.notified = true
    const running = Array.from(this.records.values()).filter((record) => record.status === "running")
    await Promise.all(running.map((record) => this.kill(record.id)))
    for (const live of Array.from(this.pending)) {
      live.record.notified = true
      this.cleanupLive(live)
      await killProcessTree(live.record.pid, () => isPidAlive(live.record.pid))
    }
    this.pending.clear()
    this.live.clear()
    this.cursors.clear()
  }
}
