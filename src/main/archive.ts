/**
 * Compressing and extracting. ZIP is written and read here (streamed, ZIP64, UTF-8 names); TAR files go through
 * the system `tar`; 7z and RAR need a program that reads them (7-Zip, UnRAR or bsdtar).
 *
 * Nothing existing is ever overwritten: a new archive is written under a temporary name, an archive is unpacked
 * into a new hidden folder, and only then moved into place, taking a numbered name if the wanted one is taken.
 */
import { promises as fsp, createReadStream, createWriteStream } from 'node:fs'
import * as path from 'node:path'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { Readable, Transform, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { crc32, createDeflateRaw, createGunzip, createInflateRaw } from 'node:zlib'
import { archiveBaseName, archiveKind, type ArchiveKind } from '../shared/archives'
import type { ArchiveResult, CompressRequest, ExtractRequest, JobProgress } from '../shared/types'
import type { CancelToken } from './fsService'

const IS_WIN = process.platform === 'win32'
/** Sizes and offsets from this value on need the ZIP64 records. */
const ZIP64_LIMIT = 0xffffffff
const MAX_DIRECTORY_BYTES = 512 * 1024 * 1024

class Cancelled extends Error {
  constructor() {
    super('Cancelled')
  }
}

/** Progress of one job, sent to the window at most ten times a second. */
class Progress {
  readonly value: JobProgress
  private last = 0

  constructor(
    jobId: string,
    op: 'compress' | 'extract',
    private readonly send: (p: JobProgress) => void
  ) {
    this.value = { jobId, op, currentFile: '', doneBytes: 0, totalBytes: 0, doneFiles: 0, totalFiles: 0, finished: false, errors: [] }
  }

  emit(force = false): void {
    const now = Date.now()
    if (!force && now - this.last <= 100) return
    this.last = now
    this.send({ ...this.value, errors: [...this.value.errors] })
  }

  fail(name: string, e: unknown): void {
    this.value.errors.push(`${name}: ${(e as Error).message}`)
  }
}

async function exists(p: string): Promise<boolean> {
  return fsp.lstat(p).then(
    () => true,
    () => false
  )
}

/** A free name in `dir`: "name", "name (2)"… The number goes before `ext`. */
async function freeName(dir: string, base: string, ext = ''): Promise<string> {
  for (let i = 1; i < 10000; i++) {
    const candidate = path.join(dir, i === 1 ? base + ext : `${base} (${i})${ext}`)
    if (!(await exists(candidate))) return candidate
  }
  throw new Error('Unable to find a unique name')
}

function splitExt(name: string, isDir: boolean): [string, string] {
  const tar = name.match(/\.tar\.\w+$/i)?.[0]
  const ext = isDir ? '' : (tar ?? path.extname(name))
  return ext && ext.length < name.length ? [name.slice(0, -ext.length), ext] : [name, '']
}

// ---------------------------------------------------------------------------
// External programs
// ---------------------------------------------------------------------------

/** First of these programs that exists, looked up in PATH and then at the given full paths. */
async function findProgram(names: string[], fixed: string[] = []): Promise<string | null> {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
  const candidates = [...names.flatMap((n) => dirs.map((d) => path.join(d, IS_WIN ? `${n}.exe` : n))), ...fixed]
  for (const c of candidates) if (await exists(c)) return c
  return null
}

const programFiles = (rel: string): string[] => (IS_WIN ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean).map((d) => path.join(d!, rel)) : [])

const windowsTar = (): string => path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')

export const sevenZip = (): Promise<string | null> => findProgram(['7zz', '7z', '7za'], [...programFiles('7-Zip\\7z.exe'), '/opt/homebrew/bin/7zz', '/usr/local/bin/7zz'])
const unrar = (): Promise<string | null> => findProgram(['unrar'], programFiles('WinRAR\\UnRAR.exe'))
/** What to tell when a program is missing. Linux users get the command; Ubuntu's 7-Zip has no code for RAR. */
const install = (program: '7-Zip' | 'UnRAR'): string =>
  process.platform === 'linux' ? `install ${program} (Ubuntu: sudo apt install ${program === 'UnRAR' ? 'unrar' : '7zip'})` : `install ${program}`
/** libarchive's tar also reads 7z and RAR: the system tar of Windows and macOS is one. */
const bsdtar = (): Promise<string | null> => findProgram(['bsdtar'], IS_WIN ? [windowsTar()] : process.platform === 'darwin' ? ['/usr/bin/tar'] : [])
const systemTar = async (): Promise<string> => (IS_WIN && (await exists(windowsTar())) ? windowsTar() : 'tar')

/** Runs a program without a window, killing it when the job is cancelled. */
function run(program: string, args: string[], token: CancelToken): Promise<void> {
  return new Promise((resolve, reject) => {
    if (token.cancelled) return reject(new Cancelled())
    // No input: a program that would ask for a password fails instead of waiting.
    const child = spawn(program, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    let stderr = ''
    child.stderr.on('data', (d: Buffer) => (stderr = (stderr + d.toString('utf8')).slice(-4000)))
    const watch = setInterval(() => token.cancelled && child.kill(), 200)
    child.on('error', (e) => {
      clearInterval(watch)
      reject(e)
    })
    child.on('close', (code) => {
      clearInterval(watch)
      if (token.cancelled) reject(new Cancelled())
      else if (code === 0) resolve()
      else reject(new Error(stderr.trim().split(/\r?\n/).filter(Boolean).pop() ?? `${path.basename(program)} ended with code ${code}`))
    })
  })
}

// ---------------------------------------------------------------------------
// ZIP: writing
// ---------------------------------------------------------------------------

interface PlanItem {
  abs: string
  /** Path inside the archive, with forward slashes. */
  name: string
  kind: 'file' | 'dir' | 'link'
  size: number
  mtime: Date
  mode: number
}

/** Everything under the sources, each source at the top of the archive under its own name. */
async function planSources(sources: string[], skip: Set<string>, progress: Progress, token: CancelToken): Promise<PlanItem[]> {
  const items: PlanItem[] = []
  const taken = new Set<string>()
  const walk = async (abs: string, name: string): Promise<void> => {
    if (token.cancelled) throw new Cancelled()
    if (skip.has(abs)) return
    try {
      const st = await fsp.lstat(abs)
      const kind = st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : null
      if (!kind) throw new Error('not a regular file, skipped')
      // Windows reports no useful permissions: give the usual ones, so the files unpack properly elsewhere.
      const mode = IS_WIN ? (kind === 'dir' ? 0o040755 : kind === 'link' ? 0o120777 : 0o100644) : st.mode & 0xffff
      items.push({ abs, name: kind === 'dir' ? `${name}/` : name, kind, size: kind === 'file' ? st.size : 0, mtime: st.mtime, mode })
      if (kind === 'dir') for (const child of (await fsp.readdir(abs)).sort()) await walk(path.join(abs, child), `${name}/${child}`)
    } catch (e) {
      if (e instanceof Cancelled) throw e
      progress.fail(name, e)
    }
  }
  for (const source of sources) {
    const abs = path.resolve(source)
    // Two sources with the same name (found in different folders) get numbered.
    const [base, ext] = splitExt(path.basename(abs) || 'root', false)
    let name = base + ext
    for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${base} (${i})${ext}`
    taken.add(name.toLowerCase())
    await walk(abs, name)
  }
  return items
}

function dosTime(d: Date): [number, number] {
  const year = Math.min(2107, Math.max(1980, d.getFullYear()))
  return [(d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()]
}

/** A little-endian record from a list of [bytes, value] fields. */
function record(...fields: [2 | 4 | 8, number][]): Buffer {
  const b = Buffer.alloc(fields.reduce((n, [size]) => n + size, 0))
  let p = 0
  for (const [size, value] of fields) {
    if (size === 2) b.writeUInt16LE(value, p)
    else if (size === 4) b.writeUInt32LE(value >>> 0, p)
    else b.writeBigUInt64LE(BigInt(value), p)
    p += size
  }
  return b
}

/** Extra field "extended timestamp": the modification time in UTC. */
function timeExtra(d: Date): Buffer {
  const body = Buffer.alloc(5)
  body.writeUInt8(1, 0) // only the modification time follows
  body.writeUInt32LE(Math.max(0, Math.min(0xffffffff, Math.floor(d.getTime() / 1000))), 1)
  return Buffer.concat([record([2, 0x5455], [2, body.length]), body])
}

export async function writeZip(target: string, items: PlanItem[], progress: Progress, token: CancelToken, limit = ZIP64_LIMIT): Promise<void> {
  const out = await fsp.open(target, 'wx')
  let offset = 0
  const write = async (b: Buffer): Promise<void> => {
    for (let done = 0; done < b.length; ) done += (await out.write(b, done, b.length - done)).bytesWritten
    offset += b.length
  }
  const directory: Buffer[] = []
  try {
    for (const item of items) {
      if (token.cancelled) throw new Cancelled()
      progress.value.currentFile = item.abs
      progress.emit()
      const name = Buffer.from(item.name, 'utf8')
      const [time, date] = dosTime(item.mtime)
      const start = offset
      let crc = 0
      let size = 0
      let packed = 0
      let method = 0
      let flags = 0x0800 // names are UTF-8

      if (item.kind === 'file') {
        // Opened before anything is written: a file that cannot be read is left out cleanly.
        let source
        try {
          source = await fsp.open(item.abs, 'r')
        } catch (e) {
          progress.fail(item.name, e)
          continue
        }
        method = 8
        flags |= 0x0008 // CRC and sizes follow the data
        // A file that large (or close, as deflate can grow data) gets 64-bit sizes from the start.
        const big = item.size >= limit - Math.ceil(limit / 1024)
        const extra = Buffer.concat([...(big ? [record([2, 1], [2, 16], [8, 0], [8, 0])] : []), timeExtra(item.mtime)])
        await write(Buffer.concat([record([4, 0x04034b50], [2, big ? 45 : 20], [2, flags], [2, method], [2, time], [2, date], [4, 0], [4, big ? 0xffffffff : 0], [4, big ? 0xffffffff : 0], [2, name.length], [2, extra.length]), name, extra]))
        const count = new Transform({
          transform(chunk: Buffer, _enc, done) {
            if (token.cancelled) return done(new Cancelled())
            crc = crc32(chunk, crc)
            size += chunk.length
            progress.value.doneBytes += chunk.length
            progress.emit()
            done(null, chunk)
          }
        })
        const sink = new Writable({
          write(chunk: Buffer, _enc, done) {
            packed += chunk.length
            write(chunk).then(() => done(), done)
          }
        })
        await pipeline(source.createReadStream(), count, createDeflateRaw(), sink)
        if (!big && (size >= limit || packed >= limit)) throw new Error(`"${item.name}" grew while it was being compressed`)
        await write(big ? record([4, 0x08074b50], [4, crc], [8, packed], [8, size]) : record([4, 0x08074b50], [4, crc], [4, packed], [4, size]))
        progress.value.doneFiles++
      } else {
        let data = Buffer.alloc(0)
        if (item.kind === 'link') {
          data = Buffer.from(await fsp.readlink(item.abs), 'utf8')
          crc = crc32(data)
          size = packed = data.length
          progress.value.doneFiles++
        }
        const extra = timeExtra(item.mtime)
        await write(Buffer.concat([record([4, 0x04034b50], [2, 20], [2, flags], [2, method], [2, time], [2, date], [4, crc], [4, packed], [4, size], [2, name.length], [2, extra.length]), name, extra, data]))
      }

      const wide = [size, packed, start].filter((v) => v >= limit)
      const extra = Buffer.concat([...(wide.length ? [record([2, 1], [2, wide.length * 8], ...wide.map((v): [8, number] => [8, v]))] : []), timeExtra(item.mtime)])
      const cap = (v: number): number => (v >= limit ? 0xffffffff : v)
      // "Made by Unix": the top half of the attributes holds the permissions.
      const attributes = ((item.mode << 16) | (item.kind === 'dir' ? 0x10 : 0)) >>> 0
      directory.push(
        Buffer.concat([
          record([4, 0x02014b50], [2, 0x031e], [2, wide.length ? 45 : 20], [2, flags], [2, method], [2, time], [2, date], [4, crc], [4, cap(packed)], [4, cap(size)], [2, name.length], [2, extra.length], [2, 0], [2, 0], [2, 0], [4, attributes], [4, cap(start)]),
          name,
          extra
        ])
      )
    }

    const cdStart = offset
    for (const entry of directory) await write(entry)
    const cdSize = offset - cdStart
    const count = directory.length
    if (count >= 0xffff || cdStart >= limit || cdSize >= limit) {
      const end64 = offset
      await write(record([4, 0x06064b50], [8, 44], [2, 45], [2, 45], [4, 0], [4, 0], [8, count], [8, count], [8, cdSize], [8, cdStart]))
      await write(record([4, 0x07064b50], [4, 0], [8, end64], [4, 1]))
      await write(record([4, 0x06054b50], [2, 0], [2, 0], [2, Math.min(count, 0xffff)], [2, Math.min(count, 0xffff)], [4, cdSize >= limit ? 0xffffffff : cdSize], [4, cdStart >= limit ? 0xffffffff : cdStart], [2, 0]))
    } else await write(record([4, 0x06054b50], [2, 0], [2, 0], [2, count], [2, count], [4, cdSize], [4, cdStart], [2, 0]))
  } finally {
    await out.close()
  }
}

// ---------------------------------------------------------------------------
// ZIP: reading
// ---------------------------------------------------------------------------

export interface ZipMember {
  name: string
  method: number
  encrypted: boolean
  crc: number
  packed: number
  size: number
  offset: number
  mode: number
  mtime: Date
  isDir: boolean
}

/** Characters 128–255 of code page 437, used by ZIP names that are not marked (and are not valid) UTF-8. */
const CP437 = 'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0'

function decodeName(raw: Buffer, utf8: boolean): string {
  if (utf8) return raw.toString('utf8')
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(raw)
  } catch {
    return Array.from(raw, (c) => (c < 128 ? String.fromCharCode(c) : CP437[c - 128])).join('')
  }
}

async function readAt(file: fsp.FileHandle, position: number, length: number): Promise<Buffer> {
  const b = Buffer.alloc(length)
  let done = 0
  while (done < length) {
    const { bytesRead } = await file.read(b, done, length - done, position + done)
    if (!bytesRead) break
    done += bytesRead
  }
  return b.subarray(0, done)
}

export async function readZipDirectory(file: string): Promise<ZipMember[]> {
  const fh = await fsp.open(file, 'r')
  try {
    const { size: fileSize } = await fh.stat()
    const tailSize = Math.min(fileSize, 65_557 + 20)
    const tail = await readAt(fh, fileSize - tailSize, tailSize)
    let at = tail.length - 22
    while (at >= 0 && tail.readUInt32LE(at) !== 0x06054b50) at--
    if (at < 0) throw new Error('Not a ZIP archive, or it is damaged')
    let cdSize = tail.readUInt32LE(at + 12)
    let cdStart = tail.readUInt32LE(at + 16)
    /** Data in front of the archive (self-extracting programs) shifts every offset. */
    let shift = 0
    if (at >= 20 && tail.readUInt32LE(at - 20) === 0x07064b50) {
      const end64 = await readAt(fh, Number(tail.readBigUInt64LE(at - 12)), 56)
      if (end64.length < 56 || end64.readUInt32LE(0) !== 0x06064b50) throw new Error('The ZIP64 record is damaged')
      cdSize = Number(end64.readBigUInt64LE(40))
      cdStart = Number(end64.readBigUInt64LE(48))
    } else shift = fileSize - tailSize + at - cdSize - cdStart
    if (shift < 0 || cdSize > MAX_DIRECTORY_BYTES || cdStart + shift + cdSize > fileSize) throw new Error('The ZIP directory is damaged')
    const cd = await readAt(fh, cdStart + shift, cdSize)
    const members: ZipMember[] = []
    let p = 0
    while (p + 46 <= cd.length && cd.readUInt32LE(p) === 0x02014b50) {
      const madeBy = cd.readUInt16LE(p + 4) >> 8
      const flags = cd.readUInt16LE(p + 8)
      const time = cd.readUInt16LE(p + 12)
      const date = cd.readUInt16LE(p + 14)
      const nameLength = cd.readUInt16LE(p + 28)
      const extraLength = cd.readUInt16LE(p + 30)
      const attributes = cd.readUInt32LE(p + 38)
      const raw = cd.subarray(p + 46, p + 46 + nameLength)
      let packed = cd.readUInt32LE(p + 20)
      let size = cd.readUInt32LE(p + 24)
      let offset = cd.readUInt32LE(p + 42)
      let name = decodeName(raw, !!(flags & 0x0800))
      let mtime = new Date((date >> 9) + 1980, ((date >> 5) & 15) - 1, date & 31, time >> 11, (time >> 5) & 63, (time & 31) * 2)
      const extra = cd.subarray(p + 46 + nameLength, p + 46 + nameLength + extraLength)
      for (let q = 0; q + 4 <= extra.length; q += 4 + extra.readUInt16LE(q + 2)) {
        const id = extra.readUInt16LE(q)
        const body = extra.subarray(q + 4, q + 4 + extra.readUInt16LE(q + 2))
        if (id === 1) {
          // ZIP64: only the values that did not fit are here, in this order.
          let r = 0
          const next = (): number => {
            const v = Number(body.readBigUInt64LE(r))
            r += 8
            return v
          }
          if (size === 0xffffffff && r + 8 <= body.length) size = next()
          if (packed === 0xffffffff && r + 8 <= body.length) packed = next()
          if (offset === 0xffffffff && r + 8 <= body.length) offset = next()
        } else if (id === 0x5455 && body.length >= 5 && body[0] & 1) mtime = new Date(body.readUInt32LE(1) * 1000)
        else if (id === 0x7075 && body.length > 5 && body[0] === 1 && body.readUInt32LE(1) === crc32(raw)) name = body.subarray(5).toString('utf8')
      }
      const mode = madeBy === 3 || madeBy === 19 ? attributes >>> 16 : 0
      const isDir = /[\\/]$/.test(name) || (mode & 0o170000) === 0o040000
      members.push({ name, method: cd.readUInt16LE(p + 10), encrypted: !!(flags & 1), crc: cd.readUInt32LE(p + 16), packed, size, offset: offset + shift, mode, mtime, isDir })
      p += 46 + nameLength + extraLength + cd.readUInt16LE(p + 32)
    }
    return members
  } finally {
    await fh.close()
  }
}

/** The folders and file name of a member, or null when it points outside the destination ("../x"). */
export function safeSegments(name: string, windows = IS_WIN): string[] | null {
  const parts = name
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s && s !== '.')
  if (!parts.length || parts.some((s) => s === '..' || s.includes('\0'))) return null
  if (/^[a-z]:$/i.test(parts[0])) parts.shift()
  if (!windows) return parts.length ? parts : null
  // Characters and names Windows refuses.
  return parts.length ? parts.map((s) => s.replace(/[<>:"|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '_').replace(/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i, '_$1$2')) : null
}

async function memberData(file: string, fh: fsp.FileHandle, m: ZipMember): Promise<NodeJS.ReadableStream[]> {
  const header = await readAt(fh, m.offset, 30)
  if (header.length < 30 || header.readUInt32LE(0) !== 0x04034b50) throw new Error('damaged entry')
  const start = m.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28)
  if (m.method !== 0 && m.method !== 8) throw new Error(`compressed with a method Opal cannot read (${m.method})`)
  if (!m.packed) return [Readable.from([])]
  const raw = createReadStream(file, { start, end: start + m.packed - 1 })
  return m.method === 8 ? [raw, createInflateRaw()] : [raw]
}

async function extractZip(file: string, root: string, progress: Progress, token: CancelToken): Promise<void> {
  const members = await readZipDirectory(file)
  progress.value.totalFiles += members.filter((m) => !m.isDir).length
  progress.value.totalBytes += members.reduce((n, m) => n + m.size, 0)
  progress.emit(true)
  const fh = await fsp.open(file, 'r')
  const links: { member: ZipMember; dest: string }[] = []
  const folders: { member: ZipMember; dest: string }[] = []
  try {
    for (const m of members) {
      if (token.cancelled) throw new Cancelled()
      const parts = safeSegments(m.name)
      if (!parts) {
        progress.value.errors.push(`${m.name}: points outside the destination folder, skipped`)
        continue
      }
      let dest = path.join(root, ...parts)
      progress.value.currentFile = m.name
      progress.emit()
      try {
        if (m.isDir) {
          await fsp.mkdir(dest, { recursive: true })
          folders.push({ member: m, dest })
          continue
        }
        if (m.encrypted) throw new Error('protected by a password, not extracted')
        await fsp.mkdir(path.dirname(dest), { recursive: true })
        if ((m.mode & 0o170000) === 0o120000) {
          links.push({ member: m, dest })
          continue
        }
        // The same name twice in one archive (or two names equal for this file system): keep both.
        if (await exists(dest)) dest = await freeName(path.dirname(dest), ...splitExt(path.basename(dest), false))
        let crc = 0
        let size = 0
        const check = new Transform({
          transform(chunk: Buffer, _enc, done) {
            if (token.cancelled) return done(new Cancelled())
            crc = crc32(chunk, crc)
            size += chunk.length
            if (size > m.size) return done(new Error('longer than the archive says: damaged'))
            progress.value.doneBytes += chunk.length
            progress.emit()
            done(null, chunk)
          }
        })
        try {
          await pipeline([...(await memberData(file, fh, m)), check, createWriteStream(dest, { flags: 'wx' })])
          if (size !== m.size || crc !== m.crc) throw new Error('checksum does not match: damaged')
        } catch (e) {
          await fsp.rm(dest, { force: true })
          throw e
        }
        if (m.mode & 0o777) await fsp.chmod(dest, (m.mode & 0o777) | 0o600).catch(() => undefined)
        await fsp.utimes(dest, m.mtime, m.mtime).catch(() => undefined)
        progress.value.doneFiles++
      } catch (e) {
        if (e instanceof Cancelled) throw e
        progress.fail(m.name, e)
      }
    }
    // Links come last, so no file is ever written through one. A link that leads outside is removed.
    const realRoot = await fsp.realpath(root)
    const inside = (p: string, base: string): boolean => p === base || p.startsWith(base + path.sep)
    const made: { member: ZipMember; dest: string }[] = []
    for (const link of links) {
      try {
        const chunks: Buffer[] = []
        await pipeline([...(await memberData(file, fh, link.member)), new Writable({ write: (c: Buffer, _e, done) => (chunks.push(c), done()) })])
        const target = Buffer.concat(chunks).toString('utf8')
        if (path.isAbsolute(target) || !inside(path.resolve(path.dirname(link.dest), target), root)) throw new Error('link that leads outside the destination folder, skipped')
        await fsp.symlink(target, link.dest)
        made.push(link)
        progress.value.doneFiles++
      } catch (e) {
        progress.fail(link.member.name, e)
      }
    }
    for (const link of made) {
      const real = await fsp.realpath(link.dest).catch(() => null)
      if (real && !inside(real, realRoot)) {
        await fsp.rm(link.dest, { force: true })
        progress.value.errors.push(`${link.member.name}: link that leads outside the destination folder, skipped`)
      }
    }
    for (const { member, dest } of folders.reverse()) await fsp.utimes(dest, member.mtime, member.mtime).catch(() => undefined)
  } finally {
    await fh.close()
  }
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

async function extractInto(archive: string, kind: ArchiveKind, root: string, progress: Progress, token: CancelToken): Promise<void> {
  if (kind === 'zip') return extractZip(archive, root, progress, token)
  progress.value.currentFile = archive
  progress.emit(true)
  if (kind === 'gz') {
    await pipeline(createReadStream(archive), createGunzip(), createWriteStream(path.join(root, archiveBaseName(path.basename(archive))), { flags: 'wx' }))
  } else if (kind === 'tar') {
    await run(await systemTar(), ['-xf', archive, '-C', root], token)
  } else {
    // UnRAR knows RAR best; full 7-Zip reads both (the reduced "7za" reads no RAR); libarchive's tar is the last resort.
    const rar = kind === 'rar' ? await unrar() : null
    const seven = await sevenZip()
    const tar = await bsdtar()
    if (rar) await run(rar, ['x', '-o-', '-p-', '-y', '--', archive, root + path.sep], token)
    else if (seven && !(kind === 'rar' && /7za(\.exe)?$/i.test(seven)))
      await run(seven, ['x', '-y', '-bd', '-p', `-o${root}`, '--', archive], token).catch((e: unknown) => {
        if (kind !== 'rar' || process.platform !== 'linux' || e instanceof Cancelled) throw e
        throw new Error(`${(e as Error).message}; to extract RAR archives ${install('UnRAR')}`)
      })
    else if (tar) await run(tar, ['-xf', archive, '-C', root], token)
    else {
      const needed = kind !== 'rar' ? install('7-Zip') : process.platform === 'linux' ? install('UnRAR') : 'install UnRAR or 7-Zip'
      throw new Error(`to extract ${kind.toUpperCase()} archives ${needed}`)
    }
  }
  progress.value.doneFiles++
}

export async function extract(req: ExtractRequest, jobId: string, onProgress: (p: JobProgress) => void, token: CancelToken = { cancelled: false }): Promise<ArchiveResult> {
  const progress = new Progress(jobId, 'extract', onProgress)
  const created: string[] = []
  const destDir = path.resolve(req.destDir)
  await fsp.mkdir(destDir, { recursive: true })
  for (const source of req.archives) {
    if (token.cancelled) break
    const archive = path.resolve(source)
    const name = path.basename(archive)
    const staging = path.join(destDir, `.opal-extract-${randomBytes(6).toString('hex')}`)
    try {
      const kind = archiveKind(name)
      if (!kind) throw new Error('not an archive Opal knows')
      await fsp.mkdir(staging)
      const errorsBefore = progress.value.errors.length
      await extractInto(archive, kind, staging, progress, token)
      const entries = await fsp.readdir(staging, { withFileTypes: true })
      // Nothing came out and something went wrong: leave no empty folder behind.
      if (!entries.length && progress.value.errors.length > errorsBefore) continue
      // A .gz holds a single file: a folder around it would only be in the way.
      if (req.subfolder && kind !== 'gz') {
        const base = archiveBaseName(name) === name ? `${name} extracted` : archiveBaseName(name)
        // An archive holding just one folder of that name does not get a second one around it.
        const single = entries.length === 1 && entries[0].isDirectory() && entries[0].name === base
        const target = await freeName(destDir, base)
        await fsp.rename(single ? path.join(staging, base) : staging, target)
        created.push(target)
      } else {
        for (const entry of entries) {
          const target = await freeName(destDir, ...splitExt(entry.name, entry.isDirectory()))
          await fsp.rename(path.join(staging, entry.name), target)
          created.push(target)
        }
      }
    } catch (e) {
      if (!(e instanceof Cancelled) && !token.cancelled) progress.fail(name, e)
    } finally {
      await fsp.rm(staging, { recursive: true, force: true }).catch(() => undefined)
    }
  }
  progress.value.finished = true
  progress.value.cancelled = token.cancelled
  progress.value.currentFile = ''
  progress.emit(true)
  return { ...progress.value, created }
}

export async function compress(
  req: CompressRequest,
  jobId: string,
  onProgress: (p: JobProgress) => void,
  token: CancelToken = { cancelled: false },
  limit = ZIP64_LIMIT
): Promise<ArchiveResult> {
  const progress = new Progress(jobId, 'compress', onProgress)
  const created: string[] = []
  const wanted = path.resolve(req.target)
  const dir = path.dirname(wanted)
  const ext = `.${req.format}`
  const fileName = path.basename(wanted)
  const base = fileName.toLowerCase().endsWith(ext) ? fileName.slice(0, -ext.length) : fileName
  const partial = path.join(dir, `.opal-compress-${randomBytes(6).toString('hex')}${ext}`)
  try {
    const sources = req.sources.map((s) => path.resolve(s))
    for (const s of sources) await fsp.lstat(s)
    if (req.format === 'zip') {
      const items = await planSources(sources, new Set([partial]), progress, token)
      if (!items.length) throw new Error('nothing to compress')
      progress.value.totalFiles = items.filter((i) => i.kind !== 'dir').length
      progress.value.totalBytes = items.reduce((n, i) => n + i.size, 0)
      progress.emit(true)
      await writeZip(partial, items, progress, token, limit)
    } else {
      // The programs report no progress: the window shows that the job is running.
      progress.value.currentFile = wanted
      progress.value.totalFiles = sources.length
      progress.emit(true)
      // An archive created inside a folder that is being compressed would contain itself.
      if (sources.some((s) => partial.startsWith(s + path.sep))) throw new Error('create the archive outside the folder being compressed')
      if (req.format === 'tar.gz') {
        // Each item is stored under its own name; "./" keeps a name starting with "-" from being read as an option.
        const args = sources.flatMap((s) => ['-C', path.dirname(s), path.basename(s).startsWith('-') ? `./${path.basename(s)}` : path.basename(s)])
        await run(await systemTar(), ['-czf', partial, ...args], token)
      } else {
        const seven = await sevenZip()
        if (!seven) throw new Error(`to create 7Z archives ${install('7-Zip')}`)
        await run(seven, ['a', '-t7z', '-y', '-bd', '--', partial, ...sources], token)
      }
      progress.value.doneFiles = sources.length
    }
    const target = await freeName(dir, base, ext)
    await fsp.rename(partial, target)
    created.push(target)
  } catch (e) {
    if (!(e instanceof Cancelled) && !token.cancelled) progress.fail(fileName, e)
  } finally {
    await fsp.rm(partial, { force: true }).catch(() => undefined)
  }
  progress.value.finished = true
  progress.value.cancelled = token.cancelled
  progress.value.currentFile = ''
  progress.emit(true)
  return { ...progress.value, created }
}
