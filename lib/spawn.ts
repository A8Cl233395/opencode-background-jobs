import { spawn } from "node:child_process"

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function isPidAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM"
  }
}

async function taskkill(pid: number): Promise<void> {
  await new Promise<void>((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      resolve()
    }
    const killer = spawn("taskkill", ["/pid", String(pid), "/f", "/t"], {
      stdio: "ignore",
      windowsHide: true,
    })
    killer.once("exit", finish)
    killer.once("error", finish)
  })
}

export async function killProcessTree(pid: number, isAlive: () => boolean): Promise<void> {
  if (!pid) return
  if (process.platform === "win32") {
    if (!isAlive()) return
    await taskkill(pid)
    return
  }
  if (!isAlive()) return
  try {
    process.kill(-pid, "SIGTERM")
    await sleep(200)
    if (isAlive()) process.kill(-pid, "SIGKILL")
  } catch {
    try {
      process.kill(pid, "SIGTERM")
    } catch {}
    await sleep(200)
    if (isAlive()) {
      try {
        process.kill(pid, "SIGKILL")
      } catch {}
    }
  }
}
