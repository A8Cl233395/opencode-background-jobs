# opencode-background-jobs

English | [中文](README.zh-CN.md)

Companion tools (`job_list`, `job_read`, `job_kill`) for OpenCode's native background `shell` tool.

Unlike v1, this plugin **does not replace** OpenCode's built-in `shell` tool. You keep all native OpenCode capabilities:

- Native `background: true`, timeout-to-background, and `Ctrl+B` manual backgrounding
- Native `process-daemon` persistence across server restarts/handoffs
- Native TUI / Desktop status and Stop controls
- Native completion notifications when a background shell finishes

The plugin passively tracks native `shell` invocations via `shell.created` / `shell.exited` / `shell.deleted` events and `execute.after` hooks, giving the model explicit tools to list, incrementally read, and kill background shells by `shellID`.

## Tools

| Tool | Description |
|---|---|
| `job_list` | List tracked shell commands in the current session (`shellID`, status, elapsed time, PID, exit code). |
| `job_read` | Incrementally read a background shell's output file by `shellID`. Tracks a per-session read cursor (`next_offset`), supports `offset: 0`, `timeout`, and `wait_for_exit`. |
| `job_kill` | Pure kill: terminates a running shell's process tree by `shellID` without reading/replaying output (OpenCode delivers its native exit notification once the process exits). |

## Installation

Copy the plugin folder into your OpenCode plugin directory:

```
~/.config/opencode/plugin/background-jobs/
  index.ts
  lib/
    config.ts
    describe.ts
    jobs.ts
    spawn.ts
    tools.ts
    truncate.ts
```

Restart OpenCode. No configuration is required.

## Options

Options can be set on the plugin entry in `opencode.json` or via environment variables:

| Option | Env var | Default | Description |
|---|---|---|---|
| `log_retain` | `OPENCODE_BASH_BG_LOG_RETAIN` | `20` | Number of completed shell records to retain in memory. |
| `stall_after_ms` | `OPENCODE_BASH_BG_STALL_AFTER_MS` | `30000` | Mark a running shell as *stalled* if its output file has not grown for this long. |
| `job_read_max_wait_ms` | `OPENCODE_BASH_BG_JOB_READ_MAX_WAIT_MS` | `60000` | Maximum `timeout` for `job_read` (hard-capped at 15 minutes). |
| `job_read_default_wait_ms` | `OPENCODE_BASH_BG_JOB_READ_DEFAULT_WAIT_MS` | `5000` | Default wait time for `job_read` when `timeout` is omitted. |
| `example_wait_ms` | `OPENCODE_BASH_BG_EXAMPLE_WAIT_MS` | `5000` | Example wait time shown in the generated `job_read` description. |
| `kill_on_session_end` | `OPENCODE_BASH_BG_KILL_ON_SESSION_END` | `false` | Kill running tracked shell processes when `session.deleted` fires. |

## License

MIT
