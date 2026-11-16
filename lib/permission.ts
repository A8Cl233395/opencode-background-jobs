// Shell permission parsing and external-directory resolution ported from
// opencode v2.2.6 packages/core/src/shell/parse.ts, file-access.ts, and util/wildcard.ts (MIT).

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import * as ShellScan from "./scan"
import { isPowerShell, shellName, windowsPath } from "./shell"

export type PermissionSource = {
  type: "tool"
  messageID: string
  id: string
}

export type PermissionAssertInput = {
  sessionID: string
  agent?: string
  action: string
  resources: string[]
  save?: string[]
  metadata?: Record<string, unknown>
  source?: PermissionSource
}

export type AssertPermission = (input: PermissionAssertInput) => Promise<void>

export type PermissionInvocation = {
  sessionID: string
  agent?: string
  source?: PermissionSource
}

export type ExternalDirectoryAuthorization = {
  action: "external_directory"
  directory: string
  resource: string
  save: string
}

export type AccessTarget = {
  absolute: string
  resource: string
  externalDirectory?: ExternalDirectoryAuthorization
}

export type ScanResult = {
  commands: Array<{ resource: string; save: string }>
  directories: string[]
}

type Part = { type: string; text: string; raw: string; unquotedTilde?: boolean }

const CWD = new Set(["cd", "chdir", "popd", "pushd", "push-location", "set-location"])
const POWERSHELL_LITERAL_FLAG_RE = /^-(?:lp|l(?:i(?:t(?:e(?:r(?:a(?:l(?:p(?:a(?:t(?:h)?)?)?)?)?)?)?)?)?)?|psp(?:a(?:t(?:h)?)?)?):?$/i
const POWERSHELL_STACK_FLAG_RE = /^-(?:stack(?:name|nam|na|n)?|st):?$/i

const ARITY: Record<string, number> = {
  cat: 1,
  cd: 1,
  chmod: 1,
  chown: 1,
  cp: 1,
  echo: 1,
  env: 1,
  export: 1,
  grep: 1,
  kill: 1,
  killall: 1,
  ln: 1,
  ls: 1,
  mkdir: 1,
  mv: 1,
  ps: 1,
  pwd: 1,
  rm: 1,
  rmdir: 1,
  sleep: 1,
  source: 1,
  tail: 1,
  touch: 1,
  unset: 1,
  which: 1,
  aws: 3,
  az: 3,
  bazel: 2,
  brew: 2,
  bun: 2,
  "bun run": 3,
  "bun x": 3,
  cargo: 2,
  "cargo add": 3,
  "cargo run": 3,
  cdk: 2,
  cf: 2,
  cmake: 2,
  composer: 2,
  consul: 2,
  "consul kv": 3,
  crictl: 2,
  deno: 2,
  "deno task": 3,
  doctl: 3,
  docker: 2,
  "docker builder": 3,
  "docker compose": 3,
  "docker container": 3,
  "docker image": 3,
  "docker network": 3,
  "docker volume": 3,
  eksctl: 2,
  "eksctl create": 3,
  firebase: 2,
  flyctl: 2,
  gcloud: 3,
  gh: 3,
  git: 2,
  "git config": 3,
  "git remote": 3,
  "git stash": 3,
  go: 2,
  gradle: 2,
  helm: 2,
  heroku: 2,
  hugo: 2,
  ip: 2,
  "ip addr": 3,
  "ip link": 3,
  "ip netns": 3,
  "ip route": 3,
  kind: 2,
  "kind create": 3,
  kubectl: 2,
  "kubectl kustomize": 3,
  "kubectl rollout": 3,
  kustomize: 2,
  make: 2,
  mc: 2,
  "mc admin": 3,
  minikube: 2,
  mongosh: 2,
  mysql: 2,
  mvn: 2,
  ng: 2,
  npm: 2,
  "npm exec": 3,
  "npm init": 3,
  "npm run": 3,
  "npm view": 3,
  npx: 2,
  nvm: 2,
  nx: 2,
  openssl: 2,
  "openssl req": 3,
  "openssl x509": 3,
  pip: 2,
  pipenv: 2,
  pnpm: 2,
  "pnpm dlx": 3,
  "pnpm exec": 3,
  "pnpm run": 3,
  poetry: 2,
  podman: 2,
  "podman container": 3,
  "podman image": 3,
  psql: 2,
  pulumi: 2,
  "pulumi stack": 3,
  pyenv: 2,
  python: 2,
  rake: 2,
  rbenv: 2,
  "redis-cli": 2,
  rustup: 2,
  serverless: 2,
  sfdx: 3,
  skaffold: 2,
  sls: 2,
  sst: 2,
  swift: 2,
  systemctl: 2,
  terraform: 2,
  "terraform workspace": 3,
  tmux: 2,
  turbo: 2,
  ufw: 2,
  vault: 2,
  "vault auth": 3,
  "vault kv": 3,
  vercel: 2,
  volta: 2,
  wp: 2,
  yarn: 2,
  "yarn dlx": 3,
  "yarn run": 3,
}
const PREFIX_LENGTH = Math.max(...Object.values(ARITY))

const slash = (value: string) => value.replaceAll("\\", "/")

export function wildcardMatch(input: string, pattern: string): boolean {
  const normalized = input.replaceAll("\\", "/")
  let escaped = pattern
    .replaceAll("\\", "/")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")

  if (escaped.endsWith(" .*")) escaped = escaped.slice(0, -3) + "( .*)?"

  return new RegExp("^" + escaped + "$", process.platform === "win32" ? "si" : "s").test(normalized)
}

export function contains(parent: string, child: string): boolean {
  const result = path.relative(parent, child)
  return result === "" || (!path.isAbsolute(result) && result !== ".." && !result.startsWith(`..${path.sep}`))
}

export function resolveAccessPath(directory: string, input: string, home = os.homedir()): string {
  const normalized = windowsPath(input)
  return path.resolve(
    directory,
    normalized === "~"
      ? home
      : normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))
        ? path.join(home, normalized.slice(2))
        : normalized,
  )
}

function statTypeFollowing(file: string): "file" | "directory" | undefined {
  try {
    const stat = fs.statSync(file)
    if (stat.isDirectory()) return "directory"
    if (stat.isFile()) return "file"
    return undefined
  } catch {
    return undefined
  }
}

function findProjectRoot(input: string, markers: readonly string[] = [".git", ".hg"]): string | undefined {
  for (let current = input; ; current = path.dirname(current)) {
    for (const marker of markers) {
      if (fs.existsSync(path.join(current, marker))) return current
    }
    if (path.dirname(current) === current) return undefined
  }
}

export function resolveTarget(
  locationDirectory: string,
  projectDirectory: string,
  inputPath: string,
  kind?: "file" | "directory",
): AccessTarget {
  const absolute = resolveAccessPath(locationDirectory, inputPath)
  const worktree = path.resolve(projectDirectory)
  const internal =
    contains(locationDirectory, absolute) ||
    (worktree !== path.parse(worktree).root && contains(worktree, absolute))
  if (internal) {
    return {
      absolute,
      resource: slash(path.relative(locationDirectory, absolute) || "."),
    }
  }
  const type = kind ?? statTypeFollowing(absolute)
  const directory = type === "directory" ? absolute : path.dirname(absolute)
  const root = findProjectRoot(directory)
  return {
    absolute,
    resource: slash(absolute),
    externalDirectory: {
      action: "external_directory",
      directory,
      resource: slash(path.join(directory, "*")),
      save: slash(path.join(root ?? directory, "*")),
    },
  }
}

export function scanShellCommand(command: string, shell: string, cwd: string): ScanResult {
  const powershell = isPowerShell(shell)
  const name = shellName(shell)
  const scanned = powershell
    ? ShellScan.scanPowerShell(command)
    : ShellScan.scan(command, name === "bash" || name === "zsh" ? name : "posix")
  if (scanned.kind === "opaque") {
    throw new Error(`Portable shell scanner cannot analyze command: ${scanned.reason}`)
  }

  const output: ScanResult = { commands: [], directories: [] }
  for (const item of scanned.commands) {
    // Declarations are skipped as standalone permission resources, while nested substitutions remain.
    if (item.declaration) continue
    if (item.redirectPrefixEnd !== undefined) {
      const head = item.resource.slice(0, item.redirectPrefixEnd)
      const next = item.resource[item.redirectPrefixEnd]
      const separator = next === "\t" || next === "\n" ? next : " "
      output.commands.push({ resource: item.resource, save: `${head}${separator}*` })
      continue
    }
    const words = item.redirectWordCount === undefined ? item.rawWords : item.rawWords.slice(0, item.redirectWordCount)
    // Bare statement-head foreach blocks act as PowerShell control flow rather than cmdlet invocations.
    if (
      powershell &&
      item.statementHead &&
      /^foreach(?:-|$)/i.test(words[0] ?? "") &&
      words.length > 1 &&
      words.slice(1).every((word) => word.startsWith("{"))
    ) {
      continue
    }
    const parts = powershell
      ? words.flatMap((raw, index): Part[] => {
          const text = !raw.includes("`$") && /['"`]/.test(raw) ? (item.words[index] ?? raw) : raw.replaceAll("`$", "\0")
          if (!/^-[A-Za-z_?][\w?-]*(?::|$)/.test(raw)) return [{ type: "word", text, raw }]
          const colon = text.indexOf(":")
          if (colon >= 0) {
            const rawColon = raw.indexOf(":")
            return colon + 1 < text.length
              ? [
                  { type: "command_parameter", text: text.slice(0, colon), raw: raw.slice(0, rawColon) },
                  { type: "word", text: text.slice(colon + 1), raw: rawColon >= 0 ? raw.slice(rawColon + 1) : raw },
                ]
              : [{ type: "command_parameter", text: text.slice(0, colon), raw }]
          }
          return [{ type: "command_parameter", text, raw }]
        })
      : item.rawWords.map((raw, index): Part => {
          const word = item.words[index] ?? raw
          return {
            type: "word",
            text: isStaticBashWord(raw) ? word.replaceAll("$", "\0") : "$",
            raw,
            unquotedTilde: raw.startsWith("~"),
          }
        })
    const directoryCommand = unwrapDirectoryCommand(powershell ? words : item.rawWords, parts, powershell)
    if (directoryCommand) {
      const resolved = directoryArgs(directoryCommand, powershell, cwd, shell)
      output.directories.push(...resolved.directories)
      if (directoryCommand === parts && resolved.complete) continue
    }
    const selected = prefix(words.slice(0, PREFIX_LENGTH))
    const conventional = `${selected.join(" ")} *`
    const end = item.wordEnds?.[selected.length - 1]
    // Keep existing grants stable unless normalized spacing loses the original source boundary.
    const save =
      !powershell || end === undefined || wildcardMatch(item.resource, conventional)
        ? conventional
        : item.resource[end] === "("
          ? `${item.resource.slice(0, end)}(*`
          : (() => {
              const boundary =
                item.wordEnds?.find(
                  (value) => value >= end && (value >= item.resource.length || /\s/.test(item.resource[value])),
                ) ?? end
              const separator = /^\s+(?:`(?:\r\n|\r|\n)\s*)?/.exec(item.resource.slice(boundary))?.[0]
              return `${item.resource.slice(0, boundary)}${separator ?? " "}*`
            })()
    output.commands.push({
      resource: item.resource,
      save,
    })
  }
  return output
}

function unwrapDirectoryCommand(rawWords: string[], parts: Part[], powershell: boolean) {
  const head = powershell ? rawWords[0]?.toLowerCase() : rawWords[0]
  if (CWD.has(head ?? "")) return parts
  if (powershell) return
  let index = 0
  while (rawWords[index] === "builtin" || rawWords[index] === "command") {
    const wrapper = rawWords[index]
    index++
    while (rawWords[index]?.startsWith("-")) {
      const flag = rawWords[index]
      index++
      if (flag === "--") break
      if (wrapper === "command" && /^-[p]*[vV]/.test(flag)) return
    }
  }
  return index > 0 && CWD.has(rawWords[index] ?? "") ? parts.slice(index) : undefined
}

function isStaticBashWord(raw: string) {
  let quote: "'" | '"' | "$'" | undefined
  let segmentStarted = false
  let segmentLeadingDot = false
  let segmentGlob = false
  let hasAnsiEscape = false
  let hasUnquotedGlob = false
  const braces: boolean[] = []
  const recordChar = (char: string, unquotedGlob = false) => {
    if (unquotedGlob) hasUnquotedGlob = true
    if (hasAnsiEscape && hasUnquotedGlob) return false
    if (char === "/") {
      segmentStarted = false
      segmentLeadingDot = false
      segmentGlob = false
      return true
    }
    if (!segmentStarted) {
      segmentStarted = true
      segmentLeadingDot = char === "."
    }
    if (unquotedGlob) segmentGlob = true
    return !(segmentLeadingDot && segmentGlob)
  }

  for (let index = 0; index < raw.length; index++) {
    const char = raw[index]
    const next = raw[index + 1] ?? ""
    if (quote === "'") {
      if (char === "'") {
        quote = undefined
        continue
      }
      if (!recordChar(char)) return false
      continue
    }
    if (quote === "$'") {
      if (char === "\\") {
        hasAnsiEscape = true
        if (hasUnquotedGlob) return false
        index++
        continue
      }
      if (char === "'") {
        quote = undefined
        continue
      }
      if (!recordChar(char)) return false
      continue
    }
    if (quote === '"') {
      if (char === "\\" && '$`"\\\n'.includes(next)) {
        index++
        if (next !== "\n" && !recordChar(next)) return false
        continue
      }
      if (char === '"') {
        quote = undefined
        continue
      }
      if (char === "`" || (char === "$" && (/[A-Za-z_0-9@*#?$!({[-]/.test(next) || raw.startsWith("\\\n", index + 1))))
        return false
      if (!recordChar(char)) return false
      continue
    }
    if (char === "\\") {
      index++
      if (next !== "\n" && !recordChar(next)) return false
      continue
    }
    if (char === "'") {
      quote = "'"
      continue
    }
    if (char === '"') {
      quote = '"'
      continue
    }
    if (char === "$" && next === "'") {
      quote = "$'"
      index++
      continue
    }
    if (char === "$" && next === '"') {
      quote = '"'
      index++
      continue
    }
    if (
      char === "`" ||
      ((char === "<" || char === ">" || char === "=") && next === "(") ||
      (char === "$" && (/[A-Za-z_0-9@*#?$!({[-]/.test(next) || raw.startsWith("\\\n", index + 1)))
    )
      return false
    if (char === "{") {
      braces.push(false)
      if (!recordChar(char)) return false
      continue
    }
    if (braces.length > 0 && (char === "," || (char === "." && next === "."))) {
      braces[braces.length - 1] = true
    }
    if (char === "}" && braces.length > 0) {
      if (braces.pop()) return false
      if (!recordChar(char)) return false
      continue
    }
    if (!recordChar(char, char === "*" || char === "?" || char === "[")) return false
  }
  return quote === undefined
}

function hasPowerShellDotWildcard(raw: string) {
  let quote: "'" | '"' | undefined
  let segmentStarted = false
  let segmentLeadingDot = false
  let segmentGlob = false
  let hasQuoteEscape = false
  let hasUnquotedGlob = false
  const recordChar = (char: string, unquotedGlob = false) => {
    if (unquotedGlob) hasUnquotedGlob = true
    if (hasQuoteEscape && hasUnquotedGlob) return true
    if (char === "/" || char === "\\") {
      segmentStarted = false
      segmentLeadingDot = false
      segmentGlob = false
      return false
    }
    if (!segmentStarted) {
      segmentStarted = true
      segmentLeadingDot = char === "."
    }
    if (unquotedGlob) segmentGlob = true
    return segmentLeadingDot && segmentGlob
  }

  for (let index = 0; index < raw.length; index++) {
    const char = raw[index]
    const next = raw[index + 1] ?? ""
    if (quote === "'") {
      if (char === "'" && next === "'") {
        index++
        if (recordChar("'")) return true
        continue
      }
      if (char === "'") {
        quote = undefined
        continue
      }
      if (recordChar(char)) return true
      continue
    }
    if (quote === '"') {
      if (char === "`") {
        hasQuoteEscape = true
        if (hasUnquotedGlob) return true
        index++
        continue
      }
      if (char === '"' && next === '"') {
        index++
        if (recordChar('"')) return true
        continue
      }
      if (char === '"') {
        quote = undefined
        continue
      }
      if (recordChar(char)) return true
      continue
    }
    if (char === "`") {
      index++
      if (recordChar(next)) return true
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (recordChar(char, char === "*" || char === "?" || char === "[")) return true
  }
  return false
}

function directoryArgs(command: Part[], powershell: boolean, cwd: string, shell: string) {
  const head = command[0]?.text.toLowerCase() ?? ""
  if (head === "popd" || head === "pop-location") return { directories: [], complete: false }

  if (!powershell) {
    let endOfOptions = false
    const operands = command.slice(1).filter((part) => {
      if (endOfOptions) return true
      if (part.text === "--") {
        endOfOptions = true
        return false
      }
      if (part.text === "-") return true
      return !part.text.startsWith("-")
    })
    if (operands.length === 0) return { directories: [], complete: false }
    const resolved = operands.map((part) =>
      part.text === "-" ? undefined : directoryArgument(part.text, false, cwd, shell, part.unquotedTilde),
    )
    const directories = resolved.filter((item): item is string => item !== undefined)
    return { directories, complete: directories.length === operands.length }
  }

  const directories: string[] = []
  let pathFlag = false
  let literalFlag = false
  let endOfParameters = false
  let sawOperand = false
  let complete = true
  for (const part of command.slice(1)) {
    if (!endOfParameters && part.text === "--") {
      endOfParameters = true
      continue
    }
    if (pathFlag) {
      sawOperand = true
      const value =
        !literalFlag && (hasPowerShellDotWildcard(part.raw) || part.text === "-" || part.text === "+")
          ? undefined
          : directoryArgument(part.text, true, cwd, shell)
      if (value) directories.push(value)
      if (!value) complete = false
      pathFlag = false
      literalFlag = false
      continue
    }
    if (!endOfParameters && part.type === "command_parameter") {
      if (POWERSHELL_STACK_FLAG_RE.test(part.text)) {
        complete = false
        return { directories, complete }
      }
      literalFlag = POWERSHELL_LITERAL_FLAG_RE.test(part.text)
      pathFlag = literalFlag || /^-p(?:ath|at|a)?:?$/i.test(part.text)
      continue
    }
    sawOperand = true
    const value =
      hasPowerShellDotWildcard(part.raw) || (!endOfParameters && (part.raw === "-" || part.raw === "+"))
        ? undefined
        : directoryArgument(part.text, true, cwd, shell)
    if (value) directories.push(value)
    if (!value) complete = false
  }
  return { directories, complete: sawOperand && complete }
}

function directoryArgument(value: string, powershell: boolean, cwd: string, shell: string, unquotedTilde = false) {
  if (!powershell) return expandKnownDirectory(value, false, cwd, unquotedTilde)
  const quote = value[0]
  const text = (quote === '"' || quote === "'") && value.at(-1) === quote ? value.slice(1, -1) : value

  // PowerShell exposes environment variables through $env:NAME and provides these
  // automatic directory variables. Expand only values we can determine without executing code.
  return expandKnownDirectory(
    text
      .replace(/\$\{env:([^}]+)\}/gi, (_, key: string) => environment(key) ?? "")
      .replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (_, key: string) => environment(key) ?? "")
      .replace(/\$(?:\{(HOME|PWD|PSHOME)\}|(HOME|PWD|PSHOME)(?=$|[\\/]))/gi, (_, braced?: string, bare?: string) => {
        const key = (braced ?? bare ?? "").toUpperCase()
        if (key === "HOME") return os.homedir()
        if (key === "PWD") return cwd
        return path.dirname(shell)
      }),
    true,
    cwd,
  )
}

function expandKnownDirectory(value: string, powershell: boolean, cwd: string, unquotedTilde = false) {
  // Unknown shell expressions cannot be resolved safely during permission analysis.
  if (value.includes("$") || value.includes("`") || (powershell && value.startsWith("("))) return
  const resolved = value.replaceAll("\0", "$")
  if (resolved === "~") return os.homedir()
  if (resolved.startsWith("~/") || (process.platform === "win32" && resolved.startsWith("~\\"))) {
    return path.join(os.homedir(), resolved.slice(2))
  }
  if (unquotedTilde && process.platform !== "win32") {
    if (resolved === "~+") return cwd
    if (resolved.startsWith("~+/")) return path.join(cwd, resolved.slice(3))
    if (/^~(?:[-+](?:\d+)?|\d+)(?=$|\/)/.test(resolved)) return
    const userMatch = /^~([A-Za-z_][A-Za-z0-9._-]*)(?=$|\/)/.exec(resolved)
    if (userMatch) {
      const user = userMatch[1]
      const home = resolveUserHome(user)
      if (!home) return
      return path.join(home, resolved.slice(user.length + 1))
    }
  }
  return resolved
}

let cachedPasswdHomes: ReadonlyMap<string, string> | undefined

function passwdHomes() {
  if (cachedPasswdHomes) return cachedPasswdHomes
  let content: string | undefined
  try {
    content = fs.readFileSync("/etc/passwd", "utf8")
  } catch {
    content = undefined
  }
  const entries = content
    ? content.split("\n").flatMap((line): Array<[string, string]> => {
        if (!line || line.startsWith("#")) return []
        const fields = line.split(":")
        const name = fields[0]
        const home = fields[5]
        return name && home ? [[name, home]] : []
      })
    : []
  cachedPasswdHomes = new Map(entries)
  return cachedPasswdHomes
}

function resolveUserHome(user: string) {
  try {
    const current = os.userInfo()
    if (current.username === user && current.homedir) return current.homedir
  } catch {}
  const fromPasswd = passwdHomes().get(user)
  if (fromPasswd) return fromPasswd
  if (process.platform === "darwin") {
    const candidate = path.join("/Users", user)
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate
    } catch {}
  }
}

function environment(key: string) {
  if (process.platform !== "win32") return process.env[key]
  const name = Object.keys(process.env).find((item) => item.toLowerCase() === key.toLowerCase())
  return name ? process.env[name] : undefined
}

function prefix(tokens: string[]) {
  for (let length = tokens.length; length > 0; length--) {
    const arity = ARITY[tokens.slice(0, length).join(" ")]
    if (arity !== undefined) return tokens.slice(0, arity)
  }
  return tokens.slice(0, 1)
}

export async function authorizeShellCommand(input: {
  command: string
  cwd: string
  shell: string
  locationDirectory: string
  projectDirectory: string
  invocation: PermissionInvocation
  assertPermission: AssertPermission
}): Promise<string> {
  const target = resolveTarget(input.locationDirectory, input.projectDirectory, input.cwd, "directory")
  const parsed = scanShellCommand(input.command, input.shell, target.absolute)
  const directories = parsed.directories.map((directory) =>
    resolveTarget(
      input.locationDirectory,
      input.projectDirectory,
      resolveAccessPath(target.absolute, directory),
      "directory",
    ),
  )

  const seen = new Set<string>()
  const external: ExternalDirectoryAuthorization[] = []
  for (const item of [target, ...directories]) {
    const ext = item.externalDirectory
    if (!ext || seen.has(ext.resource)) continue
    seen.add(ext.resource)
    external.push(ext)
  }

  if (external.length > 0) {
    await input.assertPermission({
      action: "external_directory",
      resources: external.map((item) => item.resource),
      save: external.map((item) => item.save),
      ...input.invocation,
    })
  }

  if (parsed.commands.length > 0) {
    await input.assertPermission({
      action: "shell",
      resources: parsed.commands.map((item) => item.resource),
      save: parsed.commands.map((item) => item.save),
      ...input.invocation,
    })
  }

  return target.absolute
}
