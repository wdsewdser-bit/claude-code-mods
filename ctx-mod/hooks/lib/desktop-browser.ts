import type { Args, ToolDescribeResult } from 'claude-code'

// Leave navigation, tab controls and preview lifecycle tools available up front.
export const PANE_TOOLS = [
  'mcp__Claude_Browser__browser_batch',
  'mcp__Claude_Browser__computer',
  'mcp__Claude_Browser__find',
  'mcp__Claude_Browser__form_input',
  'mcp__Claude_Browser__get_page_text',
  'mcp__Claude_Browser__javascript_tool',
  'mcp__Claude_Browser__preview_logs',
  'mcp__Claude_Browser__read_console_messages',
  'mcp__Claude_Browser__read_network_requests',
  'mcp__Claude_Browser__read_page',
  'mcp__Claude_Browser__resize_window',
] as const
const paneTools = new Set<string>(PANE_TOOLS)

export const isFreshDesktopStartup = (
  entrypoint: string | undefined,
  event: Args<'classic.SessionStart'>,
): boolean => entrypoint === 'claude-desktop' && event.source === 'startup' && event.agent_type === undefined

export const canDeferBrowserTools = (switchValue: string | undefined, searchMode: string | undefined): boolean =>
  switchValue !== '0' && !/^(?:0|false|no|off)$/i.test(searchMode?.trim() ?? '')

type DesktopSession = {
  readiness?: Promise<boolean>
  mainRequests: number
}

export const createDesktopBrowserDeferral = () => {
  let session: DesktopSession | undefined

  return {
    describe(event: Args<'tool.describe'>, result: ToolDescribeResult): ToolDescribeResult {
      if (session === undefined || session.mainRequests === 0 || !paneTools.has(event.tool)) return result
      if (event.isDeferred === true || result.isDeferred !== undefined) return result

      return { ...result, isDeferred: true }
    },

    sessionStart(freshDesktop: boolean): void {
      session = freshDesktop ? { mainRequests: 0 } : undefined
    },

    async beforeStep(event: Args<'turn.step'>, verifyReady: () => Promise<boolean>): Promise<(() => void) | undefined> {
      const current = session
      if (current === undefined || event.agentId !== undefined) return undefined

      // Read the registry once, at the first main request when Desktop has set it up.
      current.readiness ??= event.index === 0 ? Promise.resolve().then(verifyReady).catch(() => false) : Promise.resolve(false)
      if (!(await current.readiness) || session !== current) return undefined

      // Keep the placement stable across main requests. Native discovery and tool
      // invocation outside the request use the engine's own description and placement.
      current.mainRequests++
      return () => { current.mainRequests-- }
    },
  }
}
