import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { promises as fsp } from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { execFileSync } from 'node:child_process'
import { compress, extract, readZipDirectory, safeSegments } from '../../src/main/archive'
import { archiveBaseName, archiveKind, suggestedArchiveName } from '../../src/shared/archives'
import type { ArchiveFormat } from '../../src/shared/archives'

const has = (program: string): boolean => {
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', [program], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}
const unix = process.platform !== 'win32'

let tmp: string
beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'opal-arc-'))
})
afterEach(async () => {
  await fsp.rm(tmp, { recursive: true, force: true })
})

const at = (...p: string[]): string => path.join(tmp, ...p)
async function put(rel: string, content: string | Buffer): Promise<void> {
  await fsp.mkdir(path.dirname(at(rel)), { recursive: true })
  await fsp.writeFile(at(rel), content)
}
const read = (rel: string): Promise<string> => fsp.readFile(at(rel), 'utf8')
const list = async (rel: string): Promise<string[]> => (await fsp.readdir(at(rel))).sort()
const noProgress = (): void => undefined

/** A folder with the things that tend to break: accents, spaces, binary data, empty files and folders. */
async function project(): Promise<Buffer> {
  const binary = Buffer.alloc(200_000)
  for (let i = 0; i < binary.length; i++) binary[i] = (i * 31 + (i >> 8)) & 255
  await put('src/progetto/leggimi.txt', 'ciao\n'.repeat(1000))
  await put('src/progetto/perché così/città.txt', 'accenti')
  await put('src/progetto/dati.bin', binary)
  await put('src/progetto/vuoto.txt', '')
  await fsp.mkdir(at('src/progetto/cartella vuota'))
  return binary
}

async function check(out: string, binary: Buffer): Promise<void> {
  expect(await read(`${out}/leggimi.txt`)).toBe('ciao\n'.repeat(1000))
  expect(await read(`${out}/perché così/città.txt`)).toBe('accenti')
  expect((await fsp.readFile(at(out, 'dati.bin'))).equals(binary)).toBe(true)
  expect(await read(`${out}/vuoto.txt`)).toBe('')
  expect(await list(`${out}/cartella vuota`)).toEqual([])
}

const zip = (sources: string[], target: string, limit?: number, format: ArchiveFormat = 'zip') => compress({ sources, target, format }, 'j', noProgress, undefined, limit)
const unzipTo = (archives: string[], destDir: string, subfolder: boolean) => extract({ archives, destDir, subfolder }, 'j', noProgress)

describe('names', () => {
  it('recognises archives and strips their extension', () => {
    expect(['a.ZIP', 'a.tar.gz', 'a.tgz', 'a.tar', 'a.txt.gz', 'a.7z', 'a.rar', 'a.docx', 'zip'].map(archiveKind)).toEqual(['zip', 'tar', 'tar', 'tar', 'gz', '7z', 'rar', null, null])
    expect(archiveBaseName('foto.tar.gz')).toBe('foto')
    expect(archiveBaseName('v1.2.zip')).toBe('v1.2')
  })

  it('suggests the name of the single item, or of the folder', () => {
    expect(suggestedArchiveName([{ name: 'rapporto.pdf', isDir: false }], 'Documenti')).toBe('rapporto')
    expect(suggestedArchiveName([{ name: 'v1.2', isDir: true }], 'Documenti')).toBe('v1.2')
    expect(suggestedArchiveName([{ name: '.env', isDir: false }], 'x')).toBe('.env')
    expect(suggestedArchiveName([{ name: 'a', isDir: false }, { name: 'b', isDir: false }], 'Documenti')).toBe('Documenti')
  })

  it('refuses members that point outside the destination', () => {
    expect(safeSegments('a/../../b')).toBeNull()
    expect(safeSegments('..\\b')).toBeNull()
    expect(safeSegments('/etc/passwd', false)).toEqual(['etc', 'passwd'])
    expect(safeSegments('C:\\temp\\x', false)).toEqual(['temp', 'x'])
    expect(safeSegments('a:b/con.txt/end. ', true)).toEqual(['a_b', '_con.txt', 'end_'])
  })
})

describe('zip', () => {
  it('compresses a folder and extracts it back identical', async () => {
    const binary = await project()
    const made = await zip([at('src/progetto')], at('progetto.zip'))
    expect(made.errors).toEqual([])
    expect(made.created).toEqual([at('progetto.zip')])
    const out = await unzipTo(made.created, at('out'), true)
    expect(out.errors).toEqual([])
    // The archive holds one folder of its own name: it is not wrapped in a second one.
    expect(out.created).toEqual([at('out/progetto')])
    await check('out/progetto', binary)
    expect((await list('out')).filter((n) => n.startsWith('.opal'))).toEqual([])
  })

  it.skipIf(!unix || !has('unzip'))('writes archives the system unzip accepts, with ZIP64 records too', async () => {
    const binary = await project()
    for (const [name, limit] of [['normale', undefined], ['grande', 1000]] as const) {
      const made = await zip([at('src/progetto')], at(`${name}.zip`), limit)
      expect(made.errors).toEqual([])
      execFileSync('unzip', ['-tqq', at(`${name}.zip`)], { stdio: 'pipe' })
      execFileSync('unzip', ['-qq', at(`${name}.zip`), '-d', at(name)], { stdio: 'pipe', env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } })
      await check(`${name}/progetto`, binary)
      expect((await unzipTo([at(`${name}.zip`)], at(`${name}-opal`), false)).errors).toEqual([])
      await check(`${name}-opal/progetto`, binary)
    }
  })

  it.skipIf(!unix || !has('zip'))('reads archives made by the system zip, keeping permissions, times and links', async () => {
    const binary = await project()
    await put('src/progetto/avvia.sh', '#!/bin/sh\n')
    await fsp.chmod(at('src/progetto/avvia.sh'), 0o755)
    const old = new Date('2020-05-04T10:20:30Z')
    await fsp.utimes(at('src/progetto/avvia.sh'), old, old)
    await fsp.symlink('leggimi.txt', at('src/progetto/collegamento'))
    execFileSync('zip', ['-qry', at('sistema.zip'), 'progetto'], { cwd: at('src') })
    const out = await unzipTo([at('sistema.zip')], at('out'), false)
    expect(out.errors).toEqual([])
    await check('out/progetto', binary)
    const st = await fsp.stat(at('out/progetto/avvia.sh'))
    expect(st.mode & 0o777).toBe(0o755)
    expect(st.mtime.getTime()).toBe(old.getTime())
    expect(await fsp.readlink(at('out/progetto/collegamento'))).toBe('leggimi.txt')
  })

  it.skipIf(!unix || !has('zip'))('skips a link that leads outside the destination', async () => {
    await fsp.mkdir(at('src'))
    await fsp.symlink('../../segreto', at('src/fuga'))
    await fsp.symlink('.', at('src/qui'))
    await fsp.symlink('qui/..', at('src/catena'))
    execFileSync('zip', ['-qry', at('fuga.zip'), '.'], { cwd: at('src') })
    const out = await unzipTo([at('fuga.zip')], at('out'), true)
    expect(await list('out/fuga')).toEqual(['qui'])
    expect(out.errors).toHaveLength(2)
  })

  it('never overwrites: extracting twice and compressing twice number the new items', async () => {
    await put('src/a.txt', 'nuovo')
    await put('src/dir/b.txt', 'b')
    const first = await zip([at('src/a.txt'), at('src/dir')], at('pacco.zip'))
    const second = await zip([at('src/a.txt')], at('pacco.zip'))
    expect(second.created).toEqual([at('pacco (2).zip')])
    await put('out/a.txt', 'mio')
    await put('out/dir/mio.txt', 'mio')
    const here = await unzipTo(first.created, at('out'), false)
    expect(here.errors).toEqual([])
    expect(await list('out')).toEqual(['a (2).txt', 'a.txt', 'dir', 'dir (2)'])
    expect(await read('out/a.txt')).toBe('mio')
    expect(await list('out/dir')).toEqual(['mio.txt'])
    await unzipTo([...first.created, ...first.created], at('cartelle'), true)
    expect(await list('cartelle')).toEqual(['pacco', 'pacco (2)'])
    expect(await list('cartelle/pacco')).toEqual(['a.txt', 'dir'])
  })

  it('numbers two sources with the same name', async () => {
    await put('uno/nota.txt', '1')
    await put('due/nota.txt', '2')
    const made = await zip([at('uno/nota.txt'), at('due/nota.txt')], at('note.zip'))
    expect((await readZipDirectory(made.created[0])).map((m) => m.name)).toEqual(['nota.txt', 'nota (2).txt'])
  })

  it('compresses a folder into itself without including the new archive', async () => {
    await put('src/a.txt', 'a')
    const made = await zip([at('src')], at('src/dentro.zip'))
    expect((await readZipDirectory(made.created[0])).map((m) => m.name)).toEqual(['src/', 'src/a.txt'])
  })

  it('does not write members that point outside, and reports damaged data', async () => {
    await put('src/aaaaaa', 'contenuto da rovinare')
    await put('src/bb', 'buono')
    const made = await zip([at('src/aaaaaa'), at('src/bb')], at('x.zip'))
    const bytes = await fsp.readFile(made.created[0])
    // Same length, so every offset stays valid: the first name now climbs out of the destination.
    const evil = Buffer.from(bytes)
    for (let i = evil.indexOf('aaaaaa'); i >= 0; i = evil.indexOf('aaaaaa', i + 1)) evil.write('../esc', i)
    await put('evil.zip', evil)
    const out = await unzipTo([at('evil.zip')], at('out/dentro'), false)
    expect(out.errors[0]).toContain('outside the destination')
    expect(await list('out/dentro')).toEqual(['bb'])
    expect(await list('out')).toEqual(['dentro'])
    // Flip a byte of the compressed data of the first file.
    const broken = Buffer.from(bytes)
    broken[30 + 6 + 9 + 3] ^= 0xff
    await put('rotto.zip', broken)
    const bad = await unzipTo([at('rotto.zip')], at('rotto'), false)
    expect(bad.errors).toHaveLength(1)
    expect(await list('rotto')).toEqual(['bb'])
  })

  it('reports a file that is not an archive and leaves nothing behind', async () => {
    await put('finto.zip', 'non sono uno zip')
    const out = await unzipTo([at('finto.zip')], at('out'), true)
    expect(out.errors[0]).toContain('finto.zip')
    expect(await list('out')).toEqual([])
  })

  it('leaves nothing when cancelled', async () => {
    await put('src/grande.bin', Buffer.alloc(5_000_000, 7))
    const token = { cancelled: false }
    const made = await compress({ sources: [at('src')], target: at('c.zip'), format: 'zip' }, 'j', () => (token.cancelled = true), token)
    expect(made.cancelled).toBe(true)
    expect(made.created).toEqual([])
    expect(await list('.')).toEqual(['src'])
  })
})

describe('7z and rar', () => {
  const has7z = has('7zz') || has('7z') || has('7za')

  it.skipIf(!has7z)('compresses and extracts a folder with 7-Zip', async () => {
    const binary = await project()
    const made = await zip([at('src/progetto')], at('p.7z'), undefined, '7z')
    expect(made.errors).toEqual([])
    const out = await unzipTo(made.created, at('out'), true)
    expect(out.errors).toEqual([])
    await check('out/p/progetto', binary)
  })

  it.skipIf(process.platform !== 'linux')('says how to get the missing program', async () => {
    await put('a.7z', 'x')
    await put('b.rar', 'x')
    const searched = process.env.PATH
    process.env.PATH = ''
    try {
      const out = await unzipTo([at('a.7z'), at('b.rar')], at('out'), true)
      expect(out.errors).toEqual([
        'a.7z: to extract 7Z archives install 7-Zip (Ubuntu: sudo apt install 7zip)',
        'b.rar: to extract RAR archives install UnRAR (Ubuntu: sudo apt install unrar)'
      ])
      const made = await zip([at('a.7z')], at('c.7z'), undefined, '7z')
      expect(made.errors).toEqual(['c.7z: to create 7Z archives install 7-Zip (Ubuntu: sudo apt install 7zip)'])
    } finally {
      process.env.PATH = searched
    }
  })
})

describe('tar.gz and gz', () => {
  it.skipIf(!has('tar'))('compresses and extracts a folder with the system tar', async () => {
    const binary = await project()
    await put('src/-trattino.txt', 'x')
    const made = await zip([at('src/progetto'), at('src/-trattino.txt')], at('p.tar.gz'), undefined, 'tar.gz')
    expect(made.errors).toEqual([])
    const out = await unzipTo(made.created, at('out'), true)
    expect(out.errors).toEqual([])
    await check('out/p/progetto', binary)
    expect(await read('out/p/-trattino.txt')).toBe('x')
  })

  it.skipIf(!unix || !has('gzip'))('extracts a single compressed file next to the others', async () => {
    await put('log.txt', 'riga\n')
    execFileSync('gzip', [at('log.txt')])
    await put('out/log.txt', 'vecchio')
    const out = await unzipTo([at('log.txt.gz')], at('out'), true)
    expect(out.errors).toEqual([])
    expect(await list('out')).toEqual(['log (2).txt', 'log.txt'])
    expect(await read('out/log (2).txt')).toBe('riga\n')
  })
})
