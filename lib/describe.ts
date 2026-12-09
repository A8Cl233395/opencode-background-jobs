import type { RuntimeConfig } from "./config"
import { MAX_TIMEOUT_MS } from "./config"
import { formatElapsed } from "./truncate"
import type { JobRecord, KillOutcome } from "./jobs"

export function jobReadTimeoutParameter(cfg: RuntimeConfig): string {
  const maxWaitMs = Math.min(cfg.job_read_max_wait_ms, MAX_TIMEOUT_MS)
  return `Timeout in milliseconds. Defaults to ${cfg.job_read_default_wait_ms} ms; clamped to ${maxWaitMs} ms (${MAX_TIMEOUT_MS} ms when wait_for_exit is true).`
}

export function jobReadWaitForExitParameter(): string {
  return "Wait until the shell command exits or timeout elapses, instead of returning on new output. Defaults to false."
}

export function jobListDescription(): string {
  return "List shell commands tracked in this session with their shellID, command, status, elapsed time, and exit code."
}

export function jobReadDescription(cfg: RuntimeConfig): string {
  const example = Math.min(cfg.example_wait_ms, cfg.job_read_max_wait_ms)
  return `Read incremental output from a background shell command by its shellID. Tracks a per-session read cursor and returns next_offset. By default, returns as soon as unread output exists; otherwise blocks up to ${example} ms.`
}

export function jobKillDescription(): string {
  return "Stop a running background shell command and its child processes by shellID. Pure kill: does not read or return output (OpenCode will deliver a native exit notification when the process exits)."
}

function displayCommand(command: string, max = 60): string {
  const single = command.replace(/\s+/g, " ").trim()
  if (single.length <= max) return single
  return `${single.slice(0, max - 3)}...`
}

export function listReceipt(input: { entries: JobRecord[]; running: number }): string {
  if (input.entries.length === 0) return "No shell jobs tracked in this session."
  const lines = [`Shell jobs in this session (${input.running} running, ${input.entries.length} total):`]
  for (const record of input.entries) {
    const elapsed = formatElapsed(Date.now() - record.startedAt)
    const command = displayCommand(record.command)
    if (record.status === "running") {
      const pidText = record.pid ? `  pid:${record.pid}` : ""
      lines.push(`  ${record.id}  running  ${elapsed}${pidText}  ${command}`)
      continue
    }
    const code = record.exitCode === null ? "?" : String(record.exitCode)
    lines.push(`  ${record.id}  ${record.status}  ${elapsed}  ${command}  (code ${code})`)
  }
  return lines.join("\n")
}

export function runningReceipt(input: {
  record: JobRecord
  nextOffset: number
  chunk: string
  elapsedMs: number
}): string {
  const head = `shell ${input.record.id} running (${formatElapsed(input.elapsedMs)})`
  const next = `next_offset: ${input.nextOffset}`
  const chunk = input.chunk.replace(/\s+$/, "") || "(no output)"
  return `${head}\n${next}\n\n${chunk}`
}

export function stalledReceipt(input: { record: JobRecord; silentForMs: number }): string {
  const silent = Math.floor(input.silentForMs / 1000)
  return `shell ${input.record.id} stalled - no output for ${silent}s. Call job_kill to stop it or wait longer.`
}

function pendingNotice(pendingBytes?: number): string | undefined {
  const pending = pendingBytes ?? 0
  if (pending <= 0) return undefined
  return `${pending} bytes unread - call job_read again.`
}

export function exitReceipt(input: {
  record: JobRecord
  body: string
  pendingBytes?: number
  killed: boolean
}): string {
  const elapsed = formatElapsed((input.record.completedAt ?? Date.now()) - input.record.startedAt)
  const code = input.record.exitCode === null ? (input.killed ? "-" : "?") : String(input.record.exitCode)
  const head = input.killed
    ? `shell ${input.record.id} killed after ${elapsed}`
    : `shell ${input.record.id} exited with code ${code} after ${elapsed}`
  const lines = [head]
  const notice = pendingNotice(input.pendingBytes)
  if (notice) lines.push(notice)
  const text = input.body.replace(/\s+$/, "")
  if (text !== "") lines.push("", text)
  return lines.join("\n")
}

export function killReceipt(outcome: KillOutcome): string {
  const { record, priorStatus, killed, reason } = outcome
  if (!killed) {
    if (reason === "no_pid") {
      return `shell ${record.id} is running, but its PID is unavailable to the plugin. Use OpenCode's native UI Stop button to stop it.`
    }
    const code = record.exitCode === null ? "?" : String(record.exitCode)
    return `shell ${record.id} already ${priorStatus} (code ${code}).`
  }
  const target =
    process.platform === "win32"
      ? `process tree of pid ${record.pid}, best-effort`
      : `process group/pid ${record.pid}`
  return `Kill signal sent to shell ${record.id} (${target}). OpenCode will deliver an exit notification once it terminates.`
}
