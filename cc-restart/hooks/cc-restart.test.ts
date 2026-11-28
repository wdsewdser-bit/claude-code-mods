import { mock, test, expect } from 'claude-code/testing'
import {
  DEFAULT_MESSAGE,
  INTERRUPTED_MESSAGE,
  MAX_AGE_MS,
  STALE_AFTER_MS,
  buildPending,
  digestFromLines,
  isFresh,
  judgeTranscript,
  wakeTaskPlan,
  wakeTaskRemainingMs,
  workingMessage,
} from './register.ts'

type Any = any

const DIR = 'C:/virtual/cc-restart'
const MARKER = `${DIR}/pending.json`
const WAKE_PLAN = `${DIR}/wake-plan.json`
const HOME = 'C:/virtual/home'
const DELEGATE_DIR = `${HOME}/.claude/delegate`
const LOCAL = 'C:/Users/test/AppData/Local'
const REGISTRY = `${LOCAL}/Claude-Data/claude_pzs8sxrjxfjjc/claude-code-sessions/acc1/ws1/scheduled-tasks.json`
const slashed = (path: string): string => path.replace(/\\/g, '/')

function setup(on: Any) {
  const files = new Map<string, string>()
  const texts: string[] = []
  const consumed: string[] = []
  let currentId = 'session-a'
  on('fs.read', (_$: Any, e: Any) => {
    const text = files.get(slashed(e.path))
    return text === undefined ? { deny: `ENOENT: ${e.path}` } : { value: text }
  })
  on('fs.write', (_$: Any, e: Any) => {
    files.set(slashed(e.path), e.text)
    return { value: undefined }
  })
  on('fs.exists', (_$: Any, e: Any) => ({
    value: files.has(slashed(e.path)) || slashed(e.path).endsWith('/restart-claude.ps1'),
  }))
  // Directories are derived from the files written, so a registry file under
  // .../claude-code-sessions/<account>/<workspace>/ is listed by $.fs.list.
  on('fs.list', (_$: Any, e: Any) => {
    const dir = slashed(String(e.path ?? '')).replace(/\/+$/, '')
    const kinds = new Map<string, 'file' | 'dir'>()
    for (const key of files.keys()) {
      if (!key.startsWith(`${dir}/`)) continue
      const rest = key.slice(dir.length + 1)
      const name = rest.split('/')[0] ?? ''
      if (!name) continue
      if (rest.includes('/')) kinds.set(name, 'dir')
      else if (!kinds.has(name)) kinds.set(name, 'file')
    }
    return {
      value: [...kinds].map(([name, kind]) => ({ name, kind, size: 0, mtimeMs: 0, isLink: false })),
    }
  })
  const queue: string[] = []
  on('session.id', () => ({ value: queue.length ? queue.shift() : currentId }))
  on('session.cwd', () => ({ value: 'D:/work' }))
  on('session.start', (_$: Any, e: Any) => ({ cwd: e.cwd }))
  let discoverAnswer = '[]'
  const tails = new Map<string, string>()
  const done = (stdout = '') => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
  on('process.run', (_$: Any, e: Any) => {
    const argv: string[] = e.argv ?? []
    if (argv.includes('-Consume')) {
      const sid = argv[argv.indexOf('-SessionId') + 1]
      const items = JSON.parse(files.get(MARKER) ?? '[]')
      const kept = items.filter((item: Any) => item.sessionId !== sid)
      consumed.push(sid ?? '')
      if (kept.length === 0) files.delete(MARKER)
      else files.set(MARKER, JSON.stringify(kept))
      return done()
    }
    if (argv[0] === 'node' && argv[1] === '-p') return done(`${HOME}\n`)
    if (argv.includes('-Discover')) return done(discoverAnswer)
    if (argv.includes('-Tail')) {
      const transcript = argv[argv.indexOf('-Transcript') + 1] ?? ''
      return done(tails.get(slashed(transcript)) ?? '')
    }
    return done()
  })
  on('prompt.submit', (_$: Any, e: Any) => {
    texts.push(e.text)
    return { text: e.text }
  })
  on('tool.register', () => ({ value: { tool: 'restart_cc' } }))
  mock.env(on, { USERPROFILE: 'C:/Users/test', LOCALAPPDATA: LOCAL, CC_RESTART_DIR: DIR })
  return {
    files,
    texts,
    consumed,
    setId: (id: string) => {
      currentId = id
    },
    setIds: (ids: string[]) => {
      queue.push(...ids)
    },
    setDiscover: (answer: string) => {
      discoverAnswer = answer
    },
    setTail: (transcript: string, text: string) => {
      tails.set(slashed(transcript), text)
    },
    setWakePlan: (plan: { taskId: string; ts: number }) => {
      files.set(WAKE_PLAN, JSON.stringify(plan))
    },
    setScheduledTasks: (tasks: Any[], file = REGISTRY) => {
      files.set(slashed(file), JSON.stringify({ scheduledTasks: tasks }))
    },
  }
}

function entry(over: Record<string, unknown> = {}) {
  const ts = Date.now()
  return {
    sessionId: 'session-a',
    cwd: 'D:/work',
    wake: true,
    message: 'mine',
    ts,
    restartedAt: ts,
    ...over,
  }
}

const start = ($: Any) => $.session.start({ cwd: 'D:/work', surface: null, isInteractive: false })

test('多条目只唤醒自己那一条，并删掉自己', async ($, on) => {
  const s = setup(on)
  s.files.set(MARKER, JSON.stringify([entry({ message: 'mine' }), entry({ sessionId: 'session-b', message: 'other' })]))
  await start($)
  expect(s.texts).toEqual(['mine'])
  expect(s.consumed).toEqual(['session-a'])
  const left = JSON.parse(s.files.get(MARKER) ?? 'null')
  expect(left.map((item: Any) => item.sessionId)).toEqual(['session-b'])
})

test('wake=false 的不提交，但自己的条目被删掉', async ($, on) => {
  const s = setup(on)
  s.files.set(MARKER, JSON.stringify([entry({ wake: false, message: '' })]))
  await start($)
  expect(s.texts).toHaveLength(0)
  expect(s.files.has(MARKER)).toBe(false)
})

test('并发处理：两个会话各删自己的，别的条目不丢', async ($, on) => {
  const s = setup(on)
  s.files.set(MARKER, JSON.stringify([entry({ message: 'mine-a' }), entry({ sessionId: 'session-b', message: 'mine-b' })]))
  s.setIds(['session-a', 'session-b'])
  await Promise.all([start($), start($)])
  expect([...s.texts].sort()).toEqual(['mine-a', 'mine-b'])
  expect([...s.consumed].sort()).toEqual(['session-a', 'session-b'])
  expect(s.files.has(MARKER)).toBe(false)
})

test('超过 10 分钟：不提交，自己的条目仍被删掉', async ($, on) => {
  const s = setup(on)
  s.files.set(MARKER, JSON.stringify([entry({ ts: Date.now() - MAX_AGE_MS - 1000 })]))
  await start($)
  expect(s.texts).toHaveLength(0)
  expect(s.files.has(MARKER)).toBe(false)
})

test('没有标记文件：什么都不做', async ($, on) => {
  const s = setup(on)
  await start($)
  expect(s.texts).toHaveLength(0)
})

test('worker 还没打 restartedAt（重启前的 reload / respawn）：不提交，条目留着', async ($, on) => {
  const s = setup(on)
  s.files.set(MARKER, JSON.stringify([entry({ restartedAt: undefined })]))
  await start($)
  expect(s.texts).toHaveLength(0)
  expect(s.consumed).toEqual([])
  expect(JSON.parse(s.files.get(MARKER) ?? '[]')).toHaveLength(1)
})

test('没打 restartedAt 且已过期：不提交，条目被清掉', async ($, on) => {
  const s = setup(on)
  s.files.set(MARKER, JSON.stringify([entry({ ts: Date.now() - MAX_AGE_MS - 1000, restartedAt: undefined })]))
  await start($)
  expect(s.texts).toHaveLength(0)
  expect(s.files.has(MARKER)).toBe(false)
})

test('restartedAt 早于本次调用（上一轮留下的）也不算已重启', async ($, on) => {
  const s = setup(on)
  const ts = Date.now()
  s.files.set(MARKER, JSON.stringify([entry({ ts, restartedAt: ts - 5000 })]))
  await start($)
  expect(s.texts).toHaveLength(0)
  expect(s.consumed).toEqual([])
})

test('新鲜度从等待结束算起：delaySeconds 长时 10 分钟后仍有效', () => {
  const ts = 1_700_000_000_000
  const base = { sessionId: 's', cwd: '', wake: true, message: '', ts }
  expect(isFresh(base, ts + MAX_AGE_MS + 1000)).toBe(false)
  expect(isFresh({ ...base, delaySeconds: 600 }, ts + MAX_AGE_MS + 1000)).toBe(true)
  expect(isFresh({ ...base, delaySeconds: 600 }, ts + MAX_AGE_MS + 600_000 + 1)).toBe(false)
  // A long delay does not widen the clock-skew window.
  expect(isFresh({ ...base, delaySeconds: 600 }, ts)).toBe(true)
})

// ---- real transcript shapes (jsonl lines as the engine writes them) ----
const assistantTool = (id: string, name: string, input: Record<string, unknown>) =>
  JSON.stringify({ type: 'assistant', cwd: 'D:/work', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } })
const userResult = (toolUseId: string, text: string) =>
  JSON.stringify({ type: 'user', cwd: 'D:/work', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: text }] } })
const assistantText = (text: string) =>
  JSON.stringify({ type: 'assistant', cwd: 'D:/work', message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' } })
const notification = (taskId: string, toolUseId: string) =>
  JSON.stringify({
    type: 'user',
    cwd: 'D:/work',
    origin: { kind: 'task-notification' },
    message: {
      role: 'user',
      content: `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<output-file>C:\\Temp\\x.output</output-file>\n<status>completed</status>\n</task-notification>`,
    },
  })

const BASH_BG = 'Command running in background with ID: bq25oyz93. Output is being written to: C:\\Temp\\bq25oyz93.output. You will be notified when it completes.'
const DELEGATE_START = '[delegate pro · 后台任务 bg-mvfeek2b] 已启动。完成后会自动通知你（结果和 agent ID 都在结果里）。'
const DELEGATE_DONE = 'The delegate plugin sent a message: 【delegate 后台任务 bg-mvfeek2b 完成】 [delegate pro · work · agent 1234 · 20 轮 · 100 秒] 做完了。'

test('真实格式：回合已结束，但后台 Bash 与 delegate 都还没回 → wake', () => {
  const digest = digestFromLines([
    assistantTool('toolu_bash1', 'Bash', { command: 'npm test', description: '跑测试', run_in_background: true }),
    userResult('toolu_bash1', BASH_BG),
    assistantTool('toolu_del1', 'mcp__delegate__delegate_pro', { task: '审查代码' }),
    userResult('toolu_del1', DELEGATE_START),
    assistantText('先等这两个后台任务回来。'),
  ])
  const verdict = judgeTranscript(digest)
  expect(verdict.state).toBe('working')
  expect(verdict.interrupted.map(item => item.id)).toEqual(['bq25oyz93', 'bg-mvfeek2b'])
  expect(verdict.interrupted.map(item => item.type)).toEqual(['bash', 'delegate'])
  expect(verdict.reason).toContain('bq25oyz93')
  expect(verdict.reason).toContain('bg-mvfeek2b')
})

test('真实格式：后台 Bash 有 task-notification，delegate 有完成通知 → idle', () => {
  const digest = digestFromLines([
    assistantTool('toolu_bash1', 'Bash', { command: 'npm test', description: '跑测试', run_in_background: true }),
    userResult('toolu_bash1', BASH_BG),
    assistantTool('toolu_del1', 'mcp__delegate__delegate_pro', { task: '审查代码' }),
    userResult('toolu_del1', DELEGATE_START),
    assistantText('先等这两个后台任务回来。'),
    notification('bq25oyz93', 'toolu_bash1'),
    JSON.stringify({ type: 'user', cwd: 'D:/work', message: { role: 'user', content: DELEGATE_DONE } }),
    assistantText('两个都回来了，收尾完成。'),
  ])
  const verdict = judgeTranscript(digest)
  expect(verdict.state).toBe('idle')
  expect(verdict.interrupted).toHaveLength(0)
})

test('delegate 没有终态文件时，终态通知算完成、仍在等待回复的请示不算', () => {
  for (const [label, state] of [
    ['已取消', 'idle'],
    ['取消', 'idle'],
    ['以请示结束，需要你回复', 'idle'],
    ['宿主重启中断：完成通知没送到，补在这里', 'idle'],
    ['请示', 'working'],
  ]) {
    const digest = digestFromLines([
      assistantTool('toolu_del1', 'mcp__delegate__delegate_pro', { task: '审查代码' }),
      userResult('toolu_del1', DELEGATE_START),
      wakeMessage(`The delegate plugin sent a message: 【delegate 后台任务 bg-mvfeek2b ${label}】`),
      assistantText('收到。'),
    ])
    expect(judgeTranscript(digest, undefined, new Set()).state).toBe(state)
  }
})

test('delegate 同一个工具结果补发多条终态通知 → 都不唤醒', () => {
  const digest = digestFromLines([
    assistantTool('toolu_del1', 'mcp__delegate__delegate_pro', { task: '任务一' }),
    userResult('toolu_del1', DELEGATE_START),
    assistantTool('toolu_del2', 'mcp__delegate__delegate_pro', { task: '任务二' }),
    userResult('toolu_del2', DELEGATE_START.replace('bg-mvfeek2b', 'bg-other')),
    assistantTool('toolu_del3', 'mcp__delegate__delegate_status', {}),
    userResult('toolu_del3', [
      '【delegate 后台任务 bg-mvfeek2b 完成：完成通知没送到，补在这里】',
      '【delegate 后台任务 bg-other 已取消：完成通知没送到，补在这里】',
    ].join('\n\n')),
    assistantText('收到。'),
  ])
  expect(judgeTranscript(digest).state).toBe('idle')
})

test('真实格式：后台子代理 run_in_background 未回 → wake', () => {
  const digest = digestFromLines([
    assistantTool('toolu_ag1', 'Agent', { description: '代理A', run_in_background: true }),
    userResult('toolu_ag1', ''),
    assistantText('等子代理回来。'),
  ])
  const verdict = judgeTranscript(digest)
  expect(verdict.state).toBe('working')
  expect(verdict.interrupted.map(item => item.type)).toEqual(['agent'])
})

const AGENT_ID = 'a36942c516868522d'
const AGENT_LAUNCH =
  'Async agent launched successfully. The agent is working in the background. agentId: a36942c516868522d (internal ID - do not mention to user. Use SendMessage with to: \'a36942c516868522d\' to continue this agent.)'
const AGENT_SUMMARY = 'Background agent "第十一次巡检 B 组" didn\'t finish before the restart.'
// Real completion notice for a background agent: content is a plain string and it
// carries only <task-id> (the agentId), never <tool-use-id>.
const agentDone = (agentId: string) =>
  JSON.stringify({
    type: 'user',
    cwd: 'D:/work',
    message: {
      role: 'user',
      content: `<task-notification>\n<task-id>${agentId}</task-id>\n<output-file>C:\\Temp\\tasks\\${agentId}.output</output-file>\n<status>stopped</status>\n<summary>${AGENT_SUMMARY}</summary>\n</task-notification>`,
    },
  })

test('真实格式：后台子代理按 agentId 的 <task-id> 通知完成 → idle', () => {
  const digest = digestFromLines([
    assistantTool('toolu_01AaUeNmMgKovDDQr5hrjWWr', 'Agent', { description: '第十一次巡检 B 组', subagent_type: 'browser-worker', run_in_background: true, prompt: '巡检' }),
    userResult('toolu_01AaUeNmMgKovDDQr5hrjWWr', AGENT_LAUNCH),
    assistantText('子代理已启动，等它巡检完。'),
    agentDone(AGENT_ID),
    assistantText('巡检结果收到了，收尾完成。'),
  ])
  expect(digest.backgroundAgents.map(agent => agent.agentId)).toEqual([AGENT_ID])
  const verdict = judgeTranscript(digest)
  expect(verdict.state).toBe('idle')
  expect(verdict.interrupted).toHaveLength(0)
})

const agentInterim = (agentId: string) =>
  JSON.stringify({
    type: 'user',
    cwd: 'D:/work',
    message: {
      role: 'user',
      content: `<task-notification>\n<task-id>${agentId}</task-id>\n<status>completed</status>\n<summary>Agent "重启测试" is waiting on its own background work</summary>\n<note>This agent stopped with background work of its own still running.</note>\n<result>OK</result>\n</task-notification>`,
    },
  })

test('后台子代理只有中间通知（自己的后台命令还在跑）→ 算中断', () => {
  const digest = digestFromLines([
    assistantTool('toolu_01AaUeNmMgKovDDQr5hrjWWr', 'Agent', { description: '第十一次巡检 B 组', run_in_background: true, prompt: '巡检' }),
    userResult('toolu_01AaUeNmMgKovDDQr5hrjWWr', AGENT_LAUNCH),
    agentInterim(AGENT_ID),
    assistantText('子代理还在等它的后台命令。'),
  ])
  const verdict = judgeTranscript(digest)
  expect(verdict.state).toBe('working')
  expect(verdict.interrupted.map(item => item.type)).toEqual(['agent'])
})

test('中间通知之后又来了最终通知 → 算完成', () => {
  const digest = digestFromLines([
    assistantTool('toolu_01AaUeNmMgKovDDQr5hrjWWr', 'Agent', { description: '第十一次巡检 B 组', run_in_background: true, prompt: '巡检' }),
    userResult('toolu_01AaUeNmMgKovDDQr5hrjWWr', AGENT_LAUNCH),
    agentInterim(AGENT_ID),
    agentDone(AGENT_ID),
    assistantText('收尾完成。'),
  ])
  const verdict = judgeTranscript(digest)
  expect(verdict.state).toBe('idle')
  expect(verdict.interrupted).toHaveLength(0)
})

test('真实格式：后台子代理有 agentId 但没有完成通知 → wake', () => {
  const digest = digestFromLines([
    assistantTool('toolu_01AaUeNmMgKovDDQr5hrjWWr', 'Agent', { description: '第十一次巡检 B 组', subagent_type: 'browser-worker', run_in_background: true, prompt: '巡检' }),
    userResult('toolu_01AaUeNmMgKovDDQr5hrjWWr', AGENT_LAUNCH),
    assistantText('子代理已启动，等它巡检完。'),
  ])
  expect(digest.backgroundAgents.map(agent => agent.agentId)).toEqual([AGENT_ID])
  const verdict = judgeTranscript(digest)
  expect(verdict.state).toBe('working')
  expect(verdict.interrupted.map(item => item.type)).toEqual(['agent'])
  expect(verdict.interrupted.map(item => item.id)).toEqual(['toolu_01AaUeNmMgKovDDQr5hrjWWr'])
  expect(verdict.reason).toContain('toolu_01AaUeNmMgKovDDQr5hrjWWr')
})

const CRON_RESULT = 'Scheduled recurring job 3f2a9c1b (*/5 * * * *). Session-only (not written to disk, dies when Claude exits).'

test('CronCreate 后用返回的 job id CronDelete → idle', () => {
  const digest = digestFromLines([
    assistantTool('toolu_c1', 'CronCreate', { cron: '*/5 * * * *', prompt: '看一眼', recurring: true }),
    userResult('toolu_c1', CRON_RESULT),
    assistantTool('toolu_c2', 'CronDelete', { id: '3f2a9c1b' }),
    userResult('toolu_c2', 'Cancelled job 3f2a9c1b.'),
    assistantText('done'),
  ])
  const verdict = judgeTranscript(digest)
  expect(verdict.state).toBe('idle')
  expect(verdict.interrupted).toEqual([])
})

test('CronCreate 没删 → 算中断；会话静默 40 分钟仍算，早于上次重启唤醒的不算', () => {
  const lines = [
    assistantTool('toolu_c1', 'CronCreate', { cron: '0 * * * *', prompt: '看一眼', recurring: true }),
    userResult('toolu_c1', CRON_RESULT),
    assistantText('done'),
  ]
  expect(judgeTranscript(digestFromLines(lines)).interrupted.map(item => item.type)).toEqual(['cron'])
  // An hourly cron leaves its session quiet between fires; the restart still ends it.
  const timestamp = '2026-11-10T05:00:00.000Z'
  const silent = digestFromLines([...lines, JSON.stringify({ type: 'system', timestamp })])
  const verdict = judgeTranscript(silent, Date.parse(timestamp) + 40 * 60 * 1000)
  expect(verdict.state).toBe('working')
  expect(verdict.interrupted.map(item => item.id)).toEqual(['toolu_c1'])
  const restarted = digestFromLines([
    ...lines,
    wakeMessage('[cc-restart] Claude Code 已重启，请读账本，接着之前的任务继续'),
    assistantText('继续。'),
  ])
  expect(judgeTranscript(restarted).state).toBe('idle')
})

test('回合未结束（api-request / 未完成的 tool_use）→ wake', () => {
  expect(judgeTranscript(digestFromLines([assistantText('hi'), JSON.stringify({ type: 'api-request' })])).state).toBe('working')
  expect(
    judgeTranscript(digestFromLines([assistantTool('toolu_1', 'Bash', { command: 'ls' })])).state,
  ).toBe('working')
})

test('buildPending：只有一条发起条目，其他会话进 others', () => {
  const now = 1_700_000_000_000
  const entries = buildPending(
    { sessionId: 'me', cwd: 'D:/me', message: 'go' },
    [
      {
        sessionId: 'work',
        localId: 'local_work',
        title: '干活会话',
        cwd: 'D:/w',
        state: 'working',
        reason: 'r',
        interrupted: [{ type: 'bash', id: 'b1', detail: 'npm test' }],
      },
      { sessionId: 'idle', localId: null, title: '', cwd: 'D:/i', state: 'idle', reason: 'r', interrupted: [] },
      { sessionId: 'me', localId: 'local_me', title: '自己', cwd: 'D:/me', state: 'idle', reason: 'dup', interrupted: [] },
    ],
    now,
  )
  expect(entries).toHaveLength(1)
  const entry = entries[0]!
  expect(entry.sessionId).toBe('me')
  expect(entry.initiator).toBe(true)
  expect(entry.wake).toBe(true)
  expect(entry.others).toHaveLength(2)
  expect(entry.others?.[0]?.cliSessionId).toBe('work')
  expect(entry.others?.[0]?.localId).toBe('local_work')
  expect(entry.others?.[0]?.title).toBe('干活会话')
  expect(entry.others?.[0]?.wake).toBe(true)
  expect(entry.others?.[0]?.message).toContain('b1')
  expect(entry.others?.[1]?.wake).toBe(false)
  expect(entry.message).toContain('go')
  expect(entry.message).toContain('mcp__ccd_session_mgmt__list_sessions')
  expect(entry.message).toContain('mcp__ccd_session_mgmt__send_message')
  expect(entry.message).toContain('local_work')
  expect(entry.message).toContain('work')
})

test('buildPending：没有其他会话时消息就是调用者文字', () => {
  const entries = buildPending(
    { sessionId: 'me', cwd: 'D:/me', message: 'go' },
    [{ sessionId: 'me', localId: null, title: '', cwd: 'D:/me', state: 'idle', reason: 'dup', interrupted: [] }],
    1,
  )
  expect(entries).toHaveLength(1)
  expect(entries[0]?.others).toHaveLength(0)
  expect(entries[0]?.message).toBe('go')
})

test('workingMessage：没有具体任务时用默认中断文字', () => {
  expect(workingMessage([])).toBe(INTERRUPTED_MESSAGE)
  expect(DEFAULT_MESSAGE).toContain('[cc-restart]')
})

const IDLE_TAIL = [assistantText('做完了，等你下一步。')].join('\n')
const WORKING_TAIL = [
  assistantTool('toolu_bash1', 'Bash', { command: 'npm test', description: '跑测试', run_in_background: true }),
  userResult('toolu_bash1', BASH_BG),
  assistantTool('toolu_del1', 'mcp__delegate__delegate_pro', { task: '审查代码' }),
  userResult('toolu_del1', DELEGATE_START),
  assistantText('先等这两个后台任务回来。'),
].join('\n')

const WAKE_ID = `cc-restart-wake-${Date.now() + 60_000}`

test('restart_cc：写一条发起条目，others 列出干活与空闲会话', async ($, on) => {
  const s = setup(on)
  s.setDiscover(
    JSON.stringify([
      { sessionId: 'session-work', pid: 1, transcript: 'C:/t/work.jsonl', localId: 'local_work', title: '干活会话' },
      { sessionId: 'session-idle', pid: 2, transcript: 'C:/t/idle.jsonl', localId: 'local_idle', title: '空闲会话' },
    ]),
  )
  s.setTail('C:/t/work.jsonl', WORKING_TAIL)
  s.setTail('C:/t/idle.jsonl', IDLE_TAIL)
  s.setScheduledTasks([{ id: WAKE_ID, enabled: true }])
  const result = await $.tool.call({ tool: 'mcp__cc-restart__restart_cc' as never, input: { message: 'go', wakeTaskId: WAKE_ID } })
  const entries = JSON.parse(s.files.get(MARKER) ?? '[]')
  expect(entries).toHaveLength(1)
  const entry = entries[0]
  expect(entry.sessionId).toBe('session-a')
  expect(entry.initiator).toBe(true)
  expect(entry.others).toHaveLength(2)
  expect(entry.others[0].cliSessionId).toBe('session-work')
  expect(entry.others[0].localId).toBe('local_work')
  expect(entry.others[0].title).toBe('干活会话')
  expect(entry.others[0].wake).toBe(true)
  expect(entry.others[0].message).toContain('bq25oyz93')
  expect(entry.others[0].message).toContain('bg-mvfeek2b')
  expect(entry.others[1].wake).toBe(false)
  expect(entry.message).toContain('go')
  expect(entry.message).toContain('mcp__ccd_session_mgmt__list_sessions')
  expect(entry.message).toContain('mcp__ccd_session_mgmt__send_message')
  expect(entry.message).toContain('local_work')
  expect(entry.message).toContain('session-work')
  expect(entry.message).toContain(WAKE_ID)
  expect(JSON.stringify(result)).toContain('1 个需要你用 session 工具通知')
})

for (const [label, resultPath, content] of [
  ['已取消的 delegate', 'jobs/bg-mvfeek2b/result.json', JSON.stringify({ ok: false, error: 'cancelled', endedAt: 1_700_000_000_000 })],
  ['只有 Markdown 结果的旧 delegate', 'results/bg-mvfeek2b.md', '作业已完成。'],
] as const) {
  test(`restart_cc：${label}，没有通知也不唤醒`, async ($, on) => {
    const s = setup(on)
    s.files.set(`${DELEGATE_DIR}/${resultPath}`, content)
    s.setDiscover(JSON.stringify([{ sessionId: 'session-delegate', transcript: 'C:/t/delegate.jsonl', localId: 'local_delegate' }]))
    s.setTail('C:/t/delegate.jsonl', [
      assistantTool('toolu_del1', 'mcp__delegate__delegate_pro', { task: '审查代码' }),
      userResult('toolu_del1', DELEGATE_START),
      assistantText('等 delegate 回来。'),
    ].join('\n'))
    s.setScheduledTasks([{ id: WAKE_ID, enabled: true }])
    await $.tool.call({ tool: 'mcp__cc-restart__restart_cc' as never, input: { wakeTaskId: WAKE_ID } })
    const [entry] = JSON.parse(s.files.get(MARKER) ?? '[]')
    expect(entry?.others).toHaveLength(1)
    expect(entry.others[0].wake).toBe(false)
    expect(entry.others[0].interrupted).toEqual([])
  })
}

test('restart_cc：第一步把计划写进 wake-plan.json，只返回定时任务参数、不写标记、不重启', async ($, on) => {
  const s = setup(on)
  s.setDiscover(JSON.stringify([{ sessionId: 'session-a', pid: 9, transcript: '', localId: 'local_self', title: '我' }]))
  const result = await $.tool.call({ tool: 'mcp__cc-restart__restart_cc' as never, input: { message: 'go' } })
  expect(s.files.get(MARKER)).toBeUndefined()
  const text = JSON.stringify(result)
  expect(text).toContain('create_scheduled_task')
  expect(text).toContain('local_self')
  expect(text).toContain('cc-restart-wake-')
  expect(text).toContain('不需要 wakeTaskId')
  expect(text).toMatch(/fireAt=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}/)
  const plan = JSON.parse(s.files.get(WAKE_PLAN) ?? 'null')
  expect(plan.taskId).toMatch(/^cc-restart-wake-\d+$/)
  expect(typeof plan.ts).toBe('number')
})

test('restart_cc：唤醒任务快到点时拒绝重启', async ($, on) => {
  const s = setup(on)
  const stale = `cc-restart-wake-${Date.now() - 40_000}`
  s.setScheduledTasks([{ id: stale, enabled: true }])
  const result = await $.tool.call({ tool: 'mcp__cc-restart__restart_cc' as never, input: { wakeTaskId: stale } })
  expect(s.files.get(MARKER)).toBeUndefined()
  expect(JSON.stringify(result)).toContain('wake-task-too-close')
})

test('restart_cc：唤醒任务时间充足时正常重启', async ($, on) => {
  const s = setup(on)
  const id = `cc-restart-wake-${Date.now()}`
  s.setScheduledTasks([{ id, enabled: true }])
  await $.tool.call({ tool: 'mcp__cc-restart__restart_cc' as never, input: { wakeTaskId: id } })
  expect(JSON.parse(s.files.get(MARKER) ?? '[]')).toHaveLength(1)
})

test('restart_cc：找不到本会话 localId 时拒绝第一步', async ($, on) => {
  const s = setup(on)
  const result = await $.tool.call({ tool: 'mcp__cc-restart__restart_cc' as never, input: {} })
  expect(s.files.get(MARKER)).toBeUndefined()
  expect(JSON.stringify(result)).toContain('no-local-id')
})

test('restart_cc：发现不到会话时只有发起条目、others 为空', async ($, on) => {
  const s = setup(on)
  await $.tool.call({ tool: 'mcp__cc-restart__restart_cc' as never, input: { wakeTaskId: 'none' } })
  const entries = JSON.parse(s.files.get(MARKER) ?? '[]')
  expect(entries).toHaveLength(1)
  expect(entries[0].initiator).toBe(true)
  expect(entries[0].others).toEqual([])
  expect(entries[0].message).toContain('[cc-restart]')
})

test('restart_cc：有计划但注册表里没有该任务 → wake-task-missing，不写 MARKER', async ($, on) => {
  const s = setup(on)
  s.setWakePlan({ taskId: `cc-restart-wake-${Date.now()}`, ts: Date.now() })
  const result = await $.tool.call({ tool: 'mcp__cc-restart__restart_cc' as never, input: {} })
  expect(JSON.stringify(result)).toContain('wake-task-missing')
  expect(s.files.get(MARKER)).toBeUndefined()
})

test('restart_cc：注册表里有该任务 → 正常写 MARKER 并清掉 wake-plan.json', async ($, on) => {
  const s = setup(on)
  const taskId = `cc-restart-wake-${Date.now()}`
  s.setWakePlan({ taskId, ts: Date.now() })
  s.setScheduledTasks([{ id: taskId, enabled: true }])
  const result = await $.tool.call({ tool: 'mcp__cc-restart__restart_cc' as never, input: {} })
  const entries = JSON.parse(s.files.get(MARKER) ?? '[]')
  expect(entries).toHaveLength(1)
  expect(entries[0].sessionId).toBe('session-a')
  expect(entries[0].message).toContain(taskId)
  expect(JSON.stringify(result)).toContain(taskId)
  expect(s.files.get(WAKE_PLAN) ?? '').toBe('')
})

test('restart_cc：计划文件已过期 → 丢掉旧计划，重新走第一步、不写 MARKER', async ($, on) => {
  const s = setup(on)
  s.setDiscover(JSON.stringify([{ sessionId: 'session-a', pid: 9, transcript: '', localId: 'local_self', title: '我' }]))
  const taskId = `cc-restart-wake-${Date.now() - 40_000}`
  s.setWakePlan({ taskId, ts: Date.now() - 40_000 })
  const result = await $.tool.call({ tool: 'mcp__cc-restart__restart_cc' as never, input: {} })
  const text = JSON.stringify(result)
  expect(text).toContain('create_scheduled_task')
  // The task already built from the dropped plan must be deleted, or it fires while the desktop is open.
  expect(text).toContain(`delete_scheduled_task 删掉 ${taskId}`)
  expect(s.files.get(MARKER)).toBeUndefined()
  expect(JSON.parse(s.files.get(WAKE_PLAN) ?? '{}').taskId).not.toBe(taskId)
})

test('唤醒任务的提前量随 delaySeconds 增长；默认延迟仍是旧格式 id', () => {
  const now = 1_700_000_000_000
  const short = wakeTaskPlan('local_x', now, 5)
  expect(short.taskId).toBe(`cc-restart-wake-${now}`)
  expect(wakeTaskRemainingMs(short.taskId, now)).toBe(45_000)
  const long = wakeTaskPlan('local_x', now, 600)
  expect(long.taskId).toBe(`cc-restart-wake-${now}-640`)
  expect(wakeTaskRemainingMs(long.taskId, now + 1000)).toBe(639_000)
})

test('restart_cc：delaySeconds=60 时第一步后紧接第二步能真正重启', async ($, on) => {
  const s = setup(on)
  s.setDiscover(JSON.stringify([{ sessionId: 'session-a', pid: 9, transcript: '', localId: 'local_self', title: '我' }]))
  await $.tool.call({ tool: 'mcp__cc-restart__restart_cc' as never, input: { delaySeconds: 60 } })
  const plan = JSON.parse(s.files.get(WAKE_PLAN) ?? 'null')
  expect(plan.taskId).toMatch(/^cc-restart-wake-\d+-\d+$/)
  s.setScheduledTasks([{ id: plan.taskId, enabled: true }])
  const result = await $.tool.call({ tool: 'mcp__cc-restart__restart_cc' as never, input: { delaySeconds: 60 } })
  expect(JSON.stringify(result)).not.toContain('create-wake-task')
  const entries = JSON.parse(s.files.get(MARKER) ?? '[]')
  expect(entries).toHaveLength(1)
  expect(entries[0].delaySeconds).toBe(60)
})

test('restart_cc：注册表里的任务被禁用也算没建好', async ($, on) => {
  const s = setup(on)
  const taskId = `cc-restart-wake-${Date.now()}`
  s.setWakePlan({ taskId, ts: Date.now() })
  s.setScheduledTasks([{ id: taskId, enabled: false }])
  const result = await $.tool.call({ tool: 'mcp__cc-restart__restart_cc' as never, input: {} })
  expect(JSON.stringify(result)).toContain('wake-task-missing')
  expect(s.files.get(MARKER)).toBeUndefined()
})

test('a session silent for days is not woken, even when its last message is a handoff', () => {
  const at = Date.parse('2026-11-10T05:24:34.255Z')
  const handoff = JSON.stringify({
    type: 'user',
    timestamp: '2026-11-10T05:24:34.255Z',
    message: { role: 'user', content: '这是第 6 个窗口，上一个窗口的对话不在上下文里。' },
  })
  const digest = digestFromLines([handoff])
  expect(digest.lastTs).toBe(at)
  expect(judgeTranscript(digest, at + 4 * 24 * 3600 * 1000).state).toBe('idle')
  // Just before the restart the same last message still means an unanswered turn.
  expect(judgeTranscript(digest, at + 60 * 1000).state).toBe('working')
  // No clock given: the old judgement.
  expect(judgeTranscript(digest).state).toBe('working')
})

test('后台子代理超过静默阈值且没有通知 → idle', () => {
  const timestamp = '2026-11-10T05:00:00.000Z'
  const digest = digestFromLines([
    assistantTool('toolu_ag1', 'Agent', { description: '代理A', run_in_background: true }),
    userResult('toolu_ag1', ''),
    assistantText('等子代理回来。'),
    JSON.stringify({ type: 'system', timestamp }),
  ])
  const threshold = Date.parse(timestamp) + STALE_AFTER_MS
  expect(judgeTranscript(digest, threshold).interrupted.map(item => item.type)).toEqual(['agent'])
  const verdict = judgeTranscript(digest, threshold + 1)
  expect(verdict.state).toBe('idle')
  expect(verdict.interrupted).toEqual([])
})

test('后台 Bash 超过静默阈值且没有通知 → idle', () => {
  const timestamp = '2026-11-10T05:00:00.000Z'
  const digest = digestFromLines([
    assistantTool('toolu_bash1', 'Bash', { command: 'npm test', run_in_background: true }),
    userResult('toolu_bash1', BASH_BG),
    assistantText('等测试完成。'),
    JSON.stringify({ type: 'system', timestamp }),
  ])
  const verdict = judgeTranscript(digest, Date.parse(timestamp) + STALE_AFTER_MS + 1)
  expect(verdict.state).toBe('idle')
  expect(verdict.interrupted).toEqual([])
})

test('a stale session with a background job nobody reported on is still listed', () => {
  const lines = [
    assistantTool('toolu_del1', 'mcp__delegate__delegate_pro', { task: '审查代码' }),
    userResult('toolu_del1', DELEGATE_START),
    assistantText('先等它回来。'),
    JSON.stringify({ type: 'system', timestamp: '2026-11-10T05:00:00.000Z' }),
  ]
  const verdict = judgeTranscript(digestFromLines(lines), Date.parse('2026-11-10T09:00:00.000Z'))
  expect(verdict.interrupted.map(item => item.id)).toEqual(['bg-mvfeek2b'])
  expect(verdict.state).toBe('working')
})

const wakeMessage = (text: string) => JSON.stringify({ type: 'user', cwd: 'D:/work', message: { role: 'user', content: text } })

test('a background job started before an earlier restart wake message is not listed again', () => {
  const lines = [
    assistantTool('toolu_del1', 'mcp__delegate__delegate_pro', { task: '审查代码' }),
    userResult('toolu_del1', DELEGATE_START),
    assistantTool('toolu_ag1', 'Agent', { description: '代理A', run_in_background: true }),
    userResult('toolu_ag1', ''),
    assistantText('先等它们回来。'),
    wakeMessage('[cc-restart] Claude Code 刚被重启，你上一轮被中断了。请先检查中断前在做的事情的真实状态。'),
    assistantText('旧作业已随重启终止，没有要接着做的。'),
  ]
  const verdict = judgeTranscript(digestFromLines(lines))
  expect(verdict.interrupted).toHaveLength(0)
  expect(verdict.state).toBe('idle')
})

test('a job started after the wake message still counts, and a quoted wake message is not a restart', () => {
  const after = [
    wakeMessage('The cc-restart plugin sent a message:\n[cc-restart] Claude Code 已重启，请读账本，接着之前的任务继续'),
    assistantTool('toolu_bash1', 'Bash', { command: 'npm test', run_in_background: true }),
    userResult('toolu_bash1', BASH_BG),
    assistantText('等它回来。'),
  ]
  expect(judgeTranscript(digestFromLines(after)).interrupted.map(item => item.id)).toEqual(['bq25oyz93'])
  const quoted = [
    assistantTool('toolu_bash1', 'Bash', { command: 'npm test', run_in_background: true }),
    userResult('toolu_bash1', BASH_BG),
    assistantText('等它回来。'),
    wakeMessage('这是第 6 个窗口，上一个窗口的对话不在上下文里。' + '说明'.repeat(200) + '\n[cc-restart] Claude Code 已重启，请读账本'),
    assistantText('继续等。'),
  ]
  expect(judgeTranscript(digestFromLines(quoted)).interrupted.map(item => item.id)).toEqual(['bq25oyz93'])
})
