import type { Args, ToolDescribeResult } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { canDeferBrowserTools, createDesktopBrowserDeferral, isFreshDesktopStartup } from '../hooks/lib/desktop-browser.ts'

type Start = Args<'classic.SessionStart'>
type Describe = Args<'tool.describe'>

const COMPUTER = 'mcp__Claude_Browser__computer'
const NATIVE = { description: 'Original tool description' }

const start = (source: Start['source'], agentType?: string): Start => ({
  hook_event_name: 'SessionStart', source, cwd: '/work', session_id: 'session', transcript_path: '',
  ...(agentType === undefined ? {} : { agent_type: agentType }),
})

const step = (index: number, agentId?: string): Args<'turn.step'> => ({
  turnId: 'turn', index, model: 'claude-sonnet', messageCount: index + 1,
  ...(agentId === undefined ? {} : { agentId }),
})

const setup = (
  env: Readonly<Record<string, string>> = { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' },
  search: 'available' | 'missing' | 'error' = 'available',
) => {
  let inventories = 0
  const verifyReady = async (): Promise<boolean> => {
    if (!canDeferBrowserTools(env.CTX_MOD_DESKTOP_BROWSER_DEFER, env.ENABLE_TOOL_SEARCH)) return false
    inventories++
    if (search === 'error') throw Error('registry unavailable')
    return search === 'available'
  }
  const browser = createDesktopBrowserDeferral()

  const launch = (source: Start['source'] = 'startup', agentType?: string): void => {
    browser.sessionStart(isFreshDesktopStartup(env.CLAUDE_CODE_ENTRYPOINT, start(source, agentType)))
  }
  const describe = async (name = COMPUTER, entry?: true, placement?: boolean): Promise<ToolDescribeResult> => {
    const event: Describe = {
      tool: name, description: NATIVE.description, provider: { plugin: 'mcp:Claude Browser', tier: 'user' },
      ...(entry === undefined ? {} : { isDeferred: entry }),
    }
    const result = placement === undefined ? NATIVE : { ...NATIVE, isDeferred: placement }
    return browser.describe(event, result)
  }

  return { launch, describe, begin: (index: number, agentId?: string) => browser.beforeStep(step(index, agentId), verifyReady),
    inventories: () => inventories }
}

test('the first Desktop main request defers pane action schemas and retains that placement on later requests', async () => {
  const session = setup()
  session.launch()
  expect(await session.describe()).toEqual(NATIVE)
  for (const index of [0, 1, 2]) {
    const finish = await session.begin(index)
    expect(await session.describe()).toEqual({ ...NATIVE, isDeferred: true })
    expect(await session.describe('mcp__Claude_Browser__read_page')).toEqual({ ...NATIVE, isDeferred: true })
    finish!()
    expect(await session.describe()).toEqual(NATIVE)
  }
  expect(session.inventories()).toBe(1)
})

test('pane navigation, preview lifecycle, other servers and explicitly chosen native placement pass through', async () => {
  const session = setup()
  session.launch()
  const finish = await session.begin(0)
  for (const name of [
    'mcp__Claude_Browser__navigate', 'mcp__Claude_Browser__preview_start', 'mcp__Claude_Browser__tabs_context',
    'mcp__Claude_Preview__computer', 'mcp__Claude_in_Chrome__computer', 'mcp__computer-use__screenshot',
    'mcp__ptc-run__run_code', 'mcp__visualize__show_widget', 'Skill', 'ToolSearch',
  ]) expect(await session.describe(name)).toEqual(NATIVE)
  expect(await session.describe(COMPUTER, true, true)).toEqual({ ...NATIVE, isDeferred: true })
  expect(await session.describe(COMPUTER, undefined, false)).toEqual({ ...NATIVE, isDeferred: false })
  finish!()
})

test('unknown entrypoints, hot loads, restores and subagent steps leave the native placement alone', async () => {
  const desktop = setup()
  expect(await desktop.begin(0)).toBeUndefined()
  for (const source of ['resume', 'clear', 'compact', 'fork'] as const) {
    desktop.launch(source)
    expect(await desktop.begin(0)).toBeUndefined()
  }
  desktop.launch('startup', 'worker')
  expect(await desktop.begin(0)).toBeUndefined()
  desktop.launch()
  expect(await desktop.begin(0, 'child')).toBeUndefined()
  expect(await desktop.describe()).toEqual(NATIVE)
  expect(desktop.inventories()).toBe(0)
  const cli = setup({ CLAUDE_CODE_ENTRYPOINT: 'sdk-cli' })
  cli.launch()
  expect(await cli.begin(0)).toBeUndefined()
  expect(cli.inventories()).toBe(0)
})

test('rollback, disabled or absent ToolSearch, and an unreadable registry all leave the tool eager', async () => {
  const desktop = { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }
  for (const session of [
    setup({ ...desktop, CTX_MOD_DESKTOP_BROWSER_DEFER: '0' }),
    setup({ ...desktop, ENABLE_TOOL_SEARCH: 'false' }),
    setup(desktop, 'missing'),
    setup(desktop, 'error'),
  ]) {
    session.launch()
    expect(await session.begin(0)).toBeUndefined()
    expect(await session.describe()).toEqual(NATIVE)
  }
})
