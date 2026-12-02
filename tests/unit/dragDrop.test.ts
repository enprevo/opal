import { describe, expect, it } from 'vitest'
import { dropEffectFor } from '../../src/shared/dragDrop'

describe('drop effect of dragged files', () => {
  it('shows move with Shift and copy otherwise', () => {
    for (const allowed of ['all', 'copyMove', 'uninitialized']) {
      expect(dropEffectFor(allowed, false)).toBe('copy')
      expect(dropEffectFor(allowed, true)).toBe('move')
    }
  })

  it('never asks for what the drag does not allow, which would cancel the drop', () => {
    // A drag handed to the system on Windows and Linux: copy and link only.
    expect(dropEffectFor('copyLink', true)).toBe('copy')
    expect(dropEffectFor('copyLink', false)).toBe('copy')
    expect(dropEffectFor('copy', true)).toBe('copy')
    expect(dropEffectFor('move', false)).toBe('move')
    expect(dropEffectFor('linkMove', false)).toBe('move')
    expect(dropEffectFor('link', false)).toBe('link')
    expect(dropEffectFor('link', true)).toBe('link')
  })
})
