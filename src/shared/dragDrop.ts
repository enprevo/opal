export type DropEffect = 'copy' | 'move' | 'link'

/**
 * The drop effect to show over a drop target: move with Shift, copy otherwise, limited to what the drag allows. A drop
 * target that asks for an effect the source does not allow gets no drop at all, and a drag of files handed to the
 * system (also one that started in Opal) does not always allow "move": on Windows and Linux only copy and link. What
 * Opal does with the files is decided by the keys held at the drop, not by this effect.
 */
export function dropEffectFor(allowed: string, shift: boolean): DropEffect {
  const wanted: DropEffect = shift ? 'move' : 'copy'
  const list = allowed.toLowerCase()
  if (list === 'all' || list === 'uninitialized' || list.includes(wanted)) return wanted
  return (['copy', 'move', 'link'] as const).find((e) => list.includes(e)) ?? wanted
}

/** The picture under the pointer while files are dragged: a PNG data URL drawn at `scale` times its shown size. */
export interface DragIcon {
  dataUrl: string
  scale: number
}
