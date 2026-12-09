# opencode-background-jobs

[English](README.md) | 中文

让 shell 命令活过工具调用本身。这是一个 OpenCode 服务端插件：它把内置的
`shell` 工具替换成一个会把长时间运行的命令**转成受管理的后台任务**（而不是
在超时时杀掉）的版本，任务结束时自动向会话发送完成通知，并提供统一的
`manage_job` 管理工具（`list`、`read`、`send_input`、`kill`）。仓库还包含
TUI 部分，提供一个实时 `/jobs` 对话框用于查看和停止任务。

## 工具

| 工具 | 说明 |
|---|---|
| `shell` | 与 OpenCode 内置 `shell` 工具保持相同的 4 个参数（`command`、`workdir`、`timeout`、`background`），且统一了 `timeout` 语义：`timeout` 始终表示同步等待多久后将仍在运行的命令转入后台（默认 `30000` ms，`background: true` 时默认 `5000` ms；`0` 表示立即转后台；硬上限 15 分钟）。后台任务不会被 `timeout` 杀掉，自然退出时会发送 `<background-result>` 自动通知。 |
| `manage_job` | 统一的后台任务管理工具，支持 `action: "list" \| "read" \| "send_input" \| "kill"`。`read` 最多等待 `timeout` 毫秒直到任务退出（已结束或 `timeout: 0` 时立即返回）并返回未读输出（超限时优先返回尾部）；`send_input` 向运行中任务的 stdin 管道写入文本并自动执行一次 `read` 等待；`kill` 结束整个进程组/进程树并抑制重复的退出通知。 |

任务按会话隔离，只在当前 OpenCode 实例存活期间有效。

## 任务对话框

仓库还包含 `tui.tsx`，即插件的 TUI 部分。它为当前选中的会话添加 `/jobs`
对话框：实时状态、运行时长、命令预览、输出查看以及结束任务。对话框通过插件
RPC 桥（`lib/rpc.ts`）与服务端部分通信；宿主没有该桥时服务端插件仍会正常加载，
工具照常工作，只是没有对话框。

从源码安装时，请把 `tui.tsx` 和 `index.ts` 放在同一目录。

## 安装

把插件文件夹复制到 OpenCode 插件目录：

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

重启 OpenCode。插件会自行注册，无需配置。

## 配置项

所有配置项都可以写在 `opencode.json` 的 `plugin` 条目（或你的版本对应的插件
选项对象）里，也可以通过对应的环境变量设置：

| 选项 | 环境变量 | 默认值 | 说明 |
|---|---|---|---|
| `inline_wait_ms` | `OPENCODE_BASH_BG_INLINE_WAIT_MS` | `30000` | 前台命令（`background: false`）默认等待多久后转入后台（硬上限 15 分钟）。 |
| `background_wait_ms` | `OPENCODE_BASH_BG_BACKGROUND_WAIT_MS` | `5000` | `background: true` 时的默认等待时长，以便在转后台前捕获启动输出或立即失败（硬上限 15 分钟）。 |
| `max_jobs` | `OPENCODE_BASH_BG_MAX_JOBS` | `8` | 每个会话同时运行的任务数上限；超过会抛出任务数上限错误。 |
| `log_retain` | `OPENCODE_BASH_BG_LOG_RETAIN` | `20` | 保留多少个已完成任务的记录，更旧的会被清理。 |
| `stall_after_ms` | `OPENCODE_BASH_BG_STALL_AFTER_MS` | `30000` | 运行中的任务多久没有输出就在 `manage_job` 查询时提示停滞（可能等待输入或卡住）。 |
| `exit_settle_ms` | `OPENCODE_BASH_BG_EXIT_SETTLE_MS` | `200` | 进程退出后等待 stdout/stderr 管道收尾的最大宽限时间。 |
| `job_read_default_wait_ms` | `OPENCODE_BASH_BG_JOB_READ_DEFAULT_WAIT_MS` | `5000` | `manage_job` 的 `read` / `send_input` 省略 `timeout` 时的默认等待时间。 |
| `job_read_max_wait_ms` | `OPENCODE_BASH_BG_JOB_READ_MAX_WAIT_MS` | `900000` | `manage_job` 的 `timeout` 参数上限（硬上限 15 分钟）。 |
| `kill_on_session_end` | `OPENCODE_BASH_BG_KILL_ON_SESSION_END` | `false` | 会话被删除时是否杀掉该会话仍在运行的任务。 |

## 说明

- 所有 timeout 都有 15 分钟硬上限（`900000` 毫秒）。
- 输出过大时会从内存流式落盘到 OpenCode 数据目录下的文件
  （`$XDG_DATA_HOME/opencode/tool-output`，默认
  `~/.local/share/opencode/tool-output`）。已完成命令和自动完成通知采用与
  OpenCode 原版 `shell` 一致的**头尾保留、截断中间**策略并附带完整文件路径；
  `manage_job` `read` 未传 `offset` 且未读输出超限时优先返回最新尾部。
- `manage_job` `send_input` 向子进程的 stdin 管道写入（非 PTY），随后自动等待
  最多 `timeout` 毫秒并返回状态与输出。
- `manage_job` `kill` 在 Unix 上杀整个进程组、在 Windows 上杀整个进程树，
  编译器、开发服务器、文件监听器都不会残留。
- 宿主支持 `ctx.session.synthetic` 时，后台任务自然结束会自动投递
  `<background-result kind="shell" ...>` 通知；通过 `kill` 停止或已被 `read`
  读到退出结果的任务不会重复通知。
- 中止 `shell` 调用会停止它启动的命令，不会留下无人管理的进程。回执返回后，
  任务归会话所有，需要用 `manage_job` 的 `kill` 停止。
- 重启 OpenCode 会丢失任务注册表，之前实例的任务不会被重新接管。
- 权限校验通过 `ctx.permission.assert` 与内置 `shell` 工具对齐（检查
  `external_directory` 和 `shell` 规则，并使用便携式 shell 扫描器），需要
  OpenCode v2.0.29 及以上版本。

## License

MIT
