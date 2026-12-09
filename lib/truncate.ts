import fs from "node:fs"
import { isUtf8 } from "node:buffer"

export const MAX_METADATA_LENGTH = 30_000
const COUNT_NEWLINES_LIMIT = 16 * 1024 * 1024

export type Limits = { maxLines: number; maxBytes: number }

export type ByteSource =
  | { kind: "file"; filePath: string; size: number }
  | { kind: "buffer"; chunks: Buffer[]; size: number }

export function formatSize(bytes: number): string {
  const kb = bytes / 1024
  if (kb < 1) return bytes === 1 ? "1 byte" : `${bytes} bytes`
  return kb > 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${Math.round(kb)} KB`
}

export function preview(text: string, max = MAX_METADATA_LENGTH): string {
  if (text.length <= max) return text
  return "...\n\n" + text.slice(-max)
}

export function tail(text: string, maxLines: number, maxBytes: number): { text: string; cut: boolean } {
  const lines = text.split("\n")
  if (lines.length <= maxLines && Buffer.byteLength(text, "utf-8") <= maxBytes) {
    return { text, cut: false }
  }

  const out: string[] = []
  let bytes = 0
  for (let i = lines.length - 1; i >= 0 && out.length < maxLines; i--) {
    const size = Buffer.byteLength(lines[i], "utf-8") + (out.length > 0 ? 1 : 0)
    if (bytes + size > maxBytes) {
      if (out.length === 0) {
        const buf = Buffer.from(lines[i], "utf-8")
        let start = buf.length - maxBytes
        if (start < 0) start = 0
        while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++
        out.unshift(buf.subarray(start).toString("utf-8"))
      }
      break
    }
    out.unshift(lines[i])
    bytes += size
  }
  return { text: out.join("\n"), cut: true }
}

export function readTailBytes(file: string, maxBytes: number): { text: string; size: number; read: number } {
  let size = 0
  try {
    size = fs.statSync(file).size
  } catch {
    return { text: "", size: 0, read: 0 }
  }
  if (size === 0) return { text: "", size: 0, read: 0 }
  const length = Math.min(size, maxBytes)
  const start = size - length
  const fd = fs.openSync(file, "r")
  try {
    const buf = Buffer.allocUnsafe(length)
    const bytesRead = fs.readSync(fd, buf, 0, length, start)
    let text = buf.subarray(0, bytesRead).toString("utf-8")
    if (start > 0) {
      const idx = text.indexOf("\n")
      if (idx >= 0) text = text.slice(idx + 1)
    }
    return { text, size, read: bytesRead }
  } finally {
    fs.closeSync(fd)
  }
}

function readRangeFromSource(source: ByteSource, offset: number, length: number): Buffer {
  if (length <= 0 || offset >= source.size) return Buffer.alloc(0)
  const clamped = Math.min(length, source.size - offset)
  if (source.kind === "file") {
    let fd: number | null = null
    try {
      fd = fs.openSync(source.filePath, "r")
      const buf = Buffer.allocUnsafe(clamped)
      const bytesRead = fs.readSync(fd, buf, 0, clamped, offset)
      return buf.subarray(0, bytesRead)
    } catch {
      return Buffer.alloc(0)
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd)
        } catch {}
      }
    }
  }
  const gathered: Buffer[] = []
  let skipped = 0
  let used = 0
  for (const chunk of source.chunks) {
    if (skipped + chunk.length <= offset) {
      skipped += chunk.length
      continue
    }
    const start = Math.max(0, offset - skipped)
    const take = Math.min(chunk.length - start, clamped - used)
    if (take > 0) {
      gathered.push(chunk.subarray(start, start + take))
      used += take
    }
    skipped += chunk.length
    if (used >= clamped) break
  }
  return used === 0 ? Buffer.alloc(0) : Buffer.concat(gathered, used)
}

function newlinesIn(bytes: Buffer): number {
  let count = 0
  for (let index = bytes.indexOf(10); index !== -1; index = bytes.indexOf(10, index + 1)) count++
  return count
}

function countNewlinesInSource(source: ByteSource, start: number, end: number): number | undefined {
  const size = Math.max(0, end - start)
  if (size === 0) return 0
  if (size > COUNT_NEWLINES_LIMIT) return undefined
  if (source.kind === "buffer") {
    return newlinesIn(readRangeFromSource(source, start, size))
  }
  let fd: number | null = null
  try {
    fd = fs.openSync(source.filePath, "r")
    const buf = Buffer.allocUnsafe(Math.min(256 * 1024, size))
    let count = 0
    let pos = start
    while (pos < end) {
      const want = Math.min(buf.length, end - pos)
      const n = fs.readSync(fd, buf, 0, want, pos)
      if (n <= 0) return undefined
      count += newlinesIn(buf.subarray(0, n))
      pos += n
    }
    return count
  } catch {
    return undefined
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {}
    }
  }
}

// Find a UTF-8 character crossing byte offset `cut`.
function splitCharacter(bytes: Buffer, cut: number): { start: number; end: number } | undefined {
  for (let start = cut - 1; start >= Math.max(0, cut - 3); start--) {
    const lead = bytes[start]
    if ((lead & 0xc0) === 0x80) continue
    if (lead < 0xc2 || lead > 0xf4) return undefined
    const end = start + (lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4)
    if (end <= cut) return undefined
    const char = bytes.subarray(start, end)
    if (end <= bytes.length) return isUtf8(char) ? { start, end } : undefined
    return undefined
  }
  return undefined
}

function startEnd(bytes: Buffer, limit: number, count: number, whole: boolean, tailStart: number): number {
  const bound = Math.min(limit, bytes.length)
  if (bound <= 0) return 0
  let end = 0
  for (let line = 0; line < count; line++) {
    const next = bytes.indexOf(10, end)
    if (next === -1 || next >= bound) {
      if (whole) return bound
      if (bytes[bound] === 10 && bound + 1 < tailStart) return bound + 1
      const lineEnd = bytes.lastIndexOf(10, bound - 1) + 1
      if (lineEnd > bound / 2) return lineEnd
      if (bytes[bound - 1] === 13 && bytes[bound] === 10) return bound - 1
      return splitCharacter(bytes, bound)?.start ?? bound
    }
    end = next + 1
  }
  return end
}

function endStart(bytes: Buffer, from: number, count: number): number {
  const minFrom = Math.min(Math.max(0, from), bytes.length)
  if (count === 0 || minFrom >= bytes.length) return bytes.length
  let start = bytes.length - (bytes[bytes.length - 1] === 10 ? 1 : 0)
  for (let line = 0; line < count; line++) {
    const previous = start > 0 ? bytes.lastIndexOf(10, start - 1) : -1
    if (previous < minFrom - 1) {
      if (minFrom === 0 || bytes[minFrom - 1] === 10) return minFrom
      const lineStart = bytes.indexOf(10, minFrom) + 1
      if (lineStart > 0 && lineStart < bytes.length && lineStart - minFrom < (bytes.length - minFrom) / 2) {
        return lineStart
      }
      return splitCharacter(bytes, minFrom)?.end ?? minFrom
    }
    start = previous
  }
  return start + 1
}

function cutNote(input: {
  start: Buffer
  end: Buffer
  endCutsLine: boolean
  cut: number
  total: number | undefined
  filePath?: string
}): string {
  const size = formatSize(input.cut)
  const saved = input.filePath ? `; full output saved to ${input.filePath}` : ""
  if (input.total === undefined) return `[${size} cut${saved}]`
  const first = newlinesIn(input.start) + 1
  const endLines = newlinesIn(input.end) + (input.end.length > 0 && input.end[input.end.length - 1] !== 10 ? 1 : 0)
  const last = Math.max(first, input.total - endLines + (input.endCutsLine ? 1 : 0))
  const partly = (input.start.length > 0 && input.start[input.start.length - 1] !== 10) || input.endCutsLine
  const range = first === last ? `line ${first}` : `lines ${first}-${last}`
  return `[${partly ? "part of " : ""}${range} of ${input.total} cut (${size})${saved}]`
}

// OpenCode-aligned middle truncation: keeps the start and end of an oversized
// output (up to half of maxBytes / maxLines each) and inserts a cut note naming
// the saved file. Operates in O(maxBytes) memory even on multi-hundred-MB logs.
export function truncateMiddle(input: {
  source: ByteSource
  start?: number
  end?: number
  maxBytes: number
  maxLines: number
  filePath?: string
  knownNewlines?: number
  ensureFile?: () => string | null
}): { text: string; truncated: boolean; filePath?: string } {
  const start = Math.max(0, input.start ?? 0)
  const end = Math.min(input.source.size, input.end ?? input.source.size)
  const rangeSize = Math.max(0, end - start)
  if (rangeSize === 0) return { text: "", truncated: false }

  if (rangeSize <= input.maxBytes) {
    const whole = readRangeFromSource(input.source, start, rangeSize)
    const nl = newlinesIn(whole)
    const lineCount = nl + (whole.length > 0 && whole[whole.length - 1] !== 10 ? 1 : 0)
    if (lineCount <= input.maxLines) {
      return { text: whole.toString("utf-8"), truncated: false }
    }
  }

  // Ensure a backing file exists on disk so the cut note can always point to it.
  const filePath = input.filePath ?? input.ensureFile?.() ?? undefined

  const headCap = Math.min(rangeSize, Math.ceil(input.maxBytes / 2))
  const tailCap = Math.floor(input.maxBytes / 2)
  const tailTargetRel = Math.max(0, rangeSize - tailCap)
  const headBuf = readRangeFromSource(input.source, start, Math.min(rangeSize, headCap + 4))
  // Read up to 4 extra leading bytes so endStart / splitCharacter can inspect the preceding byte.
  const tailReadStart = Math.max(start, start + tailTargetRel - 4)
  const tailBuf = readRangeFromSource(input.source, tailReadStart, end - tailReadStart)

  const headEnd = startEnd(headBuf, headCap, Math.ceil(input.maxLines / 2), headCap === rangeSize, tailTargetRel)
  const startBuf = headBuf.subarray(0, headEnd)

  const relMinFrom = start + tailTargetRel - tailReadStart
  let from = endStart(tailBuf, relMinFrom, Math.floor(input.maxLines / 2))
  const minNonOverlap = start + startBuf.length - tailReadStart
  if (from < minNonOverlap) from = Math.min(tailBuf.length, minNonOverlap)
  const endBuf = tailBuf.subarray(from)

  const cut = Math.max(0, rangeSize - startBuf.length - endBuf.length)
  if (cut === 0) {
    return { text: Buffer.concat([startBuf, endBuf]).toString("utf-8"), truncated: false }
  }

  const endCutsLine = endBuf.length > 0 && tailReadStart + from > start && tailBuf[from - 1] !== 10
  const newlines =
    start === 0 && end === input.source.size && input.knownNewlines !== undefined
      ? input.knownNewlines
      : countNewlinesInSource(input.source, start, end)
  const total =
    newlines === undefined || (rangeSize > 0 && tailBuf.length === 0)
      ? undefined
      : newlines + (tailBuf[tailBuf.length - 1] === 10 ? 0 : 1)

  const note = cutNote({
    start: startBuf,
    end: endBuf,
    endCutsLine,
    cut,
    total,
    filePath,
  })
  const text = [startBuf.toString("utf-8"), note, endBuf.toString("utf-8")]
    .filter((part) => part !== "")
    .map((part) => part.replace(/\r?\n$/, ""))
    .join("\n\n")
  return { text, truncated: true, filePath }
}

// Tail-first incremental range read for live/unread job output when offset is
// omitted: returns the full unread slice when it fits within limits, or the
// latest bounded tail when it overflows, advancing nextOffset to `end`.
export function readTailRange(input: {
  source: ByteSource
  start: number
  end?: number
  maxBytes: number
  maxLines: number
}): {
  text: string
  nextOffset: number
  skippedStart: number
  skippedEnd: number
  skippedBytes: number
  truncated: boolean
} {
  const start = Math.max(0, input.start)
  const end = Math.min(input.source.size, input.end ?? input.source.size)
  if (start >= end) {
    return { text: "", nextOffset: start, skippedStart: start, skippedEnd: start, skippedBytes: 0, truncated: false }
  }

  const rangeSize = end - start
  if (rangeSize <= input.maxBytes) {
    const whole = readRangeFromSource(input.source, start, rangeSize)
    const nl = newlinesIn(whole)
    const lineCount = nl + (whole.length > 0 && whole[whole.length - 1] !== 10 ? 1 : 0)
    if (lineCount <= input.maxLines) {
      return {
        text: whole.toString("utf-8"),
        nextOffset: end,
        skippedStart: start,
        skippedEnd: start,
        skippedBytes: 0,
        truncated: false,
      }
    }
  }

  const targetStart = Math.max(start, end - input.maxBytes)
  const readStart = Math.max(start, targetStart - 4)
  const buf = readRangeFromSource(input.source, readStart, end - readStart)
  const from = endStart(buf, targetStart - readStart, input.maxLines)
  const slice = buf.subarray(from)
  const absTailStart = readStart + from
  const skippedBytes = Math.max(0, absTailStart - start)
  return {
    text: slice.toString("utf-8"),
    nextOffset: end,
    skippedStart: start,
    skippedEnd: absTailStart,
    skippedBytes,
    truncated: skippedBytes > 0,
  }
}

function decodeBounded(buf: Buffer, maxLines: number): string {
  let text: string | undefined
  let end = buf.length
  for (let i = 0; i < 4 && end > 0; i++) {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, end))
      break
    } catch {
      end--
    }
  }
  if (text === undefined) text = buf.toString("utf-8")
  if (maxLines > 0) {
    let lines = 0
    for (let i = 0; i < text.length; i++) {
      if (text[i] === "\n") {
        lines++
        if (lines >= maxLines) {
          text = text.slice(0, i + 1)
          break
        }
      }
    }
  }
  return text
}

export function readChunkFrom(
  file: string,
  offset: number,
  maxBytes: number,
  maxLines: number,
): { text: string; nextOffset: number; eof: boolean } {
  let size = 0
  try {
    size = fs.statSync(file).size
  } catch {
    return { text: "", nextOffset: offset, eof: true }
  }
  if (offset >= size || size === 0) return { text: "", nextOffset: offset, eof: true }
  const length = Math.min(maxBytes, size - offset)
  const fd = fs.openSync(file, "r")
  let read = 0
  const buf = Buffer.allocUnsafe(length)
  try {
    read = fs.readSync(fd, buf, 0, length, offset)
  } finally {
    fs.closeSync(fd)
  }
  if (read === 0) return { text: "", nextOffset: offset, eof: true }
  const text = decodeBounded(buf.subarray(0, read), maxLines)
  const consumed = Buffer.byteLength(text, "utf-8")
  const advance = Math.min(Math.max(consumed, 1), read)
  const next = offset + advance
  return { text, nextOffset: next, eof: next >= size }
}

export function readChunkFromBuffer(
  chunks: Buffer[],
  total: number,
  offset: number,
  maxBytes: number,
  maxLines: number,
): { text: string; nextOffset: number; eof: boolean } {
  if (offset >= total || total === 0) return { text: "", nextOffset: offset, eof: true }
  const gathered: Buffer[] = []
  let skipped = 0
  let used = 0
  for (const chunk of chunks) {
    if (skipped + chunk.length <= offset) {
      skipped += chunk.length
      continue
    }
    const start = Math.max(0, offset - skipped)
    const take = Math.min(chunk.length - start, maxBytes - used)
    if (take > 0) {
      gathered.push(chunk.subarray(start, start + take))
      used += take
    }
    skipped += chunk.length
    if (used >= maxBytes) break
  }
  if (used === 0) return { text: "", nextOffset: offset, eof: offset >= total }
  const text = decodeBounded(Buffer.concat(gathered, used), maxLines)
  const consumed = Buffer.byteLength(text, "utf-8")
  const advance = Math.min(Math.max(consumed, 1), used)
  const next = offset + advance
  return { text, nextOffset: next, eof: next >= total }
}

export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m`
  if (m > 0) return `${m}m${String(s).padStart(2, "0")}s`
  return `${s}s`
}
