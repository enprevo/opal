/** Archive file names: which ones Opal can unpack and how new ones are named. */

export type ArchiveKind = 'zip' | 'tar' | 'gz' | '7z' | 'rar'

export type ArchiveFormat = 'zip' | 'tar.gz' | '7z'

export const ARCHIVE_FORMATS: { id: ArchiveFormat; label: string }[] = [
  { id: 'zip', label: 'ZIP (opens everywhere)' },
  { id: 'tar.gz', label: 'TAR.GZ (keeps Unix permissions)' },
  { id: '7z', label: '7Z (smallest, needs 7-Zip)' }
]

const KINDS: [RegExp, ArchiveKind][] = [
  [/\.(zip|jar|cbz)$/i, 'zip'],
  [/\.(tar|tgz|tbz2?|txz|tzst|tar\.(gz|bz2|xz|zst))$/i, 'tar'],
  [/\.gz$/i, 'gz'],
  [/\.(7z|cb7)$/i, '7z'],
  [/\.(rar|cbr)$/i, 'rar']
]

export function archiveKind(name: string): ArchiveKind | null {
  return KINDS.find(([re]) => re.test(name))?.[1] ?? null
}

/** The name without its archive extension: "photos.tar.gz" gives "photos". */
export function archiveBaseName(name: string): string {
  const ext = KINDS.map(([re]) => name.match(re)?.[0]).find(Boolean)
  return ext && ext.length < name.length ? name.slice(0, -ext.length) : name
}

/** Name suggested for a new archive, without extension: the single item's name, or the folder holding the items. */
export function suggestedArchiveName(items: { name: string; isDir: boolean }[], parentName: string): string {
  if (items.length !== 1) return parentName.replace(/[\\/:]+/g, '') || 'Archive'
  const { name, isDir } = items[0]
  const dot = name.lastIndexOf('.')
  return !isDir && dot > 0 ? name.slice(0, dot) : name
}
