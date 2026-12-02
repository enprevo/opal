import { useEffect, useRef, useState } from 'react'
import { closeDialog, getState } from '../state/store'
import { Check, Modal } from './Dialogs'
import { ARCHIVE_FORMATS, type ArchiveFormat } from '@shared/archives'
import { validateFileName } from '@shared/paths'

function FolderField({ value, onChange, onEnter }: { value: string; onChange: (v: string) => void; onEnter: () => void }) {
  return (
    <label className="field">
      <span>Destination folder</span>
      <div className="row-flex">
        <input data-testid="archive-folder" value={value} spellCheck={false} onChange={(e) => onChange(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && onEnter()} />
        <button className="btn" onClick={() => void window.opal.pickFolder().then((p) => p && onChange(p))}>
          Browse…
        </button>
      </div>
    </label>
  )
}

function Footer({ ok, disabled, onOk }: { ok: string; disabled: boolean; onOk: () => void }) {
  return (
    <>
      <button className="btn" onClick={() => closeDialog(null)}>
        Cancel
      </button>
      <button className="btn primary" data-testid="archive-ok" disabled={disabled} onClick={onOk}>
        {ok}
      </button>
    </>
  )
}

export function CompressDialog({ name: suggested, folder: start, count, sevenZip }: { name: string; folder: string; count: number; sevenZip: boolean }) {
  const [name, setName] = useState(suggested)
  const [folder, setFolder] = useState(start)
  const [format, setFormat] = useState<ArchiveFormat>('zip')
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => {
    ref.current?.focus()
    ref.current?.select()
  }, [])
  const error = validateFileName(name, getState().info.platform === 'win32' ? 'win' : 'posix')
  const disabled = !!error || !name.trim() || !folder.trim()
  const submit = (): void => {
    if (!disabled) closeDialog({ name: name.trim(), folder: folder.trim(), format })
  }
  return (
    <Modal title={count > 1 ? `Compress ${count} items` : 'Compress'} testId="compress-dialog" footer={<Footer ok="Compress" disabled={disabled} onOk={submit} />}>
      <label className="field">
        <span>Archive name</span>
        <div className="row-flex">
          <input ref={ref} data-testid="archive-name" value={name} spellCheck={false} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && submit()} />
          <span className="muted">.{format}</span>
        </div>
      </label>
      <label className="field">
        <span>Format</span>
        <select data-testid="archive-format" value={format} onChange={(e) => setFormat(e.target.value as ArchiveFormat)}>
          {ARCHIVE_FORMATS.map((f) => (
            <option key={f.id} value={f.id} disabled={f.id === '7z' && !sevenZip}>
              {f.id === '7z' && !sevenZip ? '7Z (7-Zip is not installed)' : f.label}
            </option>
          ))}
        </select>
      </label>
      <FolderField value={folder} onChange={setFolder} onEnter={submit} />
      {error && name && <div className="error small">{error}</div>}
      <p className="muted small">An existing file is never overwritten: the new archive gets a number.</p>
    </Modal>
  )
}

export function ExtractDialog({ folder: start, names }: { folder: string; names: string[] }) {
  const [folder, setFolder] = useState(start)
  const [subfolder, setSubfolder] = useState(true)
  const disabled = !folder.trim()
  const submit = (): void => {
    if (!disabled) closeDialog({ folder: folder.trim(), subfolder })
  }
  return (
    <Modal title={names.length > 1 ? `Extract ${names.length} archives` : `Extract "${names[0]}"`} testId="extract-dialog" footer={<Footer ok="Extract" disabled={disabled} onOk={submit} />}>
      <FolderField value={folder} onChange={setFolder} onEnter={submit} />
      <Check label="Put each archive in a new folder named after it" checked={subfolder} onChange={setSubfolder} testId="extract-subfolder" />
      <p className="muted small">Nothing is overwritten: an item that already exists gets a number.</p>
    </Modal>
  )
}
