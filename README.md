# opencode-background-jobs

English | [中文](README.zh-CN.md)

Shell commands that outlive their tool call. This OpenCode server plugin
replaces the built-in `shell` tool with a version that promotes long-running
commands to tracked **background jobs** instead of stopping them on timeout,
notifies the session automatically when a background job completes, and adds a
single `manage_job` companion tool (`list`, `read`, `send_input`, `kill`). A
bundled TUI half adds a live `/jobs` dialog for inspecting and stopping jobs.

## Tools

| Tool | Description |
|---|---|
| `shell` | Same 4-parameter interface as OpenCode's built-in `shell` tool (`command`, `workdir`, `timeout`, `background`), with unified timeout semantics: `timeout` is always how long to wait before moving a still-running command to the background (default `30000` ms, or `5000` ms when `background: true`; `0` moves to background immediately; hard-capped at 15 minutes). Background jobs are never killed by `timeout` and notify the session via `<background-result>` on exit. |
| `manage_job` | Unified background job manager with `action: "list" \| "read" \| "send_input" \| "kill"`. `read` waits up to `timeout` for the job to exit (or returns immediately if already finished or `timeout: 0`) and returns incremental/tail-bounded output; `send_input` writes to the running job's stdin pipe and performs a `read` wait; `kill` stops the whole process group/tree and suppresses duplicate exit notifications. |

Jobs are tracked per session and live for the current OpenCode instance.

## Jobs dialog

The repository also ships `tui.tsx`, the TUI half of the plugin. It adds a
`/jobs` dialog for the selected session: live status, elapsed time, a command
preview, output viewing, and a kill action. The dialog talks to the server half
over the plugin RPC bridge (`lib/rpc.ts`); on a host without that bridge the
server plugin still loads and the tools keep working, only the dialog is
unavailable.

Copy `tui.tsx` alongside `index.ts` when installing from source.

## Install

Copy the plugin folder into your OpenCode plugin directory:

```
~/.config/opencode/plugin/background-jobs/
  index.ts
  tui.tsx
  lib/
    config.ts
    describe.ts
    jobs.ts
    ...
```

Restart OpenCode. The plugin registers itself; no configuration is required.

## Options

Every option can be set either in the `plugin` entry of `opencode.json` (or the
plugin options object of your build) or through the matching environment
variable:

| Option | Environment | Default | Description |
|---|---|---|---|
| `inline_wait_ms` | `OPENCODE_BASH_BG_INLINE_WAIT_MS` | `30000` | Default wait time for foreground commands (`background: false`) before moving to the background (hard-capped at 15 minutes). |
| `background_wait_ms` | `OPENCODE_BASH_BG_BACKGROUND_WAIT_MS` | `5000` | Default wait time when `background: true` so startup output or immediate failures are captured before moving to the background (hard-capped at 15 minutes). |
| `max_jobs` | `OPENCODE_BASH_BG_MAX_JOBS` | `8` | Maximum number of concurrently running jobs per session; starting one more raises a job-limit error. |
| `log_retain` | `OPENCODE_BASH_BG_LOG_RETAIN` | `20` | How many finished job records are kept; older ones are pruned. |
| `stall_after_ms` | `OPENCODE_BASH_BG_STALL_AFTER_MS` | `30000` | A running job with no output for this long is flagged as stalled when checked with `manage_job`. |
| `exit_settle_ms` | `OPENCODE_BASH_BG_EXIT_SETTLE_MS` | `200` | Max grace period after process exit for stdout/stderr pipes to drain before recording final output. |
| `job_read_default_wait_ms` | `OPENCODE_BASH_BG_JOB_READ_DEFAULT_WAIT_MS` | `5000` | Default `timeout` for `manage_job` actions `read` and `send_input`. |
| `job_read_max_wait_ms` | `OPENCODE_BASH_BG_JOB_READ_MAX_WAIT_MS` | `900000` | Upper bound for `manage_job` `timeout` (hard-capped at 15 minutes). |
| `kill_on_session_end` | `OPENCODE_BASH_BG_KILL_ON_SESSION_END` | `false` | Kill a session's running jobs when that session is deleted. |

## Notes

- All timeouts are hard-capped at 15 minutes (`900000` ms).
- Large outputs spill from memory to a file under the OpenCode data directory
  (`$XDG_DATA_HOME/opencode/tool-output`, by default
  `~/.local/share/opencode/tool-output`). Completed commands and completion
  notifications keep both the head and tail (cutting the middle, matching
  OpenCode's built-in `shell`), while `manage_job` `read` without `offset`
  returns the latest tail when unread output exceeds the single-read limit.
- `manage_job` `send_input` writes to the child process's stdin pipe (not a
  PTY), then waits up to `timeout` and returns the job's status and output.
- `manage_job` `kill` stops the whole process group on Unix and the whole
  process tree on Windows, so compilers, dev servers, and watchers do not leak.
- When `ctx.session.synthetic` is available, background jobs that finish on
  their own deliver a `<background-result kind="shell" ...>` notification
  automatically; jobs stopped via `kill` or already observed exiting via `read`
  suppress duplicate notifications.
- Aborting a `shell` call stops the command it started instead of leaving an
  untracked process behind. Once the background receipt is returned, the job
  belongs to the session and must be stopped with `manage_job` `kill`.
- Restarting OpenCode drops the registry; jobs of a previous instance are not
  re-adopted.
- Permission checks match OpenCode's built-in `shell` tool (`external_directory`
  and `shell` via `ctx.permission.assert`, using the portable shell scanner),
  requiring OpenCode v2.0.29+.

## License

MIT
