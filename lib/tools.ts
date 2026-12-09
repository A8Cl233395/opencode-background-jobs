import { DEFAULT_LIMITS, MAX_TIMEOUT_MS, resolveOptions, type PluginOptions, type RuntimeConfig } from "./config"
import { JobRegistry } from "./jobs"
import * as describe from "./describe"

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

export type Bundle = {
  tools: ToolInfoLike[]
  registry: JobRegistry
  killOnSessionEnd: boolean
}

function normalizeId(input: unknown): string {
  if (typeof input !== "string") throw new Error("Invalid shellID: expected a string.")
  const trimmed = input.trim().replace(/^#/, "")
  if (trimmed === "") throw new Error("Invalid shellID: empty string.")
  return trimmed
}

const idSchema = {
  type: "string",
  description: "shellID returned by the shell tool or job_list (e.g. sh_...).",
}

export function createBundle(input: { options?: PluginOptions }): Bundle {
  const resolved = resolveOptions(input.options)
  const config: RuntimeConfig = {
    ...resolved,
    limits: { ...DEFAULT_LIMITS },
  }

  const registry = new JobRegistry({
    logRetain: config.log_retain,
    stallAfterMs: config.stall_after_ms,
  })

  async function readJob(
    sessionID: string,
    id: string,
    offset: number | undefined,
    waitMs: number,
    options?: { waitForExit?: boolean; abort?: AbortSignal },
  ): Promise<ToolResultLike | undefined> {
    const outcome = await registry.read(sessionID, id, offset, waitMs, config.limits, options)
    if (!outcome) return undefined
    const record = outcome.record
    const elapsed = Date.now() - record.startedAt

    if (!outcome.running) {
      const unread = outcome.text.length > 0
      const pendingBytes = unread ? Math.max(0, record.bytes - outcome.nextOffset) : 0
      return {
        content: describe.exitReceipt({
          record,
          body: unread ? outcome.text : registry.jobTail(record, 40, 8192),
          pendingBytes,
          killed: record.status === "killed",
        }),
        metadata: { shellID: id, status: record.status, exit: record.exitCode, next_offset: outcome.nextOffset },
      }
    }

    if (outcome.text.length === 0 && outcome.stalled) {
      return {
        content: describe.stalledReceipt({ record, silentForMs: outcome.silentForMs }),
        metadata: { shellID: id, status: "stalled", silentForMs: outcome.silentForMs },
      }
    }

    return {
      content: describe.runningReceipt({
        record,
        nextOffset: outcome.nextOffset,
        chunk: outcome.text,
        elapsedMs: elapsed,
      }),
      metadata: {
        shellID: id,
        status: record.status,
        next_offset: outcome.nextOffset,
        silentForMs: outcome.silentForMs,
      },
    }
  }

  const jobListTool: ToolInfoLike = {
    name: "job_list",
    description: describe.jobListDescription(),
    options: { codemode: false },
    input: { type: "object", properties: {} },
    execute: async (_args, ctx): Promise<ToolResultLike> => {
      const result = registry.list(ctx.sessionID)
      return {
        content: describe.listReceipt(result),
        metadata: { count: result.entries.length, running: result.running },
      }
    },
  }

  const jobReadTool: ToolInfoLike = {
    name: "job_read",
    description: describe.jobReadDescription(config),
    options: { codemode: false },
    input: {
      type: "object",
      properties: {
        id: idSchema,
        offset: {
          type: "integer",
          minimum: 0,
          description:
            "Byte offset to read from. Omit to continue from the previous read; pass 0 to re-read from the beginning.",
        },
        timeout: {
          type: "integer",
          minimum: 0,
          maximum: MAX_TIMEOUT_MS,
          description: describe.jobReadTimeoutParameter(config),
        },
        wait_for_exit: {
          type: "boolean",
          description: describe.jobReadWaitForExitParameter(),
        },
      },
      required: ["id"],
    },
    execute: async (args, ctx): Promise<ToolResultLike> => {
      const id = normalizeId(args?.id)
      const existing = registry.get(id)
      if (!existing || existing.sessionID !== ctx.sessionID) {
        throw new Error(`Unknown shellID ${id}. Run job_list to see tracked shell jobs.`)
      }
      const offset = typeof args?.offset === "number" && args.offset >= 0 ? Math.floor(args.offset) : undefined
      const waitForExit = args?.wait_for_exit === true
      const requested =
        typeof args?.timeout === "number" && args.timeout >= 0
          ? Math.floor(args.timeout)
          : config.job_read_default_wait_ms
      const maxWaitMs = waitForExit ? MAX_TIMEOUT_MS : Math.min(config.job_read_max_wait_ms, MAX_TIMEOUT_MS)
      const waitMs = Math.min(requested, maxWaitMs)
      const result = await readJob(ctx.sessionID, id, offset, waitMs, {
        waitForExit,
        abort: ctx.signal,
      })
      if (!result) {
        throw new Error(`Unknown shellID ${id}. Run job_list to see tracked shell jobs.`)
      }
      return result
    },
  }

  const jobKillTool: ToolInfoLike = {
    name: "job_kill",
    description: describe.jobKillDescription(),
    options: { codemode: false },
    input: {
      type: "object",
      properties: { id: idSchema },
      required: ["id"],
    },
    execute: async (args, ctx): Promise<ToolResultLike> => {
      const id = normalizeId(args?.id)
      const existing = registry.get(id)
      if (!existing || existing.sessionID !== ctx.sessionID) {
        throw new Error(`Unknown shellID ${id}. Run job_list to see tracked shell jobs.`)
      }
      const outcome = await registry.kill(id)
      if (!outcome) {
        throw new Error(`Unknown shellID ${id}. Run job_list to see tracked shell jobs.`)
      }
      return {
        content: describe.killReceipt(outcome),
        metadata: {
          shellID: id,
          status: outcome.record.status,
          killed: outcome.killed,
          ...(outcome.record.pid !== null ? { pid: outcome.record.pid } : {}),
        },
      }
    },
  }

  return {
    tools: [jobListTool, jobReadTool, jobKillTool],
    registry,
    killOnSessionEnd: config.kill_on_session_end,
  }
}
