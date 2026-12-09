import type { ShellCreatedInfo, ShellExitedInfo } from "./lib/jobs"
import { createBundle, type ToolInfoLike } from "./lib/tools"

type ExecuteAfterEvent = {
  tool: string
  sessionID: string
  input: unknown
  status: "completed" | "error"
  result?: {
    output?: unknown
    metadata?: Record<string, unknown>
  }
}

type PluginContext = {
  options?: Record<string, unknown>
  tool: {
    transform: (callback: (editor: { add: (tool: ToolInfoLike) => void }) => void) => Promise<unknown>
    hook: (name: "execute.after", callback: (event: ExecuteAfterEvent) => void) => Promise<unknown>
  }
  event: {
    subscribe: (options?: { signal?: AbortSignal }) => AsyncIterable<{
      type: string
      data?: Record<string, unknown>
    }>
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export default {
  id: "opencode-background-jobs",
  setup: async (ctx: PluginContext) => {
    const bundle = createBundle({ options: ctx.options })
    const controller = new AbortController()

    await ctx.tool.transform((editor) => {
      for (const tool of bundle.tools) editor.add(tool)
    })

    await ctx.tool.hook("execute.after", (event) => {
      if (event.tool !== "shell" || event.status !== "completed") return
      const metadata = asRecord(event.result?.metadata)
      const output = asRecord(event.result?.output)
      const input = asRecord(event.input)
      const shellID =
        typeof metadata?.shellID === "string"
          ? metadata.shellID
          : typeof output?.shellID === "string"
            ? output.shellID
            : undefined
      if (!shellID) return

      const pid =
        typeof metadata?.pid === "number"
          ? metadata.pid
          : typeof output?.pid === "number"
            ? output.pid
            : undefined
      const filePath = typeof output?.outputPath === "string" ? output.outputPath : undefined
      const status = typeof metadata?.status === "string" ? metadata.status : undefined
      const exitCode = typeof output?.exitCode === "number" ? output.exitCode : null
      const command = typeof input?.command === "string" ? input.command : ""
      const workdir = typeof input?.workdir === "string" ? input.workdir : undefined

      bundle.registry.trackToolResult({
        sessionID: event.sessionID,
        shellID,
        command,
        workdir,
        filePath,
        pid,
        status,
        exitCode,
      })
    })

    void (async () => {
      for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
        if (event.type === "shell.created") {
          const info = asRecord(event.data?.info) as ShellCreatedInfo | undefined
          if (info && typeof info.id === "string") bundle.registry.trackCreated(info)
          continue
        }
        if (event.type === "shell.exited") {
          const data = event.data as ShellExitedInfo | undefined
          if (data && typeof data.id === "string") bundle.registry.trackExited(data)
          continue
        }
        if (event.type === "shell.deleted") {
          const id = event.data?.id
          if (typeof id === "string") bundle.registry.trackDeleted(id)
          continue
        }
        if (event.type === "session.deleted" && bundle.killOnSessionEnd) {
          const sessionID = event.data?.sessionID
          if (typeof sessionID === "string") await bundle.registry.killSessionJobs(sessionID)
        }
      }
    })().catch(() => {})

    return async () => {
      controller.abort()
      bundle.registry.dispose()
    }
  },
}
