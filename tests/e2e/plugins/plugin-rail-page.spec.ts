/**
 * Invariant: a `left-navigation` plugin panel is a page of its own on the app rail. The rail opens it and leaves it
 * like Orca's own pages, Settings' discard check guards every way in, its content goes the moment the plugin is
 * switched off, and a restart brings the page back only when the approved plugin list still offers it.
 */
import { execFile } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  expect,
  type ElectronApplication,
  type Locator,
  type Page
} from '@stablyai/playwright-test'
import { test } from '../desktop/electron-fixtures/orca-app'
import { createRestartSession } from '../desktop/electron-fixtures/orca-restart'

const PLUGIN_ROOT = path.join(process.cwd(), 'examples', 'plugins', 'left-navigation')
// The example names its own publisher, so its key does not depend on the folder it loads from.
const PLUGIN_KEY = 'your-github-user.left-navigation'
const TAB_KEY = `plugin:${PLUGIN_KEY}/reviews`
// The rail names a plugin page with its plugin, like a right-sidebar tab.
const ENTRY_NAME = 'Left Navigation Example: MRs'
const UNAVAILABLE = 'This plugin panel is no longer available.'

// A right-sidebar panel from another plugin, written per test.
const SIDEBAR_PLUGIN_KEY = 'local.sidebar-notes'

function writeSidebarPlugin(root: string): string {
  const pluginRoot = path.join(root, 'sidebar-notes')
  mkdirSync(pluginRoot, { recursive: true })
  writeFileSync(
    path.join(pluginRoot, 'orca-plugin.json'),
    JSON.stringify({
      manifestVersion: 2,
      execution: 'sandboxed-ui',
      id: 'sidebar-notes',
      name: 'Sidebar Notes',
      version: '1.0.0',
      engines: { orca: '>=1.4.246' },
      pluginApi: 1,
      contributes: { panels: [{ id: 'notes', title: 'Sidebar Notes', entry: 'panel.html' }] }
    })
  )
  writeFileSync(path.join(pluginRoot, 'panel.html'), '<!doctype html><p>notes drawn</p>')
  return pluginRoot
}

/** Turns the rail and the plugin system on, loads the example (and `more`) as dev plugins and approves them. */
async function enableRailAndExamplePlugin(page: Page, more: string[] = []): Promise<void> {
  await page.evaluate(
    async (devPluginPaths) => {
      const settings = await window.api.settings.set({
        pluginSystemEnabled: true,
        experimentalAppRail: true,
        // The rail's own Plugins page, off for new profiles.
        showPluginsButton: true,
        devPluginPaths
      })
      window.__store?.setState({ settings })
      for (const plugin of await window.api.plugins.refresh()) {
        if (plugin.isDev && plugin.status === 'pending' && plugin.consentFingerprint) {
          await window.api.plugins.consent({
            pluginKey: plugin.pluginKey,
            reviewedFingerprint: plugin.consentFingerprint,
            decision: 'approve'
          })
        }
      }
      await window.api.plugins.refresh()
    },
    [PLUGIN_ROOT, ...more]
  )
}

async function setPluginSystemEnabled(page: Page, enabled: boolean): Promise<void> {
  await page.evaluate(async (pluginSystemEnabled) => {
    const settings = await window.api.settings.set({ pluginSystemEnabled })
    window.__store?.setState({ settings })
  }, enabled)
}

/** An `orca plugin` command, as a person runs it from a terminal, against this test's own profile. */
async function orcaPlugin(
  app: ElectronApplication,
  args: string[]
): Promise<{ ok: boolean; code?: string; message?: string }> {
  const { userData, home } = await app.evaluate(({ app: electronApp }) => ({
    userData: electronApp.getPath('userData'),
    home: electronApp.getPath('home')
  }))
  const out = await new Promise<string>((resolve) => {
    execFile(
      process.execPath,
      [path.join(process.cwd(), 'out', 'cli', 'index.js'), 'plugin', ...args, '--json'],
      {
        env: { PATH: process.env.PATH ?? '', HOME: home, ORCA_USER_DATA_PATH: userData },
        encoding: 'utf8',
        timeout: 60_000
      },
      // A refusal exits nonzero with its JSON answer on stdout.
      (_error, stdout) => resolve(stdout)
    )
  })
  const answer: { ok: boolean; error?: { code?: string; message?: string } } = JSON.parse(out)
  return { ok: answer.ok, code: answer.error?.code, message: answer.error?.message }
}

const orcaPluginOpen = (app: ElectronApplication): Promise<{ ok: boolean }> =>
  orcaPlugin(app, ['open', PLUGIN_KEY])

const rail = (page: Page): Locator => page.getByRole('navigation', { name: 'App navigation' })
const railEntry = (page: Page): Locator =>
  rail(page).getByRole('button', { name: ENTRY_NAME, exact: true })
const workspaces = (page: Page): Locator =>
  rail(page).getByRole('button', { name: 'Workspaces', exact: true })
/** The page's plugin content: an isolated guest inside the surface `orca plugin shot` captures. */
const pageGuest = (page: Page): Locator =>
  page.locator(`[data-plugin-panel-surface="${TAB_KEY}"] webview`)
const discardDialog = (page: Page): Locator =>
  page
    .locator('[role="dialog"], [role="alertdialog"]')
    .filter({ hasText: 'Discard unsaved AI settings?' })

/** Presses the example's button inside its guest and returns the status line it then shows. */
async function pressInGuest(guest: Locator): Promise<string> {
  let status = ''
  await expect
    .poll(
      async () => {
        status = await guest
          .evaluate((webview: Electron.WebviewTag) =>
            webview.executeJavaScript(
              `(() => { const button = document.querySelector('button'); if (!button) return ''; button.click(); return document.querySelector('[role="status"]')?.textContent ?? '' })()`
            )
          )
          .catch(() => '')
        return status
      },
      { timeout: 20_000 }
    )
    .toMatch(/^Interaction received: \d+$/)
  return status
}

/** Opens Settings on the Chat pane and types into a field that keeps an unsaved draft. */
async function openSettingsWithUnsavedDraft(page: Page): Promise<Locator> {
  await page.evaluate(() => {
    const state = window.__store!.getState()
    state.openSettingsTarget({ pane: 'chat', repoId: null })
    state.openSettingsPage()
  })
  const draft = page.locator('textarea[id$="-command-template"]')
  await expect(draft).toBeAttached({ timeout: 15_000 })
  // The chat naming command sits in a collapsed section; open it with the section's own button.
  await draft.evaluate((field) =>
    field
      .closest('[data-state="closed"]')
      ?.parentElement?.querySelector<HTMLElement>('button[aria-expanded="false"]')
      ?.click()
  )
  await expect(draft).toBeVisible()
  await draft.fill('unsaved {basePrompt}')
  return draft
}

test('a left-navigation panel opens from the app rail, behind the Settings check, and goes when switched off', async ({
  orcaPage,
  electronApp
}) => {
  await orcaPage.setViewportSize({ width: 1280, height: 800 })
  await enableRailAndExamplePlugin(orcaPage)
  const entry = railEntry(orcaPage)
  const guest = pageGuest(orcaPage)

  await test.step('the rail entry opens the page, and Workspaces leaves it', async () => {
    await expect(entry).toHaveCount(1, { timeout: 20_000 })
    await entry.click()
    await expect(entry).toHaveAttribute('aria-current', 'page')
    await expect(guest).toBeVisible({ timeout: 20_000 })
    expect(await pressInGuest(guest)).toMatch(/^Interaction received: \d+$/)
    // A page, not a sidebar strip: it has the width the workspace list gave up.
    expect((await guest.boundingBox())?.width).toBeGreaterThan(900)

    await workspaces(orcaPage).click()
    await expect(entry).not.toHaveAttribute('aria-current', 'page')
    await expect(guest).toHaveCount(0)

    // Back and Forward step through the page like Orca's own pages.
    await entry.click()
    await expect(guest).toBeVisible()
    await rail(orcaPage).getByRole('button', { name: 'Tasks', exact: true }).click()
    await expect(guest).toHaveCount(0)
    await orcaPage.getByRole('button', { name: 'Go back', exact: true }).click()
    await expect(entry).toHaveAttribute('aria-current', 'page')
    await expect(guest).toBeVisible()
    await workspaces(orcaPage).click()
  })

  await test.step('orca plugin open shows the page with no workspace needed', async () => {
    expect((await orcaPluginOpen(electronApp)).ok).toBe(true)
    await expect(entry).toHaveAttribute('aria-current', 'page')
    await workspaces(orcaPage).click()
  })

  await test.step('unsaved Settings stay until the person discards them', async () => {
    const draft = await openSettingsWithUnsavedDraft(orcaPage)

    await entry.click()
    await expect(discardDialog(orcaPage)).toBeVisible()
    await discardDialog(orcaPage).getByRole('button', { name: 'Cancel' }).click()
    await expect(discardDialog(orcaPage)).toHaveCount(0)
    await expect(draft).toHaveValue('unsaved {basePrompt}')
    await expect(entry).not.toHaveAttribute('aria-current', 'page')

    // The CLI waits on the same question; keeping Settings refuses the open.
    const refused = orcaPluginOpen(electronApp)
    await expect(discardDialog(orcaPage)).toBeVisible({ timeout: 20_000 })
    await discardDialog(orcaPage).getByRole('button', { name: 'Cancel' }).click()
    await expect(discardDialog(orcaPage)).toHaveCount(0)
    expect((await refused).ok).toBe(false)
    await expect(draft).toHaveValue('unsaved {basePrompt}')

    const opened = orcaPluginOpen(electronApp)
    await expect(discardDialog(orcaPage)).toBeVisible({ timeout: 20_000 })
    await discardDialog(orcaPage).getByRole('button', { name: 'Discard' }).click()
    expect((await opened).ok).toBe(true)
    await expect(entry).toHaveAttribute('aria-current', 'page')
    await expect(guest).toBeVisible()
  })

  await test.step('switching plugins off removes the open page content at once', async () => {
    await setPluginSystemEnabled(orcaPage, false)
    await expect(guest).toHaveCount(0)
    await expect(entry).toHaveCount(0)
    await expect(orcaPage.getByText(UNAVAILABLE)).toBeVisible()

    await setPluginSystemEnabled(orcaPage, true)
    await expect(guest).toBeVisible({ timeout: 20_000 })
    await expect(entry).toHaveAttribute('aria-current', 'page')

    // Disabling only this plugin does the same once the list says so.
    await orcaPage.evaluate(
      (pluginKey) => window.api.plugins.setEnabled({ pluginKey, enabled: false }),
      PLUGIN_KEY
    )
    await expect(guest).toHaveCount(0, { timeout: 20_000 })
    await expect(entry).toHaveCount(0)
    await expect(orcaPage.getByText(UNAVAILABLE)).toBeVisible()
  })
})

test('Close returns to the Plugins page that opened the panel', async ({ orcaPage }) => {
  await orcaPage.setViewportSize({ width: 1280, height: 800 })
  await enableRailAndExamplePlugin(orcaPage)
  const entry = railEntry(orcaPage)
  const guest = pageGuest(orcaPage)
  await expect(entry).toHaveCount(1, { timeout: 20_000 })

  // Plugins is not a step in Back/Forward history; Tasks, opened before it, is.
  const plugins = rail(orcaPage).getByRole('button', { name: 'Plugins', exact: true })
  await rail(orcaPage).getByRole('button', { name: 'Tasks', exact: true }).click()
  await plugins.click()
  await expect(plugins).toHaveAttribute('aria-current', 'page')
  // The Installed filter keeps the online catalog (which may or may not load) out of the list.
  await orcaPage
    .locator('button, [role="tab"], [role="radio"]')
    .filter({ hasText: /^Installed/ })
    .first()
    .click()
  await orcaPage.getByText('Left Navigation Example', { exact: true }).first().click()
  await orcaPage.getByRole('button', { name: 'Open panel: MRs', exact: true }).click()
  await expect(entry).toHaveAttribute('aria-current', 'page')
  await expect(guest).toBeVisible({ timeout: 20_000 })

  await orcaPage.getByRole('button', { name: 'Close plugin page' }).click()
  await expect(plugins).toHaveAttribute('aria-current', 'page')
  await expect(guest).toHaveCount(0)
})

test('from a plugin page, orca plugin open of a sidebar panel returns to Workspaces, and a capture stays put', async ({
  orcaPage,
  electronApp
}) => {
  await orcaPage.setViewportSize({ width: 1280, height: 800 })
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'orca-rail-page-'))
  try {
    await enableRailAndExamplePlugin(orcaPage, [writeSidebarPlugin(scratch)])
    const entry = railEntry(orcaPage)
    await expect(entry).toHaveCount(1, { timeout: 20_000 })
    await entry.click()
    await expect(pageGuest(orcaPage)).toBeVisible({ timeout: 20_000 })

    // A capture never changes the view: it refuses, and the page stays.
    const shot = await orcaPlugin(electronApp, [
      'shot',
      SIDEBAR_PLUGIN_KEY,
      '--out',
      path.join(scratch, 'sidebar.png')
    ])
    expect(shot.ok).toBe(false)
    expect(shot.message).toContain('beside an open workspace')
    await expect(entry).toHaveAttribute('aria-current', 'page')

    // An explicit open leaves the page for the workspace behind it.
    expect((await orcaPlugin(electronApp, ['open', SIDEBAR_PLUGIN_KEY])).ok).toBe(true)
    await expect(workspaces(orcaPage)).toHaveAttribute('aria-current', 'page')
    await expect(entry).not.toHaveAttribute('aria-current', 'page')
    await expect(orcaPage.locator('webview[title="Sidebar Notes"]')).toBeVisible({
      timeout: 20_000
    })
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
})

test('a Settings question nobody answers expires with orca plugin open', async ({
  orcaPage,
  electronApp
}) => {
  await orcaPage.setViewportSize({ width: 1280, height: 800 })
  await enableRailAndExamplePlugin(orcaPage)
  const entry = railEntry(orcaPage)
  await expect(entry).toHaveCount(1, { timeout: 20_000 })

  const draft = await openSettingsWithUnsavedDraft(orcaPage)
  const unanswered = orcaPluginOpen(electronApp)
  await expect(discardDialog(orcaPage)).toBeVisible({ timeout: 20_000 })

  // No answer: the command gives up and takes its question with it, so a late Discard has nothing to act on.
  expect((await unanswered).ok).toBe(false)
  await expect(discardDialog(orcaPage)).toHaveCount(0)
  await expect(draft).toHaveValue('unsaved {basePrompt}')
  await expect(entry).not.toHaveAttribute('aria-current', 'page')
  expect(await orcaPage.evaluate(() => window.__store!.getState().activeView)).toBe('settings')
})

test('a slow plugin list does not give the Settings question more time than the command', async ({
  orcaPage,
  electronApp
}) => {
  await orcaPage.setViewportSize({ width: 1280, height: 800 })
  await enableRailAndExamplePlugin(orcaPage)
  const entry = railEntry(orcaPage)
  await expect(entry).toHaveCount(1, { timeout: 20_000 })
  const draft = await openSettingsWithUnsavedDraft(orcaPage)

  // The window reads the plugin list before it asks. Hold that read for half of the command's 10 s wait.
  await electronApp.evaluate(({ ipcMain }, delayMs) => {
    // Electron keeps its invoke handlers in this map; there is no public way to wrap one.
    const handlers = '_invokeHandlers' in ipcMain ? ipcMain._invokeHandlers : undefined
    const list: unknown = handlers instanceof Map ? handlers.get('plugins:list') : undefined
    if (typeof list !== 'function') {
      throw new Error('plugins:list has no handler to slow down')
    }
    ipcMain.removeHandler('plugins:list')
    ipcMain.handle('plugins:list', async (...args) => {
      // ast-grep-ignore: test-no-real-time-wait -- the delay is the condition under test: a slow plugin list in the app
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs))
      return list(...args)
    })
  }, 5_000)

  const unanswered = orcaPlugin(electronApp, ['open', PLUGIN_KEY])
  // The question comes late, and it still ends with the command: nothing is left to answer afterwards.
  await expect(discardDialog(orcaPage)).toBeVisible({ timeout: 20_000 })
  const answer = await unanswered
  expect(answer.ok).toBe(false)
  expect(answer.message).toContain('was not answered in time')
  await expect(discardDialog(orcaPage)).toHaveCount(0)
  await expect(draft).toHaveValue('unsaved {basePrompt}')
  await expect(entry).not.toHaveAttribute('aria-current', 'page')
})

test('a restart restores the plugin page only while the plugin is still approved and enabled', async () => {
  // Three cold launches of one profile; the default budget covers about two.
  test.setTimeout(240_000)
  const session = createRestartSession(test.info())
  let app: ElectronApplication | undefined
  try {
    let launched = await session.launch()
    app = launched.app
    await enableRailAndExamplePlugin(launched.page)
    await railEntry(launched.page).click()
    await expect(pageGuest(launched.page)).toBeVisible({ timeout: 20_000 })
    await session.close(app)

    // The page comes back: its route names the panel, and the approved list still offers it.
    launched = await session.launch()
    app = launched.app
    await expect(railEntry(launched.page)).toHaveAttribute('aria-current', 'page', {
      timeout: 30_000
    })
    await expect(pageGuest(launched.page)).toBeVisible({ timeout: 20_000 })
    expect(await pressInGuest(pageGuest(launched.page))).toBe('Interaction received: 1')

    await launched.page.evaluate(
      (pluginKey) => window.api.plugins.setEnabled({ pluginKey, enabled: false }),
      PLUGIN_KEY
    )
    await expect(pageGuest(launched.page)).toHaveCount(0, { timeout: 20_000 })
    await session.close(app)

    // Disabled since: the restored route never mounts the plugin's content.
    launched = await session.launch()
    app = launched.app
    await expect(launched.page.getByText(UNAVAILABLE)).toBeVisible({ timeout: 30_000 })
    await expect(pageGuest(launched.page)).toHaveCount(0)
    await expect(railEntry(launched.page)).toHaveCount(0)
    await launched.page.getByRole('button', { name: 'Close plugin page' }).click()
    await expect(launched.page.getByText(UNAVAILABLE)).toHaveCount(0)
  } finally {
    await session.dispose(app)
  }
})
