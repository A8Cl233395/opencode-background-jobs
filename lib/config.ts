export type PluginOptions = Record<string, unknown> | undefined

export type ResolvedOptions = {
  inline_wait_ms: number
  background_wait_ms: number
  notification_timeout_ms: number
  max_jobs: number
  log_retain: number
  stall_after_ms: number
  exit_settle_ms: number
  job_read_max_wait_ms: number
  job_read_default_wait_ms: number
  kill_on_session_end: boolean
}

export type RuntimeConfig = ResolvedOptions & {
  limits: { maxLines: number; maxBytes: number }
  shell: string
  directory: string
}

// Hard ceiling for every user-facing timeout and for the options that feed
// them: shell.timeout, manage_job.timeout, inline_wait_ms, background_wait_ms,
// job_read_max_wait_ms, job_read_default_wait_ms.
export const MAX_TIMEOUT_MS = 15 * 60_000

export const DEFAULTS: ResolvedOptions = {
  inline_wait_ms: 30_000,
  background_wait_ms: 5_000,
  notification_timeout_ms: 120_000,
  max_jobs: 8,
  log_retain: 20,
  stall_after_ms: 30_000,
  exit_settle_ms: 200,
  job_read_max_wait_ms: MAX_TIMEOUT_MS,
  job_read_default_wait_ms: 5_000,
  kill_on_session_end: false,
}

export const DEFAULT_LIMITS = { maxLines: 2000, maxBytes: 50 * 1024 }

const ENV = {
  inline_wait_ms: "OPENCODE_BASH_BG_INLINE_WAIT_MS",
  background_wait_ms: "OPENCODE_BASH_BG_BACKGROUND_WAIT_MS",
  notification_timeout_ms: "OPENCODE_BASH_BG_NOTIFICATION_TIMEOUT_MS",
  max_jobs: "OPENCODE_BASH_BG_MAX_JOBS",
  log_retain: "OPENCODE_BASH_BG_LOG_RETAIN",
  stall_after_ms: "OPENCODE_BASH_BG_STALL_AFTER_MS",
  exit_settle_ms: "OPENCODE_BASH_BG_EXIT_SETTLE_MS",
  job_read_max_wait_ms: "OPENCODE_BASH_BG_JOB_READ_MAX_WAIT_MS",
  job_read_default_wait_ms: "OPENCODE_BASH_BG_JOB_READ_DEFAULT_WAIT_MS",
  kill_on_session_end: "OPENCODE_BASH_BG_KILL_ON_SESSION_END",
} as const

function pickNumber(
  key: keyof typeof ENV,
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
    inline_wait_ms: Math.min(
      pickNumber("inline_wait_ms", options, env, 0) ?? DEFAULTS.inline_wait_ms,
      MAX_TIMEOUT_MS,
    ),
    background_wait_ms: Math.min(
      pickNumber("background_wait_ms", options, env, 0) ?? DEFAULTS.background_wait_ms,
      MAX_TIMEOUT_MS,
    ),
    notification_timeout_ms: Math.min(
      pickNumber("notification_timeout_ms", options, env, 0) ?? DEFAULTS.notification_timeout_ms,
      MAX_TIMEOUT_MS,
    ),
    max_jobs: pickNumber("max_jobs", options, env, 1) ?? DEFAULTS.max_jobs,
    log_retain: pickNumber("log_retain", options, env, 1) ?? DEFAULTS.log_retain,
    stall_after_ms: pickNumber("stall_after_ms", options, env, 1) ?? DEFAULTS.stall_after_ms,
    exit_settle_ms: pickNumber("exit_settle_ms", options, env, 0) ?? DEFAULTS.exit_settle_ms,
    job_read_max_wait_ms: Math.min(
      pickNumber("job_read_max_wait_ms", options, env, 0) ?? DEFAULTS.job_read_max_wait_ms,
      MAX_TIMEOUT_MS,
    ),
    job_read_default_wait_ms: Math.min(
      pickNumber("job_read_default_wait_ms", options, env, 0) ?? DEFAULTS.job_read_default_wait_ms,
      MAX_TIMEOUT_MS,
    ),
    kill_on_session_end: pickBoolean("kill_on_session_end", options, env) ?? DEFAULTS.kill_on_session_end,
  }
}
