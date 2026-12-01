import { _electron as electron, expect, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { promises as fsp, realpathSync } from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'

export interface Harness {
  app: ElectronApplication
  page: Page
  root: string
  left: string
  right: string
  userData: string
  close: () => Promise<void>
}

export async function write(file: string, content = 'x'): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.writeFile(file, content)
}

export async function launch(setup?: (left: string, right: string) => Promise<void>, extraEnv: Record<string, string> = {}): Promise<Harness> {
  const root = realpathSync.native(await fsp.mkdtemp(path.join(os.tmpdir(), 'opal-e2e-')))
  const left = path.join(root, 'left')
  const right = path.join(root, 'right')
  const userData = path.join(root, 'userdata')
  await fsp.mkdir(left, { recursive: true })
  await fsp.mkdir(right, { recursive: true })
  await fsp.mkdir(userData, { recursive: true })
  if (setup) await setup(left, right)
  const app = await electron.launch({
    args: [path.join(__dirname, '../../out/main/index.js'), ...(process.platform === 'linux' && process.env.CI ? ['--no-sandbox'] : [])],
    env: { ...process.env, OPAL_USER_DATA: userData, OPAL_START_PATHS: `${left}|${right}`, OPAL_EMBEDDER: 'hash', OPAL_NO_SETUP: '1', ...extraEnv } as Record<string, string>
  })
  // On CI, show what Electron prints on stderr (crashes, failed native calls) next to the failing test.
  if (process.env.CI) app.process().stderr?.on('data', (d: Buffer) => process.stderr.write(`[electron] ${d}`))
  const page = await app.firstWindow()
  await page.waitForSelector('[data-testid="list-0"]')
  await page.waitForFunction(() => document.querySelectorAll('[data-testid="list-0"] .item').length > 0 || document.querySelector('[data-testid="list-0"] .list-message'))
  return {
    app,
    page,
    root,
    left,
    right,
    userData,
    close: async () => {
      await app.close().catch(() => undefined)
      await fsp.rm(root, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

export function names(page: Page, pane: 0 | 1): Promise<string[]> {
  return page.$$eval(`[data-testid="list-${pane}"] .item`, (els) =>
    els
      .map((e) => ({ top: (e as HTMLElement).offsetTop, left: (e as HTMLElement).offsetLeft, name: (e.querySelector('.name-text, .label') as HTMLElement | null)?.textContent ?? '' }))
      .sort((a, b) => a.top - b.top || a.left - b.left)
      .map((x) => x.name)
  )
}

export function selectedNames(page: Page, pane: 0 | 1): Promise<string[]> {
  return page.$$eval(`[data-testid="list-${pane}"] .item.selected`, (els) =>
    els
      .map((e) => ({ top: (e as HTMLElement).offsetTop, name: (e.querySelector('.name-text, .label') as HTMLElement | null)?.textContent ?? '' }))
      .sort((a, b) => a.top - b.top)
      .map((x) => x.name)
  )
}

export function focusedName(page: Page, pane: 0 | 1): Promise<string | null> {
  return page.$eval(`[data-testid="list-${pane}"]`, (el) => (el.querySelector('.item.focused .name-text, .item.focused .label') as HTMLElement | null)?.textContent ?? null)
}

export async function item(page: Page, pane: 0 | 1, name: string) {
  return page.locator(`[data-testid="list-${pane}"] .item`, { has: page.locator(`.name-text:text-is("${name}"), .label:text-is("${name}")`) })
}

export async function exists(p: string): Promise<boolean> {
  try {
    await fsp.lstat(p)
    return true
  } catch {
    return false
  }
}

/** A path as the value of a CSS attribute selector (`[data-path="…"]`): backslashes and quotes are escaped. */
export function cssValue(p: string): string {
  return p.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/**
 * Clicks the empty bottom of a file list, to give it the keyboard focus without selecting anything. A fixed y can fall
 * under the status bar in a small window (the toolbar wraps onto more rows when it shows the button names).
 */
export async function focusListEmptyArea(page: Page, pane: 0 | 1 = 0): Promise<void> {
  const list = page.locator(`[data-testid="list-${pane}"]`)
  const box = await list.boundingBox()
  await list.click({ position: { x: 300, y: Math.max(8, (box?.height ?? 400) - 12) } })
}

export interface SystemDrag {
  files: string[]
  hasPicture: boolean
}

/**
 * Opal hands a drag from a file list to the system (webContents.startDrag), which a test cannot drive. From this call
 * on the main process only records it; read the records with systemDrags.
 */
export async function recordSystemDrags(h: Harness): Promise<void> {
  await h.app.evaluate(({ BrowserWindow }) => {
    const g = globalThis as unknown as { opalDrags?: SystemDrag[] }
    if (g.opalDrags) return
    const drags: SystemDrag[] = (g.opalDrags = [])
    BrowserWindow.getAllWindows()[0].webContents.startDrag = (item) => {
      drags.push({ files: item.files ?? [item.file], hasPicture: typeof item.icon !== 'string' && !item.icon.isEmpty() })
    }
  })
}

export function systemDrags(h: Harness): Promise<SystemDrag[]> {
  return h.app.evaluate(() => (globalThis as unknown as { opalDrags: SystemDrag[] }).opalDrags)
}

/** Presses on an element and moves, as at the start of a drag, and returns what was handed to the system. */
export async function pickUp(h: Harness, source: Locator): Promise<SystemDrag> {
  await recordSystemDrags(h)
  const before = (await systemDrags(h)).length
  await source.scrollIntoViewIfNeeded()
  const box = (await source.boundingBox())!
  const x = box.x + Math.min(60, box.width / 2)
  const y = box.y + box.height / 2
  await h.page.mouse.move(x, y)
  await h.page.mouse.down()
  await h.page.mouse.move(x + 14, y + 3, { steps: 5 })
  await expect.poll(async () => (await systemDrags(h)).length).toBe(before + 1)
  await h.page.mouse.up()
  return (await systemDrags(h)).at(-1)!
}

export interface DropOptions {
  /** Keys held while dropping. */
  keys?: ('Control' | 'Shift')[]
  position?: { x: number; y: number }
}

/**
 * Drops files on an element the way the system delivers a drag of real files, from Opal or any other application. Like
 * Opal's own drag on Windows and Linux, it allows copying and linking but not moving: a target that asks for "move"
 * gets no drop.
 */
export async function dropFiles(page: Page, target: Locator, files: string[], opts: DropOptions = {}): Promise<void> {
  await target.scrollIntoViewIfNeeded()
  const box = (await target.boundingBox())!
  const x = box.x + (opts.position?.x ?? box.width / 2)
  const y = box.y + (opts.position?.y ?? box.height / 2)
  const modifiers = (opts.keys?.includes('Control') ? 2 : 0) | (opts.keys?.includes('Shift') ? 8 : 0)
  const data = { items: [], files, dragOperationsMask: 1 | 2 }
  const cdp = await page.context().newCDPSession(page)
  for (const type of ['dragEnter', 'dragOver', 'dragOver', 'drop'] as const) {
    await cdp.send('Input.dispatchDragEvent', { type, x, y, data, modifiers })
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null))))
  }
  await cdp.detach()
}

/** Drags from a file list and drops on an element of the same window. */
export async function dragFiles(h: Harness, source: Locator, target: Locator, opts: DropOptions = {}): Promise<void> {
  const { files } = await pickUp(h, source)
  await dropFiles(h.page, target, files, opts)
}
