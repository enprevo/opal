import { test, expect, type Page } from '@playwright/test'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { launch, write, item, exists, names, selectedNames, cssValue, pickUp, dropFiles, dragFiles, recordSystemDrags, systemDrags, type Harness } from './helpers'

let h: Harness | null = null

test.afterEach(async () => {
  await h?.close()
  h = null
})

async function command(p: Page, line: string): Promise<void> {
  await p.keyboard.press('>')
  await p.getByTestId('cli-input').fill(line)
  await p.getByTestId('cli-input').press('Enter')
}

test('dragging out of a list hands the real files and folders to the system, from every view', async () => {
  h = await launch(async (left) => {
    await write(path.join(left, 'docs', 'inside.txt'), 'i')
    await write(path.join(left, 'note #1 città.txt'), 'n')
    await write(path.join(left, 'other.txt'), 'o')
  })
  const p = h.page
  const docs = path.join(h.left, 'docs')
  const note = path.join(h.left, 'note #1 città.txt')
  const other = path.join(h.left, 'other.txt')

  // A multiple selection goes whole, folders included, and stays selected.
  await (await item(p, 0, 'docs')).click()
  await (await item(p, 0, 'note #1 città.txt')).click({ modifiers: ['ControlOrMeta'] })
  expect(await pickUp(h, await item(p, 0, 'note #1 città.txt'))).toEqual({ files: [docs, note], hasPicture: true })
  expect(await selectedNames(p, 0)).toEqual(['docs', 'note #1 città.txt'])

  // An item outside the selection goes alone, and becomes the selection.
  expect((await pickUp(h, await item(p, 0, 'other.txt'))).files).toEqual([other])
  expect(await selectedNames(p, 0)).toEqual(['other.txt'])

  for (const view of ['list', 'icons', 'thumbnails', 'columns', 'details']) {
    await command(p, `Set VIEW=${view}`)
    await expect(p.getByTestId('list-0')).toHaveClass(view === 'columns' ? /column-view/ : new RegExp(`view-${view}`))
    expect(await pickUp(h, await item(p, 0, 'docs')), view).toEqual({ files: [docs], hasPicture: true })
    expect((await pickUp(h, await item(p, 0, 'other.txt'))).files, view).toEqual([other])
  }

  // Column view: also from a column left of the active one.
  await command(p, 'Set VIEW=columns')
  await (await item(p, 0, 'docs')).click()
  await (await item(p, 0, 'inside.txt')).click()
  expect((await pickUp(h, await item(p, 0, 'other.txt'))).files).toEqual([other])
})

test('with Ctrl or Shift already held, a selected item drags the whole selection; without a drag the click selects as usual', async () => {
  h = await launch(async (left) => {
    for (const n of ['a.txt', 'b.txt', 'c.txt', 'd.txt']) await write(path.join(left, n), n)
  })
  const p = h.page
  const full = (...n: string[]): string[] => n.map((x) => path.join(h!.left, x))
  // On macOS Ctrl+click opens the context menu: the key that adds to a selection is Command.
  const add = process.platform === 'darwin' ? 'Meta' : 'Control'

  await (await item(p, 0, 'a.txt')).click()
  await (await item(p, 0, 'c.txt')).click({ modifiers: ['Shift'] })
  for (const key of [add, 'Shift']) {
    await p.keyboard.down(key)
    expect((await pickUp(h, await item(p, 0, 'b.txt'))).files, key).toEqual(full('a.txt', 'b.txt', 'c.txt'))
    await p.keyboard.up(key)
    expect(await selectedNames(p, 0), key).toEqual(['a.txt', 'b.txt', 'c.txt'])
  }

  // The other views too: there the press lands on the icon or on the name inside the item.
  for (const view of ['list', 'icons', 'thumbnails', 'columns', 'details']) {
    await command(p, `Set VIEW=${view}`)
    await expect(p.getByTestId('list-0')).toHaveClass(view === 'columns' ? /column-view/ : new RegExp(`view-${view}`))
    await (await item(p, 0, 'a.txt')).click()
    await (await item(p, 0, 'c.txt')).click({ modifiers: ['Shift'] })
    await p.keyboard.down('Shift')
    expect((await pickUp(h, await item(p, 0, 'b.txt'))).files, view).toEqual(full('a.txt', 'b.txt', 'c.txt'))
    await p.keyboard.up('Shift')
  }

  // An item outside the selection joins it and goes with the others.
  await p.keyboard.down(add)
  expect((await pickUp(h, await item(p, 0, 'd.txt'))).files).toEqual(full('a.txt', 'b.txt', 'c.txt', 'd.txt'))
  await p.keyboard.up(add)

  // Clicks: Ctrl takes a selected item out, Shift selects from there to the clicked one.
  await (await item(p, 0, 'b.txt')).click({ modifiers: ['ControlOrMeta'] })
  expect(await selectedNames(p, 0)).toEqual(['a.txt', 'c.txt', 'd.txt'])
  await (await item(p, 0, 'c.txt')).click({ modifiers: ['Shift'] })
  expect(await selectedNames(p, 0)).toEqual(['b.txt', 'c.txt'])
  await (await item(p, 0, 'c.txt')).click()
  expect(await selectedNames(p, 0)).toEqual(['c.txt'])
})

test('a drag starts also without a usable picture', async () => {
  h = await launch(async (left) => {
    await write(path.join(left, 'a.txt'), 'a')
  })
  const file = path.join(h.left, 'a.txt')
  await recordSystemDrags(h)
  await h.page.evaluate(async (f) => {
    await window.opal.startDrag([f])
    await window.opal.startDrag([f], { dataUrl: 'data:image/png;base64,bm90IGEgcGljdHVyZQ==', scale: 1 })
  }, file)
  expect(await systemDrags(h)).toEqual([
    { files: [file], hasPicture: true },
    { files: [file], hasPicture: true }
  ])
})

test('files dropped in Opal are copied or moved as the keys say, on panes, folders, tabs, path bar and tree', async () => {
  h = await launch(async (left) => {
    for (const n of ['plain.txt', 'ctrl.txt', 'shift.txt', 'row.txt', 'crumb.txt', 'tab.txt', 'tree.txt', 'label.txt', 'a.txt', 'b.txt']) await write(path.join(left, n), n)
    await write(path.join(left, 'folder', 'deep', 'x.txt'), 'x')
  })
  const p = h.page
  const L = (...n: string[]): string => path.join(h!.left, ...n)
  const R = (...n: string[]): string => path.join(h!.right, ...n)
  const rightList = p.getByTestId('list-1')
  const empty = async () => ({ x: 200, y: (await rightList.boundingBox())!.height - 15 })
  const both = async (a: string, b: string) => [await exists(a), await exists(b)]

  // No key, same disk: moved. Ctrl: copied. Shift: moved.
  await dragFiles(h, await item(p, 0, 'plain.txt'), rightList, { position: await empty() })
  await expect.poll(() => both(L('plain.txt'), R('plain.txt'))).toEqual([false, true])
  await dragFiles(h, await item(p, 0, 'ctrl.txt'), rightList, { position: await empty(), keys: ['Control'] })
  await expect.poll(() => both(L('ctrl.txt'), R('ctrl.txt'))).toEqual([true, true])
  await dragFiles(h, await item(p, 0, 'shift.txt'), rightList, { position: await empty(), keys: ['Shift'] })
  await expect.poll(() => both(L('shift.txt'), R('shift.txt'))).toEqual([false, true])

  // Several items onto a folder row, with Shift.
  await (await item(p, 0, 'a.txt')).click()
  await (await item(p, 0, 'b.txt')).click({ modifiers: ['ControlOrMeta'] })
  await dragFiles(h, await item(p, 0, 'a.txt'), await item(p, 0, 'folder'), { keys: ['Shift'] })
  await expect.poll(() => both(L('folder', 'a.txt'), L('folder', 'b.txt'))).toEqual([true, true])
  await expect.poll(() => both(L('a.txt'), L('b.txt'))).toEqual([false, false])
  // The list is read again a moment after the disk changes (later on Windows): wait for it before comparing.
  await expect.poll(async () => (await names(p, 0)).filter((n) => n === 'a.txt' || n === 'b.txt')).toEqual([])

  // The folder row of the other pane's list does the same; dropping on the folder the files are in does nothing.
  const before = await names(p, 0)
  await dragFiles(h, await item(p, 0, 'row.txt'), p.getByTestId('list-0'), { position: { x: 200, y: (await p.getByTestId('list-0').boundingBox())!.height - 15 }, keys: ['Control'] })
  await expect.poll(() => names(p, 0)).toEqual(before)

  // A folder of the path bar.
  await (await item(p, 1, 'plain.txt')).click()
  const parentCrumb = p.getByTestId('breadcrumbs-1').getByTestId('crumb').filter({ hasText: path.basename(h.root) })
  await dragFiles(h, await item(p, 0, 'crumb.txt'), parentCrumb, { keys: ['Control'] })
  await expect.poll(() => exists(path.join(h!.root, 'crumb.txt'))).toBe(true)

  // A tab that is not shown.
  await p.getByTestId('pane-1').locator('.tab-new').click()
  await p.getByTestId('breadcrumbs-1').getByTestId('crumb').filter({ hasText: path.basename(h.root) }).click()
  await expect(p.getByTestId('pane-1').locator('.tab')).toHaveCount(2)
  await expect.poll(() => names(p, 1)).toContain('left')
  await dragFiles(h, await item(p, 0, 'tab.txt'), p.getByTestId('pane-1').locator('.tab').first(), { keys: ['Shift'] })
  await expect.poll(() => both(L('tab.txt'), R('tab.txt'))).toEqual([false, true])

  // A folder of the tree.
  await dragFiles(h, await item(p, 0, 'tree.txt'), p.locator(`[data-tree-path="${cssValue(h.root)}"]`), { keys: ['Control'] })
  await expect.poll(() => exists(path.join(h!.root, 'tree.txt'))).toBe(true)

  // A label of the sidebar: the file gets it and stays where it is.
  await dragFiles(h, await item(p, 0, 'label.txt'), p.locator('[data-testid="sb-label"][data-label]').first())
  await expect((await item(p, 0, 'label.txt')).getByTestId('label-dots')).toBeVisible()
})

test('files dragged in from another application land in the folder they are dropped on', async () => {
  h = await launch(async (left) => {
    await write(path.join(left, 'folder', 'x.txt'), 'x')
  })
  const p = h.page
  const outside = path.join(h.root, 'outside')
  await write(path.join(outside, 'mail attachment #2.pdf'), 'pdf')
  await write(path.join(outside, 'photos', 'one.jpg'), 'jpg')
  const files = [path.join(outside, 'mail attachment #2.pdf'), path.join(outside, 'photos')]

  await dropFiles(p, await item(p, 0, 'folder'), files, { keys: ['Control'] })
  await expect.poll(() => exists(path.join(h!.left, 'folder', 'photos', 'one.jpg'))).toBe(true)
  await expect.poll(() => exists(path.join(h!.left, 'folder', 'mail attachment #2.pdf'))).toBe(true)
  expect(await exists(files[0])).toBe(true)

  await dropFiles(p, p.getByTestId('list-1'), files, { keys: ['Shift'] })
  await expect.poll(() => names(p, 1)).toEqual(['photos', 'mail attachment #2.pdf'])
  expect(await exists(files[0])).toBe(false)
})

test('when a drag ends, the list is read again: the receiver may have moved the files away', async () => {
  h = await launch(async (left) => {
    await write(path.join(left, 'share', 'report.txt'), 'r')
  })
  const p = h.page
  // Like a network folder that reports no changes: the folders shown from here on are not watched.
  await h.app.evaluate(({ ipcMain }) => {
    ipcMain.removeAllListeners('watch:set')
  })
  await (await item(p, 0, 'share')).dblclick()
  await expect.poll(() => names(p, 0)).toEqual(['report.txt'])
  await h.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.startDrag = (item) => {
      process.getBuiltinModule('node:fs').renameSync(item.file, item.file + '.sent')
    }
  })
  const box = (await (await item(p, 0, 'report.txt')).boundingBox())!
  await p.mouse.move(box.x + 60, box.y + box.height / 2)
  await p.mouse.down()
  await p.mouse.move(box.x + 74, box.y + box.height / 2 + 3, { steps: 5 })
  await expect.poll(() => names(p, 0)).toEqual(['report.txt.sent'])
  await p.mouse.up()
})

test('with single-click open, dragging a file does not open it, and the next click works', async () => {
  h = await launch(async (left) => {
    await fsp.writeFile(path.join(left, '..', 'userdata', 'opal-settings.json'), JSON.stringify({ prefs: { singleClickOpen: true, setupDone: true } }))
    await write(path.join(left, 'folder', 'x.txt'), 'x')
  })
  const p = h.page
  const crumbs = p.getByTestId('breadcrumbs-0').getByTestId('crumb')
  // pickUp releases the button over the folder itself.
  await pickUp(h, await item(p, 0, 'folder'))
  await expect(crumbs.last()).toHaveText('left')
  await (await item(p, 0, 'folder')).click()
  await expect(crumbs.last()).toHaveText('folder')
})
