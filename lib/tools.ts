import {
  DEFAULT_LIMITS,
  MAX_TIMEOUT_MS,
  resolveOptions,
  type PluginOptions,
  type RuntimeConfig,
} from "./config"
import { JobLimitError, JobRegistry, type JobRecord, type StartOutcome } from "./jobs"
import * as describe from "./describe"
import { authorizeShellCommand, type AssertPermission } from "./permission"
import { resolveWorkdirPath, selectShell, validateWorkdir } from "./shell"

export type ToolContextLike = {
  sessionID: string
  agent?: string
  messageID?: string
  id?: string
  signal?: AbortSignal
  progress?: (update: Record<string, unknown>) => Promise<void> | void
}

export type ToolResultLike = {
  content: string
  metadata?: Record<string, unknown>
}

export type ToolInfoLike = {
  name: string
  description: string
  input: unknown
  execute: (input: Record<string, unknown>, context: ToolContextLike) => Promise<ToolResultLike>
  options?: { codemode?: boolean }
}

export type SyntheticNotifier = (input: {
  sessionID: string
  text: string
  description?: string
  metadata?: Record<string, unknown>
}) => Promise<unknown>

export type Bundle = {
  tools: ToolInfoLike[]
  description: string
  registry: JobRegistry
  killOnSessionEnd: boolean
}

const ACTIONS = new Set(["list", "read", "send_input", "kill"])

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function normalizeId(input: unknown): string {
  if (typeof input === "number" && Number.isInteger(input)) return String(input)
  if (typeof input !== "string") throw new Error("Invalid job ID: expected a non-empty string.")
  const trimmed = input.trim().replace(/^#/, "")
  if (trimmed === "") throw new Error("Invalid job ID: empty string.")
  return trimmed
}

function requireCommand(args: unknown): string {
  if (!isRecord(args) || typeof args.command !== "string" || args.command.trim() === "") {
    throw new Error("The shell tool was called with invalid arguments: `command` must be a non-empty string.")
  }
  return args.command
}

function optionalWorkdir(args: Record<string, unknown>): string | undefined {
  if (args?.workdir === undefined || args?.workdir === null) return undefined
  if (typeof args.workdir !== "string" || args.workdir.trim() === "") {
    throw new Error("The shell tool was called with invalid arguments: `workdir` must be a non-empty string.")
  }
  return args.workdir
}

function optionalTimeout(args: Record<string, unknown>, toolName: string): number | undefined {
  if (args?.timeout === undefined || args?.timeout === null) return undefined
  const value = Number(args.timeout)
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(
      `The ${toolName} tool was called with invalid arguments: \`timeout\` must be a non-negative number.`,
    )
  }
  return Math.floor(value)
}

function optionalNotificationTimeout(args: Record<string, unknown>): number | undefined {
  if (args?.notification_timeout === undefined || args?.notification_timeout === null) return undefined
  const value = Number(args.notification_timeout)
  if (!Number.isFinite(value) || value < -1) {
    throw new Error(
      "The shell tool was called with invalid arguments: `notification_timeout` must be -1, 0, or a positive number.",
    )
  }
  return Math.floor(value)
}

function optionalBoolean(args: Record<string, unknown>, key: string, toolName: string): boolean {
  const value = args?.[key]
  if (value === undefined || value === null) return false
  if (typeof value !== "boolean") {
    throw new Error(`The ${toolName} tool was called with invalid arguments: \`${key}\` must be a boolean.`)
  }
  return value
}

function optionalOffset(args: Record<string, unknown>): number | undefined {
  if (args?.offset === undefined || args?.offset === null) return undefined
  const value = Number(args.offset)
  if (!Number.isFinite(value) || value < 0) {
    throw new Error('The manage_job tool was called with invalid arguments: `offset` must be a non-negative integer.')
  }
  return Math.floor(value)
}

function requireAction(args: unknown): "list" | "read" | "send_input" | "kill" {
  if (!isRecord(args) || typeof args.action !== "string" || !ACTIONS.has(args.action)) {
    throw new Error(
      'The manage_job tool was called with invalid arguments: `action` must be one of "list", "read", "send_input", or "kill".',
    )
  }
  return args.action as "list" | "read" | "send_input" | "kill"
}

function abortError(): Error {
  const error = new Error("Command aborted")
  error.name = "AbortError"
  return error
}

export function createBundle(input: {
  directory: string
  projectDirectory?: string
  options?: PluginOptions
  assertPermission: AssertPermission
  notify?: SyntheticNotifier
}): Bundle {
  const projectDirectory = input.projectDirectory ?? input.directory
  const resolved = resolveOptions(input.options)
  const shellOption = input.options?.shell
  const config: RuntimeConfig = {
    ...resolved,
    limits: { ...DEFAULT_LIMITS },
    shell: selectShell(typeof shellOption === "string" ? shellOption : undefined),
    directory: input.directory,
  }
  const notifyEnabled = typeof input.notify === "function"

  const registry = new JobRegistry({
    maxJobs: config.max_jobs,
    logRetain: config.log_retain,
    stallAfterMs: config.stall_after_ms,
    exitSettleMs: config.exit_settle_ms,
    spillBytes: config.limits.maxBytes,
    spillLines: config.limits.maxLines,
  })

  if (input.notify) {
    const sendSynthetic = input.notify
    registry.setOnComplete(async (record: JobRecord) => {
      const consumed = registry.consumeForNotification(record, config.limits)
      const payload = describe.backgroundNotification({
        record,
        body: consumed.text,
        hadUnread: consumed.hadUnread,
        truncated: consumed.truncated,
        filePath: consumed.filePath,
      })
      await sendSynthetic({
        sessionID: record.sessionID,
        text: payload.text,
        description: payload.description,
        metadata: payload.metadata,
      })
    })
    registry.setOnWatchdog(async (record: JobRecord, reason) => {
      const consumed = registry.consumeForNotification(record, config.limits)
      const body = consumed.text || registry.jobTail(record, 20, 4096)
      const payload = describe.backgroundWatchdogNotification({
        record,
        reason,
        body,
        hadUnread: consumed.hadUnread,
        truncated: consumed.truncated,
        filePath: consumed.filePath,
      })
      await sendSynthetic({
        sessionID: record.sessionID,
        text: payload.text,
        description: payload.description,
        metadata: payload.metadata,
      })
    })
  }

  function foregroundResult(record: JobRecord, groupSurvivors: boolean | null): ToolResultLike {
    const formatted = registry.formatCompleted(record, config.limits, 0)
    return {
      content: describe.foregroundReceipt({
        record,
        body: formatted.text,
        groupSurvivors,
      }),
      metadata: {
        status: "completed",
        truncated: formatted.truncated,
        ...(formatted.filePath ? { fullOutputPath: formatted.filePath } : {}),
        ...(record.exitCode !== null ? { exit: record.exitCode } : {}),
        ...(record.signal !== null ? { signal: record.signal } : {}),
      },
    }
  }

  async function backgroundResult(
    outcome: Extract<StartOutcome, { kind: "job" }>,
    sessionID: string,
    waitMs: number,
  ): Promise<ToolResultLike> {
    const read = await registry.read(sessionID, outcome.record.id, undefined, 0, config.limits)
    if (read && !read.running) {
      // Command exited right at promotion time: return a clean completed result
      // rather than claiming it is still running in the background.
      return foregroundResult(read.record, registry.groupSurvivors(read.record.id))
    }
    const body = read?.text || outcome.record.spawnError || ""
    const nextOffset = read?.nextOffset ?? 0
    const filePath = read?.filePath ?? outcome.record.filePath ?? undefined
    return {
      content: describe.backgroundReceipt({
        record: outcome.record,
        body,
        skippedStart: read?.skippedStart ?? 0,
        skippedEnd: read?.skippedEnd ?? 0,
        skippedBytes: read?.skippedBytes ?? 0,
        filePath,
        timeoutMs: outcome.origin === "auto" ? waitMs : undefined,
        notifyEnabled,
      }),
      metadata: {
        jobId: outcome.record.id,
        background: true,
        status: outcome.record.status,
        truncated: read?.truncated ?? false,
        nextOffset,
        ...(outcome.record.pid > 0 ? { pid: outcome.record.pid } : {}),
        ...(filePath ? { fullOutputPath: filePath } : {}),
      },
    }
  }

  async function readJob(
    sessionID: string,
    id: string,
    offset: number | undefined,
    waitMs: number,
    options?: { abort?: AbortSignal; sentBytes?: number },
  ): Promise<ToolResultLike | undefined> {
    const outcome = await registry.read(sessionID, id, offset, waitMs, config.limits, { abort: options?.abort })
    if (!outcome) return undefined
    const record = outcome.record
    const elapsed = Date.now() - record.startedAt

    if (!outcome.running) {
      const unread = outcome.text.length > 0
      const fallbackTail = unread ? "" : registry.jobTail(record, 40, 8192)
      const body = unread ? outcome.text : fallbackTail || record.spawnError || ""
      return {
        content: describe.exitReceipt({
          record,
          body,
          skippedStart: outcome.skippedStart,
          skippedEnd: outcome.skippedEnd,
          skippedBytes: outcome.skippedBytes,
          pendingBytes: outcome.pendingBytes,
          filePath: outcome.filePath,
          killed: record.status === "killed",
          groupSurvivors: record.status === "killed" ? null : registry.groupSurvivors(id),
          sentBytes: options?.sentBytes,
        }),
        metadata: {
          jobId: id,
          status: record.status,
          truncated: outcome.truncated,
          nextOffset: outcome.nextOffset,
          ...(record.exitCode !== null ? { exit: record.exitCode } : {}),
          ...(record.signal !== null ? { signal: record.signal } : {}),
          ...(outcome.filePath ? { fullOutputPath: outcome.filePath } : {}),
        },
      }
    }

    if (outcome.text.length === 0 && outcome.stalled) {
      return {
        content: describe.stalledReceipt({
          record,
          elapsedMs: elapsed,
          silentForMs: outcome.silentForMs,
          nextOffset: outcome.nextOffset,
          sentBytes: options?.sentBytes,
        }),
        metadata: {
          jobId: id,
          status: "stalled",
          truncated: false,
          nextOffset: outcome.nextOffset,
          silentForMs: outcome.silentForMs,
          ...(record.pid > 0 ? { pid: record.pid } : {}),
        },
      }
    }

    return {
      content: describe.runningReceipt({
        record,
        nextOffset: outcome.nextOffset,
        chunk: outcome.text,
        elapsedMs: elapsed,
        skippedStart: outcome.skippedStart,
        skippedEnd: outcome.skippedEnd,
        skippedBytes: outcome.skippedBytes,
        pendingBytes: outcome.pendingBytes,
        filePath: outcome.filePath,
        sentBytes: options?.sentBytes,
      }),
      metadata: {
        jobId: id,
        status: record.status,
        truncated: outcome.truncated,
        nextOffset: outcome.nextOffset,
        silentForMs: outcome.silentForMs,
        ...(record.pid > 0 ? { pid: record.pid } : {}),
        ...(outcome.filePath ? { fullOutputPath: outcome.filePath } : {}),
      },
    }
  }

  const shellTool: ToolInfoLike = {
    name: "shell",
    description: describe.buildShellDescription(config, notifyEnabled),
    options: { codemode: false },
    input: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command string to execute" },
        workdir: {
          type: "string",
          description:
            "Working directory to execute the command in. Defaults to the current working directory. When possible, avoid changing directories in the command and set the working directory here instead.",
        },
        timeout: {
          type: "integer",
          minimum: 0,
          maximum: MAX_TIMEOUT_MS,
          description: describe.shellTimeoutParameter(config),
        },
        background: {
          type: "boolean",
          description: describe.shellBackgroundParameter(config, notifyEnabled),
        },
        notification_timeout: {
          type: "integer",
          minimum: -1,
          maximum: MAX_TIMEOUT_MS,
          description: describe.shellNotificationTimeoutParameter(config),
        },
      },
      required: ["command"],
    },
    execute: async (args, ctx): Promise<ToolResultLike> => {
      const command = requireCommand(args)
      const workdir = optionalWorkdir(args)
      const background = optionalBoolean(args, "background", "shell")
      const timeout = optionalTimeout(args, "shell")
      const requestedNotify = optionalNotificationTimeout(args)
      const daemon = requestedNotify !== undefined && requestedNotify <= 0
      const notificationTimeoutMs = daemon
        ? 0
        : Math.min(requestedNotify ?? config.notification_timeout_ms, MAX_TIMEOUT_MS)
      const defaultWaitMs = background ? config.background_wait_ms : config.inline_wait_ms
      const requested = timeout === undefined ? defaultWaitMs : timeout
      const waitMs = Math.min(requested, MAX_TIMEOUT_MS)

      const requestedCwd = workdir
        ? await resolveWorkdirPath(workdir, config.directory, config.shell)
        : config.directory
      const cwd = await authorizeShellCommand({
        command,
        cwd: requestedCwd,
        shell: config.shell,
        locationDirectory: config.directory,
        projectDirectory,
        invocation: {
          sessionID: ctx.sessionID,
          ...(ctx.agent !== undefined ? { agent: ctx.agent } : {}),
          ...(ctx.messageID !== undefined && ctx.id !== undefined
            ? { source: { type: "tool", messageID: ctx.messageID, id: ctx.id } }
            : {}),
        },
        assertPermission: input.assertPermission,
      })
      validateWorkdir(cwd)

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        AGENT: "1",
        OPENCODE: "1",
        AI_AGENT: process.env.AI_AGENT || "opencode",
        OPENCODE_SESSION_ID: ctx.sessionID,
      }

      const outcome = await registry.start({
        command,
        cwd,
        env,
        shell: config.shell,
        sessionID: ctx.sessionID,
        waitMs,
        origin: background ? "explicit" : "auto",
        daemon,
        notificationTimeoutMs,
        abort: ctx.signal,
        onPreview: (last) => {
          void Promise.resolve(ctx.progress?.({ output: last })).catch(() => {})
        },
      })

      if (outcome.kind === "aborted") throw abortError()
      if (outcome.kind === "completed") return foregroundResult(outcome.record, outcome.groupSurvivors)
      if (ctx.signal?.aborted) {
        await registry.kill(outcome.record.id)
        throw abortError()
      }

      return await backgroundResult(outcome, ctx.sessionID, waitMs)
    },
  }

  const manageJobTool: ToolInfoLike = {
    name: "manage_job",
    description: describe.manageJobDescription(notifyEnabled),
    options: { codemode: false },
    input: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["list", "read", "send_input", "kill"],
          description: describe.manageJobActionParameter(),
        },
        id: {
          type: "string",
          description: describe.manageJobIdParameter(),
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: describe.manageJobOffsetParameter(),
        },
        timeout: {
          type: "integer",
          minimum: 0,
          maximum: MAX_TIMEOUT_MS,
          description: describe.manageJobTimeoutParameter(config),
        },
        input: {
          type: "string",
          description: describe.manageJobInputParameter(),
        },
      },
      required: ["action"],
    },
    execute: async (args, ctx): Promise<ToolResultLike> => {
      const action = requireAction(args)

      if (action === "list") {
        const result = registry.list(ctx.sessionID)
        return {
          content: describe.listReceipt(result),
          metadata: { count: result.entries.length, running: result.running, max: result.max, truncated: false },
        }
      }

      if (args?.id === undefined || args?.id === null) {
        throw new Error(`Missing required argument \`id\` for manage_job action "${action}".`)
      }
      const id = normalizeId(args.id)
      const existing = registry.get(id)
      if (!existing || existing.sessionID !== ctx.sessionID) {
        throw new Error(`Unknown job ID: ${id}. Use manage_job with action "list" to see tracked jobs.`)
      }

      const maxWaitMs = Math.min(config.job_read_max_wait_ms, MAX_TIMEOUT_MS)

      if (action === "read") {
        const offset = optionalOffset(args)
        const requested = optionalTimeout(args, "manage_job") ?? config.job_read_default_wait_ms
        const waitMs = Math.min(requested, maxWaitMs)
        const result = await readJob(ctx.sessionID, id, offset, waitMs, { abort: ctx.signal })
        if (!result) {
          throw new Error(`Unknown job ID: ${id}. Use manage_job with action "list" to see tracked jobs.`)
        }
        return result
      }

      if (action === "send_input") {
        if (typeof args?.input !== "string") {
          throw new Error('Missing required argument `input` (string) for manage_job action "send_input".')
        }
        const sent = await registry.sendInput(ctx.sessionID, id, args.input)
        const requested = optionalTimeout(args, "manage_job") ?? config.job_read_default_wait_ms
        const waitMs = Math.min(requested, maxWaitMs)
        const result = await readJob(ctx.sessionID, id, undefined, waitMs, {
          abort: ctx.signal,
          sentBytes: sent.bytesWritten,
        })
        if (!result) {
          throw new Error(`Unknown job ID: ${id}. Use manage_job with action "list" to see tracked jobs.`)
        }
        return result
      }

      // action === "kill"
      const priorStatus = existing.status
      const record = (await registry.kill(id)) ?? existing
      const outcome = await registry.read(ctx.sessionID, id, undefined, 0, config.limits)
      const unread = outcome?.text ?? ""
      // Unlike read, kill never replays the tail of a log the model has already seen.
      const body = unread.length > 0 ? unread : record.spawnError || ""
      const metadata = {
        jobId: id,
        status: record.status,
        truncated: outcome?.truncated ?? false,
        ...(record.exitCode !== null ? { exit: record.exitCode } : {}),
        ...(record.signal !== null ? { signal: record.signal } : {}),
        ...(outcome?.filePath ? { fullOutputPath: outcome.filePath } : {}),
      }
      if (priorStatus === "running" && record.status === "killed") {
        return {
          content: describe.killReceipt({
            record,
            body,
            skippedStart: outcome?.skippedStart,
            skippedEnd: outcome?.skippedEnd,
            skippedBytes: outcome?.skippedBytes,
            pendingBytes: outcome?.pendingBytes,
            filePath: outcome?.filePath,
            groupSurvivors: registry.groupSurvivors(id),
          }),
          metadata,
        }
      }
      return {
        content: describe.exitReceipt({
          record,
          body,
          skippedStart: outcome?.skippedStart,
          skippedEnd: outcome?.skippedEnd,
          skippedBytes: outcome?.skippedBytes,
          pendingBytes: outcome?.pendingBytes,
          filePath: outcome?.filePath,
          killed: record.status === "killed",
          alreadyFinished: true,
          groupSurvivors: record.status === "killed" ? null : registry.groupSurvivors(id),
        }),
        metadata,
      }
    },
  }

  return {
    tools: [shellTool, manageJobTool],
    description: shellTool.description,
    registry,
    killOnSessionEnd: config.kill_on_session_end,
  }
}

export { JobLimitError }
