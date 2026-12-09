export type PluginOptions = Record<string, unknown> | undefined

export type ResolvedOptions = {
  log_retain: number
  stall_after_ms: number
  job_read_max_wait_ms: number
  job_read_default_wait_ms: number
  example_wait_ms: number
  kill_on_session_end: boolean
}

export type RuntimeConfig = ResolvedOptions & {
  limits: { maxLines: number; maxBytes: number }
}

export const DEFAULTS: ResolvedOptions = {
  log_retain: 20,
  stall_after_ms: 30_000,
  job_read_max_wait_ms: 60_000,
  job_read_default_wait_ms: 5_000,
  example_wait_ms: 5_000,
  kill_on_session_end: false,
}

export const DEFAULT_LIMITS = { maxLines: 2000, maxBytes: 50 * 1024 }

// Hard ceiling for job_read timeout options (15 minutes).
export const MAX_TIMEOUT_MS = 15 * 60_000

const ENV = {
  log_retain: "OPENCODE_BASH_BG_LOG_RETAIN",
  stall_after_ms: "OPENCODE_BASH_BG_STALL_AFTER_MS",
  job_read_max_wait_ms: "OPENCODE_BASH_BG_JOB_READ_MAX_WAIT_MS",
  job_read_default_wait_ms: "OPENCODE_BASH_BG_JOB_READ_DEFAULT_WAIT_MS",
  example_wait_ms: "OPENCODE_BASH_BG_EXAMPLE_WAIT_MS",
  kill_on_session_end: "OPENCODE_BASH_BG_KILL_ON_SESSION_END",
} as const

function pickNumber(
  key: Exclude<keyof typeof ENV, "kill_on_session_end">,
  options: PluginOptions,
  env: NodeJS.ProcessEnv,
  min: number,
): number | undefined {
  const fromOptions = options?.[key]
  if (typeof fromOptions === "number" && Number.isFinite(fromOptions) && fromOptions >= min) {
    return Math.floor(fromOptions)
  }
  const raw = env[ENV[key]]
  if (raw === undefined || raw.trim() === "") return undefined
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed < min) return undefined
  return Math.floor(parsed)
}

function pickBoolean(key: "kill_on_session_end", options: PluginOptions, env: NodeJS.ProcessEnv): boolean | undefined {
  const fromOptions = options?.[key]
  if (typeof fromOptions === "boolean") return fromOptions
  const raw = env[ENV[key]]
  if (raw === undefined || raw.trim() === "") return undefined
  return ["1", "true", "yes", "on"].includes(raw.trim().toLowerCase())
}

export function resolveOptions(
  options: PluginOptions,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedOptions {
  return {
    log_retain: pickNumber("log_retain", options, env, 1) ?? DEFAULTS.log_retain,
    stall_after_ms: pickNumber("stall_after_ms", options, env, 1) ?? DEFAULTS.stall_after_ms,
    job_read_max_wait_ms: Math.min(
      pickNumber("job_read_max_wait_ms", options, env, 0) ?? DEFAULTS.job_read_max_wait_ms,
      MAX_TIMEOUT_MS,
    ),
    job_read_default_wait_ms: Math.min(
      pickNumber("job_read_default_wait_ms", options, env, 0) ?? DEFAULTS.job_read_default_wait_ms,
      MAX_TIMEOUT_MS,
    ),
    example_wait_ms: pickNumber("example_wait_ms", options, env, 0) ?? DEFAULTS.example_wait_ms,
    kill_on_session_end: pickBoolean("kill_on_session_end", options, env) ?? DEFAULTS.kill_on_session_end,
  }
}
