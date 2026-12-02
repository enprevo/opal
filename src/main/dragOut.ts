import { nativeImage, type NativeImage, type WebContents } from 'electron'
import type { DragIcon } from '../shared/dragDrop'

/** A plain grey page. startDrag does nothing at all with an empty picture, so there must always be one. */
function plainPage(): NativeImage {
  const size = 32
  const pixels = Buffer.alloc(size * size * 4)
  for (let y = 2; y < 30; y++) for (let x = 6; x < 26; x++) pixels.writeUInt32LE(0xff9a9a9a, (y * size + x) * 4)
  return nativeImage.createFromBitmap(pixels, { width: size, height: size })
}

function dragImage(icon: DragIcon | undefined): NativeImage {
  const data = icon?.dataUrl.split(',')[1]
  if (data) {
    const image = nativeImage.createFromBuffer(Buffer.from(data, 'base64'), { scaleFactor: icon.scale || 1 })
    if (!image.isEmpty()) return image
  }
  return plainPage()
}

/**
 * Hands files and folders to the system as a drag, so that any application (mail, browser, desktop, another file
 * manager, Opal itself) receives them as real files. Call it as soon as the page reports the gesture, with the mouse
 * button still held: nothing here may wait (reading a file's icon can take seconds on a network drive). On Windows and
 * Linux it returns when the drag is over; on macOS at once.
 */
export function startFileDrag(sender: WebContents, paths: string[], icon?: DragIcon): void {
  if (!paths.length) return
  sender.startDrag({ file: paths[0], files: paths, icon: dragImage(icon) })
}
