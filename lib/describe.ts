import os from "node:os"
import type { RuntimeConfig } from "./config"
import { MAX_TIMEOUT_MS } from "./config"
import { formatElapsed, formatSize } from "./truncate"
import { shellName } from "./shell"
import type { JobRecord } from "./jobs"

const OS =
  process.platform === "darwin"
    ? "macOS"
    : process.platform === "win32"
      ? "Windows"
      : process.platform === "linux"
        ? "Linux"
        : process.platform

const BACKGROUND_INSTRUCTION =
  "You will be notified automatically when it finishes. DO NOT poll; keep working on independent tasks or end your response to wait."

export function noOutput(exitCode: number | null): string {
  return exitCode === 0 ? "(no output, exit code 0)" : "(no output)"
}

export function exitCodeLabel(exitCode: number | null, signal: string | null): string {
  if (exitCode !== null) return String(exitCode)
  const sigNum = signal ? (os.constants.signals as Record<string, number>)[signal] : undefined
  if (sigNum !== undefined) return `${128 + sigNum} (${signal})`
  return signal ? `unknown (${signal})` : "unknown"
}

export function exitNotice(exitCode: number | null, signal: string | null): string | undefined {
  if (signal !== null || (exitCode !== null && exitCode !== 0)) {
    return `Exit code: ${exitCodeLabel(exitCode, signal)}`
  }
  return undefined
}

export function buildShellDescription(cfg: RuntimeConfig, notifyEnabled: boolean): string {
  return [
    "Execute a shell command and return its output.",
    `Commands run on ${OS} using ${shellName(cfg.shell)}.`,
    "Each call runs in a fresh shell session; working directory changes and environment variables do not persist across calls.",
    "Quote file paths containing spaces or special characters.",
    "Prefer dedicated tools over shell commands when possible.",
    "When output is large, the full result is saved to a file and a truncated preview is returned.",
    "Rely on automatic truncation unless filtering the output is more useful.",
    notifyEnabled
      ? "Commands still running after their timeout move to the background instead of being stopped, and you will be notified automatically when they complete."
      : "Commands still running after their timeout move to the background instead of being stopped.",
    "Use background: true for long-running commands (dev servers, watchers, long builds) instead of detaching with &, nohup, tmux, or screen.",
    notifyEnabled
      ? "Manage background jobs with manage_job. DO NOT poll for completion."
      : "Manage background jobs with manage_job.",
  ].join(" ")
}

export function shellTimeoutParameter(cfg: RuntimeConfig): string {
  return `Optional wait time in milliseconds before moving a still-running command to the background (default ${cfg.inline_wait_ms}, or ${cfg.background_wait_ms} when background is true; max ${MAX_TIMEOUT_MS}). Set to 0 to move to the background immediately. Background jobs are not stopped by this timeout.`
}

export function shellBackgroundParameter(cfg: RuntimeConfig, notifyEnabled: boolean): string {
  return [
    `Start a long-running command in the background (useful for dev servers, watchers, and long builds), waiting up to ${cfg.background_wait_ms} ms by default to capture startup output or immediate failures before returning.`,
    "You do not need to use '&' at the end of the command when using this parameter.",
    ...(notifyEnabled ? ["You will be notified when it completes. DO NOT poll for completion."] : []),
  ].join(" ")
}

export function manageJobDescription(notifyEnabled: boolean): string {
  return [
    "Manage background shell jobs in this session: list running and recent jobs, read job output, send input to a running job's stdin pipe, or stop a job and its child processes.",
    notifyEnabled
      ? "Completed background jobs notify you automatically; use read only when you need live output now, want to wait for a job to finish, or are interacting via send_input. DO NOT repeatedly poll while waiting for completion."
      : "Use read to wait for a job to finish or check its latest output, send_input to write to stdin, and kill to stop it.",
  ].join(" ")
}

export function manageJobActionParameter(): string {
  return [
    "Action to perform.",
    '"list": list background jobs in this session with their ID, status, elapsed time, exit code, and command.',
    '"read": wait up to timeout for the job to exit (or return immediately if already finished or timeout is 0) and return its status and unread output.',
    '"send_input": write text to a running job\'s stdin pipe, then wait up to timeout and return its status and output.',
    '"kill": stop a running job and its child processes, returning its final status and any unread output.',
  ].join("\n")
}

export function manageJobIdParameter(): string {
  return "Job ID returned by the shell tool or manage_job list. Required for read, send_input, and kill."
}

export function manageJobOffsetParameter(): string {
  return 'Byte offset to start reading from (only for action "read"). Omit to read unread output from the previous read position; pass 0 to read from the beginning.'
}

export function manageJobTimeoutParameter(cfg: RuntimeConfig): string {
  const maxWaitMs = Math.min(cfg.job_read_max_wait_ms, MAX_TIMEOUT_MS)
  return `Optional wait time in milliseconds for action "read" or "send_input" before returning while the job continues in the background (default ${cfg.job_read_default_wait_ms}, max ${maxWaitMs}). Set to 0 to return immediately without waiting.`
}

export function manageJobInputParameter(): string {
  return 'Text to write to the job\'s stdin pipe (required for action "send_input"). Include a trailing newline (\\n) when submitting a line.'
}

function displayCommand(command: string, max = 60): string {
  const single = command.replace(/\s+/g, " ").trim()
  if (single.length <= max) return single
  return `${single.slice(0, max - 3)}...`
}

function skippedNotice(input: {
  skippedStart: number
  skippedEnd: number
  skippedBytes: number
  filePath?: string
}): string | undefined {
  if (input.skippedBytes <= 0) return undefined
  const saved = input.filePath ? `; full output saved to ${input.filePath}` : ""
  return `[skipped bytes ${input.skippedStart}-${input.skippedEnd} (${formatSize(input.skippedBytes)})${saved}; pass offset to read earlier output]`
}

function pendingNotice(pendingBytes?: number): string | undefined {
  const pending = pendingBytes ?? 0
  if (pending <= 0) return undefined
  return `[${formatSize(pending)} unread remaining; call manage_job with action "read" to continue]`
}

function appendOutput(lines: string[], body: string): void {
  const text = body.replace(/\s+$/, "")
  if (text === "") return
  lines.push("", text)
}

export function foregroundReceipt(input: {
  record: JobRecord
  body: string
  groupSurvivors: boolean | null
}): string {
  const parts: string[] = []
  const text = input.body.replace(/\s+$/, "")
  parts.push(text || input.record.spawnError || noOutput(input.record.exitCode))
  if (input.groupSurvivors === true) {
    parts.push(
      "Note: the tracked process exited but its process group still has running members; they are not tracked as a job, stop them manually if needed.",
    )
  }
  const notice = exitNotice(input.record.exitCode, input.record.signal)
  if (notice) parts.push(notice)
  return parts.join("\n\n")
}

export function backgroundReceipt(input: {
  record: JobRecord
  body: string
  skippedStart: number
  skippedEnd: number
  skippedBytes: number
  filePath?: string
  timeoutMs?: number
  notifyEnabled: boolean
}): string {
  const header = [
    `Command moved to the background (job ID: ${input.record.id}).`,
    ...(input.record.pid > 0 ? [`PID: ${input.record.pid}`] : []),
    ...(input.filePath ? [`Output is streaming to: ${input.filePath}`] : []),
  ]
  if (input.timeoutMs !== undefined && input.timeoutMs > 0) {
    header.push(
      "",
      `The command did not finish within ${input.timeoutMs / 1000} seconds and was moved to the background. Do not start another copy while it is running.`,
    )
  }
  const sections = [header.join("\n")]
  const skip = skippedNotice(input)
  const trimmed = input.body.replace(/\s+$/, "")
  if (skip || trimmed) {
    sections.push([skip, trimmed].filter(Boolean).join("\n"))
  }
  if (input.notifyEnabled) {
    sections.push(BACKGROUND_INSTRUCTION)
  } else {
    sections.push(
      'Use manage_job with action "read" to check output or wait for exit, "send_input" to write to stdin, or "kill" to stop the job.',
    )
  }
  return sections.join("\n\n")
}

function escapeAttr(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replace(/"/g, "&quot;")
}

export function backgroundNotification(input: {
  record: JobRecord
  body: string
  hadUnread: boolean
  truncated: boolean
  filePath?: string
}): { text: string; description: string; metadata: Record<string, unknown> } {
  const state = input.record.spawnError ? "error" : "completed"
  const parts: string[] = []
  const cleaned = input.body.replace(/\s+$/, "")
  if (cleaned) {
    parts.push(cleaned)
  } else if (input.record.spawnError) {
    parts.push(input.record.spawnError)
  } else if (input.hadUnread) {
    parts.push(noOutput(input.record.exitCode))
  } else {
    parts.push(input.record.bytes === 0 ? noOutput(input.record.exitCode) : "(no new output)")
  }
  const notice = exitNotice(input.record.exitCode, input.record.signal)
  if (notice) parts.push(notice)
  const attrs = `kind="shell" id="${input.record.id}" state="${state}" command="${escapeAttr(input.record.command)}"`
  return {
    text: `<background-result ${attrs}>\n${parts.join("\n\n")}\n</background-result>`,
    description: input.record.command,
    metadata: {
      source: "shell",
      jobId: input.record.id,
      state,
      truncated: input.truncated,
      ...(input.filePath ? { fullOutputPath: input.filePath } : {}),
      ...(input.record.exitCode !== null ? { exit: input.record.exitCode } : {}),
      ...(input.record.signal !== null ? { signal: input.record.signal } : {}),
    },
  }
}

export function listReceipt(input: { entries: JobRecord[]; running: number; max: number }): string {
  if (input.entries.length === 0) return "No background jobs in this session."
  const lines = [`Background jobs in this session (${input.running}/${input.max} running):`]
  for (const record of input.entries) {
    const end = record.status === "running" ? Date.now() : (record.completedAt ?? Date.now())
    const elapsed = formatElapsed(end - record.startedAt)
    const command = displayCommand(record.command)
    if (record.status === "running") {
      const pidText = record.pid > 0 ? `  pid:${record.pid}` : ""
      lines.push(`  ${record.id}  running  ${elapsed}${pidText}  ${command}`)
      continue
    }
    const detail =
      record.status === "killed"
        ? ""
        : `  (exit ${exitCodeLabel(record.exitCode, record.signal)})`
    lines.push(`  ${record.id}  ${record.status}  ${elapsed}  ${command}${detail}`)
  }
  return lines.join("\n")
}

export function runningReceipt(input: {
  record: JobRecord
  nextOffset: number
  chunk: string
  elapsedMs: number
  skippedStart: number
  skippedEnd: number
  skippedBytes: number
  pendingBytes?: number
  filePath?: string
  sentBytes?: number
}): string {
  const pidPart = input.record.pid > 0 ? `, PID ${input.record.pid}` : ""
  const lines = [`Job ${input.record.id} is running (${formatElapsed(input.elapsedMs)}${pidPart}).`]
  if (input.sentBytes !== undefined) {
    lines.push(`Sent ${formatSize(input.sentBytes)} to stdin.`)
  }
  lines.push(`nextOffset: ${input.nextOffset}`)
  const skip = skippedNotice(input)
  if (skip) lines.push(skip)
  const pending = pendingNotice(input.pendingBytes)
  if (pending) lines.push(pending)
  const chunk = input.chunk.replace(/\s+$/, "")
  lines.push("", chunk || "(no new output)")
  return lines.join("\n")
}

export function stalledReceipt(input: {
  record: JobRecord
  elapsedMs: number
  silentForMs: number
  nextOffset: number
  sentBytes?: number
}): string {
  const silent = Math.floor(input.silentForMs / 1000)
  const pidPart = input.record.pid > 0 ? `, PID ${input.record.pid}` : ""
  const lines = [
    `Job ${input.record.id} is running (${formatElapsed(input.elapsedMs)}${pidPart}) — no output for ${silent}s (may be waiting for input or stalled).`,
  ]
  if (input.sentBytes !== undefined) {
    lines.push(`Sent ${formatSize(input.sentBytes)} to stdin.`)
  }
  lines.push(`nextOffset: ${input.nextOffset}`)
  lines.push('Use manage_job with action "send_input" or "kill", or wait longer.')
  return lines.join("\n")
}

export function exitReceipt(input: {
  record: JobRecord
  body: string
  skippedStart?: number
  skippedEnd?: number
  skippedBytes?: number
  pendingBytes?: number
  filePath?: string
  killed: boolean
  alreadyFinished?: boolean
  groupSurvivors: boolean | null
  sentBytes?: number
}): string {
  const elapsed = formatElapsed((input.record.completedAt ?? Date.now()) - input.record.startedAt)
  const prefix = input.alreadyFinished ? "had already " : ""
  const head = input.killed
    ? `Job ${input.record.id} ${prefix}stopped after ${elapsed}.`
    : `Job ${input.record.id} ${prefix}exited with code ${exitCodeLabel(input.record.exitCode, input.record.signal)} after ${elapsed}.`
  const lines = [head]
  if (input.sentBytes !== undefined) {
    lines.push(`Sent ${formatSize(input.sentBytes)} to stdin.`)
  }
  if (input.groupSurvivors === true) {
    lines.push(
      "Note: the tracked process exited but its process group still has running members; they are not tracked, stop them manually if needed.",
    )
  }
  const skip =
    input.skippedBytes && input.skippedBytes > 0
      ? skippedNotice({
          skippedStart: input.skippedStart ?? 0,
          skippedEnd: input.skippedEnd ?? 0,
          skippedBytes: input.skippedBytes,
          filePath: input.filePath,
        })
      : undefined
  if (skip) lines.push(skip)
  const pending = pendingNotice(input.pendingBytes)
  if (pending) lines.push(pending)
  appendOutput(lines, input.body)
  return lines.join("\n")
}

export function killReceipt(input: {
  record: JobRecord
  body: string
  skippedStart?: number
  skippedEnd?: number
  skippedBytes?: number
  pendingBytes?: number
  filePath?: string
  groupSurvivors: boolean | null
}): string {
  const target =
    process.platform === "win32"
      ? `process tree of PID ${input.record.pid}`
      : `process group ${input.record.pgid ?? input.record.pid}`
  const lines = [`Stopped job ${input.record.id} (${target}).`]
  if (input.groupSurvivors === true) {
    lines.push("Note: some process group members are still alive; the signal did not reach them.")
  }
  const skip =
    input.skippedBytes && input.skippedBytes > 0
      ? skippedNotice({
          skippedStart: input.skippedStart ?? 0,
          skippedEnd: input.skippedEnd ?? 0,
          skippedBytes: input.skippedBytes,
          filePath: input.filePath,
        })
      : undefined
  if (skip) lines.push(skip)
  const pending = pendingNotice(input.pendingBytes)
  if (pending) lines.push(pending)
  appendOutput(lines, input.body)
  return lines.join("\n")
}
