import type { FileEntry } from '@shared/types'
import type { DragIcon } from '@shared/dragDrop'
import { dirname } from '@shared/paths'
import * as A from './state/actions'

const SIZE = 40

/** The picture under the pointer: the icon of the item (a plain folder or page without one) and how many are dragged. */
function dragIcon(row: Element, isDir: boolean, count: number): DragIcon | undefined {
  const scale = window.devicePixelRatio || 1
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = Math.round(SIZE * scale)
  const g = canvas.getContext('2d')
  if (!g) return undefined
  g.scale(scale, scale)
  const img = row.querySelector<HTMLImageElement>('img.file-icon')
  // Drawing an image that failed to load throws, and the drag must start anyway.
  if (img?.complete && img.naturalWidth) g.drawImage(img, 0, 0, 32, 32)
  else {
    g.fillStyle = isDir ? '#e8b84a' : '#9aa4b2'
    if (isDir) g.fillRect(2, 7, 28, 20)
    else g.fillRect(6, 2, 20, 28)
  }
  if (count > 1) {
    const text = count > 999 ? '999+' : String(count)
    g.font = 'bold 11px sans-serif'
    const w = Math.max(16, g.measureText(text).width + 8)
    g.fillStyle = '#2f6fe0'
    g.beginPath()
    g.roundRect(SIZE - w, SIZE - 16, w, 16, 8)
    g.fill()
    g.fillStyle = '#fff'
    g.textAlign = 'center'
    g.textBaseline = 'middle'
    g.fillText(text, SIZE - w / 2, SIZE - 7.5)
  }
  return { dataUrl: canvas.toDataURL('image/png'), scale }
}

/**
 * Drags files and folders out of a file list. The page's own drag would only carry text, which other applications do
 * not take as files, so the caller prevents it and the system drags the real files instead; drops back into Opal arrive
 * the same way (see readDragPaths).
 *
 * `items` are what is dragged; `grabbed` is the one under the pointer, shown in `row`.
 */
export function dragFiles(items: FileEntry[], grabbed: FileEntry, row: Element): void {
  const paths = items.map((e) => e.path)
  window.opal
    .startDrag(paths, dragIcon(row, grabbed.isDir, items.length))
    // The application that received them may have moved them away, also from folders that cannot be watched.
    .then(() => A.reloadFolders(paths.map((p) => dirname(p) ?? p), true))
    .catch((e) => A.toastMsg(A.cleanError(e), 'error'))
}
