// Suite for `hooks/register.ts`: the engine wiring. Everything beneath the mod is
// the test's own: the clock, the environment, the file system, the session's own
// figures and the tools the mod registers.

import type { On, SessionCompactResult, TurnStepResult, TurnUsage } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'

import { briefOf } from '../hooks/register.ts'

const START = Date.parse('2026-10-10T00:00:00.000Z')
const HOME = 'C:\\Users\\someone'

/** One row the engine already holds when the mod starts on a session. */
type OldMessage = {
  role: 'user' | 'assistant'
  text: string
  toolUses: { tool: string; input?: Record<string, unknown>; text?: string; isError?: boolean }[]
}

type World = {
  clock: MockClock
  files: Map<string, string>
  /** The conversation `$.session.messages()` answers with; empty until a test sets it. */
  messages: OldMessage[]
  /** The names the mod registered, in order. */
  tools: string[]
  /** The definition each registered tool was given, by name. */
  schemas: Map<string, Record<string, unknown>>
  commands: string[]
  /** Commands `$.command.run` was called with, in order. */
  runs: string[]
  /** How often core's own compaction ran. */
  coreCompactions: number
  logs: string[]
  /**
   * The fill `$.session.usage()` reports; none until a test sets it. `window` is the
   * model's context window, `threshold` the auto-compaction threshold the summary
   * breakdown carries, and `failBreakdowns` how many breakdown reads still throw.
   */
  usage: { tokens: number | undefined; window?: number; threshold?: number; failBreakdowns?: number; fiveHour?: number }
  /** What the mod put on the status line, in order. */
  statuses: (string | undefined)[]
  /** Whether the bottom's `command.run` then raises a `manual` compaction, as the engine would. */
  compactsOnRun: boolean
  /** What that compaction answered with. */
  answered: SessionCompactResult | undefined
  /** The session id `$.session.id()` answers with; a test may move to another. */
  sessionId: string
  /** What `command.run` throws with, when a test wants the compaction to fail. */
  runError: unknown
  /** The ledger file as it stood the moment `/compact` was run: what the switch had booked by then. */
  ledgerAtCompact: string | null
  /** Files `$.fs.read` answers with; empty unless a test puts one here, so every other read is denied as before. */
  readable: Map<string, string>
  /** Directories `$.fs.list` answers with, by slashed path; their parents list the names below them. */
  dirs: Map<string, { name: string; kind: string; size: number; mtimeMs: number }[]>
  /** The working directory `$.session.cwd()` answers with. */
  cwd: string
  /** The paths `$.fs.read` was asked for, in order. */
  reads: string[]
  /** Awaited inside every `$.fs.write`, so a test can hold writes open; none unless set. */
  writeGate: (() => Promise<void>) | undefined
  /** What `$.agent.list()` answers with. */
  agents: { id: string; type: string; description: string; status: string }[]
  /** What the bottom answers `agent.spawn` with: the started agent, or a `{ deny }` refusal. */
  spawnAnswer: Record<string, unknown>
  /** The usage the bottom answers `turn.step` with: what the model request cost, as the API reported it. */
  stepUsage: TurnUsage | null
  /** Whether every s.write is refused, as a full or broken disk would. */
  failWrites: boolean
  /** What the bottom does with a prompt another plugin submits (the mod's own re-submission): let it in, drop it, or throw. */
  resubmit: 'enter' | 'drop' | 'throw'
  /** The texts of the system lines the mod put in the conversation. */
  notices: string[]
  /** The texts the bottom saw from a plugin, in order. */
  resubmits: string[]
  /** For each re-submission, whether it went in as the person's own words. */
  resubmitAsUser: boolean[]
  /** The texts the bottom saw from anyone, in order. */
  submits: string[]
  /** Commands run and plugin re-submissions in the one order they happened, as `run:<command>` and `resubmit:<text>`. */
  timeline: string[]
  /** What cache-keeper's published state reads as; none until a test sets it. */
  keeper: Record<string, unknown> | null
  /** What cache-keeper's `snapshot` key reads as; none until a test sets it. */
  snapshot: Record<string, unknown> | null
}

const slashed = (path: string): string => path.replaceAll('\\', '/')

/** The file a write put there, found by its tail (the engine spells paths its own way). */
const fileAt = (w: World, tail: string): string | undefined => {
  const wanted = slashed(tail)
  for (const [path, text] of w.files) {
    if (path.endsWith(wanted)) return text
  }

  return undefined
}

/** All history rows of one window, legacy parts and per-record segments alike, in seq order. */
const historyText = (w: World, window: number): string => {
  const head = `history-w${String(window).padStart(3, '0')}`
  const rows: { seq: number; line: string }[] = []
  for (const [path, text] of w.files) {
    const name = path.slice(path.lastIndexOf('/') + 1)
    if (!name.startsWith(head)) continue
    const rest = name.slice(head.length)
    if (!rest.startsWith('.') && !rest.startsWith('-')) continue
    if (!name.endsWith('.jsonl')) continue
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      try {
        const row = JSON.parse(line) as { seq?: number }
        rows.push({ seq: typeof row.seq === 'number' ? row.seq : 0, line })
      } catch {
        // A damaged line is not a row, as on disk.
      }
    }
  }
  return rows.sort((left, right) => left.seq - right.seq).map(row => row.line).join('\n')
}
const namesEndingWith = (w: World, tail: string): string[] =>
  [...w.files.keys()].filter(path => path.endsWith(tail))

/**
 * Everything beneath the mod: the clock, the environment, the file system (in
 * memory), the session's figures, the tools and commands it registers, and the
 * events the engine raises at it.
 */
const world = (
  on: On,
  id: string,
  env: Readonly<Record<string, string>> = {},
  now = START,
): World => {
  const w: World = {
    clock: mock.clock(on, { now }),
    files: new Map(),
    readable: new Map(),
    dirs: new Map(),
    cwd: '/work',
    reads: [],
    messages: [],
    tools: [],
    schemas: new Map(),
    commands: [],
    runs: [],
    coreCompactions: 0,
    logs: [],
    usage: { tokens: undefined },
    statuses: [],
    compactsOnRun: false,
    answered: undefined,
    sessionId: id,
    runError: undefined,
    ledgerAtCompact: null,
    agents: [],
    spawnAnswer: { model: 'haiku', agentId: 'a1' },
    stepUsage: null,
    failWrites: false,
    resubmit: 'enter',
    notices: [],
    resubmits: [],
    resubmitAsUser: [],
    submits: [],
    timeline: [],
    keeper: null,
    snapshot: null,
    writeGate: undefined,
  }
  mock.env(on, { USERPROFILE: HOME, ...env })
  on('fs.write', async (_$, e) => {
    if (w.failWrites) return { deny: 'EIO: write failed' } as never
    if (w.writeGate !== undefined) await w.writeGate()
    w.files.set(slashed(e.path), e.text)

    return { value: undefined }
  })
  on('fs.read', (_$, e) => {
    w.reads.push(slashed(e.path))
    const text = w.readable.get(slashed(e.path))

    return text === undefined ? { deny: `ENOENT: ${e.path}` } : ({ value: text } as never)
  })
  on('fs.list', (_$, e) => {
    const path = slashed(e.path)
    const known = w.dirs.get(path)
    if (known !== undefined) return { value: known } as never
    // A directory above a known one names it; anything else is not there.
    const prefix = `${path.replace(/\/+$/, '')}/`
    const names = new Set<string>()
    for (const key of w.dirs.keys()) {
      if (!key.startsWith(prefix)) continue
      const [name] = key.slice(prefix.length).split('/')
      if (name !== undefined && name !== '') names.add(name)
    }
    if (names.size === 0) throw new Error(`ENOENT: ${e.path}`)

    return {
      value: [...names].map(name => ({ name, kind: 'directory', size: 0, mtimeMs: 0, isLink: false })),
    } as never
  })
  // Like every bottom answer, wrapped once more: the read itself is { value, version }.
  on('state.get', (_$, e) => {
    const held = (e as { key?: string }).key === 'snapshot' ? w.snapshot : w.keeper

    return { value: { value: held ?? undefined, version: 1 } } as never
  })
  on('session.id', () => ({ value: w.sessionId }))
  on('session.cwd', () => ({ value: w.cwd }))
  on('session.messages', () => ({ value: w.messages }) as never)
  on('session.usage', (_$, e) => {
    const wantsBreakdown = (e as { breakdown?: unknown }).breakdown !== undefined
    if (wantsBreakdown && (w.usage.failBreakdowns ?? 0) > 0) {
      w.usage.failBreakdowns = (w.usage.failBreakdowns ?? 0) - 1
      throw new Error('usage failed')
    }

    return {
      value: {
        startedAt: 0,
        context: {
          window: w.usage.window ?? 1_000_000,
          ...(w.usage.tokens === undefined ? {} : { tokens: w.usage.tokens }),
          ...(wantsBreakdown && w.usage.threshold !== undefined
            ? { breakdown: { autoCompactThreshold: w.usage.threshold } }
            : {}),
        },
        rateLimits: w.usage.fiveHour === undefined ? [] : [{ kind: 'five_hour', percentUsed: w.usage.fiveHour }],
      },
    } as never
  })
  on('ui.status', (_$, e) => {
    w.statuses.push(e.text)

    return { value: undefined }
  })
  on('session.measure', (_$, e) => ({ changed: e.changed }))
  on('agent.list', () => ({ value: w.agents }) as never)
  on('agent.spawn', () => w.spawnAnswer as never)
  on('tool.register', (_$, e) => {
    w.tools.push(e.name)
    w.schemas.set(e.name, e as unknown as Record<string, unknown>)

    return { value: { tool: e.name } } as never
  })
  on('command.register', (_$, e) => {
    w.commands.push(e.name)

    return { value: { command: e.name } }
  })
  on('ui.log', (_$, e) => {
    w.logs.push(e.text)

    return { value: undefined }
  })
  on('prompt.submit', (_$, e) => {
    w.submits.push(e.text)
    if ((e.origin as { kind: string }).kind === 'plugin') {
      w.resubmits.push(e.text)
      w.resubmitAsUser.push((e.origin as { asUser?: unknown }).asUser === true)
      w.timeline.push(`resubmit:${e.text}`)
      if (w.resubmit === 'drop') return { drop: 'another plugin refused it' }
      if (w.resubmit === 'throw') throw new Error('submit failed')
    }

    return { text: e.text }
  })
  // Only watches: an answer that skips next would keep the row out of the mod's own hook.
  on('session.append', (_$, e, next) => {
    const message = e.message as { type?: string; content?: { text?: string }[] }
    if (message.type === 'system') w.notices.push(message.content?.[0]?.text ?? '')

    return next(e)
  })
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.end', (_$, e) => ({ sessionId: e.sessionId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  // The engine's model request, as the bottom answers it: a stream of nothing, then the response.
  on('turn.step', async function* (_$, e) {
    const answer: TurnStepResult = {
      turnId: e.turnId,
      index: e.index,
      answer: 'OK',
      toolUses: [],
      stopReason: 'end_turn',
      usage: w.stepUsage,
    }

    return answer
  })
  on('command.run', async ($, e) => {
    w.runs.push(e.command)
    w.timeline.push(`run:${e.command}`)
    if (e.command === 'compact') w.ledgerAtCompact = fileAt(w, 'ledger.jsonl') ?? ''
    if (w.runError !== undefined) throw w.runError
    if (e.command === 'compact' && w.compactsOnRun) {
      // The engine's own `/compact`: what core raises once the command returns.
      w.answered = (await $.session.compact({
        trigger: 'manual',
        messages: [{ role: 'user', text: 'the conversation so far', toolUses: [] }],
      } as never)) as SessionCompactResult
    }

    return { text: '' }
  })
  on('tool.call', () => ({ result: 'the tool ran' }))
  on('session.compact', () => {
    w.coreCompactions += 1

    return { messages: [{ role: 'user', text: 'a summary', toolUses: [] }] }
  })

  return w
}

const boot = async ($: Engine): Promise<void> => {
  await $.session.start({ cwd: '/work', surface: null, isInteractive: true })
}

type CallResult = { result?: unknown; deny?: unknown; isError?: unknown; text?: unknown }

const callTool = async ($: Engine, e: Readonly<Record<string, unknown>>): Promise<CallResult> =>
  (await $.tool.call(e as never)) as unknown as CallResult

const textOf = (r: CallResult): string =>
  [r.result, r.deny, r.text].filter(part => part !== undefined).map(part => String(part)).join('\n')

/** One row the engine hands `session.append`. */
const append = async ($: Engine, e: Readonly<Record<string, unknown>>): Promise<unknown> =>
  await $.session.append(e as never)

/** A person's own prompt: submitted, then appended as the engine stores it. */
const personRequest = async ($: Engine, text: string, id: string): Promise<void> => {
  await $.prompt.submit({
    text,
    wait: false,
    origin: { kind: 'composer' },
  } as never)
  await append($, {
    message: { type: 'user', content: [{ type: 'text', text }] },
    door: 'prompt',
    origin: { kind: 'composer' },
    uuid: id,
  })
}

/** A non-person prompt row: nothing was submitted, and the origin says nothing. */
const strayPrompt = async ($: Engine, text: string, id: string): Promise<void> => {
  await append($, {
    message: { type: 'user', content: [{ type: 'text', text }] },
    door: 'prompt',
    origin: { kind: 'unclassified' },
    uuid: id,
  })
}

/** One tool result row, after a call of that tool was seen. */
const toolResult = async ($: Engine, toolUseId: string, id: string, body: string): Promise<unknown> =>
  await append($, {
    message: {
      type: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, content: body }],
    },
    door: 'tool-result',
    origin: { kind: 'tool', tool: 'unknown' },
    uuid: id,
  })

const ledger = (e: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> => ({
  tool: 'mcp__ctx-mod__ledger_append',
  tool_use_id: 'ledger-1',
  ...e,
})

const history = (e: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> => ({
  tool: 'mcp__ctx-mod__history',
  tool_use_id: 'hist-1',
  ...e,
})

const compact = async ($: Engine, trigger: string): Promise<SessionCompactResult> =>
  (await $.session.compact({
    trigger,
    messages: [{ role: 'user', text: 'the conversation so far', toolUses: [] }],
  } as never)) as SessionCompactResult

const messagesOf = (result: SessionCompactResult): readonly { text?: string }[] => {
  const held = result as { messages?: readonly { text?: string }[] }

  return held.messages ?? []
}

/** The turn's end, as the engine raises it after an answer. */
const endTurn = async ($: Engine, reason: string): Promise<void> => {
  await $.turn.complete({
    answer: 'OK',
    durationMs: 1,
    isAborted: false,
    turnId: 'turn-1',
    reason,
  } as never)
}

/** The main loop starts a subagent: the call the engine raises as `agent.spawn`, with the given fields over the defaults. */
const spawn = async ($: Engine, e: Readonly<Record<string, unknown>>): Promise<unknown> =>
  await $.agent.spawn({
    tool_use_id: 'agent-call-1',
    prompt: '改 register',
    description: '改 register',
    subagentType: 'worker',
    provider: { plugin: 'engine', tier: 'core' },
    parentModel: 'sonnet',
    background: false,
    fork: false,
    ...e,
  } as never)

/** A subagent's own turn ends, as the engine raises `turn.complete` for that agent's loop. */
const endSubagentTurn = async ($: Engine, agentId: string): Promise<void> => {
  await $.turn.complete({
    answer: 'OK',
    durationMs: 1,
    isAborted: false,
    turnId: `sub-${agentId}`,
    reason: 'answer',
    agentId,
  } as never)
}

/** The handoff an automatic compaction answers with, as one text. */
const handoffOf = async ($: Engine): Promise<string> =>
  messagesOf(await compact($, 'auto'))
    .map(message => message.text ?? '')
    .join('\n')

/** The usage of one model request, as the API reports it: the cache figures are what the rebuild measure reads. */
const usageOf = (input: number, read: number, write: number): TurnUsage => ({
  input_tokens: input,
  output_tokens: 1,
  cache_read_input_tokens: read,
  cache_creation_input_tokens: write,
  model: 'haiku',
})

/** One model request of a loop, run through the chain as the engine runs it: its chunks are read off, and the result is what came back. */
const step = async ($: Engine, index: number, agentId?: string, turnId = 'turn-main'): Promise<TurnStepResult> => {
  const stream = $.turn.step({
    turnId,
    index,
    model: 'haiku',
    messageCount: 1,
    ...(agentId === undefined ? {} : { agentId }),
  })
  // Read to the end: the last `next` that reports done carries what the chain returned.
  let read = await stream.next()
  while (!read.done) read = await stream.next()

  return read.value
}

/** The model loads the screenshot tool with ToolSearch: the call, then the result naming it as a reference. */
const loadScreenshot = async ($: Engine, callId: string): Promise<void> => {
  await callTool($, { tool: 'ToolSearch', tool_use_id: callId, query: 'select:mcp__computer-use__screenshot' })
  await append($, {
    message: {
      type: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: callId,
          content: [{ type: 'tool_reference', tool_name: 'mcp__computer-use__screenshot' }],
        },
      ],
    },
    door: 'tool-result',
    origin: { kind: 'tool', tool: 'ToolSearch' },
    uuid: `row-${callId}`,
  })
}

/** Arms the session, has a person ask, and books a fresh ledger entry. */
const armedWithFreshLedger = async ($: Engine, request: string): Promise<void> => {
  await personRequest($, request, 'person-1')
  const booked = await callTool(
    $,
    ledger({ tool_use_id: 'ledger-armed', task_id: 't1', title: '工作', status: 'in_progress', text: '开始', next_step: '继续做下一步' }),
  )
  expect(booked.isError).toBeUndefined()
}

test('with CTX_MOD unset a compaction reaches core and nothing is written', async ($, on) => {
  const w = world(on, 's-unset')
  await boot($)
  await compact($, 'auto')
  expect(w.coreCompactions).toBe(1)
  expect(w.files.size).toBe(0)
})

test('armed, a new session imports a handoff as window 37 and resolves predecessor history', async ($, on) => {
  const w = world(on, 's-lineage-new', { CTX_MOD: '1' })
  const root = slashed(HOME) + '/.claude/ctx-mod'
  const opening = '这是第 36 个窗口，上一个窗口的对话不在上下文里。\n同一份交接正文'
  w.messages = [{ role: 'user', text: opening, toolUses: [] }]
  w.readable.set(slashed(HOME) + '/.claude/projects/-work/s-lineage-new.jsonl', [
    { type: 'custom-title', customTitle: '相同标题不作为证据' },
    { type: 'system', subtype: 'compact_boundary' },
    { type: 'user', message: { content: opening } },
  ].map(row => JSON.stringify(row)).join('\n'))
  w.dirs.set(root, [{ name: 's-lineage-old', kind: 'dir', size: 0, mtimeMs: START }])
  w.readable.set(root + '/s-lineage-old/handoff-w036.md', opening)
  w.readable.set(root + '/s-lineage-old/meta.json', JSON.stringify({ window: 36, seq: 7552 }))
  w.readable.set(root + '/s-lineage-old/history-w036.jsonl', JSON.stringify({ seq: 7552, window: 36, uuid: '', ts: START, role: 'user', text: '前驱原始历史', isPerson: true }) + '\n')
  await boot($)
  const answer = textOf(await callTool($, history({ action: 'read', seq: 7552 })))
  expect(answer).toContain('前驱原始历史')
  expect(answer).toContain('旧会话 s-lineage-old')
  const meta = JSON.parse(fileAt(w, 's-lineage-new/meta.json') ?? '{}')
  expect(meta.window).toBe(37)
  expect(meta.lineage.lastSeq).toBe(7552)
  expect([...w.files.keys()].some(p => p.includes('/s-lineage-old/'))).toBe(false)
})

test('armed, session.start registers five tools and the ctx-mod command', async ($, on) => {
  const w = world(on, 's-armed', { CTX_MOD: '1' })
  await boot($)
  expect(w.tools).toHaveLength(5)
  // The engine namespaces these to `mcp__ctx-mod__<name>`; the bottom sees the
  // declared name, which is what the mod's own `tool.call` matchers are built from.
  expect(w.tools).toContain('context')
  expect(w.tools).toContain('ledger_append')
  expect(w.tools).toContain('ledger_read')
  expect(w.tools).toContain('decision_revoke')
  expect(w.tools).toContain('history')
  expect(w.commands).toContain('ctx-mod')
})

test('armed, ledger_read tells the model when a query answers with an index and what limit does', async ($, on) => {
  const w = world(on, 's-ledger-schema', { CTX_MOD: '1' })
  await boot($)
  const definition = w.schemas.get('ledger_read') as
    | { description?: string; inputSchema?: { properties?: Record<string, unknown> } }
    | undefined
  expect(definition).toBeDefined()
  const description = definition?.description ?? ''
  expect(description).toContain('命中超过 3 条')
  expect(description).toContain('索引')
  expect(description).toContain('limit')
  const properties = definition?.inputSchema?.properties ?? {}
  expect(Object.keys(properties)).toContain('limit')
  expect(Object.keys(properties)).toContain('query')
  expect(Object.keys(properties)).toContain('view')
})

test('armed, ledger_append offers dead_ends and done_when, and says what an omission means', async ($, on) => {
  const w = world(on, 's-ledger-deadends', { CTX_MOD: '1' })
  await boot($)
  const definition = w.schemas.get('ledger_append') as
    | { description?: string; inputSchema?: { properties?: Record<string, unknown> } }
    | undefined
  expect(definition).toBeDefined()
  const properties = definition?.inputSchema?.properties ?? {}
  expect(Object.keys(properties)).toContain('dead_ends')
  expect(Object.keys(properties)).toContain('done_when')
  expect(definition?.description ?? '').toContain(
    'dead_ends 写已失败、不要重试的做法，done_when 写完成条件，可选，省略表示沿用',
  )
})

test('armed, ledger_read finds a word written only in dead_ends', async ($, on) => {
  const w = world(on, 's-ledger-deadends-read', { CTX_MOD: '1' })
  await boot($)
  const booked = await callTool(
    $,
    ledger({ tool_use_id: 'l-dead', task_id: 't1', title: '工作', status: 'in_progress', text: '开始', next_step: '接着做', dead_ends: 'STOP-OLD-ROUTE' }),
  )
  expect(booked.isError).not.toBe(true)
  const answer = textOf(
    await callTool($, { tool: 'mcp__ctx-mod__ledger_read', tool_use_id: 'read-dead', query: 'STOP-OLD-ROUTE' }),
  )
  expect(answer).toContain('#L1')
  expect(answer).toContain('走不通的路：STOP-OLD-ROUTE')
})

test('armed, a tool call that comes before any session.start (a hot reload) still reads the config and answers', async ($, on) => {
  world(on, 's-reload', { CTX_MOD: '1' })
  const booked = await callTool(
    $,
    ledger({ tool_use_id: 'l-reload', task_id: 't1', title: '工作', status: 'in_progress', text: '热加载后第一次', next_step: '接着做' }),
  )
  expect(booked.isError).not.toBe(true)
  expect(textOf(booked)).toContain('#L1')
})

test('armed, a subagent call of every tool is refused as main-thread only', async ($, on) => {
  const w = world(on, 's-agent', { CTX_MOD: '1' })
  await boot($)
  const calls = [
    ledger({ tool_use_id: 'agent-1', agentId: 'agent-7', task_id: 't1', title: '工作', status: 'in_progress', text: '开始', next_step: '接着做' }),
    { tool: 'mcp__ctx-mod__ledger_read', tool_use_id: 'agent-2', agentId: 'agent-7' },
    { tool: 'mcp__ctx-mod__decision_revoke', tool_use_id: 'agent-5', agentId: 'agent-7', seq: 1 },
    history({ tool_use_id: 'agent-3', agentId: 'agent-7', action: 'search', query: 'x' }),
    { tool: 'mcp__ctx-mod__context', tool_use_id: 'agent-4', agentId: 'agent-7', action: 'status' },
  ]
  for (const call of calls) {
    const refused = await callTool($, call)
    expect(refused.isError, `tool ${String(call.tool)}`).toBe(true)
    expect(textOf(refused)).toContain('只能由主会话调用')
  }
  // A refused call must not have reached the disk either.
  expect(w.files.size).toBe(0)
})

test('armed, the context status ends with the history write counters', async ($, on) => {
  const w = world(on, 's-stats', { CTX_MOD: '1' })
  await boot($)
  await callTool($, { tool: 'Read', tool_use_id: 'tu-stats', file_path: '/work/a.ts' })
  await toolResult($, 'tu-stats', 'row-stats', 'the file body')
  await w.clock.settle()

  const status = textOf(await callTool($, { tool: 'mcp__ctx-mod__context', tool_use_id: 'ctx-stats', action: 'status' }))
  expect(status).toMatch(/history 写入：逻辑 [\d.]+ KB \/ 实际 [\d.]+ KB（WAF=[\d.]+），写盘 \d+ 次/)
  expect(status.trimEnd().split('\n').pop()).toContain('history 写入')
})

test('armed, a tool result that carries non-text blocks is left exactly as it came', async ($, on) => {
  world(on, 's-mixed', { CTX_MOD: '1' })
  await boot($)
  await callTool($, { tool: 'ToolSearch', tool_use_id: 'tu-search', query: 'select:X' })
  const content = [{ type: 'tool_reference', tool_name: 'X' }]
  const stored = await append($, {
    message: { type: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-search', content }] },
    door: 'tool-result',
    origin: { kind: 'tool', tool: 'ToolSearch' },
    uuid: 'row-mixed',
  })
  // The API refuses tool references mixed with any other content.
  expect(JSON.stringify(stored)).not.toContain('[#')
  expect(JSON.stringify(stored)).toContain('tool_reference')
})

test('armed, a tool result row is numbered and its text reaches the window shard',async ($, on) => {
  const w = world(on, 's-number', { CTX_MOD: '1' })
  await boot($)
  await callTool($, { tool: 'Read', tool_use_id: 'tu-read', file_path: '/work/a.ts' })
  const stored = await toolResult($, 'tu-read', 'row-1', 'the file body')
  expect(JSON.stringify(stored)).toContain('[#1]')
  await w.clock.settle()
  const shard = historyText(w, 1)
  expect(shard).toBeDefined()
  expect(shard ?? '').toContain('the file body')
})

test('armed, a submitted prompt appended as a prompt row counts as a person request', async ($, on) => {
  const w = world(on, 's-person', { CTX_MOD: '1' })
  await boot($)
  await personRequest($, '把解析器改严一点', 'person-1')
  const booked = await callTool(
    $,
    ledger({ tool_use_id: 'ledger-person', task_id: 't1', title: '解析器', status: 'in_progress', text: '开始改', next_step: '接着做' }),
  )
  expect(booked.isError).toBeUndefined()
  expect(textOf(booked)).toContain('已记录')
  await w.clock.settle()
  expect(fileAt(w, 'ledger.jsonl')).toBeDefined()
})

test('armed, a prompt row that was never submitted is not a person request', async ($, on) => {
  const w = world(on, 's-stray', { CTX_MOD: '1' })
  await boot($)
  await strayPrompt($, '这条没人提交过', 'row-1')
  const booked = await callTool(
    $,
    ledger({ tool_use_id: 'ledger-stray', task_id: 't1', title: '解析器', status: 'in_progress', text: '开始改', next_step: '接着做' }),
  )
  // Booked all the same, pointing at no request; naming the stray row as one is what is refused.
  expect(booked.isError).not.toBe(true)
  await w.clock.settle()
  expect(requestRefs(w)).toEqual([0])
  expect(historyText(w, 1) ?? '').not.toContain('isPerson')
  const named = await callTool(
    $,
    ledger({ tool_use_id: 'ledger-stray-2', task_id: 't1', title: '解析器', status: 'in_progress', text: '继续', next_step: '接着做', request_ref: 1 }),
  )
  expect(named.isError).toBe(true)
  expect(textOf(named)).toContain('不是真人请求')
})

test('armed, history filters by tool_name and never by the envelope tool', async ($, on) => {
  const w = world(on, 's-history', { CTX_MOD: '1' })
  await boot($)
  await callTool($, { tool: 'Read', tool_use_id: 'tu-read', file_path: '/work/a.ts' })
  await toolResult($, 'tu-read', 'row-1', 'needle read')
  await callTool($, { tool: 'Bash', tool_use_id: 'tu-bash', command: 'ls' })
  await toolResult($, 'tu-bash', 'row-2', 'needle bash')
  await w.clock.settle()

  const filtered = await callTool($, history({ tool_use_id: 'hist-read', action: 'search', query: 'needle', tool_name: 'Read' }))
  expect(textOf(filtered)).toContain('needle read')
  expect(textOf(filtered)).not.toContain('needle bash')

  const unfiltered = await callTool($, history({ tool_use_id: 'hist-all', action: 'search', query: 'needle' }))
  expect(textOf(unfiltered)).toContain('needle read')
  expect(textOf(unfiltered)).toContain('needle bash')
})

test('armed, context new is approved on urgent fill; calls of the same step run, later steps are refused', async ($, on) => {
  const w = world(on, 's-switch', { CTX_MOD: '1' })
  w.usage.tokens = 350_000
  await boot($)
  await armedWithFreshLedger($, '先看一眼上下文')
  const approved = await callTool($, { tool: 'mcp__ctx-mod__context', tool_use_id: 'ctx-1', action: 'new' })
  expect(textOf(approved)).toContain('已批准')
  // Sent beside `new` in the same message: it rides along with the switch.
  const alongside = await callTool($, { tool: 'Read', tool_use_id: 'tu-same', file_path: '/work/a.ts' })
  expect(textOf(alongside)).not.toContain('换窗口')
  await step($, 99)
  const later = await callTool($, { tool: 'Read', tool_use_id: 'tu-late', file_path: '/work/b.ts' })
  expect(textOf(later)).toContain('换窗口')
})

test('armed, an automatic compaction with a fresh ledger switches windows in place', async ($, on) => {
  const w = world(on, 's-handoff', { CTX_MOD: '1' })
  await boot($)
  await personRequest($, '把解析器改成严格的', 'person-1')
  await callTool(
    $,
    ledger({ tool_use_id: 'ledger-1', task_id: 't1', title: '解析器', status: 'in_progress', text: '开始改', next_step: '接上严格标志' }),
  )
  const result = await compact($, 'auto')
  expect(w.coreCompactions).toBe(0)
  const messages = messagesOf(result)
  expect(messages).toHaveLength(1)
  expect(String(messages[0]?.text)).toContain('把解析器改成严格的')
  expect(String(messages[0]?.text)).toContain('接上严格标志')
  await w.clock.settle()
  expect(namesEndingWith(w, 'handoff-w002.md')).toHaveLength(1)
})

test('briefOf summarizes the calls whose result never spells them out, and nothing else', () => {
  expect(briefOf('Bash', { command: 'git   status\n--short' })).toBe('git status --short')
  expect(briefOf('PowerShell', { command: 'ls' })).toBe('ls')
  expect(briefOf('Grep', { pattern: 'foo', path: 'src' })).toBe('foo in src')
  expect(briefOf('Glob', { pattern: '**/*.ts' })).toBe('**/*.ts')
  expect(briefOf('Agent', { subagent_type: 'worker', description: '改 hooks' })).toBe('worker: 改 hooks')
  expect(briefOf('SendMessage', { to: 'worker', summary: '继续' })).toBe('to worker: 继续')
  expect(briefOf('SendMessage', { to: 'worker', message: 'x'.repeat(200) })).toBe(`to worker: ${'x'.repeat(120)}`)
  expect(briefOf('ToolSearch', { query: 'select:X' })).toBe('select:X')
  expect(briefOf('WebFetch', { url: 'https://a.example' })).toBe('https://a.example')
  // Read, Edit and Write already carry their path on the row; nothing else is known.
  expect(briefOf('Read', { file_path: 'a.ts' })).toBeUndefined()
  expect(briefOf('Task', { description: 'x' })).toBeUndefined()
  expect(briefOf('Bash', { command: 42 })).toBeUndefined()
  expect(briefOf('Bash', { command: 'y'.repeat(400) })?.length).toBe(300)
})

test('armed, the handoff names the subagents that were running', async ($, on) => {
  const w = world(on, 's-agents', { CTX_MOD: '1' })
  w.agents.push({ id: 'agent-42', type: 'worker', description: '改 register', status: 'running' })
  await boot($)
  await personRequest($, '把交接补上子代理', 'person-1')
  await callTool(
    $,
    ledger({ tool_use_id: 'ledger-1', task_id: 't1', title: '交接', status: 'in_progress', text: '在做', next_step: '补子代理' }),
  )
  const result = await compact($, 'auto')
  const text = messagesOf(result)
    .map(message => message.text ?? '')
    .join('\n')
  expect(text).toContain('## 子代理')
  expect(text).toContain('agent-42')
  expect(text).toContain('SendMessage')
})

test('armed, a subagent the main loop started is named as ended once its own turn completes', async ($, on) => {
  world(on, 's-roster', { CTX_MOD: '1' })
  await boot($)
  await armedWithFreshLedger($, '把子代理的名单带过去')
  expect(await spawn($, {})).toEqual({ model: 'haiku', agentId: 'a1' })
  await endSubagentTurn($, 'a1')

  const text = await handoffOf($)
  expect(text).toContain('## 子代理')
  expect(text).toContain('- a1（worker，已结束）：改 register')
  expect(text).toContain('要继续某个子代理（已结束的也可以）')
})

test('armed, a spawn from inside a subagent and a fork are not named in the handoff', async ($, on) => {
  world(on, 's-roster-skip', { CTX_MOD: '1' })
  await boot($)
  await armedWithFreshLedger($, '嵌套的派发和 fork 不进名单')
  expect(await spawn($, { parentAgentId: 'agent-parent' })).toEqual({ model: 'haiku', agentId: 'a1' })
  expect(await spawn($, { fork: true })).toEqual({ model: 'haiku', agentId: 'a1' })

  expect(await handoffOf($)).not.toContain('## 子代理')
})

test('armed, a spawn the engine refuses is not named, and the refusal reaches the caller as it was', async ($, on) => {
  const w = world(on, 's-roster-deny', { CTX_MOD: '1' })
  w.spawnAnswer = { deny: '这个子代理类型不允许' }
  await boot($)
  await armedWithFreshLedger($, '被拒的派发不进名单')
  expect(await spawn($, {})).toEqual({ deny: '这个子代理类型不允许' })

  expect(await handoffOf($)).not.toContain('## 子代理')
})

test('armed, a deferred tool loaded and used but never measured as a rebuild is not handed to the next one', async ($, on) => {
  const w = world(on, 's-loaded', { CTX_MOD: '1' })
  await boot($)
  await personRequest($, '把截图流程跑通', 'person-1')
  await callTool(
    $,
    ledger({ tool_use_id: 'ledger-1', task_id: 't1', title: '截图', status: 'in_progress', text: '在做', next_step: '截一张图' }),
  )
  await callTool($, { tool: 'ToolSearch', tool_use_id: 'tu-load', query: 'select:mcp__computer-use__screenshot,WebFetch' })
  // Two references and no text: the row is named by what it loaded, and keeps the list.
  await append($, {
    message: {
      type: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'tu-load',
          content: [
            { type: 'tool_reference', tool_name: 'mcp__computer-use__screenshot' },
            { type: 'tool_reference', tool_name: 'WebFetch' },
          ],
        },
      ],
    },
    door: 'tool-result',
    origin: { kind: 'tool', tool: 'ToolSearch' },
    uuid: 'row-load',
  })
  await callTool($, { tool: 'mcp__computer-use__screenshot', tool_use_id: 'tu-shot' })
  await toolResult($, 'tu-shot', 'row-shot', 'screen captured')
  await w.clock.settle()
  const shard = historyText(w, 1) ?? ''
  expect(shard).toContain('已加载：mcp__computer-use__screenshot、WebFetch')
  expect(shard).toContain('"loaded":["mcp__computer-use__screenshot","WebFetch"]')

  const result = await compact($, 'auto')
  const text = messagesOf(result)
    .map(message => message.text ?? '')
    .join('\n')
  // Loaded and used, but no model request measured a rebuild: nothing is advised.
  expect(text).not.toContain('加载时会重建缓存的延迟工具')
  expect(text).not.toContain('上个窗口加载并用过的延迟工具')
})

test('armed, a main-loop request that read far less right after a deferred load names that load in the handoff', async ($, on) => {
  const w = world(on, 's-rebuild', { CTX_MOD: '1' })
  await boot($)
  await armedWithFreshLedger($, '把截图流程跑通')
  // The first request carries 150006 tokens of context, all of it written to the cache.
  w.stepUsage = usageOf(6, 0, 150_000)
  expect((await step($, 0)).usage).toEqual(usageOf(6, 0, 150_000))
  await loadScreenshot($, 'tu-load')
  await callTool($, { tool: 'mcp__computer-use__screenshot', tool_use_id: 'tu-shot' })
  await toolResult($, 'tu-shot', 'row-shot', 'screen captured')
  // The next request reads 50714 of it and writes 117386 again: the load rebuilt the cache.
  w.stepUsage = usageOf(0, 50_714, 117_386)
  expect((await step($, 1)).usage).toEqual(usageOf(0, 50_714, 117_386))

  const text = await handoffOf($)
  expect(text).toContain('## 加载时会重建缓存的延迟工具')
  expect(text).toContain('- mcp__computer-use__*（上个窗口调用 1 次；上次加载后重写了约 11.7 万 token）')
  expect(text).not.toContain('上个窗口加载并用过的延迟工具')
})

test('a change in the answering model keeps a simultaneous cache rewrite out of the costly-tool measures', async ($, on) => {
  const w = world(on, 's-rebuild-model-change', { CTX_MOD: '1' })
  await boot($)
  await armedWithFreshLedger($, '把截图流程跑通')
  w.stepUsage = usageOf(6, 0, 150_000)
  await step($, 0)
  await loadScreenshot($, 'tu-load')
  await callTool($, { tool: 'mcp__computer-use__screenshot', tool_use_id: 'tu-shot' })
  await toolResult($, 'tu-shot', 'row-shot', 'screen captured')

  // The request hook still names Haiku, but the response reports Sonnet both times.
  w.stepUsage = { ...usageOf(0, 50_714, 117_386), model: 'sonnet' }
  await step($, 1)
  w.stepUsage = { ...usageOf(0, 50_714, 118_000), model: 'sonnet' }
  await step($, 2)

  expect(await handoffOf($)).not.toContain('加载时会重建缓存的延迟工具')
  expect([...w.files.keys()].some(path => path.includes('/costly/'))).toBe(false)
})

test('armed, a ToolSearch that would rebuild the cache is held back past the gate, and the second try goes through', async ($, on) => {
  const w = world(on, 's-gate', { CTX_MOD: '1' })
  // The table another session left beside the mod's directories: the session's directory is
  // HOME/.claude/ctx-mod/<id>, so the table sits one level up.
  w.readable.set(
    'C:/Users/someone/.claude/ctx-mod/costly.json',
    JSON.stringify({
      version: 1,
      groups: { 'mcp__computer-use__*': { write: 117_386, context: 150_006, at: Date.now() } },
    }),
  )
  await boot($)
  w.usage.tokens = 152_006

  const held = await callTool($, { tool: 'ToolSearch', tool_use_id: 'tu-gate-1', query: 'select:mcp__computer-use__screenshot' })
  expect(held.deny).toContain('先不加载：加载 mcp__computer-use__* 会让整段对话的缓存重建')
  // The refused call never reached the tool: the bottom's own answer is absent.
  expect(held.result).toBeUndefined()

  const again = await callTool($, { tool: 'ToolSearch', tool_use_id: 'tu-gate-2', query: 'select:mcp__computer-use__screenshot' })
  expect(again.deny).toBeUndefined()
  expect(again.result).toBe('the tool ran')
})

test('armed, a subagent request is passed through and never measured as the main loop', async ($, on) => {
  const w = world(on, 's-step-agent', { CTX_MOD: '1' })
  await boot($)
  await armedWithFreshLedger($, '子代理的请求不计入主循环')
  w.stepUsage = usageOf(6, 0, 150_000)
  await step($, 0)
  await loadScreenshot($, 'tu-load')
  // The subagent's request reads far less, but it is not this loop's cache: the load stays pending.
  w.stepUsage = usageOf(0, 50_714, 117_386)
  expect((await step($, 0, 'agent-7')).usage).toEqual(usageOf(0, 50_714, 117_386))
  // The main loop's next request reads nearly all of its context: no rebuild.
  w.stepUsage = usageOf(0, 150_000, 100)
  await step($, 1)
  await callTool($, { tool: 'mcp__computer-use__screenshot', tool_use_id: 'tu-shot' })
  await toolResult($, 'tu-shot', 'row-shot', 'screen captured')

  expect(await handoffOf($)).not.toContain('加载时会重建缓存的延迟工具')
})

test('armed, a prompt that is only the engine’s reminder is nobody’s request', async ($, on) => {
  const w = world(on, 's-injected', { CTX_MOD: '1' })
  await boot($)
  await append($, {
    message: {
      type: 'user',
      content: [{ type: 'text', text: '<system-reminder>引擎自己的开场</system-reminder>' }],
    },
    door: 'prompt',
    origin: { kind: 'composer' },
    uuid: 'row-1',
  })
  const booked = await callTool(
    $,
    ledger({ tool_use_id: 'l1', task_id: 't1', title: '工作', status: 'in_progress', text: '开始', next_step: '接着做' }),
  )
  // The entry is still booked, pointing at nothing: a session with no request on record must not lose its ledger.
  expect(booked.isError).not.toBe(true)
  await w.clock.settle()
  expect(requestRefs(w)).toEqual([0])
})

/** The request each booked entry points at, oldest first; 0 is "nothing on record". */
const requestRefs = (w: World): number[] =>
  (fileAt(w, 'ledger.jsonl') ?? '')
    .split('\n')
    .filter(line => line.trim() !== '')
    .map(line => (JSON.parse(line) as { request_ref: number }).request_ref)

/** Whether the one prompt before it was taken as a person's request: an entry booked now points at it. */
const bookable = async ($: Engine, w: World, id: string): Promise<boolean> => {
  const booked = await callTool(
    $,
    ledger({ tool_use_id: `l-${id}`, task_id: 't1', title: '工作', status: 'in_progress', text: '开始', next_step: '接着做' }),
  )
  expect(booked.isError).not.toBe(true)
  await w.clock.settle()

  return (requestRefs(w).at(-1) ?? 0) !== 0 && (historyText(w, 1) ?? '').includes('"isPerson":true')
}

const promptFrom = async ($: Engine, text: string, id: string, origin: { kind: string }): Promise<void> => {
  await append($, {
    message: { type: 'user', content: [{ type: 'text', text }] },
    door: 'prompt',
    origin,
    uuid: id,
  })
}

test('armed, a composer prompt that opens with a tag is still the person’s request', async ($, on) => {
  const w = world(on, 's-tag-person', { CTX_MOD: '1' })
  await boot($)
  await promptFrom($, '<task>把登录页的按钮改成蓝色</task>', 'row-tag', { kind: 'composer' })
  expect(await bookable($, w, 'tag')).toBe(true)
})

test('armed, a slash command typed in the composer is not a request', async ($, on) => {
  const w = world(on, 's-tag-command', { CTX_MOD: '1' })
  await boot($)
  await promptFrom($, '<command-name>/compact</command-name>', 'row-cmd', { kind: 'composer' })
  expect(await bookable($, w, 'cmd')).toBe(false)
})

test('armed, a tag-led prompt with no confirmed origin (an import) is not a request', async ($, on) => {
  const w = world(on, 's-tag-stray', { CTX_MOD: '1' })
  await boot($)
  await strayPrompt($, '<task>把登录页的按钮改成蓝色</task>', 'row-stray')
  expect(await bookable($, w, 'stray')).toBe(false)
})

test('armed, the mod’s own continuation note is not a request even from a confirmed origin', async ($, on) => {
  const w = world(on, 's-tag-own', { CTX_MOD: '1' })
  await boot($)
  await promptFrom($, 'ctx-mod：已换到新的上下文窗口，请继续。', 'row-own', { kind: 'composer' })
  expect(await bookable($, w, 'own')).toBe(false)
})

const SPAWN = '<relay from="coordinator" session="session_1" reason="spawn">\n  <note>先盘点可清理的东西，列清单等确认</note>\n</relay>'

test('armed, a coordinator’s hand-off is a task’s source but nobody’s request', async ($, on) => {
  const w = world(on, 's-relay', { CTX_MOD: '1' })
  await boot($)
  // The engine cannot name where a hand-off came from: it arrives `unclassified`, as a stray row does.
  await promptFrom($, SPAWN, 'row-relay', { kind: 'unclassified' })
  await callTool($, { tool: 'Glob', tool_use_id: 'tu-glob', pattern: '**/*.bak' })
  await toolResult($, 'tu-glob', 'row-glob', 'a.bak')

  // Booked before any person has spoken, by default and by name; a tool result is still refused.
  const first = await callTool(
    $,
    ledger({ tool_use_id: 'l-relay-1', task_id: 'cleanup', title: '清理', status: 'in_progress', text: '盘点中', next_step: '列清单' }),
  )
  expect(first.isError).not.toBe(true)
  const named = await callTool(
    $,
    ledger({ tool_use_id: 'l-relay-2', task_id: 'cleanup', title: '清理', status: 'in_progress', text: '盘点完', next_step: '列清单', request_ref: 1 }),
  )
  expect(named.isError).not.toBe(true)
  const wrong = await callTool(
    $,
    ledger({ tool_use_id: 'l-relay-3', task_id: 'cleanup', title: '清理', status: 'in_progress', text: 'x', next_step: '列清单', request_ref: 2 }),
  )
  expect(wrong.isError).toBe(true)
  expect(textOf(wrong)).toContain('不是真人请求')

  await w.clock.settle()
  expect(requestRefs(w)).toEqual([1, 1])
  const shard = historyText(w, 1) ?? ''
  expect(shard).toContain('"origin":"unclassified"')
  expect(shard).not.toContain('"isPerson":true')

  const handoff = await handoffOf($)
  expect(handoff).toContain('## 最近的用户请求\n无')
  expect(handoff).toContain('## 派发来的任务')
  expect(handoff).toContain('先盘点可清理的东西')
})

test('armed, /ctx-mod switch works in a session only a coordinator has spoken in', async ($, on) => {
  const w = world(on, 's-relay-switch', { CTX_MOD: '1' })
  await boot($)
  await promptFrom($, SPAWN, 'row-relay', { kind: 'projects-relay' })

  expect(await runCommand($, 'switch')).toContain('正在换到新窗口')
  await w.clock.advance(300)
  expect(w.runs).toContain('compact')
})

test('armed, a task notification filed as a prompt is neither a request nor a hand-off', async ($, on) => {
  const w = world(on, 's-notify-prompt', { CTX_MOD: '1' })
  await boot($)
  // As the engine files one with no delivery mark: the prompt door, its own origin.
  await promptFrom($, '<task-notification>\n<task-id>b0</task-id>\n<status>completed</status>\n</task-notification>', 'row-note', {
    kind: 'task-notification',
  })
  expect(await bookable($, w, 'note')).toBe(false)
  expect(requestRefs(w)).toEqual([0])
  const named = await callTool(
    $,
    ledger({ tool_use_id: 'l-note-2', task_id: 't1', title: '工作', status: 'in_progress', text: '继续', next_step: '接着做', request_ref: 1 }),
  )
  expect(named.isError).toBe(true)
  expect(await runCommand($, 'switch')).toContain('还没有可交接的内容')
})

test('armed, a thread’s wake is the person’s request only when a human wrote it', async ($, on) => {
  const wake = (from: string): string =>
    `<wake reason="mention">\n  <project id="chan_1" type="project">\n    <message trigger="true" from="${from}" trust="principal" id="cmsg_1" mention="true">删a吧</message>\n  </project>\n</wake>`

  const human = world(on, 's-wake-human', { CTX_MOD: '1' })
  await boot($)
  await promptFrom($, wake('human'), 'row-wake-h', { kind: 'bridge' })
  expect(await bookable($, human, 'wake-h')).toBe(true)
})

test('armed, a wake an agent’s message triggered is not a request', async ($, on) => {
  const w = world(on, 's-wake-agent', { CTX_MOD: '1' })
  await boot($)
  await promptFrom(
    $,
    '<wake reason="mention">\n  <project id="chan_1" type="project">\n    <message trigger="true" from="agent" id="cmsg_1" mention="true">进度如何</message>\n  </project>\n</wake>',
    'row-wake-a',
    { kind: 'bridge' },
  )
  expect(await bookable($, w, 'wake-a')).toBe(false)
})

test('armed, the handoff a window opens with is found by the compaction door', async ($, on) => {
  world(on, 's-handoff-door', { CTX_MOD: '1' })
  await boot($)
  await promptFrom($, '这是第 2 个窗口，上一个窗口的对话不在上下文里。下面是代码生成的交接信息。', 'row-handoff', { kind: 'plugin' })
  await promptFrom($, '把登录页的按钮改成蓝色', 'row-ask', { kind: 'composer' })

  const byDoor = textOf(await callTool($, history({ tool_use_id: 'hist-door', action: 'search', door: 'compaction' })))
  expect(byDoor).toContain('这是第 2 个窗口')
  expect(byDoor).toContain('<compaction>')
  expect(byDoor).not.toContain('按钮改成蓝色')

  // Not background: a plain search still lists it.
  const plain = textOf(await callTool($, history({ tool_use_id: 'hist-plain', action: 'search', query: '交接信息' })))
  expect(plain).toContain('这是第 2 个窗口')
})

test('armed, a queued_command typed mid-turn that opens with a tag is the person’s request', async ($, on) => {
  const w = world(on, 's-queued-tag', { CTX_MOD: '1' })
  await boot($)
  await $.prompt.submit({ text: '<task>先把登录页改了</task>', wait: false, origin: { kind: 'composer' } } as never)
  await otherDoor(
    $,
    'attachment',
    { type: 'attachment', name: 'queued_command', role: 'user', isMeta: true, content: [{ type: 'text', text: '用户在回合中追加：<task>先把登录页改了</task>' }] },
    'r-qt',
  )
  await w.clock.settle()
  expect(historyText(w, 1) ?? '').toContain('"isPerson":true')
  expect(await bookable($, w, 'qt')).toBe(true)
})

test('armed, a person’s prompt survives an injected head and the handoff drops it', async ($, on) => {
  world(on, 's-injected-2', { CTX_MOD: '1' })
  await boot($)
  await append($, {
    message: {
      type: 'user',
      content: [
        {
          type: 'text',
          text: '<system-reminder>引擎自己的开场</system-reminder>\n\n把登录页的按钮改成蓝色',
        },
      ],
    },
    door: 'prompt',
    origin: { kind: 'composer' },
    uuid: 'row-2',
  })
  await callTool(
    $,
    ledger({ tool_use_id: 'l1', task_id: 't1', title: '按钮', status: 'in_progress', text: '在做', next_step: '接着改' }),
  )
  const result = await compact($, 'auto')
  const text = messagesOf(result)
    .map(message => message.text ?? '')
    .join('\n')
  expect(text).toContain('把登录页的按钮改成蓝色')
  expect(text).not.toContain('引擎自己的开场')
})

test('armed, a prompt submitted as the person’s stays theirs when the stored row carries the engine’s opening', async ($, on) => {
  world(on, 's-injected-3', { CTX_MOD: '1' })
  await boot($)
  // The submission has no reminder, the stored row does: the match must strip it first.
  await $.prompt.submit({
    text: '把登录页的按钮改成蓝色',
    wait: false,
    origin: { kind: 'composer' },
  } as never)
  await append($, {
    message: {
      type: 'user',
      content: [
        {
          type: 'text',
          text: '<system-reminder>引擎自己的开场</system-reminder>\n\n把登录页的按钮改成蓝色',
        },
      ],
    },
    door: 'prompt',
    origin: { kind: 'unclassified' },
    uuid: 'row-3',
  })
  await callTool(
    $,
    ledger({ tool_use_id: 'l1', task_id: 't1', title: '按钮', status: 'in_progress', text: '在做', next_step: '接着改' }),
  )
  const result = await compact($, 'auto')
  const text = messagesOf(result)
    .map(message => message.text ?? '')
    .join('\n')
  expect(text).toContain('把登录页的按钮改成蓝色')
  expect(text).not.toContain('引擎自己的开场')
})

test('armed, an automatic compaction with a stale ledger keeps core and adds the handoff', async ($, on) => {
  const w = world(on, 's-stale', { CTX_MOD: '1' })
  await boot($)
  const result = await compact($, 'auto')
  expect(w.coreCompactions).toBe(1)
  const messages = messagesOf(result)
  expect(messages).toHaveLength(2)
  expect(messages[0]?.text).toBe('a summary')
})

test('armed, the turn after an approved switch runs the compact command', async ($, on) => {
  const w = world(on, 's-turn', { CTX_MOD: '1' })
  w.usage.tokens = 350_000
  await boot($)
  await armedWithFreshLedger($, '先看一眼上下文')
  const approved = await callTool($, { tool: 'mcp__ctx-mod__context', tool_use_id: 'ctx-1', action: 'new' })
  expect(textOf(approved)).toContain('已批准')
  await endTurn($, 'answer')
  expect(w.runs).toContain('compact')
})

test('armed, a compact that threw leaves the next tool call free', async ($, on) => {
  const w = world(on, 's-threw', { CTX_MOD: '1' })
  w.usage.tokens = 350_000
  w.runError = new Error('the compact command blew up')
  await boot($)
  await armedWithFreshLedger($, '先看一眼上下文')
  const approved = await callTool($, { tool: 'mcp__ctx-mod__context', tool_use_id: 'ctx-1', action: 'new' })
  expect(textOf(approved)).toContain('已批准')
  await endTurn($, 'answer')
  // The failure reached the mod (it logged it) rather than being swallowed below.
  expect(w.logs.join('\n')).toContain('turn.complete')
  const later = await callTool($, { tool: 'Read', tool_use_id: 'tu-after', file_path: '/work/b.ts' })
  expect(later.deny).toBeUndefined()
  expect(textOf(later)).toContain('the tool ran')
})

test('armed, session.end leaves the module state a later session must not inherit', async ($, on) => {
  const w = world(on, 's-first', { CTX_MOD: '1' })
  await boot($)
  await personRequest($, '旧窗口里的请求', 'person-1')
  await callTool(
    $,
    ledger({ tool_use_id: 'ledger-1', task_id: 't1', title: '工作', status: 'in_progress', text: '开始', next_step: '继续' }),
  )
  // An automatic compaction arms the next request's prefix, and no window ends after it.
  await compact($, 'auto')
  w.usage.tokens = 120_000
  await $.session.end({ sessionId: 's-first' } as never)

  w.sessionId = 's-second'
  await boot($)
  await callTool($, { tool: 'Read', tool_use_id: 'tu-1', file_path: '/work/a.ts' })
  // A row writes meta.json; no model step ran in the second session, so no prefix was sampled for it.
  await personRequest($, '新窗口里的请求', 'person-2')
  await w.clock.settle()
  const meta = fileAt(w, 'ctx-mod/s-second/meta.json')
  expect(meta).toBeDefined()
  expect((JSON.parse(meta ?? '{}') as { lastPrefix?: unknown }).lastPrefix).toBeNull()
})

/** The saved meta of the session; a person row is what makes the mod write it. */
const metaAfterRow = async ($: Engine, w: World, id: string): Promise<{ requestsSinceSwitch?: number; lastPrefix?: number | null }> => {
  await personRequest($, '落一行', id)
  await w.clock.settle()

  return JSON.parse(fileAt(w, `ctx-mod/${w.sessionId}/meta.json`) ?? '{}') as { requestsSinceSwitch?: number; lastPrefix?: number | null }
}

test('armed, one step with three ordinary tool calls is one request, not three', async ($, on) => {
  const w = world(on, 's-req-tools', { CTX_MOD: '1' })
  await boot($)
  w.stepUsage = null
  for (const n of [1, 2, 3]) await callTool($, { tool: 'Read', tool_use_id: `tu-r${n}`, file_path: `/work/${n}.ts` })
  expect((await metaAfterRow($, w, 'p-r0')).requestsSinceSwitch).toBe(0)
  await step($, 0, undefined, 'turn-req-tools')
  expect((await metaAfterRow($, w, 'p-r1')).requestsSinceSwitch).toBe(1)
})

test('armed, a text-only step counts as a request, with or without usage', async ($, on) => {
  const w = world(on, 's-req-text', { CTX_MOD: '1' })
  await boot($)
  w.stepUsage = null
  await step($, 0, undefined, 'turn-req-text')
  expect((await metaAfterRow($, w, 'p-t1')).requestsSinceSwitch).toBe(1)
  w.stepUsage = usageOf(6, 100, 0)
  await step($, 1, undefined, 'turn-req-text')
  expect((await metaAfterRow($, w, 'p-t2')).requestsSinceSwitch).toBe(2)
})

test('armed, a subagent step is not a request of the main loop', async ($, on) => {
  const w = world(on, 's-req-agent', { CTX_MOD: '1' })
  await boot($)
  await step($, 0, 'agent-7', 'turn-req-agent')
  await step($, 1, 'agent-7', 'turn-req-agent')
  expect((await metaAfterRow($, w, 'p-a1')).requestsSinceSwitch).toBe(0)
})

test('armed, the same turn and step index seen twice is counted once', async ($, on) => {
  const w = world(on, 's-req-twice', { CTX_MOD: '1' })
  await boot($)
  await step($, 0, undefined, 'turn-req-twice')
  await step($, 0, undefined, 'turn-req-twice')
  expect((await metaAfterRow($, w, 'p-w1')).requestsSinceSwitch).toBe(1)
  await step($, 1, undefined, 'turn-req-twice')
  expect((await metaAfterRow($, w, 'p-w2')).requestsSinceSwitch).toBe(2)
})

test('armed, the first step after a switch samples the prefix even when it calls no tool', async ($, on) => {
  const w = world(on, 's-req-prefix', { CTX_MOD: '1' })
  await boot($)
  await armedWithFreshLedger($, '换窗后第一步不调工具')
  await compact($, 'auto')
  w.stepUsage = usageOf(6, 0, 80_000)
  await step($, 0, undefined, 'turn-req-prefix')
  const meta = await metaAfterRow($, w, 'p-x1')
  // The handoff's own size comes off the 80006 the request carried.
  expect(typeof meta.lastPrefix).toBe('number')
  expect(meta.lastPrefix ?? 0).toBeGreaterThan(0)
  expect(meta.lastPrefix ?? 0).toBeLessThan(80_006)
  expect(meta.requestsSinceSwitch).toBe(1)
})

/** `/ctx-mod <args>`, as the composer runs the command. */
const runCommand = async ($: Engine, args?: string): Promise<string> => {
  const result = (await $.command.run({ command: 'ctx-mod', ...(args === undefined ? {} : { args }) } as never)) as {
    text?: string
  }

  return String(result.text ?? '')
}

test('armed, the conversation the mod never saw is imported when the session opens', async ($, on) => {
  const w = world(on, 's-old', { CTX_MOD: '1' })
  w.messages = [
    { role: 'user', text: '早先的请求：把解析器改严一点', toolUses: [] },
    { role: 'assistant', text: '已经改好了。', toolUses: [] },
  ]
  await boot($)
  await w.clock.settle()
  const found = await callTool($, history({ tool_use_id: 'hist-old', action: 'search', query: '解析器改严' }))
  expect(textOf(found)).toContain('早先的请求：把解析器改严一点')
  expect(historyText(w, 1)).toContain('把解析器改严')
})

test('armed, /ctx-mod switch answers at once and asks for the compaction on the clock', async ($, on) => {
  const w = world(on, 's-manual', { CTX_MOD: '1' })
  w.compactsOnRun = true
  await boot($)
  await personRequest($, '把解析器改严一点', 'person-1')

  expect(await runCommand($, 'switch')).toContain('正在换到新窗口')
  // Nothing may run inside the hook itself: the command runs on a timer.
  expect(w.runs).toEqual([])

  await w.clock.advance(300)
  expect(w.runs).toContain('compact')
  // The engine raises `session.compact` from inside the command it runs; this
  // suite's bottom cannot (see the note at the end of this file), so what the mod
  // shows here is its failure branch: the compaction is logged and the person is
  // told the window stayed as it was. The one-message answer the engine raises on
  // that compaction is the same path `session.compact` below exercises.
  expect(w.logs.join('\n')).toContain('command.run switch')
  expect(namesEndingWith(w, 'handoff-w002.md')).toHaveLength(0)
})

test('armed, a manual compaction keeps core’s summary and appends the handoff after it', async ($, on) => {
  const w = world(on, 's-manual-handoff', { CTX_MOD: '1' })
  await boot($)
  await personRequest($, '把解析器改严一点', 'person-1')
  await callTool(
    $,
    ledger({ tool_use_id: 'ledger-manual', task_id: 't1', title: '解析器', status: 'in_progress', text: '开始改', next_step: '接着做' }),
  )

  const answer = await compact($, 'manual')
  expect(w.coreCompactions).toBe(1)
  const messages = messagesOf(answer)
  expect(messages).toHaveLength(2)
  expect(messages[0]?.text).toBe('a summary')
  expect(String(messages[1]?.text)).toContain('把解析器改严一点')
  await w.clock.settle()
  expect(namesEndingWith(w, 'handoff-w002.md')).toHaveLength(1)
})

test('armed, a bare /ctx-mod still prints the status and switches nothing', async ($, on) => {
  const w = world(on, 's-bare', { CTX_MOD: '1' })
  await boot($)
  await personRequest($, '看看状态', 'person-1')

  expect(await runCommand($)).toContain('ctx-mod 已启用')
  await w.clock.advance(300)
  expect(w.runs).toEqual([])
})

test('armed, /ctx-mod switch with nothing to hand over changes no window', async ($, on) => {
  const w = world(on, 's-empty', { CTX_MOD: '1' })
  await boot($)

  expect(await runCommand($, 'switch')).toContain('还没有可交接的内容')
  await w.clock.advance(300)
  expect(w.runs).toEqual([])
  expect(namesEndingWith(w, 'handoff-w002.md')).toHaveLength(0)
})

// NOT RUNNABLE in this suite: the kit refuses `$.session.compact` from a test's
// own hook ("its hooks module does not call it (host rule; the scan lists no
// calls)"), so the bottom of `command.run` cannot raise the compaction the
// engine would raise after `/compact`. Item 11 is therefore asserted on
// `command.run` alone, above. The test is kept here for when the bottom can.
// test('armed, the compact the turn end ran is answered by the mod, not by core', async ($, on) => {
//   const w = world(on, 's-turn-answer', { CTX_MOD: '1' })
//   w.usage.tokens = 350_000
//   w.compactsOnRun = true
//   await boot($)
//   await armedWithFreshLedger($, '先看一眼上下文')
//   const approved = await callTool($, { tool: 'mcp__ctx-mod__context', tool_use_id: 'ctx-2', action: 'new' })
//   expect(textOf(approved)).toContain('已批准')
//   await endTurn($, 'answer')
//   expect(w.coreCompactions).toBe(0)
//   expect(messagesOf(w.answered ?? { skip: 'none' })).toHaveLength(1)
//   await w.clock.settle()
//   expect(namesEndingWith(w, 'handoff-w002.md')).toHaveLength(1)
// })


test('armed, an automatic compaction with a fresh ledger but nothing on disk goes to core for the summary', async ($, on) => {
  const w = world(on, 's-nodisk', { CTX_MOD: '1' })
  w.failWrites = true
  await boot($)
  await personRequest($, '把解析器改成严格的', 'person-1')
  const booked = await callTool(
    $,
    ledger({ tool_use_id: 'ledger-1', task_id: 't1', title: '解析器', status: 'in_progress', text: '开始改', next_step: '接上严格标志' }),
  )
  expect(textOf(booked)).toContain('没能写进磁盘')

  const messages = messagesOf(await compact($, 'auto'))
  expect(w.coreCompactions).toBe(1)
  expect(messages).toHaveLength(2)
  expect(messages[0]?.text).toBe('a summary')
  expect(String(messages[1]?.text)).toContain('把解析器改成严格的')
  expect(w.logs.join('\n')).toContain('not on disk')
  expect(w.logs.join('\n')).toContain('ctx-mod: write ')
})

test('armed, writes that failed and then recovered still allow the switch without a summary', async ($, on) => {
  const w = world(on, 's-recovered', { CTX_MOD: '1' })
  w.failWrites = true
  await boot($)
  await personRequest($, '把解析器改成严格的', 'person-1')
  await callTool(
    $,
    ledger({ tool_use_id: 'ledger-1', task_id: 't1', title: '解析器', status: 'in_progress', text: '开始改', next_step: '接上严格标志' }),
  )
  w.failWrites = false

  const messages = messagesOf(await compact($, 'auto'))
  expect(w.coreCompactions).toBe(0)
  expect(messages).toHaveLength(1)
  expect(String(messages[0]?.text)).toContain('把解析器改成严格的')
})


test('armed, a fresh ledger with 26 steps after it sends the summary back to core, and the handoff owns up to the gap', async ($, on) => {
  const w = world(on, 's-tail-26', { CTX_MOD: '1' })
  await boot($)
  await armedWithFreshLedger($, '把解析器改成严格的')
  for (let i = 0; i < 26; i += 1) {
    await callTool($, { tool: 'Bash', tool_use_id: `tu-${i}`, command: 'ls' })
    await toolResult($, `tu-${i}`, `row-${i}`, 'listing')
  }

  const messages = messagesOf(await compact($, 'auto'))
  expect(w.coreCompactions).toBe(1)
  expect(messages).toHaveLength(2)
  expect(messages[0]?.text).toBe('a summary')
  expect(String(messages[1]?.text)).toContain('26 个工具结果')
})

test('armed, a fresh ledger with 25 steps after it still switches without a summary', async ($, on) => {
  const w = world(on, 's-tail-25', { CTX_MOD: '1' })
  await boot($)
  await armedWithFreshLedger($, '把解析器改成严格的')
  for (let i = 0; i < 25; i += 1) {
    await callTool($, { tool: 'Bash', tool_use_id: `tu-${i}`, command: 'ls' })
    await toolResult($, `tu-${i}`, `row-${i}`, 'listing')
  }

  const messages = messagesOf(await compact($, 'auto'))
  expect(w.coreCompactions).toBe(0)
  expect(messages).toHaveLength(1)
  expect(String(messages[0]?.text)).toContain('25 个工具结果')
})


/** A session whose cache is cold and whose context is large: the next person prompt is held back. */
const goCold = async ($: Engine, w: World): Promise<void> => {
  // An ordinary first prompt, before the context is large and the cache has expired.
  await personRequest($, '先做点事', 'person-1')
  w.usage.tokens = 150_000
  // The mock clock does not move the time the mod reads, so the cache is cold by an expiry long past.
  w.keeper = { expiresAt: 1, lastActivityAt: 0, ttl: '1h', cachedPrefixTokens: 0, isEnabled: true, pausedReason: null, bridgePhase: 'idle' }
}

const sayWhileCold = async ($: Engine, text: string): Promise<unknown> =>
  await $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } } as never)

const isDropped = (result: unknown): boolean => typeof result === 'object' && result !== null && 'drop' in result

const heldLeft = (w: World): string[] => {
  const raw = fileAt(w, 'held.json')

  return raw === undefined ? [] : (JSON.parse(raw) as { items: { text: string }[] }).items.map(item => item.text)
}

test('a held prompt is submitted again after the switch, and nothing stays on disk', async ($, on) => {
  const w = world(on, 's-held-ok', { CTX_MOD: '1' })
  await boot($)
  await goCold($, w)
  const result = await sayWhileCold($, '换完再说')
  expect(isDropped(result)).toBe(true)
  expect(heldLeft(w)).toEqual(['换完再说'])

  await w.clock.advance(300)
  await w.clock.settle()
  expect(w.runs.filter(run => run === 'compact')).toHaveLength(1)
  expect(w.resubmits).toEqual(['换完再说'])
  expect(w.notices).toEqual([])
  expect(heldLeft(w)).toEqual([])
})

test('a cold cache holds another session\'s message too, and re-submits it framed as not the person\'s words', async ($, on) => {
  const w = world(on, 's-held-peer', { CTX_MOD: '1' })
  await boot($)
  await goCold($, w)
  const result = await $.prompt.submit({ text: '帮我看下这个 mod', wait: false, origin: { kind: 'peer' } } as never)
  expect(isDropped(result)).toBe(true)
  expect(heldLeft(w)).toEqual(['帮我看下这个 mod'])

  await w.clock.advance(300)
  await w.clock.settle()
  expect(w.runs.filter(run => run === 'compact')).toHaveLength(1)
  expect(w.resubmits).toHaveLength(1)
  expect(w.resubmits[0]).toContain('另一个会话发来的消息，不是用户本人的话')
  expect(w.resubmits[0]).toContain('帮我看下这个 mod')
  expect(w.resubmitAsUser).toEqual([false])
  expect(heldLeft(w)).toEqual([])
})

for (const [origin, label] of [
  [{ kind: 'task-notification' }, '后台任务的完成通知'],
  [{ kind: 'plugin', name: 'cache-keeper' }, '插件 cache-keeper 发来的消息'],
  [{ kind: 'plugin', name: 'delegate', asUser: true }, '插件 delegate 发来的消息'],
  [{ kind: 'unclassified' }, '来源不明的消息'],
  [{ kind: 'auto-continuation' }, '自动续跑的提示'],
  [{ kind: 'observer' }, '观察者发来的消息'],
  [{ kind: 'something-new' }, '来源为 something-new 的消息'],
] as const) {
  test(`a cold cache holds a ${origin.kind} message too and re-submits it framed under its origin`, async ($, on) => {
    const w = world(on, `s-held-${origin.kind}`, { CTX_MOD: '1' })
    await boot($)
    await goCold($, w)
    const result = await $.prompt.submit({ text: '后台跑完了', wait: false, origin } as never)
    expect(isDropped(result)).toBe(true)
    expect(heldLeft(w)).toEqual(['后台跑完了'])

    await w.clock.advance(300)
    await w.clock.settle()
    expect(w.runs.filter(run => run === 'compact')).toHaveLength(1)
    expect(w.resubmits).toHaveLength(1)
    expect(w.resubmits[0]).toContain(`换窗口前收到的${label}，不是用户本人的话`)
    expect(w.resubmitAsUser).toEqual([false])
    expect(heldLeft(w)).toEqual([])
  })
}

test('what this mod submits itself is never held, cold cache or not', async ($, on) => {
  const w = world(on, 's-held-ours', { CTX_MOD: '1' })
  await boot($)
  await goCold($, w)
  const result = await $.prompt.submit({ text: 'ctx-mod：已换到新的上下文窗口。', wait: false, origin: { kind: 'plugin', name: 'ctx-mod' } } as never)
  expect(isDropped(result)).toBe(false)
  expect(heldLeft(w)).toEqual([])
})

test('a backlog from mixed origins while cold asks for one compaction and goes in in order', async ($, on) => {
  const w = world(on, 's-held-mixed', { CTX_MOD: '1' })
  await boot($)
  await goCold($, w)
  expect(isDropped(await $.prompt.submit({ text: '额度重置了', wait: false, origin: { kind: 'plugin', name: 'cache-keeper' } } as never))).toBe(true)
  expect(isDropped(await $.prompt.submit({ text: '任务完成', wait: false, origin: { kind: 'task-notification' } } as never))).toBe(true)
  expect(isDropped(await sayWhileCold($, '我回来了'))).toBe(true)

  await w.clock.advance(300)
  await w.clock.settle()
  expect(w.runs.filter(run => run === 'compact')).toHaveLength(1)
  expect(w.resubmits).toHaveLength(3)
  expect(w.resubmits[0]).toContain('额度重置了')
  expect(w.resubmits[1]).toContain('任务完成')
  expect(w.resubmits[2]).toBe('我回来了')
  expect(w.resubmitAsUser).toEqual([false, false, true])
})

test('a backlog that arrives all at once after a restart asks for one compaction, every message delivered once in order', async ($, on) => {
  const w = world(on, 's-held-burst', { CTX_MOD: '1' })
  await boot($)
  await goCold($, w)
  const results = await Promise.all([
    $.prompt.submit({ text: '补发一', wait: false, origin: { kind: 'plugin', name: 'cache-keeper' } } as never),
    $.prompt.submit({ text: '补发二', wait: false, origin: { kind: 'task-notification' } } as never),
    $.prompt.submit({ text: '补发三', wait: false, origin: { kind: 'peer' } } as never),
    $.prompt.submit({ text: '补发四', wait: false, origin: { kind: 'unclassified' } } as never),
  ])
  expect(results.every(isDropped)).toBe(true)
  expect(results.filter(r => String((r as { drop?: unknown }).drop).includes('缓存已过期'))).toHaveLength(1)
  expect(heldLeft(w)).toEqual(['补发一', '补发二', '补发三', '补发四'])

  for (let i = 0; i < 3; i++) {
    await w.clock.advance(300)
    await w.clock.settle()
  }
  expect(w.runs.filter(run => run === 'compact')).toHaveLength(1)
  expect(w.resubmits.map(text => text.split('\n').pop())).toEqual(['补发一', '补发二', '补发三', '补发四'])
  expect(heldLeft(w)).toEqual([])
})

test('a manual switch asked for while a cold switch runs does not compact a second time', async ($, on) => {
  const w = world(on, 's-held-manual-race', { CTX_MOD: '1' })
  await boot($)
  await goCold($, w)
  expect(isDropped(await sayWhileCold($, '先说一句'))).toBe(true)
  expect(await runCommand($, 'switch')).toContain('已经在换窗口了')

  await w.clock.advance(300)
  await w.clock.settle()
  expect(w.runs.filter(run => run === 'compact')).toHaveLength(1)
  expect(w.resubmits).toEqual(['先说一句'])
})

test('a cold message that comes while a manual switch is pending waits for it instead of compacting again', async ($, on) => {
  const w = world(on, 's-held-after-manual', { CTX_MOD: '1' })
  await boot($)
  await goCold($, w)
  expect(await runCommand($, 'switch')).toContain('正在换到新窗口')
  const result = await sayWhileCold($, '换窗时到的')
  expect(String((result as { drop?: unknown }).drop)).toContain('排在后面')

  await w.clock.advance(300)
  await w.clock.settle()
  await w.clock.advance(300)
  await w.clock.settle()
  expect(w.runs.filter(run => run === 'compact')).toHaveLength(1)
  expect(w.resubmits).toEqual(['换窗时到的'])
  expect(heldLeft(w)).toEqual([])
})

test('a held message from the person still goes back as their own words', async ($, on) => {
  const w = world(on, 's-held-asuser', { CTX_MOD: '1' })
  await boot($)
  await goCold($, w)
  await sayWhileCold($, '我自己的话')
  await w.clock.advance(300)
  await w.clock.settle()
  expect(w.resubmits).toEqual(['我自己的话'])
  expect(w.resubmitAsUser).toEqual([true])
})

test('a re-submission another plugin drops tells the person, with the words, and clears the shelf', async ($, on) => {
  const w = world(on, 's-held-drop', { CTX_MOD: '1' })
  w.resubmit = 'drop'
  await boot($)
  await goCold($, w)
  await sayWhileCold($, '这句不能丢')
  await w.clock.advance(300)
  await w.clock.settle()

  expect(w.notices).toEqual(['ctx-mod：换窗口后没能重新提交你的消息，请重发：这句不能丢'])
  expect(heldLeft(w)).toEqual([])
})

test('a re-submission that throws tells the person the same way', async ($, on) => {
  const w = world(on, 's-held-throw', { CTX_MOD: '1' })
  w.resubmit = 'throw'
  await boot($)
  await goCold($, w)
  await sayWhileCold($, '抛错也不能丢')
  await w.clock.advance(300)
  await w.clock.settle()

  expect(w.notices).toEqual(['ctx-mod：换窗口后没能重新提交你的消息，请重发：抛错也不能丢'])
  expect(heldLeft(w)).toEqual([])
  expect(w.logs.join('\n')).toContain('prompt.submit resubmit')
})

test('a message longer than the notice limit is cut with a count of what is not shown', async ($, on) => {
  const w = world(on, 's-held-long', { CTX_MOD: '1' })
  w.resubmit = 'drop'
  await boot($)
  await goCold($, w)
  await sayWhileCold($, 'x'.repeat(20_050))
  await w.clock.advance(300)
  await w.clock.settle()

  expect(w.notices).toEqual([`ctx-mod：换窗口后没能重新提交你的消息，请重发：${'x'.repeat(20_000)}（后面还有 50 个字符没有显示）`])
})

test('a second message while the switch runs queues behind it: one compaction, two submissions in order', async ($, on) => {
  const w = world(on, 's-held-two', { CTX_MOD: '1' })
  await boot($)
  await goCold($, w)
  expect(isDropped(await sayWhileCold($, '第一句'))).toBe(true)
  const second = await sayWhileCold($, '第二句')
  expect(isDropped(second)).toBe(true)
  expect(String((second as { drop?: unknown }).drop)).toContain('排在后面')
  expect(heldLeft(w)).toEqual(['第一句', '第二句'])

  await w.clock.advance(300)
  await w.clock.settle()
  expect(w.runs.filter(run => run === 'compact')).toHaveLength(1)
  expect(w.resubmits).toEqual(['第一句', '第二句'])
  expect(heldLeft(w)).toEqual([])
})

test('a held message is not let in while the cache is cold: the compaction runs first, then it goes in once, in order', async ($, on) => {
  const w = world(on, 's-cold-order', { CTX_MOD: '1' })
  await boot($)
  await goCold($, w)
  const submitsBefore = w.submits.length

  expect(isDropped(await sayWhileCold($, '先压缩再说'))).toBe(true)
  // Held: the bottom has not seen the words, and nothing has been compacted yet.
  expect(w.submits).toHaveLength(submitsBefore)
  expect(w.timeline).toEqual([])
  expect(heldLeft(w)).toEqual(['先压缩再说'])

  await w.clock.advance(300)
  await w.clock.settle()
  // The compaction came first; the words went in afterwards, as the person's own, once.
  expect(w.timeline).toEqual(['run:compact', 'resubmit:先压缩再说'])
  expect(w.submits.filter(text => text === '先压缩再说')).toHaveLength(1)
  expect(heldLeft(w)).toEqual([])
})

test('two cold prompts in a row ask for one compaction and are delivered in the order they were typed', async ($, on) => {
  const w = world(on, 's-cold-two', { CTX_MOD: '1' })
  await boot($)
  await goCold($, w)
  const first = await sayWhileCold($, '第一条')
  const second = await sayWhileCold($, '第二条')

  expect(String((first as { drop?: unknown }).drop)).toContain('缓存已过期')
  expect(String((second as { drop?: unknown }).drop)).toContain('排在后面')
  expect(heldLeft(w)).toEqual(['第一条', '第二条'])

  await w.clock.advance(300)
  await w.clock.settle()
  expect(w.timeline).toEqual(['run:compact', 'resubmit:第一条', 'resubmit:第二条'])
  expect(w.runs.filter(run => run === 'compact')).toHaveLength(1)
  // The queue is free again: a cold prompt after the flow ended starts a new compaction of its own.
  expect(isDropped(await sayWhileCold($, '第三条'))).toBe(true)
  await w.clock.advance(300)
  await w.clock.settle()
  expect(w.timeline.slice(3)).toEqual(['run:compact', 'resubmit:第三条'])
})

test('when every re-submission is dropped each message comes back as a notice with its own words, in order, none lost', async ($, on) => {
  const w = world(on, 's-cold-drop-all', { CTX_MOD: '1' })
  w.resubmit = 'drop'
  await boot($)
  await goCold($, w)
  await sayWhileCold($, '甲：别丢')
  await sayWhileCold($, '乙：也别丢')
  await w.clock.advance(300)
  await w.clock.settle()

  expect(w.timeline).toEqual(['run:compact', 'resubmit:甲：别丢', 'resubmit:乙：也别丢'])
  expect(w.notices).toEqual([
    'ctx-mod：换窗口后没能重新提交你的消息，请重发：甲：别丢',
    'ctx-mod：换窗口后没能重新提交你的消息，请重发：乙：也别丢',
  ])
  expect(heldLeft(w)).toEqual([])
  expect(w.logs.join('\n')).toContain('the re-submitted prompt was dropped')
})

test('a held message that cannot be written down goes in as usual and no switch is asked for', async ($, on) => {
  const w = world(on, 's-held-nowrite', { CTX_MOD: '1' })
  await boot($)
  await goCold($, w)
  w.failWrites = true
  const result = await sayWhileCold($, '写不进盘')
  expect(isDropped(result)).toBe(false)
  expect(w.submits).toContain('写不进盘')
  await w.clock.advance(300)
  await w.clock.settle()
  expect(w.runs).toEqual([])
})

test('a cold cache holds a prompt from 80k of context', async ($, on) => {
  const w = world(on, 's-cold-80k', { CTX_MOD: '1' })
  await boot($)
  await goCold($, w)
  // 80k is where the cold rule starts: from it the window is worth switching.
  w.usage.tokens = 80_000
  expect(isDropped(await sayWhileCold($, '刚好到线'))).toBe(true)
  await w.clock.advance(300)
  await w.clock.settle()
  expect(w.timeline).toEqual(['run:compact', 'resubmit:刚好到线'])
})

test('a cold cache below 80k lets the prompt in: the switch would not pay', async ($, on) => {
  const w = world(on, 's-cold-79k', { CTX_MOD: '1' })
  await boot($)
  await personRequest($, '先做点事', 'person-1')
  w.usage.tokens = 79_999
  w.keeper = { expiresAt: 1, lastActivityAt: 0, ttl: '1h', cachedPrefixTokens: 0, isEnabled: true, pausedReason: null, bridgePhase: 'idle' }
  expect(isDropped(await sayWhileCold($, '差一点'))).toBe(false)
  expect(w.runs).toEqual([])
})

// ---- 重启后的第一次请求：引擎还没有上下文数字，用 cache-keeper 记下的前缀 ----

/** cache-keeper's published state, warm or cold, carrying a prefix of its own. */
const keeperWith = (cachedPrefixTokens: number, expiresAt: number): Record<string, unknown> => ({
  expiresAt,
  lastActivityAt: 0,
  ttl: '1h',
  cachedPrefixTokens,
  isEnabled: true,
  pausedReason: null,
  bridgePhase: 'idle',
})

/** A prompt carrying pasted images: the engine names their kind, never their bytes. */
const sayWithImage = async ($: Engine, text: string, count = 1): Promise<unknown> =>
  await $.prompt.submit({
    text,
    wait: false,
    origin: { kind: 'composer' },
    attachments: Array.from({ length: count }, () => ({ type: 'image', mediaType: 'image/png' })),
  } as never)

test('a restarted process with no fill of its own holds the prompt on the keeper prefix', async ($, on) => {
  const w = world(on, 's-restart-prefix', { CTX_MOD: '1' })
  await boot($)
  await personRequest($, '先做点事', 'person-1')
  // Nothing has asked the engine for a fill since the restart.
  w.usage.tokens = undefined
  w.keeper = keeperWith(238_000, 1)
  expect(isDropped(await sayWhileCold($, '重启后第一句'))).toBe(true)
  expect(heldLeft(w)).toEqual(['重启后第一句'])

  await w.clock.advance(300)
  await w.clock.settle()
  expect(w.timeline).toEqual(['run:compact', 'resubmit:重启后第一句'])
})

test('a restarted process whose cache is still warm is not held', async ($, on) => {
  const w = world(on, 's-restart-warm', { CTX_MOD: '1' })
  await boot($)
  await personRequest($, '先做点事', 'person-1')
  w.usage.tokens = undefined
  w.keeper = keeperWith(238_000, Date.now() + 3_600_000)
  expect(isDropped(await sayWhileCold($, '还在热的时候'))).toBe(false)
  await w.clock.advance(300)
  await w.clock.settle()
  expect(w.runs).toEqual([])
})

test('a keeper prefix below 80k lets a restarted process prompt in', async ($, on) => {
  const w = world(on, 's-restart-small', { CTX_MOD: '1' })
  await boot($)
  await personRequest($, '先做点事', 'person-1')
  w.usage.tokens = undefined
  w.keeper = keeperWith(79_999, 1)
  expect(isDropped(await sayWhileCold($, '差一点'))).toBe(false)
  await w.clock.advance(300)
  await w.clock.settle()
  expect(w.runs).toEqual([])
})

test('a held prompt that carried an image is re-submitted as text, and both sides are told what was lost', async ($, on) => {
  const w = world(on, 's-attach-cold', { CTX_MOD: '1' })
  await boot($)
  await goCold($, w)
  expect(isDropped(await sayWithImage($, '看图改一下'))).toBe(true)
  // The count and the kind sit on the shelf, so the re-submission can say what went missing.
  const held = JSON.parse(fileAt(w, 'held.json') ?? '{"items":[]}') as {
    items: { text: string; attachments?: { type: string; mediaType?: string }[] }[]
  }
  expect(held.items[0]?.attachments).toEqual([{ type: 'image', mediaType: 'image/png' }])

  await w.clock.advance(300)
  await w.clock.settle()
  expect(w.runs).toEqual(['compact'])
  // Only the words went back, with the note the model needs: no attachment is forged.
  expect(w.resubmits).toHaveLength(1)
  expect(w.resubmits[0]).toContain('看图改一下')
  expect(w.resubmits[0]).toContain('原本带了 1 个附件（图片）')
  expect(w.resubmits[0]).toContain('不要猜测附件里是什么')
  // The person is told to paste the image again.
  expect(w.notices).toEqual(['ctx-mod：这条消息带了 1 个图片/附件，换窗后只补发了文字，请重新粘贴附件'])
  expect(heldLeft(w)).toEqual([])
})

test('a held prompt whose images Claude saved hands their paths to the new window', async ($, on) => {
  const temp = 'C:/Users/someone/AppData/Local/Temp'
  const w = world(on, 's-image-found', { CTX_MOD: '1', TEMP: temp })
  await boot($)
  await goCold($, w)
  // The paste lands in this session's own directory, named after the working directory.
  const dir = `${temp}/claude/-work/s-image-found/images`
  const now = Date.now()
  w.dirs.set(dir, [
    { name: '56.webp', kind: 'file', size: 10, mtimeMs: now - 1_500 },
    { name: '57.png', kind: 'file', size: 10, mtimeMs: now - 1_000 },
    // Too old to be part of this paste.
    { name: '50.png', kind: 'file', size: 10, mtimeMs: now - 3_600_000 },
  ])
  expect(isDropped(await sayWithImage($, '看这两张', 2))).toBe(true)
  const held = JSON.parse(fileAt(w, 'held.json') ?? '{"items":[]}') as { items: { images?: string[] }[] }
  expect(w.logs.join('\n')).not.toContain('prompt.submit images')
  expect(held.items[0]?.images).toEqual([`${dir}/56.webp`, `${dir}/57.png`])

  await w.clock.advance(300)
  await w.clock.settle()
  expect(w.resubmits).toHaveLength(1)
  expect(w.resubmits[0]).toContain('用户原消息附了图片，已保存在：')
  expect(w.resubmits[0]).toContain(`${dir}/57.png`)
  expect(w.resubmits[0]).toContain('请用 Read 查看')
  expect(w.notices).toEqual(['ctx-mod：图片已按路径转交（2 张），不用重新粘贴'])
  expect(heldLeft(w)).toEqual([])
})

test('a paste with fewer files than the message attached is not guessed at', async ($, on) => {
  const temp = 'C:/Users/someone/AppData/Local/Temp'
  const w = world(on, 's-image-short', { CTX_MOD: '1', TEMP: temp })
  await boot($)
  await goCold($, w)
  // Two images were attached, but only one was ever written: handing that one over would
  // pass off half a paste as the whole of it.
  w.dirs.set(`${temp}/claude/-work/s-image-short/images`, [
    { name: '60.png', kind: 'file', size: 10, mtimeMs: Date.now() - 1_000 },
  ])
  expect(isDropped(await sayWithImage($, '看这两张', 2))).toBe(true)

  await w.clock.advance(300)
  await w.clock.settle()
  expect(w.resubmits).toHaveLength(1)
  expect(w.resubmits[0]).not.toContain('已保存在：')
  expect(w.resubmits[0]).toContain('原本带了 2 个附件（图片）')
  expect(w.notices).toEqual(['ctx-mod：这条消息带了 2 个图片/附件，换窗后只补发了文字，请重新粘贴附件'])
  expect(heldLeft(w)).toEqual([])
})

test('an image-carrying prompt with a warm cache goes in untouched', async ($, on) => {
  const w = world(on, 's-attach-warm', { CTX_MOD: '1' })
  await boot($)
  await personRequest($, '先做点事', 'person-1')
  w.usage.tokens = 150_000
  w.keeper = keeperWith(150_000, Date.now() + 3_600_000)
  expect(isDropped(await sayWithImage($, '看图'))).toBe(false)
  expect(w.submits.filter(text => text === '看图')).toHaveLength(1)
  await w.clock.advance(300)
  await w.clock.settle()
  expect(w.runs).toEqual([])
  expect(heldLeft(w)).toEqual([])
})

// ---- 冷换窗前消费 cache-keeper 的保活快照 ----

/** A snapshot as cache-keeper publishes one: when it answered, and what was still open. */
const snapshotOf = (at: number, entries: Record<string, unknown>[]): Record<string, unknown> => ({ at, entries })

const SNAPSHOT_ENTRY = {
  task_id: 'keepalive-task',
  title: '补记账本',
  status: 'in_progress',
  text: '保活时看到改了一半',
  next_step: '跑测试',
}

const ledgerText = (w: World): string => fileAt(w, 'ledger.jsonl') ?? ''

test('a cold switch books the keepalive snapshot before it compacts, and the handoff carries it', async ($, on) => {
  const w = world(on, 's-snap-book', { CTX_MOD: '1' })
  await boot($)
  await goCold($, w)
  w.snapshot = snapshotOf(Date.now(), [SNAPSHOT_ENTRY])
  await sayWhileCold($, '换完接着做')
  await w.clock.advance(300)
  await w.clock.settle()

  // Booked before the compaction ran, so the handoff that replaced the history named it.
  expect(w.ledgerAtCompact ?? '').toContain('keepalive-task')
  expect(w.ledgerAtCompact ?? '').toContain('保活快照：')
  expect(w.timeline).toEqual(['run:compact', 'resubmit:换完接着做'])
})

test('the same snapshot is consumed once: a second cold switch books nothing more', async ($, on) => {
  const w = world(on, 's-snap-once', { CTX_MOD: '1' })
  await boot($)
  await goCold($, w)
  w.snapshot = snapshotOf(Date.now(), [SNAPSHOT_ENTRY])
  await sayWhileCold($, '第一次')
  await w.clock.advance(300)
  await w.clock.settle()
  const afterFirst = ledgerText(w).split('\n').filter(line => line.trim() !== '').length

  await goCold($, w)
  await sayWhileCold($, '第二次')
  await w.clock.advance(300)
  await w.clock.settle()
  const afterSecond = ledgerText(w).split('\n').filter(line => line.trim() !== '').length
  expect(afterSecond).toBe(afterFirst)
})

test('a snapshot older than the last real main-thread request is not booked', async ($, on) => {
  const w = world(on, 's-snap-stale', { CTX_MOD: '1' })
  await boot($)
  await goCold($, w)
  // A real main-thread request has run since the keepalive answered.
  await step($, 0)
  // ...and that request too is an hour old by now, so the cache is cold again. Time cannot be moved
  // under the mod, so the session reopens from a meta.json whose last request is written back an hour.
  await w.clock.settle()
  const meta = JSON.parse(fileAt(w, `ctx-mod/${w.sessionId}/meta.json`) ?? '{}') as { lastRequestAt?: number }
  meta.lastRequestAt = (meta.lastRequestAt ?? Date.now()) - 3_600_000
  w.sessionId = `${w.sessionId}-later`
  w.readable.set(`${slashed(HOME)}/.claude/ctx-mod/${w.sessionId}/meta.json`, JSON.stringify(meta))
  await boot($)
  w.snapshot = snapshotOf(1, [SNAPSHOT_ENTRY])
  await sayWhileCold($, '换完再说')
  await w.clock.advance(300)
  await w.clock.settle()
  expect(ledgerText(w)).not.toContain('keepalive-task')
  expect(w.timeline).toEqual(['run:compact', 'resubmit:换完再说'])
})

test('an entry the ledger would refuse is skipped alone: the rest is booked and the switch goes on', async ($, on) => {
  const w = world(on, 's-snap-part', { CTX_MOD: '1' })
  await boot($)
  await goCold($, w)
  w.snapshot = snapshotOf(Date.now(), [
    // No next step, and in_progress: the ledger refuses this one on its own.
    { task_id: 'no-step', title: '没写下一步', status: 'in_progress', text: '进行中' },
    { task_id: 'blocked-one', title: '缺权限', status: 'blocked', text: '等授权' },
    SNAPSHOT_ENTRY,
  ])
  await sayWhileCold($, '换完再说')
  await w.clock.advance(300)
  await w.clock.settle()

  const booked = ledgerText(w)
  expect(booked).toContain('blocked-one')
  expect(booked).toContain('keepalive-task')
  expect(booked).not.toContain('no-step')
  expect(w.timeline).toEqual(['run:compact', 'resubmit:换完再说'])
})

test('no snapshot at all changes nothing about a cold switch', async ($, on) => {
  const w = world(on, 's-snap-none', { CTX_MOD: '1' })
  await boot($)
  await goCold($, w)
  await sayWhileCold($, '换完再说')
  await w.clock.advance(300)
  await w.clock.settle()
  expect(ledgerText(w)).toBe('')
  expect(w.timeline).toEqual(['run:compact', 'resubmit:换完再说'])
})

test('messages a former run left on the shelf are shown once, in order, not sent again', async ($, on) => {
  const w = world(on, 's-held-left', { CTX_MOD: '1' })
  w.readable.set(
    'C:/Users/someone/.claude/ctx-mod/s-held-left/held.json',
    JSON.stringify({ items: [{ id: 1, text: '旧的一句', at: 1 }, { id: 2, text: '旧的二句', at: 2 }] }),
  )
  await boot($)
  await personRequest($, '随便说点', 'person-1')
  await w.clock.settle()

  expect(w.notices).toEqual([
    'ctx-mod：上次换窗口时扣下的一条消息没有送达，请重发：旧的一句',
    'ctx-mod：上次换窗口时扣下的一条消息没有送达，请重发：旧的二句',
  ])
  expect(heldLeft(w)).toEqual([])
  expect(w.resubmits).toEqual([])
})

/** A row the engine files outside the three original doors. */
const otherDoor = async (
  $: Engine,
  door: string,
  message: Readonly<Record<string, unknown>>,
  id: string,
): Promise<unknown> => await append($, { message, door, origin: { kind: 'engine' }, uuid: id })

const searchHistory = async ($: Engine, e: Readonly<Record<string, unknown>>): Promise<string> =>
  textOf(await callTool($, history({ tool_use_id: 'hist-x', action: 'search', ...e })))

test('armed, rows from the other doors are filed with their door, and a notice is not', async ($, on) => {
  const w = world(on, 's-doors', { CTX_MOD: '1' })
  await boot($)
  await otherDoor($, 'delivery', { type: 'user', role: 'user', isMeta: true, content: [{ type: 'text', text: '子代理 a1 的结果：found-it' }] }, 'r-1')
  await otherDoor($, 'compaction', { type: 'user', role: 'user', content: [{ type: 'text', text: '压缩后的摘要 found-it' }] }, 'r-2')
  await otherDoor($, 'attachment', { type: 'attachment', name: 'nested_memory', role: 'user', content: [{ type: 'text', text: '背景记忆 found-it' }] }, 'r-3')
  await otherDoor($, 'notice', { type: 'system', name: 'local_command', content: [{ type: 'text', text: '本地命令 found-it' }] }, 'r-4')
  await otherDoor($, 'delivery', { type: 'user', role: 'user', content: [{ type: 'image', source: {} }, { type: 'image', source: {} }] }, 'r-5')
  await otherDoor($, 'delivery', { type: 'user', role: 'user', content: [] }, 'r-6')
  await w.clock.settle()

  const shard = historyText(w, 1) ?? ''
  expect(shard).toContain('"door":"delivery"')
  expect(shard).toContain('"door":"compaction"')
  expect(shard).toContain('"name":"nested_memory"')
  expect(shard).not.toContain('本地命令')
  expect(shard).toContain('[非文本内容：image×2]')
  expect(shard.trim().split('\n')).toHaveLength(4)

  const found = await searchHistory($, { query: 'found-it' })
  expect(found).toContain('<delivery>')
  expect(found).toContain('<compaction>')
  expect(found).not.toContain('背景记忆')
  expect(await searchHistory($, { query: 'found-it', door: 'attachment' })).toContain('背景记忆')
})

const styleText = (text: string): Readonly<Record<string, unknown>> => ({
  type: 'attachment',
  name: 'output_style',
  role: 'user',
  content: [{ type: 'text', text }],
})

const countOf = (text: string, needle: string): number => text.split(needle).length - 1

test('armed, a background attachment repeated unchanged in a window is filed once, and a changed body is filed again', async ($, on) => {
  const w = world(on, 's-bg-dedupe', { CTX_MOD: '1' })
  await boot($)
  await otherDoor($, 'attachment', styleText('BGSTYLE-A'), 'bg-1')
  await otherDoor($, 'attachment', styleText('BGSTYLE-A'), 'bg-2')
  await otherDoor($, 'attachment', styleText('BGSTYLE-A'), 'bg-3')
  await w.clock.settle()
  expect(countOf(historyText(w, 1) ?? '', 'BGSTYLE-A')).toBe(1)

  await otherDoor($, 'attachment', styleText('BGSTYLE-B'), 'bg-4')
  await w.clock.settle()
  const shard = historyText(w, 1) ?? ''
  expect(countOf(shard, 'BGSTYLE-A')).toBe(1)
  expect(countOf(shard, 'BGSTYLE-B')).toBe(1)

  // Back to the first body: it is not the last one filed any more, so it is a change.
  await otherDoor($, 'attachment', styleText('BGSTYLE-A'), 'bg-5')
  await w.clock.settle()
  expect(countOf(historyText(w, 1) ?? '', 'BGSTYLE-A')).toBe(2)
})

test('armed, the same background body is filed again the first time it shows in a new window', async ($, on) => {
  const w = world(on, 's-bg-window', { CTX_MOD: '1' })
  await boot($)
  await personRequest($, '把解析器改严一点', 'person-bg')
  await otherDoor($, 'attachment', styleText('BGSTYLE-W'), 'bg-w1')
  await compact($, 'auto')
  await w.clock.settle()
  expect(namesEndingWith(w, 'handoff-w002.md')).toHaveLength(1)

  await otherDoor($, 'attachment', styleText('BGSTYLE-W'), 'bg-w2')
  await otherDoor($, 'attachment', styleText('BGSTYLE-W'), 'bg-w3')
  await w.clock.settle()
  expect(countOf(historyText(w, 1) ?? '', 'BGSTYLE-W')).toBe(1)
  expect(countOf(historyText(w, 2) ?? '', 'BGSTYLE-W')).toBe(1)
})

test('armed, only background rows are deduplicated: identical deliveries are all filed', async ($, on) => {
  const w = world(on, 's-bg-delivery', { CTX_MOD: '1' })
  await boot($)
  const delivery = { type: 'user', role: 'user', isMeta: true, content: [{ type: 'text', text: 'DELIVERED-SAME' }] }
  await otherDoor($, 'delivery', delivery, 'd-1')
  await otherDoor($, 'delivery', delivery, 'd-2')
  await w.clock.settle()
  expect(countOf(historyText(w, 1) ?? '', 'DELIVERED-SAME')).toBe(2)
})

test('armed, a message typed mid-turn that arrives as a queued_command is the person’s own request', async ($, on) => {
  const w = world(on, 's-queued', { CTX_MOD: '1' })
  await boot($)
  await $.prompt.submit({ text: '等一下，先把登录页改了', wait: false, origin: { kind: 'composer' } } as never)
  await otherDoor(
    $,
    'attachment',
    { type: 'attachment', name: 'queued_command', role: 'user', isMeta: true, content: [{ type: 'text', text: '用户在回合中追加：等一下，先把登录页改了' }] },
    'r-q',
  )
  // The words are the person's own in the row, not the engine's wrapper around them.
  await w.clock.settle()
  const shard = historyText(w, 1) ?? ''
  expect(shard).toContain('"isPerson":true')
  expect(shard).toContain('"name":"queued_command"')
  expect(shard).not.toContain('用户在回合中追加')
  const booked = await callTool(
    $,
    ledger({ tool_use_id: 'ledger-q', task_id: 't1', title: '登录页', status: 'in_progress', text: '开始', next_step: '接着做' }),
  )
  expect(booked.isError).toBeUndefined()
})

test('armed, a mid-turn message the engine files under the delivery door is the person’s own request', async ($, on) => {
  const w = world(on, 's-queued-delivery', { CTX_MOD: '1' })
  await boot($)
  await $.prompt.submit({ text: '等一下，先把登录页改了', wait: false, origin: { kind: 'sdk' } } as never)
  // The wrapper as a real session carried it.
  const wrapped =
    '<system-reminder>\nThe user sent a new message while you were working:\n等一下，先把登录页改了\n\n' +
    'This is how Claude Code surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, ' +
    'rather than as a separate conversation turn. Address the message above as you continue this turn.\n</system-reminder>'
  await otherDoor(
    $,
    'delivery',
    { type: 'attachment', name: 'queued_command', role: 'user', isMeta: true, content: [{ type: 'text', text: wrapped }] },
    'r-qd',
  )
  await w.clock.settle()
  const rows = (historyText(w, 1) ?? '')
    .split('\n')
    .filter(line => line.includes('"name":"queued_command"'))
    .map(line => JSON.parse(line) as { isPerson?: boolean; door?: string; text?: string })
  expect(rows).toHaveLength(1)
  expect(rows[0]?.isPerson).toBe(true)
  expect(rows[0]?.door).toBe('delivery')
  expect(rows[0]?.text).toBe('等一下，先把登录页改了')
})

test('armed, a queued_command that matches no submitted words is an ordinary row', async ($, on) => {
  const w = world(on, 's-queued-other', { CTX_MOD: '1' })
  await boot($)
  await otherDoor(
    $,
    'attachment',
    { type: 'attachment', name: 'queued_command', role: 'user', content: [{ type: 'text', text: '<task-notification>子代理 a2 完成</task-notification>' }] },
    'r-n',
  )
  await w.clock.settle()
  const shard = historyText(w, 1) ?? ''
  expect(shard).toContain('task-notification')
  expect(shard).not.toContain('isPerson')
  const booked = await callTool(
    $,
    ledger({ tool_use_id: 'ledger-n', task_id: 't1', title: '工作', status: 'in_progress', text: '开始', next_step: '接着做' }),
  )
  expect(booked.isError).not.toBe(true)
  await w.clock.settle()
  expect(requestRefs(w)).toEqual([0])
})

test('armed, an Agent task and a long command are kept whole and read back with field input', async ($, on) => {
  const w = world(on, 's-args', { CTX_MOD: '1' })
  await boot($)
  const task = `请逐个检查 src 下的文件。\n${'细节说明。'.repeat(120)}\n最后汇报 only-in-the-task-text。`
  await callTool($, { tool: 'Agent', tool_use_id: 'tu-agent', prompt: task, description: '检查文件', subagent_type: 'explorer' })
  await toolResult($, 'tu-agent', 'row-a', '子代理已启动')
  const command = `echo ${'y'.repeat(400)} && echo only-in-the-command`
  await callTool($, { tool: 'Bash', tool_use_id: 'tu-bash', command })
  await toolResult($, 'tu-bash', 'row-b', 'ok')
  await w.clock.settle()

  const agent = textOf(await callTool($, history({ tool_use_id: 'hist-a', action: 'read', seq: 1, field: 'input' })))
  expect(agent).toContain(task)
  expect(agent).toContain('subagent_type: explorer')
  expect(agent).not.toContain('tool_use_id')
  const bash = textOf(await callTool($, history({ tool_use_id: 'hist-b', action: 'read', seq: 2, field: 'input' })))
  expect(bash).toContain('only-in-the-command')
  expect(await searchHistory($, { query: 'only-in-the-task-text' })).toContain('#1 w1 tool [Agent]')
  expect(historyText(w, 1)).toContain('"callId":"tu-agent"')
})

test('armed, a tool result with an image leaves a note in the row', async ($, on) => {
  const w = world(on, 's-image', { CTX_MOD: '1' })
  await boot($)
  await callTool($, { tool: 'Read', tool_use_id: 'tu-img', file_path: '/work/a.png' })
  await append($, {
    message: { type: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-img', content: [{ type: 'text', text: '图片说明' }, { type: 'image', source: {} }] }] },
    door: 'tool-result',
    origin: { kind: 'tool', tool: 'Read' },
    uuid: 'row-img',
  })
  await w.clock.settle()
  expect(historyText(w, 1)).toContain('[非文本内容：image×1]')
})

test('armed, the engine messages after the last recorded one are filed when the session opens again', async ($, on) => {
  const w = world(on, 's-tail', { CTX_MOD: '1' })
  const dir = 'C:/Users/someone/.claude/ctx-mod/s-tail'
  w.readable.set(
    `${dir}/history-w001.jsonl`,
    `${JSON.stringify({ seq: 1, uuid: 'u1', ts: 1, window: 1, role: 'user', isPerson: true, text: '把解析器改严一点，错误信息也要换掉' })}\n`,
  )
  w.messages = [
    { role: 'user', text: '把解析器改严一点，错误信息也要换掉', toolUses: [] },
    { role: 'assistant', text: '停用期间做的回答', toolUses: [] },
  ]
  await boot($)
  await w.clock.settle()
  expect(w.logs.some(line => line.includes('补录了 1 条'))).toBe(true)
  expect(await searchHistory($, { query: '停用期间做的回答' })).toContain('#2 w1 assistant')
})
/** The roster rows as the session meta.json holds them. */
const rosterRows = (w: World): Record<string, unknown>[] =>
  (JSON.parse(fileAt(w, `ctx-mod/${w.sessionId}/meta.json`) ?? '{}') as { roster?: Record<string, unknown>[] }).roster ?? []

/** A subagent that spawned, made one large request and ended, `idleMs` ago. */
const endedBigAgent = async ($: Engine, w: World, idleMs: number, spawnExtra: Record<string, unknown> = {}): Promise<void> => {
  await boot($)
  await spawn($, spawnExtra)
  w.stepUsage = usageOf(500, 150_000, 40_000)
  await step($, 1, 'a1', 'turn-sub')
  await endSubagentTurn($, 'a1')
  await ageAgents($, w, idleMs)
}

const HOURS = 3_600_000

/**
 * Time cannot be moved under the mod (it stamps with Date.now), so a test ages the subagent the way the
 * real-engine check does: the roster row in meta.json is written back with an earlier lastActiveAt and
 * the conversation reopens under a new session id that reads it.
 */
const ageAgents = async ($: Engine, w: World, ms: number): Promise<void> => {
  await w.clock.settle()
  const meta = JSON.parse(fileAt(w, `ctx-mod/${w.sessionId}/meta.json`) ?? '{}') as { roster?: Record<string, number>[] }
  for (const row of meta.roster ?? []) row.lastActiveAt = (row.lastActiveAt ?? 0) - ms
  w.sessionId = `${w.sessionId}-later`
  w.readable.set(`${slashed(HOME)}/.claude/ctx-mod/${w.sessionId}/meta.json`, JSON.stringify(meta))
  await boot($)
}

test('a subagent own steps and end fill its roster row with lastActiveAt and contextTokens', async ($, on) => {
  const w = world(on, 's-cold-row', { CTX_MOD: '1' })
  await endedBigAgent($, w, 0)
  w.sessionId = 's-cold-row'
  const row = rosterRows(w)[0]
  expect(row?.contextTokens).toBe(190_500)
  expect(row?.ended).toBe(true)
  expect(typeof row?.lastActiveAt).toBe('number')
})

test('SendMessage to an ended, cold, large subagent is denied once and goes through when repeated', async ($, on) => {
  const w = world(on, 's-cold-deny', { CTX_MOD: '1' })
  await endedBigAgent($, w, 3 * HOURS, { name: 'scout' })
  const send = { tool: 'SendMessage', tool_use_id: 'sm-1', to: 'a1', message: '再查一遍' }
  const first = await callTool($, send)
  expect(String(first.deny)).toContain('闲置 3 小时')
  expect(String(first.deny)).toContain('19.1 万')
  expect(String(first.deny)).toContain('原样再发一次')

  const second = await callTool($, { ...send, tool_use_id: 'sm-2' })
  expect(second.deny).toBeUndefined()
  expect(second.result).toBe('the tool ran')
  expect(rosterRows(w)[0]?.ended).toBeUndefined()
})

test('SendMessage by the agent name is held back the same way', async ($, on) => {
  const w = world(on, 's-cold-name', { CTX_MOD: '1' })
  await endedBigAgent($, w, 3 * HOURS, { name: 'scout' })
  const first = await callTool($, { tool: 'SendMessage', tool_use_id: 'sm-1', to: 'scout', message: 'x' })
  expect(String(first.deny)).toContain('scout')
})

test('SendMessage to a hot subagent, or one the roster lacks, is not held back', async ($, on) => {
  const w = world(on, 's-cold-pass', { CTX_MOD: '1' })
  await endedBigAgent($, w, 20 * 60_000)
  const hot = await callTool($, { tool: 'SendMessage', tool_use_id: 'sm-1', to: 'a1', message: 'x' })
  expect(hot.deny).toBeUndefined()
  const unknown = await callTool($, { tool: 'SendMessage', tool_use_id: 'sm-2', to: 'stranger', message: 'x' })
  expect(unknown.deny).toBeUndefined()
  expect(unknown.result).toBe('the tool ran')
})

test('SendMessage to a cold subagent whose last request was small is not held back', async ($, on) => {
  const w = world(on, 's-cold-small', { CTX_MOD: '1' })
  await boot($)
  await spawn($, {})
  w.stepUsage = usageOf(500, 10_000, 2_000)
  await step($, 1, 'a1', 'turn-sub')
  await endSubagentTurn($, 'a1')
  await ageAgents($, w, 3 * HOURS)
  const sent = await callTool($, { tool: 'SendMessage', tool_use_id: 'sm-1', to: 'a1', message: 'x' })
  expect(sent.deny).toBeUndefined()
})

test('armed, the handoff tells how long an ended subagent has been idle and that its cache is cold', async ($, on) => {
  const w = world(on, 's-cold-handoff', { CTX_MOD: '1' })
  await boot($)
  await spawn($, {})
  w.stepUsage = usageOf(500, 150_000, 40_000)
  await step($, 1, 'a1', 'turn-sub')
  await endSubagentTurn($, 'a1')
  await ageAgents($, w, 3 * HOURS)
  await armedWithFreshLedger($, '交接里写出子代理缓存')
  const text = await handoffOf($)
  expect(text).toContain('- a1（worker，已结束；闲置 3 小时，缓存已冷，约 19.1 万 token）：改 register')
})

// ── CLAUDE.md moved to the end of the system prompt ──

/** The claudeMd block is the files' whole rendering: the announcement and each file's contents. */
const RENDERED = 'Codebase and user instructions are shown below.\n\nContents of CLAUDE.md:\n\nthe rules'
const FILE = { path: 'C:/Users/someone/.claude/CLAUDE.md', kind: 'user', content: 'the rules' }
const CORE_SECTIONS = [{ id: 'core:intro', text: 'You are Claude Code.', scope: 'shared' as const }]

/** The bottoms of the two events: core's context blocks with its files, and core's system prompt. */
const promptBottoms = (on: On, files: readonly typeof FILE[] = [FILE]): void => {
  on('prompt.context', () => ({
    blocks: [
      { name: 'claudeMd', text: RENDERED },
      { name: 'userEmail', text: 'a@b.c' },
    ],
    instructionFiles: files,
  }) as never)
  on('prompt.compose', () => ({ sections: CORE_SECTIONS }))
}

const MAIN_TRAITS = ['lean', 'print', 'skills'] as const

const composeIds = async ($: Engine, traits: readonly string[] = MAIN_TRAITS): Promise<{ id: string; text: string }[]> =>
  (await $.prompt.compose({ model: 'claude-haiku-5-5', promptModel: 'claude-haiku-5-5', tools: [], outputStyle: null, surfaces: [], traits } as never)).sections.map(s => ({ id: s.id, text: s.text }))

const contextNames = async ($: Engine, files: readonly typeof FILE[] = [FILE]): Promise<string[]> =>
  ((await $.prompt.context({ blocks: [], instructionFiles: files } as never)) as unknown as { blocks: readonly { name: string }[] }).blocks.map(b => b.name)

/** Where the mod keeps the rendered files for the next process, once it wrote them. */
const storedPath = (w: World): string | undefined => [...w.files.keys()].find(path => path.includes('/.claude/ctx-mod/claude-md/'))

test('armed, the first process stores the files and keeps them in the message', async ($, on) => {
  const w = world(on, 's-md-first', { CTX_MOD: '1' })
  promptBottoms(on)
  await boot($)
  expect((await composeIds($)).map(s => s.id)).toEqual(['core:intro', 'ctx-mod:context'])
  expect(await contextNames($)).toEqual(['claudeMd', 'userEmail'])
  const path = storedPath(w)
  expect(path?.startsWith(`${slashed(HOME)}/.claude/ctx-mod/claude-md/`)).toBe(true)
  expect(w.files.get(path ?? '')).toBe(RENDERED)
})

test('armed, the next process closes the main system prompt with the stored files and drops the message copy', async ($, on) => {
  const w = world(on, 's-md-next', { CTX_MOD: '1' })
  promptBottoms(on)
  await boot($)
  await composeIds($)
  await contextNames($)
  const path = storedPath(w) ?? ''
  w.readable.set(path, RENDERED)
  w.files.clear()
  await boot($)
  const sections = await composeIds($)
  expect(sections.map(s => s.id)).toEqual(['core:intro', 'ctx-mod:claude-md', 'ctx-mod:context'])
  expect(sections[1]?.text).toBe(RENDERED)
  expect(await contextNames($)).toEqual(['userEmail'])
  // A side analysis prompt carries no files.
  expect((await composeIds($, ['lean', 'analysis'])).map(s => s.id)).toEqual(['core:intro', 'ctx-mod:context'])
  // Nothing changed, so nothing is written again.
  expect(storedPath(w)).toBeUndefined()
})

test('armed, files changed since the last process stay in the message and are stored again', async ($, on) => {
  const w = world(on, 's-md-changed', { CTX_MOD: '1' })
  promptBottoms(on)
  await boot($)
  await contextNames($)
  const path = storedPath(w) ?? ''
  w.readable.set(path, 'an older text')
  w.files.clear()
  await boot($)
  expect((await composeIds($)).map(s => s.id)).toEqual(['core:intro', 'ctx-mod:claude-md', 'ctx-mod:context'])
  expect(await contextNames($)).toEqual(['claudeMd', 'userEmail'])
  expect(w.files.get(path)).toBe(RENDERED)
})

test('armed, with no instruction files nothing moves or is stored', async ($, on) => {
  const w = world(on, 's-md-empty', { CTX_MOD: '1' })
  promptBottoms(on, [])
  await boot($)
  expect((await composeIds($)).map(s => s.id)).toEqual(['core:intro', 'ctx-mod:context'])
  expect(await contextNames($, [])).toEqual(['claudeMd', 'userEmail'])
  expect(storedPath(w)).toBeUndefined()
})

test('armed with CTX_MOD_CLAUDEMD_TO_SYSTEM=0, the files are left alone', async ($, on) => {
  const w = world(on, 's-md-off', { CTX_MOD: '1', CTX_MOD_CLAUDEMD_TO_SYSTEM: '0' })
  promptBottoms(on)
  await boot($)
  expect((await composeIds($)).map(s => s.id)).toEqual(['core:intro', 'ctx-mod:context'])
  expect(await contextNames($)).toEqual(['claudeMd', 'userEmail'])
  expect(storedPath(w)).toBeUndefined()
})

test('with CTX_MOD unset, the files are left alone', async ($, on) => {
  const w = world(on, 's-md-unset')
  promptBottoms(on)
  await boot($)
  expect((await composeIds($)).map(s => s.id)).toEqual(['core:intro'])
  expect(await contextNames($)).toEqual(['claudeMd', 'userEmail'])
  expect(storedPath(w)).toBeUndefined()
})

// ── process-stable attachments moved into the end of the system prompt ──

/** Core's side of prompt.attachment: the text as the engine rendered it. */
const attachmentBottom = (on: On): void => {
  on('prompt.attachment', (_$, e) => ({ text: e.text }))
}

/** One attachment as a request carries it; agentId makes it a subagent's. */
const attach = async ($: Engine, type: string, text: string, agentId?: string): Promise<string | null> => {
  const input: Record<string, unknown> = { type, text, origin: { kind: 'engine' } }
  if (agentId !== undefined) input.agentId = agentId

  return ((await $.prompt.attachment(input as never)) as { text: string | null }).text
}

const attachmentText = (sections: readonly { id: string; text: string }[]): string | undefined =>
  sections.find(section => section.id === 'ctx-mod:attachments')?.text

/** The working directory key the archives use, as the mod derives it. */
const cwdKeyOf = (cwd: string): string => {
  let hash = 5381
  for (const char of cwd.replaceAll('\\', '/').toLowerCase()) hash = ((hash * 33) ^ char.charCodeAt(0)) >>> 0

  return hash.toString(16).padStart(8, '0')
}

/** Where the mod keeps this session's attachments for the next process, once it wrote them. */
const storedAttachmentsPath = (w: World): string | undefined =>
  [...w.files.keys()].find(path => path.includes('/.claude/ctx-mod/attachments/') && !path.includes('/attachments/shared/'))

/** Where the mod keeps the working directory's shared attachments, once it wrote them. */
const sharedAttachmentsPath = (w: World): string | undefined =>
  [...w.files.keys()].find(path => path.includes('/.claude/ctx-mod/attachments/shared/'))

/** One process that sees these attachments, leaving their archive where the next process reads it. */
const archiveFrom = async (
  $: Engine,
  on: On,
  w: World,
  texts: readonly (readonly [string, string])[],
): Promise<string> => {
  attachmentBottom(on)
  await boot($)
  for (const [type, text] of texts) await attach($, type, text)
  const path = storedAttachmentsPath(w)
  if (path === undefined) throw new Error('the attachments were not stored')
  // The next process sees the same disk: this session's archive and the shared one.
  for (const [file, text] of [...w.files]) {
    if (file.includes('/.claude/ctx-mod/attachments/')) w.readable.set(file, text)
  }
  w.files.clear()

  return path
}

test('armed, the first window keeps every attachment in the message and adds no section', async ($, on) => {
  const w = world(on, 's-at-first', { CTX_MOD: '1' })
  promptBottoms(on)
  attachmentBottom(on)
  await boot($)
  expect((await composeIds($)).map(s => s.id)).toEqual(['core:intro', 'ctx-mod:context'])
  expect(await attach($, 'environment', 'ENV')).toBe('ENV')
  expect(await attach($, 'date', 'DATE')).toBe('DATE')
  // Nothing was seen when the first prompt was composed, so nothing moved.
  expect((await composeIds($)).map(s => s.id)).toEqual(['core:intro', 'ctx-mod:context'])
})

test('after a window switch the whitelisted attachments move into the prompt and leave the message', async ($, on) => {
  const w = world(on, 's-at-switch', { CTX_MOD: '1' })
  promptBottoms(on)
  attachmentBottom(on)
  await boot($)
  await personRequest($, '把解析器改严一点', 'person-1')
  // The same text twice is kept once; two deltas of one type are both kept.
  expect(await attach($, 'environment', 'ENV')).toBe('ENV')
  expect(await attach($, 'environment', 'ENV')).toBe('ENV')
  expect(await attach($, 'skill_listing', 'SKILL-A')).toBe('SKILL-A')
  expect(await attach($, 'skill_listing', 'SKILL-B')).toBe('SKILL-B')
  expect(await attach($, 'language', 'LANG')).toBe('LANG')
  expect(await attach($, 'date', 'DATE')).toBe('DATE')

  await compact($, 'manual')
  const sections = await composeIds($)
  expect(sections.map(s => s.id)).toEqual(['core:intro', 'ctx-mod:attachments', 'ctx-mod:context'])
  // Only the shared types move; the environment is the session's own.
  expect(attachmentText(sections)).toBe('SKILL-A\n\nSKILL-B\n\nLANG')
  expect(attachmentText(sections)).not.toContain('ENV')

  // A shared text the prompt carries is no longer read from the message.
  expect(await attach($, 'skill_listing', 'SKILL-A')).toBeNull()
  expect(await attach($, 'language', 'LANG')).toBeNull()
  // A type outside the shared set stays in the message.
  expect(await attach($, 'environment', 'ENV')).toBe('ENV')
  expect(await attach($, 'date', 'DATE')).toBe('DATE')
  // A shared type whose text changed stays, and the next prompt carries it.
  expect(await attach($, 'skill_listing', 'SKILL-C')).toBe('SKILL-C')
  expect(attachmentText(await composeIds($))).toBe('SKILL-A\n\nSKILL-B\n\nSKILL-C\n\nLANG')
  expect(await attach($, 'skill_listing', 'SKILL-C')).toBeNull()
})

test('after a window switch only the shared types enter the prompt, and the session’s own stay in the message', async ($, on) => {
  const w = world(on, 's-at-own', { CTX_MOD: '1' })
  promptBottoms(on)
  attachmentBottom(on)
  await boot($)
  expect(await attach($, 'environment', 'ENV')).toBe('ENV')
  expect(await attach($, 'model', 'MODEL')).toBe('MODEL')
  expect(await attach($, 'session_context', 'CTX')).toBe('CTX')
  expect(await attach($, 'skill_listing', 'SKILL')).toBe('SKILL')
  expect(await attach($, 'language', 'LANG')).toBe('LANG')
  await compact($, 'manual')

  // The shared types are carried by the prompt.
  const sections = await composeIds($)
  expect(attachmentText(sections)).toBe('SKILL\n\nLANG')
  // The session's own types never enter it.
  expect(attachmentText(sections)).not.toContain('ENV')
  expect(attachmentText(sections)).not.toContain('MODEL')
  expect(attachmentText(sections)).not.toContain('CTX')
  // The hook returns them unchanged, so the message still carries them.
  expect(await attach($, 'environment', 'ENV')).toBe('ENV')
  expect(await attach($, 'model', 'MODEL')).toBe('MODEL')
  expect(await attach($, 'session_context', 'CTX')).toBe('CTX')
  // The shared texts the prompt carries leave the message.
  expect(await attach($, 'skill_listing', 'SKILL')).toBeNull()
  expect(await attach($, 'language', 'LANG')).toBeNull()
})

test('a subagent’s attachments pass through untouched and a side analysis carries none', async ($, on) => {
  const w = world(on, 's-at-agent', { CTX_MOD: '1' })
  promptBottoms(on)
  attachmentBottom(on)
  await boot($)
  await personRequest($, '整理一下', 'person-1')
  expect(await attach($, 'language', 'LANG')).toBe('LANG')
  await compact($, 'manual')
  expect(attachmentText(await composeIds($))).toBe('LANG')

  // A subagent's own language is its own: it is neither dropped nor moved.
  expect(await attach($, 'language', 'LANG', 'a1')).toBe('LANG')
  // A side analysis prompt carries no attachments.
  expect((await composeIds($, ['lean', 'analysis'])).map(s => s.id)).toEqual(['core:intro', 'ctx-mod:context'])
  // The main prompt still carries the text, and the main message still leaves it out.
  expect(attachmentText(await composeIds($))).toBe('LANG')
  expect(await attach($, 'language', 'LANG')).toBeNull()
})

test('with CTX_MOD_ATTACH_TO_SYSTEM=0 the attachments are left alone', async ($, on) => {
  const w = world(on, 's-at-off', { CTX_MOD: '1', CTX_MOD_ATTACH_TO_SYSTEM: '0' })
  promptBottoms(on)
  attachmentBottom(on)
  await boot($)
  await personRequest($, '整理一下', 'person-1')
  expect(await attach($, 'environment', 'ENV')).toBe('ENV')
  await compact($, 'manual')
  expect((await composeIds($)).map(s => s.id)).toEqual(['core:intro', 'ctx-mod:context'])
  expect(await attach($, 'environment', 'ENV')).toBe('ENV')
})

test('with CTX_MOD unset the attachments are left alone', async ($, on) => {
  const w = world(on, 's-at-unset')
  promptBottoms(on)
  attachmentBottom(on)
  await boot($)
  expect(await attach($, 'environment', 'ENV')).toBe('ENV')
  await compact($, 'manual')
  expect((await composeIds($)).map(s => s.id)).toEqual(['core:intro'])
  expect(await attach($, 'environment', 'ENV')).toBe('ENV')
})

test('armed, the next process carries the stored attachments from its first system prompt', async ($, on) => {
  const w = world(on, 's-at-stored', { CTX_MOD: '1' })
  promptBottoms(on)
  const path = await archiveFrom($, on, w, [['environment', 'ENV'], ['skill_listing', 'SKILL']])
  expect(path.startsWith(slashed(HOME) + '/.claude/ctx-mod/attachments/')).toBe(true)
  expect(path.endsWith('/s-at-stored.json')).toBe(true)

  await boot($)
  // The first main prompt already carries the archive's shared types, before this process sees anything.
  const sections = await composeIds($)
  expect(sections.map(s => s.id)).toEqual(['core:intro', 'ctx-mod:attachments', 'ctx-mod:context'])
  expect(attachmentText(sections)).toBe('SKILL')
  expect(attachmentText(sections)).not.toContain('ENV')
  // A shared text the prompt carries leaves the message.
  expect(await attach($, 'skill_listing', 'SKILL')).toBeNull()
  // The session's own text stays in the message.
  expect(await attach($, 'environment', 'ENV')).toBe('ENV')
  // A type outside the whitelist stays in the message.
  expect(await attach($, 'date', 'DATE')).toBe('DATE')
  // A side analysis carries no attachments.
  expect((await composeIds($, ['lean', 'analysis'])).map(s => s.id)).toEqual(['core:intro', 'ctx-mod:context'])
})

test('armed, a damaged, non-string or empty archive is treated as no archive', async ($, on) => {
  const w = world(on, 's-at-bad-archive', { CTX_MOD: '1' })
  promptBottoms(on)
  const path = await archiveFrom($, on, w, [['environment', 'ENV']])
  // The old pure string-array format is no longer an archive.
  for (const bad of ['{not json', '{"a":1}', '[]', '["ENV"]', '[{"type":"environment"}]', '[{"type":1,"text":"ENV"}]']) {
    w.readable.set(path, bad)
    w.files.clear()
    await boot($)
    // The first window stays as it was: nothing moved.
    expect((await composeIds($)).map(s => s.id)).toEqual(['core:intro', 'ctx-mod:context'])
    expect(await attach($, 'environment', 'ENV')).toBe('ENV')
    // After a switch the shared text seen this process moves, as before.
    expect(await attach($, 'skill_listing', 'SKILL')).toBe('SKILL')
    await compact($, 'manual')
    const text = attachmentText(await composeIds($))
    expect(text).toBe('SKILL')
    expect(text).not.toContain('ENV')
    // The session's own text is still in the message.
    expect(await attach($, 'environment', 'ENV')).toBe('ENV')
  }
})

test('armed, a text the prompt carries is still recorded, so a switch keeps it', async ($, on) => {
  const w = world(on, 's-at-kept', { CTX_MOD: '1' })
  promptBottoms(on)
  await archiveFrom($, on, w, [['skill_listing', 'SKILL-A']])
  await boot($)
  expect(attachmentText(await composeIds($))).toBe('SKILL-A')
  // The prompt already carries it, so the message drops it; it must still be seen.
  expect(await attach($, 'skill_listing', 'SKILL-A')).toBeNull()
  await compact($, 'manual')
  expect(attachmentText(await composeIds($))).toBe('SKILL-A')
})

test('after a window switch, a stored text this process did not see leaves the prompt', async ($, on) => {
  const w = world(on, 's-at-stale', { CTX_MOD: '1' })
  promptBottoms(on)
  await archiveFrom($, on, w, [['environment', 'ENV'], ['skill_listing', 'STALE']])
  await boot($)
  expect(attachmentText(await composeIds($))).toBe('STALE')
  // The session's own text stays in the message.
  expect(await attach($, 'environment', 'ENV')).toBe('ENV')
  // STALE was never asked again this process, and the environment is not shared.
  await compact($, 'manual')
  expect((await composeIds($)).map(s => s.id)).toEqual(['core:intro', 'ctx-mod:context'])
  expect(attachmentText(await composeIds($))).toBeUndefined()
  expect(await attach($, 'environment', 'ENV')).toBe('ENV')
})

test('armed, a new attachment is stored and an unchanged list is not written again', async ($, on) => {
  const w = world(on, 's-at-save', { CTX_MOD: '1' })
  promptBottoms(on)
  attachmentBottom(on)
  await boot($)
  expect(await attach($, 'environment', 'ENV')).toBe('ENV')
  const path = storedAttachmentsPath(w)
  expect(path).toBeDefined()
  expect(w.files.get(path ?? '')).toBe('[{"type":"environment","text":"ENV"}]')

  w.files.clear()
  // The same text again adds nothing, so nothing is written.
  expect(await attach($, 'environment', 'ENV')).toBe('ENV')
  expect(storedAttachmentsPath(w)).toBeUndefined()
  // A new text is added, and the whole list is written.
  expect(await attach($, 'skill_listing', 'SKILL')).toBe('SKILL')
  expect(w.files.get(path ?? '')).toBe('[{"type":"environment","text":"ENV"},{"type":"skill_listing","text":"SKILL"}]')
})

test('armed, attachments arriving together write the archive one at a time, ending with the whole list', async ($, on) => {
  const w = world(on, 's-at-save-parallel', { CTX_MOD: '1' })
  promptBottoms(on)
  attachmentBottom(on)
  let inFlight = 0
  let overlapped = false
  w.writeGate = async () => {
    inFlight += 1
    if (inFlight > 1) overlapped = true
    for (let i = 0; i < 10; i++) await Promise.resolve()
    inFlight -= 1
  }
  await boot($)
  await Promise.all([attach($, 'environment', 'ENV'), attach($, 'model', 'MODEL'), attach($, 'skill_listing', 'SKILL')])
  expect(overlapped).toBe(false)
  expect(JSON.parse(w.files.get(storedAttachmentsPath(w) ?? '') ?? '[]')).toEqual([
    { type: 'environment', text: 'ENV' },
    { type: 'model', text: 'MODEL' },
    { type: 'skill_listing', text: 'SKILL' },
  ])
})

test('with CTX_MOD_ATTACH_TO_SYSTEM=0 neither archive is read or written', async ($, on) => {
  const w = world(on, 's-at-off-archive', { CTX_MOD: '1', CTX_MOD_ATTACH_TO_SYSTEM: '0' })
  promptBottoms(on)
  attachmentBottom(on)
  const attachments = slashed(HOME) + '/.claude/ctx-mod/attachments/'
  w.readable.set(attachments + w.sessionId + '.json', '[{"type":"environment","text":"STORED"}]')
  w.readable.set(attachments + 'shared/' + cwdKeyOf('/work') + '.json', '[{"type":"skill_listing","text":"SHARED"}]')
  w.reads.length = 0
  await boot($)
  expect((await composeIds($)).map(s => s.id)).toEqual(['core:intro', 'ctx-mod:context'])
  expect(await attach($, 'environment', 'ENV')).toBe('ENV')
  expect(await attach($, 'skill_listing', 'SKILL')).toBe('SKILL')
  await compact($, 'manual')
  expect((await composeIds($)).map(s => s.id)).toEqual(['core:intro', 'ctx-mod:context'])
  expect(w.reads.filter(p => p.includes('/.claude/ctx-mod/attachments/'))).toEqual([])
  expect(storedAttachmentsPath(w)).toBeUndefined()
  expect(sharedAttachmentsPath(w)).toBeUndefined()
})

test('armed, another session in the same directory does not see this session’s archive', async ($, on) => {
  const w = world(on, 's-at-owner', { CTX_MOD: '1' })
  promptBottoms(on)
  const ownerPath = await archiveFrom($, on, w, [['model', 'Opus 5.5'], ['environment', 'OWNER-ENV']])
  expect(ownerPath.endsWith('/s-at-owner.json')).toBe(true)

  // The same working directory, a different session: the owner's texts are not read.
  w.sessionId = 's-at-other'
  await boot($)
  expect((await composeIds($)).map(s => s.id)).toEqual(['core:intro', 'ctx-mod:context'])
  expect(await attach($, 'model', 'Haiku 4')).toBe('Haiku 4')
  // This session writes its own archive and leaves the owner's alone.
  const otherPath = storedAttachmentsPath(w)
  expect(otherPath?.endsWith('/s-at-other.json')).toBe(true)
  expect(w.files.get(ownerPath)).toBeUndefined()
})

test('armed, each entrypoint keeps its own shared archive', async ($, on) => {
  const w = world(on, 's-at-entry', { CTX_MOD: '1', CLAUDE_CODE_ENTRYPOINT: 'cli' })
  promptBottoms(on)
  attachmentBottom(on)
  // The desktop app's archive for the same directory is not this entrypoint's.
  w.readable.set(
    slashed(HOME) + '/.claude/ctx-mod/attachments/shared/claude-desktop-' + cwdKeyOf('/work') + '.json',
    JSON.stringify([{ type: 'skill_listing', text: 'DESKTOP' }]),
  )
  await boot($)
  expect((await composeIds($)).map(s => s.id)).toEqual(['core:intro', 'ctx-mod:context'])
  expect(await attach($, 'skill_listing', 'CLI')).toBe('CLI')
  expect(sharedAttachmentsPath(w)).toBe(slashed(HOME) + '/.claude/ctx-mod/attachments/shared/cli-' + cwdKeyOf('/work') + '.json')
})

test('desktop startup compacts oversized git context and keeps its raw archive for resume', async ($, on) => {
  const w = world(on, 's-desktop-lean', { CTX_MOD: '1', CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' })
  promptBottoms(on)
  attachmentBottom(on)
  on('classic.SessionStart', () => ({}))
  const snapshot = [
    'This is the git status at the start of the conversation.',
    'Status:',
    ' M src/working.ts',
    ...Array.from({ length: 15 }, (_, i) => `?? artifacts/item-${i}`),
    '',
    'Recent commits:',
    '1234567 earlier work',
  ].join('\n')
  await boot($)
  await $.classic.SessionStart({ source: 'startup' } as never)
  await composeIds($)
  const rendered = await attach($, 'session_context', snapshot)
  expect(rendered).toContain('11 untracked paths omitted')
  expect(rendered).toContain(' M src/working.ts')
  expect(rendered).not.toContain('?? artifacts/item-14')
  const archive = w.files.get(storedAttachmentsPath(w) ?? '')
  expect(JSON.parse(archive ?? '[]')).toContainEqual({ type: 'session_context', text: snapshot })

  for (const [path, bytes] of w.files) w.readable.set(path, bytes)
  w.files.clear()
  await boot($)
  await $.classic.SessionStart({ source: 'resume' } as never)
  expect(await attach($, 'session_context', snapshot)).toBe(rendered)
})

test('a pre-existing Desktop resume never compacts the old startup Git context', async ($, on) => {
  world(on, 's-desktop-legacy', { CTX_MOD: '1', CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' })
  promptBottoms(on)
  attachmentBottom(on)
  on('classic.SessionStart', () => ({}))
  const snapshot = [
    'This is the git status at the start of the conversation.',
    'Status:',
    ...Array.from({ length: 15 }, (_, i) => `?? artifacts/item-${i}`),
    '',
    'Recent commits:',
    '1234567 earlier work',
  ].join('\n')
  await boot($)
  await $.classic.SessionStart({ source: 'resume' } as never)
  expect(await attach($, 'session_context', snapshot)).toBe(snapshot)
})

test('armed, without a session id only the shared archive is read and written', async ($, on) => {
  const w = world(on, 's-at-no-id', { CTX_MOD: '1' })
  promptBottoms(on)
  attachmentBottom(on)
  w.sessionId = undefined as never
  w.reads.length = 0
  await boot($)
  expect((await composeIds($)).map(s => s.id)).toEqual(['core:intro', 'ctx-mod:context'])
  // The shared archive is the only attachment file this process reads.
  expect(w.reads.filter(p => p.includes('/.claude/ctx-mod/attachments/'))).toEqual([
    slashed(HOME) + '/.claude/ctx-mod/attachments/shared/unknown-' + cwdKeyOf('/work') + '.json',
  ])
  expect(await attach($, 'environment', 'ENV')).toBe('ENV')
  expect(await attach($, 'skill_listing', 'SHARED')).toBe('SHARED')
  // No session id: only the shared archive is written, and only the shared types.
  expect(storedAttachmentsPath(w)).toBeUndefined()
  const sharedPath = sharedAttachmentsPath(w)
  expect(sharedPath?.endsWith('/attachments/shared/unknown-' + cwdKeyOf('/work') + '.json')).toBe(true)
  expect(JSON.parse(w.files.get(sharedPath ?? '') ?? '[]')).toEqual([{ type: 'skill_listing', text: 'SHARED' }])

  // Another process without an id starts from that archive.
  for (const [file, text] of [...w.files]) w.readable.set(file, text)
  w.files.clear()
  await boot($)
  expect(attachmentText(await composeIds($))).toBe('SHARED')
})

test('after a window switch, a changed non-incremental text replaces the old one', async ($, on) => {
  const w = world(on, 's-at-replace', { CTX_MOD: '1' })
  promptBottoms(on)
  attachmentBottom(on)
  await boot($)
  expect(await attach($, 'environment', 'ENV')).toBe('ENV')
  expect(await attach($, 'language', 'LANG-A')).toBe('LANG-A')
  expect(await attach($, 'language', 'LANG-B')).toBe('LANG-B')
  // The same text again adds nothing.
  expect(await attach($, 'language', 'LANG-B')).toBe('LANG-B')

  await compact($, 'manual')
  const text = attachmentText(await composeIds($))
  expect(text).toBe('LANG-B')
  expect(text).not.toContain('LANG-A')
  // The environment is not shared, so it stays in the message.
  expect(await attach($, 'environment', 'ENV')).toBe('ENV')
})

test('after a window switch, incremental types keep every text they saw', async ($, on) => {
  const w = world(on, 's-at-incremental', { CTX_MOD: '1' })
  promptBottoms(on)
  attachmentBottom(on)
  await boot($)
  expect(await attach($, 'agent_listing_delta', 'DELTA-A')).toBe('DELTA-A')
  expect(await attach($, 'agent_listing_delta', 'DELTA-B')).toBe('DELTA-B')
  expect(await attach($, 'skill_listing', 'SKILL-A')).toBe('SKILL-A')
  expect(await attach($, 'skill_listing', 'SKILL-B')).toBe('SKILL-B')
  // A repeat is still kept once.
  expect(await attach($, 'skill_listing', 'SKILL-A')).toBe('SKILL-A')

  await compact($, 'manual')
  expect(attachmentText(await composeIds($))).toBe('SKILL-A\n\nSKILL-B\n\nDELTA-A\n\nDELTA-B')
})
test('a new session in the same directory starts from the shared archive with only its shared types', async ($, on) => {
  const w = world(on, 's-at-shared-owner', { CTX_MOD: '1' })
  promptBottoms(on)
  await archiveFrom($, on, w, [['environment', 'OWNER-ENV'], ['model', 'Opus 5.5'], ['skill_listing', 'SKILL-A']])
  const sharedPath = slashed(HOME) + '/.claude/ctx-mod/attachments/shared/unknown-' + cwdKeyOf('/work') + '.json'
  // The shared archive keeps the listing and nothing that belongs to the owner.
  expect(JSON.parse(w.readable.get(sharedPath) ?? '[]')).toEqual([{ type: 'skill_listing', text: 'SKILL-A' }])

  // A different session id in the same working directory.
  w.sessionId = 's-at-shared-new'
  await boot($)
  const sections = await composeIds($)
  expect(sections.map(s => s.id)).toEqual(['core:intro', 'ctx-mod:attachments', 'ctx-mod:context'])
  expect(attachmentText(sections)).toBe('SKILL-A')
  // The prompt carries the listing, so the message drops it; the owner's own texts are absent.
  expect(await attach($, 'skill_listing', 'SKILL-A')).toBeNull()
  expect(await attach($, 'environment', 'ENV')).toBe('ENV')
  expect(await attach($, 'model', 'Opus 5.5')).toBe('Opus 5.5')

  // After a switch only this process's shared texts remain.
  await compact($, 'manual')
  const after = attachmentText(await composeIds($))
  expect(after).toBe('SKILL-A')
  expect(after).not.toContain('ENV')
  expect(after).not.toContain('Opus 5.5')
})

test('the session archive wins over the shared archive', async ($, on) => {
  const w = world(on, 's-at-both', { CTX_MOD: '1' })
  promptBottoms(on)
  attachmentBottom(on)
  const attachments = slashed(HOME) + '/.claude/ctx-mod/attachments/'
  w.readable.set(attachments + 's-at-both.json', '[{"type":"environment","text":"SESSION-ENV"},{"type":"skill_listing","text":"SESSION-SKILL"}]')
  w.readable.set(attachments + 'shared/unknown-' + cwdKeyOf('/work') + '.json', '[{"type":"skill_listing","text":"SHARED-SKILL"}]')
  await boot($)
  const sections = await composeIds($)
  // The session's listing is carried and the shared one is not.
  expect(attachmentText(sections)).toBe('SESSION-SKILL')
  expect(attachmentText(sections)).not.toContain('SHARED-SKILL')
  expect(attachmentText(sections)).not.toContain('SESSION-ENV')
  // The session's own text stays in the message.
  expect(await attach($, 'environment', 'SESSION-ENV')).toBe('SESSION-ENV')
})

test('the fixed order is the same whatever order the attachments arrived in', async ($, on) => {
  const w = world(on, 's-at-order-a', { CTX_MOD: '1' })
  promptBottoms(on)
  attachmentBottom(on)
  await boot($)
  expect(await attach($, 'skill_listing', 'SKILL-A')).toBe('SKILL-A')
  expect(await attach($, 'skill_listing', 'SKILL-B')).toBe('SKILL-B')
  expect(await attach($, 'language', 'LANG')).toBe('LANG')
  expect(await attach($, 'environment', 'ENV')).toBe('ENV')
  await compact($, 'manual')
  const first = attachmentText(await composeIds($))
  expect(first).toBe('SKILL-A\n\nSKILL-B\n\nLANG')

  // A second process in the same directory sees the shared archive and arrives in another order.
  for (const [file, text] of [...w.files]) {
    if (file.includes('/attachments/shared/')) w.readable.set(file, text)
  }
  w.sessionId = 's-at-order-b'
  await boot($)
  expect(attachmentText(await composeIds($))).toBe('SKILL-A\n\nSKILL-B\n\nLANG')
  expect(await attach($, 'language', 'LANG')).toBeNull()
  expect(await attach($, 'environment', 'ENV')).toBe('ENV')
  // The prompt already carries both listings, so the message leaves them out.
  expect(await attach($, 'skill_listing', 'SKILL-A')).toBeNull()
  expect(await attach($, 'skill_listing', 'SKILL-B')).toBeNull()
  await compact($, 'manual')
  expect(attachmentText(await composeIds($))).toBe(first)
})

test('a skill listing with one new line only reports that line', async ($, on) => {
  const w = world(on, 's-at-line-add', { CTX_MOD: '1' })
  promptBottoms(on)
  attachmentBottom(on)
  await boot($)
  expect(await attach($, 'skill_listing', 'alpha\nbeta')).toBe('alpha\nbeta')
  await compact($, 'manual')
  expect(attachmentText(await composeIds($))).toBe('alpha\nbeta')
  expect(await attach($, 'skill_listing', 'alpha\nbeta\ngamma')).toBe('In addition to what the system prompt lists:\ngamma')
})

test('a skill listing missing one line says it is unavailable, and the switch keeps the actual text', async ($, on) => {
  const w = world(on, 's-at-line-missing', { CTX_MOD: '1' })
  promptBottoms(on)
  await archiveFrom($, on, w, [['skill_listing', 'alpha\nbeta']])
  await boot($)
  expect(attachmentText(await composeIds($))).toBe('alpha\nbeta')
  expect(await attach($, 'skill_listing', 'alpha')).toBe('These are no longer available in this session; ignore them:\nbeta')
  await compact($, 'manual')
  // The section keeps the text as it actually came, not the note.
  expect(attachmentText(await composeIds($))).toBe('alpha')
})

test('the same skill lines in another order with trailing whitespace are left out', async ($, on) => {
  const w = world(on, 's-at-line-same', { CTX_MOD: '1' })
  promptBottoms(on)
  attachmentBottom(on)
  await boot($)
  expect(await attach($, 'skill_listing', 'alpha\nbeta')).toBe('alpha\nbeta')
  await compact($, 'manual')
  expect(attachmentText(await composeIds($))).toBe('alpha\nbeta')
  expect(await attach($, 'skill_listing', 'beta   \nalpha')).toBeNull()
})

test('a skill listing almost entirely new keeps its own text', async ($, on) => {
  const w = world(on, 's-at-line-new', { CTX_MOD: '1' })
  promptBottoms(on)
  attachmentBottom(on)
  await boot($)
  expect(await attach($, 'skill_listing', 'alpha\nbeta')).toBe('alpha\nbeta')
  await compact($, 'manual')
  expect(attachmentText(await composeIds($))).toBe('alpha\nbeta')
  expect(await attach($, 'skill_listing', 'gamma\ndelta')).toBe('gamma\ndelta')
})

test('a delta reports only its new lines and never a missing one', async ($, on) => {
  const w = world(on, 's-at-delta-lines', { CTX_MOD: '1' })
  promptBottoms(on)
  attachmentBottom(on)
  await boot($)
  expect(await attach($, 'agent_listing_delta', 'd1\nd2')).toBe('d1\nd2')
  await compact($, 'manual')
  expect(attachmentText(await composeIds($))).toBe('d1\nd2')
  expect(await attach($, 'agent_listing_delta', 'd1\nd3')).toBe('In addition to what the system prompt lists:\nd3')
  await composeIds($)
  // No new line and no missing line: the message leaves it out.
  expect(await attach($, 'agent_listing_delta', 'd2\nd1')).toBeNull()
})

test('a main compose writes what the prompt carries, for a hot reload to restore', async ($, on) => {
  const w = world(on, 's-at-render', { CTX_MOD: '1' })
  promptBottoms(on)
  attachmentBottom(on)
  await boot($)
  expect(await attach($, 'output_style_instructions', 'STYLE')).toBe('STYLE')
  await compact($, 'manual')
  await composeIds($)
  const saved = JSON.parse(w.files.get('C:/Users/someone/.claude/ctx-mod/render/s-at-render.json') ?? 'null')
  expect(saved).toEqual({ cwd: '/work', attachments: [{ type: 'output_style_instructions', text: 'STYLE' }], claudeMd: null })
})

test('after a hot reload (no session.start) the old rows and the prompt render as before it', async ($, on) => {
  const w = world(on, 's-at-reload', { CTX_MOD: '1' })
  promptBottoms(on)
  attachmentBottom(on)
  const style = { type: 'output_style_instructions', text: 'STYLE' }
  w.readable.set('C:/Users/someone/.claude/ctx-mod/render/s-at-reload.json', JSON.stringify({ cwd: '/work', attachments: [style], claudeMd: null }))
  w.readable.set('C:/Users/someone/.claude/ctx-mod/attachments/s-at-reload.json', JSON.stringify([style, { type: 'environment', text: 'ENV' }]))
  // The engine asks the old rows' attachments again before it composes.
  expect(await attach($, 'output_style_instructions', 'STYLE')).toBeNull()
  expect(await attach($, 'environment', 'ENV')).toBe('ENV')
  expect(attachmentText(await composeIds($))).toBe('STYLE')
})

test('a whole-text shared type that changed keeps its text', async ($, on) => {
  const w = world(on, 's-at-whole', { CTX_MOD: '1' })
  promptBottoms(on)
  attachmentBottom(on)
  await boot($)
  expect(await attach($, 'language', 'en')).toBe('en')
  await composeIds($)
  expect(await attach($, 'language', 'zh')).toBe('zh')
  expect(await attach($, 'output_style_instructions', 'STYLE-A')).toBe('STYLE-A')
  await composeIds($)
  expect(await attach($, 'output_style_instructions', 'STYLE-B')).toBe('STYLE-B')
})

test('the shared archive keeps only the shared types, in the fixed order, and only when they change', async ($, on) => {
  const w = world(on, 's-at-shared-save', { CTX_MOD: '1' })
  promptBottoms(on)
  attachmentBottom(on)
  await boot($)
  // A type no other session may share writes the session archive only.
  expect(await attach($, 'environment', 'ENV')).toBe('ENV')
  expect(storedAttachmentsPath(w)?.endsWith('/s-at-shared-save.json')).toBe(true)
  expect(sharedAttachmentsPath(w)).toBeUndefined()

  expect(await attach($, 'language', 'LANG')).toBe('LANG')
  const sharedPath = sharedAttachmentsPath(w)
  expect(JSON.parse(w.files.get(sharedPath ?? '') ?? '[]')).toEqual([{ type: 'language', text: 'LANG' }])

  // The same text again changes nothing, so the shared archive is not written again.
  w.files.clear()
  expect(await attach($, 'language', 'LANG')).toBe('LANG')
  expect(sharedAttachmentsPath(w)).toBeUndefined()

  // A listing comes first in the fixed order, whatever arrived first.
  expect(await attach($, 'skill_listing', 'SKILL')).toBe('SKILL')
  expect(JSON.parse(w.files.get(sharedPath ?? '') ?? '[]')).toEqual([
    { type: 'skill_listing', text: 'SKILL' },
    { type: 'language', text: 'LANG' },
  ])

  // A non-shared text changes only the session archive.
  w.files.clear()
  expect(await attach($, 'model', 'MODEL')).toBe('MODEL')
  expect(sharedAttachmentsPath(w)).toBeUndefined()
  expect(storedAttachmentsPath(w)).toBeDefined()
})

// ---- 配置：manifest 的 userConfig 与环境变量 ----

test('enabled in userConfig arms the mod with no CTX_MOD', { options: { enabled: true } }, async ($, on) => {
  const w = world(on, 's-cfg-enabled')
  await boot($)

  expect(w.tools).toContain('context')
  expect(await runCommand($)).toContain('插件配置 enabled=true')
})

test('CTX_MOD=0 turns the mod off even when userConfig enables it', { options: { enabled: true } }, async ($, on) => {
  const w = world(on, 's-cfg-off', { CTX_MOD: '0' })
  await boot($)

  expect(w.tools).toEqual([])
  expect(await runCommand($)).toContain('未启用')
})

test('a bare /ctx-mod with the default configuration adds no configuration line', { options: {} }, async ($, on) => {
  const w = world(on, 's-cfg-default', { CTX_MOD: '1' })
  await boot($)
  await personRequest($, '看看状态', 'person-1')
  const text = await runCommand($)

  expect(text).toContain('ctx-mod 已启用（CTX_MOD=1）。')
  expect(text).toContain('距上次换窗口')
  expect(text).not.toContain('配置：')
})

test('/ctx-mod lists the fields that differ from their defaults', { options: { boundaryTokens: 150_000, softTokens: 200_000, urgentTokens: 250_000 } }, async ($, on) => {
  world(on, 's-cfg-listed', { CTX_MOD: '1' })
  await boot($)
  const text = await runCommand($)

  expect(text).toContain('配置：boundaryTokens=150000（默认 200000）')
  expect(text).toContain('softTokens=200000（默认 300000）')
  expect(text).not.toContain('compactWindow=')
})

test('the configured cold threshold decides whether a cold prompt is held', { options: { coldMinTokens: 200_000 } }, async ($, on) => {
  const w = world(on, 's-cfg-cold', { CTX_MOD: '1' })
  await boot($)
  // A cold cache and 150k of context: over the default 80k, under the configured 200k.
  await goCold($, w)
  expect(isDropped(await sayWhileCold($, '还没到配置的线'))).toBe(false)
  await w.clock.advance(300)
  await w.clock.settle()
  expect(w.runs).toEqual([])
})

test('the environment overrides the manifest value where it is used', { options: { coldMinTokens: 60_000 } }, async ($, on) => {
  const w = world(on, 's-cfg-env', { CTX_MOD: '1', CTX_MOD_COLD_MIN_TOKENS: '100000' })
  await boot($)
  await goCold($, w)
  // 90k is over the option's 60k but under the environment's 100k.
  w.usage.tokens = 90_000
  expect(isDropped(await sayWhileCold($, '听环境变量的'))).toBe(false)
})

test('three fills out of order arm with the defaults and leave one log line', { options: { boundaryTokens: 260_000, softTokens: 250_000 } }, async ($, on) => {
  const w = world(on, 's-cfg-order', { CTX_MOD: '1' })
  await boot($)

  expect(w.logs.filter(line => line.includes('ctx-mod: config:')).length).toBe(1)
  expect(await runCommand($)).not.toContain('配置：')
})

/** How the engine stamps what this mod submitted. */
const OURS = { kind: 'plugin', name: 'ctx-mod' }
const OURS_AS_USER = { kind: 'plugin', name: 'ctx-mod', asUser: true }

test('a held message whose attachment was lost does not turn the mod’s own note into a decision', async ($, on) => {
  const w = world(on, 's-note-decision', { CTX_MOD: '1' })
  await boot($)
  await goCold($, w)
  expect(isDropped(await sayWithImage($, '帮我看看这个报错'))).toBe(true)
  await w.clock.advance(300)
  await w.clock.settle()
  expect(w.resubmits).toHaveLength(1)
  expect(w.resubmits[0]).toContain('不要猜测附件里是什么')
  // The engine stores the re-submission as the person's own row, note and all.
  await promptFrom($, w.resubmits[0] ?? '', 'row-again', OURS_AS_USER)
  await personRequest($, '以后一律用 pnpm。', 'person-2')

  const handoff = await handoffOf($)
  const decided = handoff.slice(handoff.indexOf('## 用户已定决策'))
  expect(decided).toContain('以后一律用 pnpm。')
  expect(decided).not.toContain('不要猜测附件里是什么')
  expect(decided).not.toContain('无法保留')
})

for (const origin of [{ kind: 'unclassified' }, { kind: 'coordinator' }]) {
  test(`a coordinator’s hand-off held on a cold cache (${origin.kind}) is still a hand-off once it goes back in`, async ($, on) => {
    const w = world(on, `s-held-relay-${origin.kind}`, { CTX_MOD: '1' })
    await boot($)
    await goCold($, w)
    expect(isDropped(await $.prompt.submit({ text: SPAWN, wait: false, origin } as never))).toBe(true)
    await w.clock.advance(300)
    await w.clock.settle()
    expect(w.resubmits).toHaveLength(1)
    expect(w.resubmits[0]).toContain('不是用户本人的话')
    // The engine stores the framed re-submission under this plugin's name.
    await promptFrom($, w.resubmits[0] ?? '', 'row-relay', OURS)
    await w.clock.settle()

    const shard = historyText(w, 1)
    expect(shard).toContain(`"origin":"${origin.kind}"`)
    expect(shard).not.toContain('换窗口前收到的')
    expect(shard).not.toContain('"origin":"plugin"')
    const named = await callTool(
      $,
      ledger({ tool_use_id: 'l-held-relay', task_id: 'cleanup', title: '清理', status: 'in_progress', text: '盘点中', next_step: '列清单', request_ref: 2 }),
    )
    expect(named.isError).not.toBe(true)
    const handoff = await handoffOf($)
    expect(handoff).toContain('## 派发来的任务')
    expect(handoff).toContain('先盘点可清理的东西')
  })
}

test('a framed re-submission the engine dropped leaves nothing to match a later row of the mod’s', async ($, on) => {
  const w = world(on, 's-held-relay-drop', { CTX_MOD: '1' })
  w.resubmit = 'drop'
  await boot($)
  await goCold($, w)
  expect(isDropped(await $.prompt.submit({ text: SPAWN, wait: false, origin: { kind: 'coordinator' } } as never))).toBe(true)
  await w.clock.advance(300)
  await w.clock.settle()
  expect(w.resubmits).toHaveLength(1)
  await promptFrom($, w.resubmits[0] ?? '', 'row-late', OURS)
  await w.clock.settle()
  expect(historyText(w, 1)).toContain('"origin":"plugin"')
})

test('a slash command typed while the cache is cold is not held: it runs as the command it is', async ($, on) => {
  const w = world(on, 's-cold-command', { CTX_MOD: '1' })
  await boot($)
  await goCold($, w)
  const result = await $.prompt.submit({
    text: '/code-review high',
    wait: false,
    origin: { kind: 'composer' },
    command: { name: 'code-review', args: 'high' },
  } as never)
  expect(isDropped(result)).toBe(false)
  expect(heldLeft(w)).toEqual([])
  await w.clock.advance(300)
  await w.clock.settle()
  expect(w.runs).toEqual([])
  expect(w.resubmits).toEqual([])
})

test('armed, an automatic compaction core summarizes that overtakes a granted switch still prompts to go on', async ($, on) => {
  const w = world(on, 's-overtake-core', { CTX_MOD: '1' })
  w.usage.tokens = 350_000
  await boot($)
  await armedWithFreshLedger($, '先看一眼上下文')
  const approved = await callTool($, { tool: 'mcp__ctx-mod__context', tool_use_id: 'ctx-1', action: 'new' })
  expect(textOf(approved)).toContain('已批准')
  // A write fails in the same step, so the engine's own compaction goes to core for a summary.
  w.failWrites = true
  await callTool($, { tool: 'Read', tool_use_id: 'tu-same', file_path: '/work/a.ts' })
  await toolResult($, 'tu-same', 'row-same', 'contents')
  const messages = messagesOf(await compact($, 'auto'))
  expect(w.coreCompactions).toBe(1)
  expect(messages[0]?.text).toBe('a summary')
  w.failWrites = false

  await endTurn($, 'answer')
  // The window is switched already: no second compaction, and the turn's end asks to go on.
  expect(w.runs).not.toContain('compact')
  expect(w.resubmits.filter(text => text.startsWith('ctx-mod：已换到新的上下文窗口'))).toHaveLength(1)
})

test('armed, a switch with the 5-hour window all but spent says why it does not carry on', async ($, on) => {
  const w = world(on, 's-spent-notice', { CTX_MOD: '1' })
  w.usage.tokens = 350_000
  w.usage.fiveHour = 99
  await boot($)
  await armedWithFreshLedger($, '先看一眼上下文')
  const approved = await callTool($, { tool: 'mcp__ctx-mod__context', tool_use_id: 'ctx-1', action: 'new' })
  expect(textOf(approved)).toContain('已批准')
  w.failWrites = true
  await callTool($, { tool: 'Read', tool_use_id: 'tu-same', file_path: '/work/a.ts' })
  await toolResult($, 'tu-same', 'row-same', 'contents')
  await compact($, 'auto')
  w.failWrites = false

  await endTurn($, 'answer')
  expect(w.resubmits).toEqual([])
  expect(w.notices.some(text => text.includes('没有自动继续（5 小时额度已用 99%）'))).toBe(true)
})

/** One reply of the model, as the engine stores it. */
const reply = async ($: Engine, text: string, id: string): Promise<unknown> =>
  await append($, {
    message: { type: 'assistant', content: [{ type: 'text', text }] },
    door: 'response',
    origin: { kind: 'model' },
    uuid: id,
  })

test('armed, a zero-summary switch carries the recent conversation', async ($, on) => {
  world(on, 's-flow', { CTX_MOD: '1' })
  await boot($)
  await armedWithFreshLedger($, '把按钮改成蓝色')
  await reply($, '我先看配置再改。', 'row-reply')
  const text = messagesOf(await compact($, 'auto'))[0]?.text ?? ''
  expect(text).toContain('## 最近的对话')
  expect(text).toContain('我先看配置再改。')
  expect(text).toContain('（原文见「最近的用户请求」）')
})

test('armed, a handoff added after the engine\'s own summary leaves the conversation out', async ($, on) => {
  const w = world(on, 's-flow-core', { CTX_MOD: '1' })
  await boot($)
  await armedWithFreshLedger($, '把按钮改成蓝色')
  await reply($, '我先看配置再改。', 'row-reply')
  w.failWrites = true
  const messages = messagesOf(await compact($, 'auto'))
  w.failWrites = false
  expect(messages[0]?.text).toBe('a summary')
  expect(messages.at(-1)?.text).toContain('这是第 2 个窗口')
  expect(messages.at(-1)?.text).not.toContain('## 最近的对话')
})

/** A ledger entry the validation refuses: an in_progress task with no next_step. */
const badEntry = (id: string) =>
  ledger({ tool_use_id: id, task_id: 'bad-entry', title: '坏记录', status: 'in_progress', text: '缺下一步' })

test('armed, a ledger_append that fails after the switch was approved takes the approval back', async ($, on) => {
  const w = world(on, 's-ledger-fail-after', { CTX_MOD: '1' })
  w.usage.tokens = 350_000
  await boot($)
  await armedWithFreshLedger($, '先看一眼上下文')
  const approved = await callTool($, { tool: 'mcp__ctx-mod__context', tool_use_id: 'ctx-1', action: 'new' })
  expect(textOf(approved)).toContain('已批准')

  const failed = await callTool($, badEntry('ledger-bad'))
  expect(failed.isError).toBe(true)
  expect(textOf(failed)).toContain('刚批准的换窗口已撤销')

  await endTurn($, 'answer')
  expect(w.runs).not.toContain('compact')
})

test('armed, a switch asked in the same step as a failed ledger_append is refused until the next step', async ($, on) => {
  const w = world(on, 's-ledger-fail-before', { CTX_MOD: '1' })
  w.usage.tokens = 350_000
  await boot($)
  await armedWithFreshLedger($, '先看一眼上下文')
  const failed = await callTool($, badEntry('ledger-bad'))
  expect(failed.isError).toBe(true)
  expect(textOf(failed)).not.toContain('已撤销')

  const refused = await callTool($, { tool: 'mcp__ctx-mod__context', tool_use_id: 'ctx-1', action: 'new' })
  expect(textOf(refused)).toContain('同一批里的 ledger_append 失败了')

  // The next model request opens a new step: a bad entry the model gave up on blocks nothing later.
  await step($, 1)
  const later = await callTool($, { tool: 'mcp__ctx-mod__context', tool_use_id: 'ctx-2', action: 'new' })
  expect(textOf(later)).toContain('已批准')
})

/** The engine measures the session, as it does after each request. */
const measure = async ($: Engine, tokens: number, window: number): Promise<void> => {
  await $.session.measure({ context: { tokens, window, percent: 0 }, rateLimits: [], changed: [] } as never)
}

test('armed, the status line reads the compaction limit again when the model’s window changes', async ($, on) => {
  const w = world(on, 's-limit-window', { CTX_MOD: '1' })
  w.usage.window = 1_000_000
  w.usage.threshold = 967_000
  await boot($)
  await measure($, 100_000, 1_000_000)
  expect(w.statuses.at(-1)).toContain('100k/967k')

  // `/model` to a 200k model: the engine compacts at about 167k now.
  w.usage.window = 200_000
  w.usage.threshold = 167_000
  await measure($, 100_000, 200_000)
  expect(w.statuses.at(-1)).toContain('100k/167k')
})

test('armed, a failed first read of the compaction limit is tried again, not kept for the session', async ($, on) => {
  const w = world(on, 's-limit-retry', { CTX_MOD: '1' })
  w.usage.threshold = 500_000
  await boot($)
  w.usage.failBreakdowns = 1
  const before = w.statuses.length
  await measure($, 100_000, 1_000_000)
  expect(w.statuses.slice(before).filter(text => text !== undefined && text.includes('/500k'))).toEqual([])
  await measure($, 100_000, 1_000_000)
  expect(w.statuses.at(-1)).toContain('100k/500k')
})
