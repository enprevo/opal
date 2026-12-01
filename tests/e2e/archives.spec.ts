import { test, expect } from '@playwright/test'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { launch, write, item, names, type Harness } from './helpers'

let h: Harness | null = null

test.afterEach(async () => {
  await h?.close()
  h = null
})

const exists = (p: string): Promise<boolean> =>
  fsp.stat(p).then(
    () => true,
    () => false
  )

test('right-click: compress a folder, then extract the archive here and to the other pane', async () => {
  h = await launch(async (left) => {
    await write(path.join(left, 'docs', 'a.txt'), 'alpha')
    await write(path.join(left, 'docs', 'sub', 'b.txt'), 'beta')
  })
  const p = h.page
  await (await item(p, 0, 'docs')).click({ button: 'right' })
  await expect(p.getByTestId('compress-zip')).toContainText('Compress to "docs.zip"')
  await expect(p.getByTestId('extract-here')).toHaveCount(0)
  await p.getByTestId('compress-zip').click()
  await expect.poll(() => names(p, 0)).toEqual(['docs', 'docs.zip'])

  await (await item(p, 0, 'docs.zip')).click({ button: 'right' })
  await expect(p.getByTestId('extract-folder')).toContainText('Extract to "docs"')
  if (process.env.OPAL_SHOT) await p.screenshot({ path: process.env.OPAL_SHOT })
  await p.getByTestId('extract-other').click()
  await expect.poll(() => names(p, 1)).toEqual(['docs'])
  expect(await fsp.readFile(path.join(h.right, 'docs', 'sub', 'b.txt'), 'utf8')).toBe('beta')

  // "Here" never overwrites: the folder that exists keeps its content and the new one gets a number.
  await (await item(p, 0, 'docs.zip')).click({ button: 'right' })
  await p.getByTestId('extract-here').click()
  await expect.poll(() => names(p, 0)).toEqual(['docs', 'docs (2)', 'docs.zip'])
  expect(await fsp.readFile(path.join(h.left, 'docs (2)', 'a.txt'), 'utf8')).toBe('alpha')
})

test('Compress… asks for name and format; Extract to… asks for the folder', async () => {
  h = await launch(async (left) => {
    await write(path.join(left, 'one.txt'), '1')
    await write(path.join(left, 'two.txt'), '2')
  })
  const p = h.page
  await (await item(p, 0, 'one.txt')).click()
  await (await item(p, 0, 'two.txt')).click({ modifiers: ['ControlOrMeta'] })
  await (await item(p, 0, 'two.txt')).click({ button: 'right' })
  await p.getByTestId('compress-dialog-open').click()
  await expect(p.getByTestId('compress-dialog')).toContainText('Compress 2 items')
  await expect(p.getByTestId('archive-name')).toHaveValue('left')
  await p.getByTestId('archive-name').fill('pair')
  await p.getByTestId('archive-format').selectOption('tar.gz')
  await p.getByTestId('archive-ok').click()
  await expect.poll(() => exists(path.join(h!.left, 'pair.tar.gz'))).toBe(true)

  await (await item(p, 0, 'pair.tar.gz')).click({ button: 'right' })
  await p.getByTestId('extract-to').click()
  await expect(p.getByTestId('archive-folder')).toHaveValue(h.right)
  await p.getByTestId('archive-ok').click()
  await expect.poll(() => exists(path.join(h!.right, 'pair', 'two.txt'))).toBe(true)

  // Undo removes what the last operation created.
  await p.evaluate(() => window.opal.undo())
  await expect.poll(() => exists(path.join(h!.right, 'pair'))).toBe(false)
  expect(await exists(path.join(h.left, 'one.txt'))).toBe(true)
})

test('the folder menu of the path bar compresses the folder next to itself', async () => {
  h = await launch(async (left) => {
    await write(path.join(left, 'a.txt'), 'a')
  })
  const p = h.page
  await p.getByTestId('breadcrumbs-0').getByTestId('crumb').last().click({ button: 'right' })
  await p.getByTestId('folder-menu').getByTestId('compress-zip').click()
  await expect.poll(() => exists(path.join(h!.root, 'left.zip'))).toBe(true)
})
