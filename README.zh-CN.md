# opencode-background-jobs

[English](README.md) | 中文

配合 OpenCode 原生 `shell` 工具使用的伴生插件，提供 `job_list`、`job_read`、`job_kill` 三个管理工具。

与 v1 不同，本插件**不再替换** OpenCode 内置的 `shell` 工具，完整保留原生能力：

- 原生 `background: true`、超时自动转后台、以及 `Ctrl+B` 快捷键手动转后台
- 原生 `process-daemon` 持久化与服务端重启接管
- 原生 TUI / Desktop 状态展示与停止按钮
- 原生后台命令结束通知

插件通过监听 `shell.created` / `shell.exited` / `shell.deleted` 事件及 `execute.after` 钩子被动追踪原生 `shell` 任务，为模型补充按 `shellID` 列出、游标增量读取和主动终止后台进程的能力。

## 工具

| 工具 | 说明 |
|---|---|
| `job_list` | 列出当前会话追踪到的 shell 任务（`shellID`、状态、运行时长、PID、退出码）。 |
| `job_read` | 按 `shellID` 增量读取原生后台 shell 的输出文件。按会话单独记录读取游标（`next_offset`），支持 `offset: 0`、`timeout` 阻塞等待和 `wait_for_exit`。 |
| `job_kill` | 纯 kill：按 `shellID` 终止运行中的进程树，不附带读取或重放未读输出（进程退出后 OpenCode 会触发原生的退出通知）。 |

## 安装

把插件文件夹复制到 OpenCode 插件目录：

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

重启 OpenCode 即可，无需额外配置。

## 配置项

所有配置项都可以写在 `opencode.json` 的插件选项里，或通过对应的环境变量设置：

| 选项 | 环境变量 | 默认值 | 说明 |
|---|---|---|---|
| `log_retain` | `OPENCODE_BASH_BG_LOG_RETAIN` | `20` | 内存中保留多少条已完成任务的记录。 |
| `stall_after_ms` | `OPENCODE_BASH_BG_STALL_AFTER_MS` | `30000` | 输出文件多久没有增长时，在 `job_read` 中标记为 *stalled*（停滞）。 |
| `job_read_max_wait_ms` | `OPENCODE_BASH_BG_JOB_READ_MAX_WAIT_MS` | `60000` | `job_read` 的 `timeout` 参数上限（硬上限 15 分钟）。 |
| `job_read_default_wait_ms` | `OPENCODE_BASH_BG_JOB_READ_DEFAULT_WAIT_MS` | `5000` | 省略 `timeout` 时 `job_read` 的默认等待时间。 |
| `example_wait_ms` | `OPENCODE_BASH_BG_EXAMPLE_WAIT_MS` | `5000` | 生成的 `job_read` 工具说明里展示的示例等待值。 |
| `kill_on_session_end` | `OPENCODE_BASH_BG_KILL_ON_SESSION_END` | `false` | 会话删除（`session.deleted`）时是否杀掉该会话仍在运行的任务。 |

## License

MIT
