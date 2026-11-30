import { test, expect } from '@playwright/test'
import * as path from 'node:path'
import { launch, names, write, type Harness } from './helpers'

let h: Harness

test.beforeAll(async () => {
  h = await launch(async (left) => {
    await write(path.join(left, 'a.txt'))
    await write(path.join(left, 'b.log'))
  })
})
test.afterAll(async () => {
  await h.close()
})

test('toolbar buttons show their names by default', async () => {
  await expect(h.page.getByTestId('tb-refresh')).toContainText('Refresh')
  await expect(h.page.getByTestId('tb-delete')).toContainText('Delete')
})

test('the filter is a small icon next to the path until it is used', async () => {
  const { page } = h
  await expect(page.getByTestId('filter-0')).toHaveCount(0)
  const folded = (await page.getByTestId('breadcrumbs-0').boundingBox())!.width

  await page.getByTestId('filter-toggle-0').click()
  await expect(page.getByTestId('filter-0')).toBeFocused()
  const open = (await page.getByTestId('breadcrumbs-0').boundingBox())!.width
  expect(open).toBeLessThan(folded)

  await page.getByTestId('filter-0').fill('*.txt')
  await expect.poll(() => names(page, 0)).toEqual(['a.txt'])
  await page.getByTestId('filter-0').press('Escape')
  await expect(page.getByTestId('filter-0')).toHaveCount(0)
  await expect.poll(() => names(page, 0)).toEqual(['a.txt', 'b.log'])
  expect((await page.getByTestId('breadcrumbs-0').boundingBox())!.width).toBeGreaterThanOrEqual(folded - 1)

  // The Filter command (F3) opens it with the cursor inside.
  await page.locator('[data-testid="list-0"]').click({ position: { x: 300, y: 300 } })
  await page.keyboard.press('F3')
  await expect(page.getByTestId('filter-0')).toBeFocused()
  await page.getByTestId('filter-0').press('Escape')
})

test('F5 reloads the folder, also with the cursor in the filter box or the path box', async () => {
  const { app, page } = h
  await app.evaluate(({ ipcMain }) => {
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...a: unknown[]) => unknown> })._invokeHandlers
    const orig = handlers.get('fs:list')!
    const g = globalThis as unknown as { __lists: number }
    g.__lists = 0
    handlers.set('fs:list', (...a: unknown[]) => {
      g.__lists++
      return orig(...a)
    })
  })
  const calls = (): Promise<number> => app.evaluate(() => (globalThis as unknown as { __lists: number }).__lists)

  await page.locator('[data-testid="list-0"]').click({ position: { x: 300, y: 300 } })
  let before = await calls()
  await page.keyboard.press('F5')
  await expect.poll(calls).toBeGreaterThan(before)

  await page.getByTestId('filter-toggle-0').click()
  await expect(page.getByTestId('filter-0')).toBeFocused()
  before = await calls()
  await page.keyboard.press('F5')
  await expect.poll(calls).toBeGreaterThan(before)
  await page.getByTestId('filter-0').press('Escape')

  await page.keyboard.press('Control+L')
  await expect(page.getByTestId('path-input-0')).toBeFocused()
  before = await calls()
  await page.keyboard.press('F5')
  await expect.poll(calls).toBeGreaterThan(before)
})
