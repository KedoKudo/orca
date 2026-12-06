// @vitest-environment happy-dom

import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useAppStore } from '@/store'
import { usePluginPanelsStore } from '@/store/plugins/catalog/plugin-contribution-catalog'
import { getDefaultSettings } from '../../../../shared/orca-profiles/constants'
import type { PluginHostListEntry } from '../../../../shared/plugins/plugin-list-entry'
import type * as AppRailMoreMenu from './AppRailMoreMenu'

const rail = vi.hoisted(() => ({ capacity: Number.POSITIVE_INFINITY }))

// happy-dom lays nothing out, so the measured slot count is driven directly.
vi.mock('./AppRailMoreMenu', async (importActual) => ({
  ...(await importActual<typeof AppRailMoreMenu>()),
  useAppRailSlotCapacity: () => rail.capacity
}))

import { AppRail } from './AppRail'

const PAGE = 'plugin:samples.board/main'

function pagePlugin(name: string): PluginHostListEntry {
  const pluginKey = `samples.${name}`
  return {
    pluginKey,
    consentFingerprint: 'test',
    name,
    version: '1.0.0',
    publisher: 'samples',
    status: 'idle',
    needsReconsent: false,
    isDev: false,
    official: false,
    bundled: false,
    capabilities: [],
    panels: [
      { id: 'main', title: name, tabKey: `plugin:${pluginKey}/main`, placement: 'left-navigation' }
    ],
    commands: [],
    hasWorker: false,
    restarts: 0
  }
}

beforeEach(() => {
  // Focus recovery runs in a requestAnimationFrame; fake timers drive it without waiting on the clock.
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame']
  })
  rail.capacity = Number.POSITIVE_INFINITY
  useAppStore.setState({
    settings: {
      ...getDefaultSettings('/home/test'),
      experimentalAppRail: true,
      pluginSystemEnabled: true
    },
    activeView: 'terminal',
    sidebarBody: 'workspaces',
    sidebarOpen: true
  })
  usePluginPanelsStore.getState().setPlugins([pagePlugin('board')])
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  usePluginPanelsStore.getState().setPlugins([])
  useAppStore.setState(useAppStore.getInitialState(), true)
})

function renderRail(): void {
  render(
    <TooltipProvider>
      <AppRail listVisible />
    </TooltipProvider>
  )
}

const item = (id: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-app-rail-item="${id}"]`)

async function settle(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(50)
  })
}

it('hands focus to the "…" button when a plugin list refresh removes the focused plugin page', async () => {
  renderRail()
  act(() => item(PAGE)?.focus())
  expect(document.activeElement).toBe(item(PAGE))

  // Only the plugin list changes: no setting, no resize.
  act(() => usePluginPanelsStore.getState().setPlugins([]))
  await settle()
  expect(item(PAGE)).toBeNull()
  expect(document.activeElement).toBe(item('customize'))
})

it('hands focus to the "…" button when turning plugins off removes the focused plugin page', async () => {
  renderRail()
  act(() => item(PAGE)?.focus())

  act(() => {
    const settings = useAppStore.getState().settings
    useAppStore.setState({ settings: settings && { ...settings, pluginSystemEnabled: false } })
  })
  await settle()
  expect(item(PAGE)).toBeNull()
  expect(document.activeElement).toBe(item('customize'))
})

it('does not keep a focus sample from a plugin list refresh that moved nothing on the rail', async () => {
  renderRail()
  act(() => item('tasks')?.focus())
  // A second plugin page arrives; the focused Tasks button stays where it is.
  act(() => usePluginPanelsStore.getState().setPlugins([pagePlugin('board'), pagePlugin('queue')]))
  await settle()
  expect(document.activeElement).toBe(item('tasks'))

  // Focus leaves the rail, and a later, unrelated fold must not pull it back with that old sample.
  act(() => {
    const active = document.activeElement
    if (active instanceof HTMLElement) {
      active.blur()
    }
  })
  rail.capacity = 3
  // The same pages in a new list: the rail draws again and folds, but nothing was offered or dropped.
  act(() => usePluginPanelsStore.getState().setPlugins([pagePlugin('board'), pagePlugin('queue')]))
  await settle()
  expect(item('more')).not.toBeNull()
  expect(document.activeElement).toBe(document.body)
})
