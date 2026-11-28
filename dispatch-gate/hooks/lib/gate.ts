/**
 * The decisions of dispatch-gate, with no engine imports: the unit tests and the
 * offline replay drive this file directly.
 *
 * Counting is per request, not per tool call: one model request (one batch of
 * tool calls, however many) is one unit, because the cost of a request is the
 * whole prefix it carries.
 *
 * Two directions, both soft:
 *  - the main session doing too much itself: consecutive execution requests earn
 *    one reminder (L1) and, later, one refusal (L2) per streak;
 *  - the main session dispatching Claude subagents too fast: more than
 *    `agentPerHour` in a rolling hour earns one refusal per hour window.
 * A dispatch of either kind clears the self-work streak. Refusals never repeat
 * inside their own stretch: the model's retry always runs.
 */

export type Mode = 'off' | 'remind' | 'soft'

export type Config = {
  /** `off`: nothing; `remind`: only the L1 reminder; `soft`: L1 and both refusals. */
  mode: Mode
  /** Consecutive execution requests that earn the reminder, once per streak. */
  remindAt: number
  /** Consecutive execution requests that earn the refusal, once per streak. */
  denyAt: number
  /** Claude subagent dispatches allowed in one rolling hour. */
  agentPerHour: number
  /** Read-only acceptance requests after a dispatch that are free. */
  grace: number
  /** Minutes one L2 refusal keeps the next stretch from refusing; 0 means no cooldown. */
  denyCooldownMinutes: number
  /** What a request made only of read-only uses adds to the streak (0 to 1). */
  readOnlyWeight: number
}

export const DEFAULTS: Config = {
  mode: 'soft',
  remindAt: 4,
  denyAt: 8,
  agentPerHour: 3,
  grace: 3,
  denyCooldownMinutes: 15,
  readOnlyWeight: 0.5,
}

/** The rolling window of the Claude-subagent limit. */
export const AGENT_WINDOW_MS = 3_600_000

/** One tool use of a request: the tool's name and the arguments it was given. */
export type Use = { tool: string; input: Readonly<Record<string, unknown>> }

/** A request's class; the highest present wins: dispatch > exec > book > other. */
export type Kind = 'dispatch' | 'exec' | 'book' | 'other'

/** Work the main session does itself. */
const EXEC = new Set([
  'Read',
  'Grep',
  'Glob',
  'Bash',
  'PowerShell',
  'Edit',
  'MultiEdit',
  'Write',
  'NotebookEdit',
  'BashOutput',
  'mcp__ptc-run__run_code',
])

/** Reading the work back after a dispatch: free while the acceptance grace lasts. */
const READ_ONLY = new Set(['Read', 'Grep', 'Glob'])

/** The tools that only read, so a request made of them is read-only. */
const READ_ONLY_TOOLS = new Set(['Read', 'Grep', 'Glob', 'BashOutput'])

/** The first word of a command that only looks. */
const READ_ONLY_COMMANDS = new Set([
  'ls', 'dir', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'find', 'stat', 'file', 'du', 'df', 'pwd', 'echo',
  'printf', 'sort', 'uniq', 'cut', 'tr', 'awk', 'sed', 'diff', 'cmp', 'which', 'where', 'type', 'test', '[',
  'true', 'cd', 'basename', 'dirname', 'date', 'jq', 'tree',
])

/** Words that mean the command writes, runs something arbitrary, or reaches out: never read-only. */
const WRITES = /\b(?:xargs|sudo|rm|mv|cp|tee|dd|chmod|chown|touch|mkdir|ln|kill|install|curl|wget)\b/

/** The git subcommands that only look; `branch` and `remote` have extra conditions below. */
const READ_ONLY_GIT = new Set([
  'status', 'diff', 'log', 'show', 'ls-files', 'blame', 'rev-parse', 'branch', 'remote', 'describe', 'shortlog',
])

/** The run_code calls that write or run something; anything else in the code is a read-only probe. */
const WRITING_CODE = /\b(?:tools\s*\.\s*(?:write|edit|replace|batch|bash|parallel|job)|ref\s*\.\s*store)\s*\(/

/** The tools that start or resume a Claude subagent. */
const CLAUDE_AGENT = new Set(['Agent', 'Task'])

/** Dispatching to DeepSeek: never limited, and it clears the self-work count. */
const DELEGATE = new Set([
  'mcp__delegate__delegate_agy',
  'mcp__delegate__delegate_flash',
  'mcp__delegate__delegate_pro',
  'mcp__delegate__delegate_gpt',
])

/** The host's own bookkeeping: neither counted nor cleared. */
const BOOK = new Set([
  'mcp__ccd_turn__update_plan',
  'mcp__ccd_turn__wrap_up',
  'mcp__ctx-mod__context',
  'mcp__ctx-mod__history',
  'mcp__ctx-mod__ledger_append',
  'mcp__ctx-mod__ledger_read',
])

/** The tools whose input may be a main-session-only operation. */
const PROBE = new Set(['Bash', 'PowerShell', 'mcp__ptc-run__run_code'])

/**
 * A Claude probe: `claude` is the command word of a segment and the flag sits in that same segment, so
 * `cd …/claude-code-mods && mkdir -p out` is not one. The pieces, in order:
 * - where a segment starts: the command's start, a separator, or a quote or bracket (run_code's
 *   `tools.bash({ command: 'claude -p …' })` carries the command inside a string);
 * - what may stand before the command word: env assignments and wrappers (`sudo`, `nohup`, `env`,
 *   `npx`/`bunx`, `timeout 60`, `cmd /c`);
 * - the command word: `claude`, `claude.exe` or `claude.cmd`, bare, after a path, or as a quoted path
 *   that may hold spaces (`"C:\Program Files\nodejs\claude.cmd"`);
 * - the rest of the segment up to the flag: anything but a separator, with quoted arguments whole.
 */
const CLAUDE_PROBE = new RegExp(
  /(?:^|[;&|(\n'"`])\s*/.source +
    /(?:(?:\w+=\S*|sudo|nohup|env|npx|bunx|timeout\s+\S+|cmd(?:\.exe)?\s+\/[cCkK])\s+)*/.source +
    /(?:"[^"\n]*[/\\]claude(?:\.exe|\.cmd)?"|'[^'\n]*[/\\]claude(?:\.exe|\.cmd)?'|(?:[^\s;&|'"`]*[/\\])?claude(?:\.exe|\.cmd)?)(?=\s)/.source +
    /(?:[^;&|\n'"`]|"[^"\n]*"|'[^'\n]*')*?\s(?:-p|--print|--version|--doctor)\b/.source,
)

/**
 * A command that only the main session can run: a Claude probe, an interactive
 * debugger, or a browser. It is never counted and never refused.
 */
const MAIN_ONLY: readonly RegExp[] = [
  CLAUDE_PROBE,
  /--inspect(?:-brk)?\b/,
  /\bdebugpy\b/,
  /\bgdb\b/,
  /\blldb\b/,
  /\s-it\b/,
  /--interactive\b/,
  /\b(?:chrome|msedge|playwright)\b/,
]

export const isExecTool = (tool: string): boolean => EXEC.has(tool)
export const isClaudeAgent = (tool: string): boolean => CLAUDE_AGENT.has(tool)
export const isDelegate = (tool: string): boolean => DELEGATE.has(tool)
export const isBookTool = (tool: string): boolean => BOOK.has(tool)
export const isDispatchTool = (tool: string): boolean =>
  isClaudeAgent(tool) || isDelegate(tool) || tool === 'SendMessage'

/** Whether this tool use is a main-session-only operation, from its command or code. */
export const isMainOnly = (use: Use): boolean => {
  if (!PROBE.has(use.tool)) return false
  const command = use.input['command']
  const code = use.input['code']
  const text = typeof command === 'string' ? command : typeof code === 'string' ? code : ''
  if (text === '') return false

  return MAIN_ONLY.some(pattern => pattern.test(text))
}

/** Whether this tool use is work the main session does itself. */
export const isExec = (use: Use): boolean => EXEC.has(use.tool) && !isMainOnly(use)

/** Whether a `git` command only looks, from its words after `git`. */
const isReadOnlyGit = (words: readonly string[]): boolean => {
  const sub = words[1]
  if (sub === undefined || !READ_ONLY_GIT.has(sub)) return false
  if (
    sub === 'branch' &&
    words.some(
      word => /^-[A-Za-z]*[dDm]$/.test(word) || word === '--delete' || word === '--move' || word === '--copy',
    )
  ) {
    return false
  }
  if (sub === 'remote' && !words.includes('-v')) return false

  return true
}

/** Whether one segment of a shell command only looks. Anything unsure is not read-only. */
const isReadOnlySegment = (segment: string): boolean => {
  if (segment.includes('$(') || segment.includes('`')) return false
  // `2>&1` and `>/dev/null` write nowhere; every other `>` is an output.
  const redirect = segment.replace(/2>&1/g, ' ').replace(/(?:^|\s)(?:1|2)?>\s*\/dev\/null/g, ' ')
  if (redirect.includes('>')) return false
  // `&&` was already split; any remaining `&` backgrounds or separates.
  const cleaned = redirect.replace(/&&/g, ' ')
  if (cleaned.includes('&')) return false
  if (WRITES.test(cleaned)) return false

  const words = cleaned.trim().split(/\s+/).filter(word => word !== '')
  const first = words[0]
  if (first === undefined) return false
  if (first === 'git') return isReadOnlyGit(words)
  if (!READ_ONLY_COMMANDS.has(first)) return false
  if (first === 'find' && words.some(word => word === '-delete' || word === '-exec' || word === '-ok')) return false
  if (first === 'sed' && /--in-place\b|(?:^|\s)-[A-Za-z]*i[A-Za-z]*(?=\s|$)/.test(cleaned)) return false

  return true
}

/** Whether every segment of a shell command only looks. */
const isReadOnlyCommand = (command: string): boolean => {
  const segments = command
    .split(/&&|\|\||;|\||\r?\n/)
    .map(segment => segment.trim())
    .filter(segment => segment !== '')
  if (segments.length === 0) return false

  return segments.every(segment => isReadOnlySegment(segment))
}

/**
 * Whether one tool use only looks: it does not write, run a program or reach
 * out. Tests, builds and anything unsure are not read-only: that is work a
 * subagent can take.
 */
export const isReadOnlyUse = (use: Use): boolean => {
  if (READ_ONLY_TOOLS.has(use.tool)) return true
  if (use.tool === 'Bash' || use.tool === 'PowerShell') {
    const command = use.input['command']

    return typeof command === 'string' && isReadOnlyCommand(command)
  }
  if (use.tool === 'mcp__ptc-run__run_code') {
    const code = use.input['code']

    return typeof code === 'string' && code.trim() !== '' && !WRITING_CODE.test(code)
  }

  return false
}

/** The class of one request, from the tool uses the model answered with. */
export const classify = (uses: readonly Use[]): Kind => {
  if (uses.some(use => isDispatchTool(use.tool))) return 'dispatch'
  if (uses.some(use => isExec(use))) return 'exec'
  if (uses.some(use => isBookTool(use.tool))) return 'book'

  return 'other'
}

/** The tool uses of a `turn.step` result, however the engine spells them. */
export const usesOf = (result: unknown): Use[] => {
  const held = (result as { toolUses?: unknown } | null | undefined)?.toolUses
  if (!Array.isArray(held)) return []
  const uses: Use[] = []
  for (const item of held) {
    if (item === null || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const name = typeof row['tool'] === 'string' ? row['tool'] : typeof row['name'] === 'string' ? row['name'] : undefined
    if (name === undefined) continue
    const input = row['input']
    uses.push({
      tool: name,
      input: input !== null && typeof input === 'object' ? (input as Record<string, unknown>) : {},
    })
  }

  return uses
}

export type State = {
  /** Consecutive execution requests the main session did itself. */
  streak: number
  /** Consecutive execution requests, one per request however much each weighs. */
  requests: number
  /** Read-only acceptance requests left free after the last dispatch. */
  grace: number
  /** The reminder was given in this streak. */
  reminded: boolean
  /** The refusal was given in this streak. */
  denied: boolean
  /** The next execution tool call is refused. */
  armed: boolean
  /** When each Claude subagent was dispatched, in ms. */
  agentCalls: number[]
  /** When this hour window gave its one refusal; null when it has not. */
  agentDeniedAt: number | null
  /** When the last L2 refusal was given, in ms; null when none was. Survives a reset. */
  lastDenyAt: number | null
  /** The last request counted, so the same step seen twice counts once. */
  lastStep: string | null
}

export const createState = (): State => ({
  streak: 0,
  requests: 0,
  grace: 0,
  reminded: false,
  denied: false,
  armed: false,
  agentCalls: [],
  agentDeniedAt: null,
  lastDenyAt: null,
  lastStep: null,
})

/** A dispatch, or a person's own message: the streak starts over, with fresh grace. */
export const resetStreak = (state: State, config: Config): void => {
  state.streak = 0
  state.requests = 0
  state.reminded = false
  state.denied = false
  state.armed = false
  state.grace = Math.max(0, Math.floor(config.grace))
}

/** How long one L2 refusal keeps the next stretch of self-work from refusing. */
export const denyCooldownMs = (config: Config): number =>
  Math.max(0, Math.floor(config.denyCooldownMinutes)) * 60_000

/** Whether the last L2 refusal is still too recent for another one. */
export const coolingDown = (state: State, config: Config, now: number): boolean => {
  const window = denyCooldownMs(config)
  if (window === 0 || state.lastDenyAt === null) return false

  return now - state.lastDenyAt < window
}

const weightOf = (value: unknown): number => {
  const n = numberOf(value, DEFAULTS.readOnlyWeight)

  return Math.min(1, Math.max(0, n))
}

/** The weight a read-only request carries, clamped to 0–1. */
export const readOnlyWeightOf = (config: Config): number => weightOf(config.readOnlyWeight)

export type Outcome = {
  kind: Kind
  /** The L1 reminder is owed for this request. */
  remind: boolean
}

/**
 * One main-session request, after its answer is known. `stepKey` (turn and
 * index) keeps a replayed or retried step from counting twice.
 */
export const observeRequest = (
  state: State,
  config: Config,
  uses: readonly Use[],
  stepKey?: string,
  now: number = Date.now(),
): Outcome => {
  if (stepKey !== undefined) {
    if (state.lastStep === stepKey) return { kind: 'other', remind: false }
    state.lastStep = stepKey
  }
  const kind = classify(uses)
  if (kind === 'dispatch') {
    resetStreak(state, config)

    return { kind, remind: false }
  }
  // Bookkeeping and everything else: neither counted nor cleared, so a plan
  // update in the middle of a long stretch does not buy the model a fresh one.
  if (kind !== 'exec') return { kind, remind: false }

  // Acceptance: after a dispatch, reading the result back is free for a few requests.
  if (state.grace > 0 && uses.every(use => !isExec(use) || READ_ONLY.has(use.tool))) {
    state.grace -= 1

    return { kind, remind: false }
  }
  state.grace = 0
  state.requests += 1
  state.streak += uses.every(use => !isExec(use) || isReadOnlyUse(use)) ? readOnlyWeightOf(config) : 1

  let remind = false
  if (config.mode !== 'off' && state.streak >= config.remindAt && !state.reminded) {
    state.reminded = true
    remind = true
  }
  // The refusal, once per streak, and never inside the cooldown the last one
  // started: the reminder still comes, the refusal waits for the window.
  if (config.mode === 'soft' && state.streak >= config.denyAt && !state.denied && !coolingDown(state, config, now)) {
    state.denied = true
    state.armed = true
  }

  return { kind, remind }
}

export type Verdict = { deny?: string }

/**
 * One main-session tool call, before it runs. A refusal is returned instead of
 * the call's result; it is given at most once per streak and once per hour
 * window, so the model's retry always runs.
 */
export const judge = (
  state: State,
  config: Config,
  tool: string,
  input: Readonly<Record<string, unknown>>,
  now: number,
): Verdict => {
  if (config.mode === 'off') return {}

  // DeepSeek: unlimited, and it clears the self-work count.
  if (isDelegate(tool)) {
    resetStreak(state, config)

    return {}
  }

  // Claude subagents: counted in their own rolling window, and they also clear
  // the self-work count, since dispatching is exactly what this mod wants.
  if (isClaudeAgent(tool)) {
    if (config.mode !== 'soft') {
      resetStreak(state, config)

      return {}
    }
    const refusal = judgeAgentWindow(state, config, now)
    if (refusal !== undefined) return { deny: refusal }
    resetStreak(state, config)

    return {}
  }

  if (tool === 'SendMessage') {
    resetStreak(state, config)

    return {}
  }

  if (config.mode === 'soft' && state.armed && isExec({ tool, input })) {
    state.armed = false
    state.lastDenyAt = now

    return { deny: denyText(state.requests, Math.max(0, Math.floor(config.denyCooldownMinutes))) }
  }

  return {}
}

/** The Claude-subagent limit: one refusal per rolling hour window. */
const judgeAgentWindow = (state: State, config: Config, now: number): string | undefined => {
  state.agentCalls = state.agentCalls.filter(at => now - at < AGENT_WINDOW_MS)
  if (state.agentDeniedAt !== null && now - state.agentDeniedAt >= AGENT_WINDOW_MS) state.agentDeniedAt = null

  if (state.agentCalls.length >= Math.max(0, Math.floor(config.agentPerHour)) && state.agentDeniedAt === null) {
    state.agentDeniedAt = now

    return agentDenyText(state.agentCalls.length)
  }
  state.agentCalls.push(now)

  return undefined
}

/** L1: the reminder injected once per streak, after the batch that earned it. */
export const remindText = (requests: number): string =>
  `dispatch-gate：主会话已连续 ${requests} 个执行请求，没有派发。如果剩下的工作值得派（能并行、输出长、可以挪到 AGY 省额度），按文件集合打包交给 mcp__delegate__delegate_agy（4h 不可用时用 delegate_flash），写清要改的文件、验收标准和不要碰的文件。交代任务比自己做还长、结果马上要用于下一步判断、或只能主会话做的（探针、浏览器、交互式调试），继续自己做即可。`

/** L2: the one refusal per streak, given at the tool call that would keep going. */
export const denyText = (requests: number, cooldownMinutes: number): string =>
  `dispatch-gate（软拦截，可直接重试）：主会话已连续 ${requests} 个执行请求没有派发。如果剩下的工作能按文件集合打成 1–2 个工作包，建议交给 mcp__delegate__delegate_agy（4h 不可用时用 delegate_flash），写清要改的文件、验收标准和不要碰的文件。如果改法已定、交接比自己做更费事，或者只能主会话做，重新调用同一个工具即可放行。${cooldownMinutes > 0 ? `放行后 ${cooldownMinutes} 分钟内不会再拦，期间最多只有提醒。` : '放行后这一段不会再拦。'}`

/** The refusal of a Claude subagent dispatched past the hourly limit. */
export const agentDenyText = (count: number): string =>
  `dispatch-gate：最近 60 分钟已经派了 ${count} 个 Claude 子代理。先按文件集合合并分包：改同一批文件、或验收标准相同的合成一个。确实不能合并的，重新调用 Agent，并在 prompt 开头写明为什么不能合并、拆成几包、每包改哪些文件。重试会放行，这一小时内不再拦。`

export const modeOf = (value: unknown, fallback: Mode = DEFAULTS.mode): Mode => {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''

  return text === 'off' || text === 'remind' || text === 'soft' ? text : fallback
}

const numberOf = (value: unknown, fallback: number): number => {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN

  return Number.isFinite(n) ? n : fallback
}

/** The plugin's options, as the engine hands them over. */
export const readConfig = (options: Readonly<Record<string, unknown>> | undefined): Config => {
  const held = options ?? {}

  return {
    mode: modeOf(held['mode']),
    remindAt: Math.max(1, Math.floor(numberOf(held['remindAt'], DEFAULTS.remindAt))),
    denyAt: Math.max(1, Math.floor(numberOf(held['denyAt'], DEFAULTS.denyAt))),
    agentPerHour: Math.max(0, Math.floor(numberOf(held['agentPerHour'], DEFAULTS.agentPerHour))),
    grace: Math.max(0, Math.floor(numberOf(held['grace'], DEFAULTS.grace))),
    denyCooldownMinutes: Math.max(
      0,
      Math.floor(numberOf(held['denyCooldownMinutes'], DEFAULTS.denyCooldownMinutes)),
    ),
    readOnlyWeight: weightOf(held['readOnlyWeight']),
  }
}

/**
 * The environment's own switch, read once per session: `DISPATCH_GATE=0` turns
 * the mod off, `DISPATCH_GATE_MODE=off|remind|soft` overrides the option.
 */
export const withEnv = (config: Config, gate: string | undefined, mode: string | undefined): Config => {
  if (gate === '0') return { ...config, mode: 'off' }
  if (typeof mode === 'string' && mode.trim() !== '') return { ...config, mode: modeOf(mode, config.mode) }

  return config
}
