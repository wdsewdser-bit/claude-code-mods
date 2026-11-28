// node --test delegate/tests/run-agy.test.mjs
import assert from 'node:assert/strict'
import test from 'node:test'
import { agentFileOf, agentKindOf, argsOf, interactiveArgsOf, isInteractiveMode, ensureTrustedWorkspace, matchConversation, detectResumeFork, resumeForkErrorOf, isAgyResumeReady, evaluateInteractiveTurn, expectedLabelOf, servedLabelsOf, modelCheckOf, createTranslator, promptOf, recoveredTurn, retrySuffix, nextRetryState, fitPrompt, ptcEnvOf } from '../scripts/run-agy.mjs'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

test('each mode runs its own agent with permissions auto-approved; resume passes the conversation', () => {
  const work = argsOf({ mode: 'work', model: 'gemini-4-hydrogen-medium' }, 'do it', null)
  assert.deepEqual(work, ['--print=do it', '--output-format', 'stream-json', '--agent', 'cc-delegate-work', '--dangerously-skip-permissions', '--model', 'gemini-4-hydrogen-medium'])
  const read = argsOf({ mode: 'read' }, 'look', 'abc')
  assert.ok(read.includes('cc-delegate-read') && !read.includes('--mode'))
  assert.deepEqual(read.slice(-2), ['--conversation', 'abc'])
})

test('agent files drop agy defaults and route work through ptc run_code', () => {
  const read = agentFileOf('read')
  assert.match(read, /excludeDefaultComponents: true/)
  assert.match(read, /inheritMcp: true/)
  assert.match(read, /TASK_TERMINAL/)
  assert.match(read, /call_mcp_tool/)
  assert.match(read, /POLICY_DENIED/)
  // 白名单和 mcpServers 都不能写（前者报 not found，后者让 agent 加载失败）
  assert.doesNotMatch(read, /^tools:|^mcpServers:/m)
  assert.doesNotMatch(read, /@@SDK@@/)
  assert.match(agentFileOf('work'), /cc-delegate-work/)
  // 派出去的活是一次性的：不教 lib.def 登记，只说可调用全局库
  for (const k of ['read', 'work']) {
    assert.doesNotMatch(agentFileOf(k), /lib\.def/)
    assert.match(agentFileOf(k), /lib\.help\(\) 列出全局库现有函数/)
  }
})

test('the first prompt names the working directory; follow-ups are bare', () => {
  assert.equal(promptOf({ task: 'T', cwd: 'C:/x' }, true), '工作目录：C:/x\n\nT')
  assert.equal(promptOf({ mode: 'work', task: 'T' }, false), 'T')
})

test('thinking from the transcript is put before the text of that step', () => {
  const tr = createTranslator('m', step => (step === 3 ? 'plan it' : ''))
  const su = s => ({ event: 'step_update', step_update: s })
  tr.on(su({ step_type: 'agent_response', state: 'ACTIVE', step_index: 3, text_delta: 'ok' }))
  const [ev] = tr.on(su({ step_type: 'agent_response', state: 'DONE', step_index: 3, usage: {} }))
  assert.deepEqual(ev.message.content, [{ type: 'thinking', thinking: 'plan it' }, { type: 'text', text: 'ok' }])
})

test('agy events become assistant lines with tool_use, text and usage', () => {
  const tr = createTranslator('m')
  const su = s => ({ event: 'step_update', step_update: s })
  assert.deepEqual(tr.on(su({ step_type: 'agent_response', state: 'ACTIVE', text_delta: 'he' })), [])
  tr.on(su({ step_type: 'agent_response', state: 'ACTIVE', text_delta: 'llo' }))
  const [done] = tr.on(su({ step_type: 'agent_response', state: 'DONE', usage: { input_tokens: 10, cache_read_tokens: 5, output_tokens: 3, thinking_tokens: 2 } }))
  assert.equal(done.type, 'assistant')
  assert.deepEqual(done.message.content, [{ type: 'text', text: 'hello' }])
  assert.deepEqual(done.message.usage, { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 5 })
  const [tool] = tr.on(su({ step_type: 'tool', state: 'ACTIVE', tool_name: 'write_file', tool_info: { parameters: { Path: 'x' } } }))
  assert.deepEqual(tool.message.content, [{ type: 'tool_use', name: 'write_file', input: { Path: 'x' } }])
  assert.deepEqual(tr.on(su({ step_type: 'tool', state: 'DONE', tool_name: 'write_file' })), [])
  const [ptc] = tr.on(su({ step_type: 'tool', state: 'ACTIVE', tool_name: 'call_mcp_tool', tool_info: { parameters: { ServerName: 'ptc', ToolName: 'run_code', Arguments: { code: 'return 1' } } } }))
  assert.deepEqual(ptc.message.content, [{ type: 'tool_use', name: 'run_code', input: { code: 'return 1' } }])
  assert.deepEqual(tr.usage, { input: 10, cacheRead: 5, cacheWrite: 0, output: 5 })
  assert.equal(tr.turns, 1)
  assert.equal(tr.context, 15)
})

test('flush emits un-DONE text as an assistant event without changing turns or usage', () => {
  const tr = createTranslator('m')
  const su = s => ({ event: 'step_update', step_update: s })
  assert.deepEqual(tr.on(su({ step_type: 'agent_response', state: 'ACTIVE', text_delta: 'par' })), [])
  assert.deepEqual(tr.on(su({ step_type: 'agent_response', state: 'ACTIVE', text_delta: 'tial' })), [])
  const flushed = tr.flush()
  assert.equal(flushed.length, 1)
  assert.equal(flushed[0].type, 'assistant')
  assert.deepEqual(flushed[0].message.content, [{ type: 'text', text: 'partial' }])
  assert.equal(flushed[0].message.usage, undefined)
  assert.deepEqual(tr.flush(), [])
  assert.equal(tr.turns, 0)
  assert.deepEqual(tr.usage, { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 })
})

test('ptc:false picks the native agent, which never mentions run_code', () => {
  assert.equal(agentKindOf({ mode: 'work', ptc: false }), 'native')
  assert.equal(agentKindOf({ mode: 'work' }), 'work')
  assert.equal(agentKindOf({ mode: 'read' }), 'read')
  assert.ok(argsOf({ mode: 'work', ptc: false }, 'p', null).includes('cc-delegate-native-work'))
  const file = agentFileOf('native')
  assert.match(file, /^name: cc-delegate-native-work$/m)
  assert.doesNotMatch(file, /run_code|ptc|mcpServers/)
})

// 断流判定：夹具是 agy 真实会话 e528d7dd 第 74–88 步（第 76 步是断流的 ERROR_MESSAGE，之后 agy 自己接着跑完）。
const fixtureSteps = fs.readFileSync(new URL('./fixtures/agy-interrupt-e528d7dd.jsonl', import.meta.url), 'utf8')
  .split('\n').filter(Boolean).map(l => JSON.parse(l))
const STREAM_ERR = 'The stream was interrupted. Please continue the task you were working on.'
const FAILED = { status: 'ERROR', error: STREAM_ERR }

test('断流后恢复并完成：判为恢复，计 1 次断流', () => {
  assert.deepEqual(recoveredTurn(fixtureSteps, 0, FAILED), { interrupts: 1 })
})

test('续跑时带着历史断流错误：只看续跑起点之后，历史错误不计入本轮', () => {
  const resumed = [...fixtureSteps, { step_index: 89, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: '续跑的最终报告' }]
  assert.deepEqual(recoveredTurn(resumed, 89, FAILED), { interrupts: 0 })
})

test('真失败：断流后没有任何回复，最后一步是错误，不判恢复', () => {
  assert.equal(recoveredTurn(fixtureSteps.slice(0, 3), 0, FAILED), null)
})

test('报错文本与 agy 记录的错误步骤不相等（结构化比对失败）：不判恢复，退化成失败', () => {
  assert.equal(recoveredTurn(fixtureSteps, 0, { status: 'ERROR', error: 'quota exceeded' }), null)
})

test('成功的结果不做判定', () => {
  assert.equal(recoveredTurn(fixtureSteps, 0, { status: 'SUCCESS', error: STREAM_ERR }), null)
})

test('失败时的说明带上本轮断流次数和最后一次错误，历史错误不计入', () => {
  assert.equal(retrySuffix(fixtureSteps, 0), `（本轮断流 1 次，最后一次：${STREAM_ERR}）`)
  assert.equal(retrySuffix(fixtureSteps, 89), '')
})

test('实时重试状态：错误步骤记为重试中，之后的回复或工具调用清掉“重试中”，次数保留', () => {
  let st = null
  st = nextRetryState(st, { step_type: 'error_message' })
  assert.deepEqual(st, { count: 1, retrying: true })
  st = nextRetryState(st, { step_type: 'agent_response' })
  assert.deepEqual(st, { count: 1, retrying: false })
  st = nextRetryState(st, { step_type: 'error_message' })
  assert.deepEqual(st, { count: 2, retrying: true })
  st = nextRetryState(st, { step_type: 'tool' })
  assert.deepEqual(st, { count: 2, retrying: false })
  assert.equal(nextRetryState(null, { step_type: 'user_input' }), null)
})

test('最后一步是只发工具调用的中间回复（没有正文）：不判恢复', () => {
  const midTool = [...fixtureSteps.slice(0, 3), { step_index: 77, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: '' }]
  assert.equal(recoveredTurn(midTool, 0, FAILED), null)
})

test('被取消的作业即使历史里有断流记录，也不判成恢复', () => {
  assert.equal(recoveredTurn(fixtureSteps, 0, FAILED, true), null)
})


// 提示词里的 run_code 示例在 ptc MCP 服务器里真跑：read 模式的走只读沙箱，work 模式的走可写沙箱。
const callPtc = (cwd, code, readonly) => new Promise((resolve, reject) => {
  const server = path.resolve(import.meta.dirname, '..', '..', 'ptc-run', 'mcp', 'server.mjs')
  const env = { ...process.env, PTC_MCP_CWD: cwd, PTC_MCP_SCOPE: 'agy-ex-test' }
  if (readonly) env.PTC_RUN_READONLY = '1'; else delete env.PTC_RUN_READONLY
  const child = spawn(process.execPath, [server], { cwd, env, windowsHide: true })
  let out = ''
  child.stdout.on('data', d => { out += d })
  child.on('error', reject)
  child.on('close', () => {
    const msg = out.split('\n').filter(Boolean).map(l => JSON.parse(l)).find(m => m.id === 1)
    resolve(msg?.result)
  })
  child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_code', arguments: { description: '示例', code } } }) + '\n')
})
test('the ptc MCP server describes run_code without lib.def', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-desc-'))
  try {
    const server = path.resolve(import.meta.dirname, '..', '..', 'ptc-run', 'mcp', 'server.mjs')
    const out = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [server], { cwd: dir, env: { ...process.env, PTC_MCP_CWD: dir }, windowsHide: true })
      let s = ''
      child.stdout.on('data', d => { s += d })
      child.on('error', reject)
      child.on('close', () => resolve(s))
      child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n')
    })
    const desc = JSON.parse(out.split('\n').find(Boolean)).result.tools[0].description
    assert.doesNotMatch(desc, /lib\.def/)
    assert.match(desc, /lib\.help\(\) 列出全局库现有函数/)
    assert.match(desc, /tools\.grep/)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

const codeBlocks = text => [...text.matchAll(/```js\n([\s\S]*?)```/g)].map(m => m[1])

test('the run_code examples in the agent prompts run in the ptc sandbox', { timeout: 120000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ex-'))
  fs.mkdirSync(path.join(dir, 'src'))
  fs.writeFileSync(path.join(dir, 'src', 'config.mjs'), 'export function parseConfig () {\n  return { timeout: 30 }\n}\n// TODO: env\n')
  fs.writeFileSync(path.join(dir, 'src', 'app.mjs'), "import { parseConfig } from './config.mjs'\nexport async function main () { return parseConfig() }\n")
  fs.writeFileSync(path.join(dir, 'src', 'config.test.mjs'), "import test from 'node:test'\nimport assert from 'node:assert'\nimport { parseConfig } from './config.mjs'\ntest('t', () => assert.ok(parseConfig().timeout > 0))\n")
  try {
    for (const [kind, readonly] of [['read', true], ['work', false]]) {
      const blocks = codeBlocks(agentFileOf(kind))
      assert.equal(blocks.length, kind === 'read' ? 2 : 3, kind)
      for (const code of blocks) {
        const r = await callPtc(dir, code, readonly)
        // 只读沙箱读不到会话库时会多一行 [lib] 提示（程序照常运行），与示例无关
        const text = (r?.content?.map(c => c.text).join('') ?? '').split('\n').filter(l => !l.startsWith('[lib]')).join('\n')
        assert.ok(r && !r.isError, `${kind} 示例失败：${code.split('\n')[0]}\n${text}`)
        assert.doesNotMatch(text, /Error|POLICY_DENIED|失败/, text)
        if (code.includes('示例 1')) assert.match(text, /文件 3 个[\s\S]*config\.mjs:1 export function parseConfig[\s\S]*TODO: src\/config\.mjs=1/)
        if (code.includes('示例 2')) assert.match(text, /app\.mjs:1> import \{ parseConfig \}/)
        if (code.includes('示例 3')) assert.match(text, /改 1 处；测试 通过；残留 0/)
      }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

// 模型核对：按独立日志里的标签判断请求的模型是否生效
{
  const a = argsOf({ mode: 'work', model: 'gemini-4-hydrogen-high' }, 'p', null, 'C:/x/agy.log')
  assert.deepEqual(a.slice(a.indexOf('--log-file'), a.indexOf('--log-file') + 2), ['--log-file', 'C:/x/agy.log'])
  assert.ok(!argsOf({ mode: 'work' }, 'p', null).includes('--log-file'))
  assert.equal(expectedLabelOf('gemini-4-hydrogen-high'), 'Gemini 4 Hydrogen (High)')
  assert.equal(expectedLabelOf('gemini-4-neon-xhigh'), 'Gemini 4 Neon (XHigh)')
  assert.equal(expectedLabelOf('gemini-4-hydrogen'), null)
  const log = 'I1 x] Propagating selected model override to backend: label="Gemini 4 Argon (Medium)"\nI2 y] Propagating selected model override to backend: label="Gemini 4 Argon (Medium)"\n'
  assert.deepEqual(servedLabelsOf(log), ['Gemini 4 Argon (Medium)'])
  assert.match(modelCheckOf('gemini-4-hydrogen-high', servedLabelsOf(log)), /实际选中：Gemini 4 Argon \(Medium\)/)
  assert.equal(modelCheckOf('gemini-4-hydrogen-high', ['Gemini 4 Argon (Medium)', 'Gemini 4 Hydrogen (High)']), null)
  assert.equal(modelCheckOf('gemini-4-hydrogen-high', []), null)
}


test('交互模式开关与参数：默认 print，DELEGATE_AGY_MODE=interactive 或 job.agyMode=interactive 才切交互', () => {
  const prev = process.env.DELEGATE_AGY_MODE
  // 不读本机 ~/.claude/delegate/agy.json：指向一个空目录，测的是“没有配置文件时默认 print”。
  const prevDir = process.env.DELEGATE_AGY_CONFIG_DIR
  process.env.DELEGATE_AGY_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mode-'))
  try {
    delete process.env.DELEGATE_AGY_MODE
    assert.equal(isInteractiveMode({}), false)
    assert.equal(isInteractiveMode({ agyMode: 'interactive' }), true)
    process.env.DELEGATE_AGY_MODE = 'interactive'
    assert.equal(isInteractiveMode({}), true)
    assert.equal(isInteractiveMode({ agyMode: 'print' }), false)
  } finally {
    if (prev === undefined) delete process.env.DELEGATE_AGY_MODE
    else process.env.DELEGATE_AGY_MODE = prev
    if (prevDir === undefined) delete process.env.DELEGATE_AGY_CONFIG_DIR
    else process.env.DELEGATE_AGY_CONFIG_DIR = prevDir
  }
  const firstArgs = interactiveArgsOf({ mode: 'work', model: 'gemini-4-hydrogen-medium' }, 'hello', null, 'C:/x/a.log')
  assert.deepEqual(firstArgs, [
    '--agent', 'cc-delegate-work',
    '--dangerously-skip-permissions',
    '--model', 'gemini-4-hydrogen-medium',
    '--log-file', 'C:/x/a.log',
    '-i', 'hello',
  ])
  assert.ok(!firstArgs.includes('--output-format'))
  // 续跑时不带 -i，避免与 agy 异步加载会话流产生启动竞态
  const resumeArgs = interactiveArgsOf({ mode: 'work', model: 'gemini-4-hydrogen-medium' }, 'hello', 'conv-1', 'C:/x/a.log')
  assert.deepEqual(resumeArgs, [
    '--agent', 'cc-delegate-work',
    '--dangerously-skip-permissions',
    '--model', 'gemini-4-hydrogen-medium',
    '--conversation', 'conv-1',
    '--log-file', 'C:/x/a.log',
  ])
})

test('ensureTrustedWorkspace 原子写入并保留其他键，不重复添加', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-trust-'))
  try {
    const file = path.join(dir, 'settings.json')
    fs.writeFileSync(file, JSON.stringify({ theme: 'dark', trustedWorkspaces: ['C:\\existing'] }))
    const cwd = path.join(dir, 'proj')
    assert.equal(ensureTrustedWorkspace(cwd, file), true)
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(saved.theme, 'dark')
    assert.deepEqual(saved.trustedWorkspaces, ['C:\\existing', path.resolve(cwd)])
    assert.equal(ensureTrustedWorkspace(cwd, file), false)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('matchConversation 只认启动后新出现的 brain 目录且首条 USER_INPUT 含前 200 字', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-brain-'))
  try {
    fs.mkdirSync(path.join(dir, 'old-conv'))
    fs.mkdirSync(path.join(dir, 'other-conv'))
    fs.mkdirSync(path.join(dir, 'mine-conv'))
    const prompt = '工作目录：C:/x\n\n' + 'A'.repeat(250)
    const stepsMap = {
      'old-conv': [{ step_index: 0, type: 'USER_INPUT', content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` }],
      'other-conv': [{ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\ncompletely different\n</USER_REQUEST>' }],
      'mine-conv': [{ step_index: 0, type: 'USER_INPUT', content: `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` }],
    }
    assert.equal(matchConversation(dir, new Set(['old-conv']), prompt, id => stepsMap[id] ?? []), 'mine-conv')
    assert.equal(matchConversation(dir, new Set(['old-conv', 'mine-conv']), prompt, id => stepsMap[id] ?? []), null)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('transcript_full 步骤转成 events.jsonl 的 assistant 事件（含思考、文本、ptc run_code 与 usage）', () => {
  const tr = createTranslator('gemini-4-hydrogen-medium')
  const ev1 = tr.onTranscriptStep({
    step_index: 1,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    thinking: '先读文件',
    content: '',
    tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: 'ptc', ToolName: 'run_code', Arguments: { description: '读', code: 'return 1' } } }],
    input_tokens: 500,
    cache_read_tokens: 100,
    output_tokens: 40,
  })
  assert.equal(ev1.length, 1)
  assert.deepEqual(ev1[0].message.content, [
    { type: 'thinking', thinking: '先读文件' },
    { type: 'tool_use', name: 'run_code', input: { description: '读', code: 'return 1' } },
  ])
  const ev2 = tr.onTranscriptStep({
    step_index: 3,
    source: 'MODEL',
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    content: 'ok',
    input_tokens: 600,
    cache_read_tokens: 200,
    output_tokens: 10,
  })
  assert.equal(ev2[0].message.content[0].text, 'ok')
  assert.equal(tr.turns, 2)
  assert.equal(tr.context, 800)
  assert.deepEqual(tr.usage, { input: 1100, cacheRead: 300, cacheWrite: 0, output: 50 })
})

test('evaluateInteractiveTurn 回合结束与断流恢复/失败判定', () => {
  const base = [
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'hi' },
  ]
  assert.deepEqual(evaluateInteractiveTurn(base, 0, 5000), { done: false })
  const withTool = [...base, { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', tool_calls: [{ name: 'call_mcp_tool' }] }]
  assert.deepEqual(evaluateInteractiveTurn(withTool, 0, 5000), { done: false })
  const final = [...withTool, { step_index: 2, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: 'done' }]
  assert.deepEqual(evaluateInteractiveTurn(final, 0, 1000), { done: false })
  assert.deepEqual(evaluateInteractiveTurn(final, 0, 1500), { done: true, ok: true, text: 'done', interrupts: 0 })
  const errThenRecover = [...base, { step_index: 1, type: 'ERROR_MESSAGE', error: 'stream err' }, { step_index: 2, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: 'ok' }]
  assert.deepEqual(evaluateInteractiveTurn(errThenRecover, 0, 1500), { done: true, ok: true, text: 'ok', interrupts: 1 })
  const errStall = [...base, { step_index: 1, type: 'ERROR_MESSAGE', error: 'fatal err' }]
  assert.deepEqual(evaluateInteractiveTurn(errStall, 0, 2000, 15000, false), { done: false })
  assert.deepEqual(evaluateInteractiveTurn(errStall, 0, 15000, 15000, false), { done: true, ok: false, error: 'fatal err' })
})

test('agy-pty.py ConPTY 宿主支持启动、input+\\r、screen 日志与 kill 退出', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pty-test-'))
  const screen = path.join(dir, 'screen.log')
  const pty = path.resolve(import.meta.dirname, '..', 'scripts', 'agy-pty.py')
  try {
    const child = spawn('python', ['-I', pty, '--cwd', dir, '--screen', screen, '--', 'python', '-I', '-u', '-c', 'import sys, time; s = sys.stdin.readline().strip(); print("ECHO:" + s, flush=True); time.sleep(30)'], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const events = []
    let buf = ''
    let killed = false
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', d => {
      buf += d
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (!line) continue
        const ev = JSON.parse(line)
        events.push(ev)
        if (ev.event === 'started') {
          setTimeout(() => child.stdin.write(JSON.stringify({ type: 'input', text: 'ping-123' }) + '\n'), 200)
          const poll = setInterval(() => {
            try {
              if (!killed && fs.readFileSync(screen, 'utf8').includes('ECHO:ping-123')) {
                killed = true
                clearInterval(poll)
                child.stdin.write(JSON.stringify({ type: 'kill' }) + '\n')
              }
            } catch {}
          }, 50)
          setTimeout(() => { clearInterval(poll); if (!killed) { killed = true; child.stdin.write(JSON.stringify({ type: 'kill' }) + '\n') } }, 5000).unref?.()
        }
      }
    })
    const code = await new Promise((resolve, reject) => {
      child.on('error', reject)
      child.on('close', resolve)
    })
    assert.equal(code, 0)
    assert.equal(events[0]?.event, 'started')
    assert.ok(typeof events[0]?.pid === 'number' && events[0].pid > 0)
    assert.equal(events[events.length - 1]?.event, 'exit')
    assert.match(fs.readFileSync(screen, 'utf8'), /ECHO:ping-123/)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('保活回滚后 transcript_full 含重复 step_index 时，按 startLine 切片仍只取本轮新步骤', () => {
  const steps = [
    // 第一轮真实对话
    { step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'first' },
    { step_index: 1, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: 'first ok' },
    // 一次保活追加（随后 db 被回滚，所以下一轮真实对话仍从 step_index 2 开始）
    { step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'KEEPALIVE 只回复 K' },
    { step_index: 3, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: 'K' },
  ]
  const startLine = steps.length
  const withNewTurn = [
    ...steps,
    { step_index: 2, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE', content: 'real resume' },
    { step_index: 3, type: 'ERROR_MESSAGE', error: 'net err' },
    { step_index: 4, type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'DONE', content: 'resume ok' },
  ]
  const verdict = evaluateInteractiveTurn(withNewTurn.slice(startLine), 0, 1500)
  assert.deepEqual(verdict, { done: true, ok: true, text: 'resume ok', interrupts: 1 })
  const rec = recoveredTurn(withNewTurn.slice(startLine), 0, { status: 'ERROR', error: 'net err' })
  assert.deepEqual(rec, { interrupts: 1 })
})

test('detectResumeFork 检测 print 与交互模式续跑分叉并生成明确错误', () => {
  // 1) print 模式：init 返回的 conversation_id 与请求不一致
  assert.equal(detectResumeFork('conv-orig', { initConvId: 'conv-orig' }), null)
  assert.equal(detectResumeFork(null, { initConvId: 'conv-new' }), null)
  const printFork = detectResumeFork('conv-orig', { initConvId: 'conv-fork' })
  assert.equal(printFork, 'conv-fork')
  assert.equal(
    resumeForkErrorOf(printFork),
    'resume failed: agy started a new conversation conv-fork; the original context was not carried over'
  )

  // 2) 交互模式：新出现的 brain 目录首条 USER_INPUT 含本轮 prompt
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fork-'))
  try {
    fs.mkdirSync(path.join(dir, 'conv-orig'))
    fs.mkdirSync(path.join(dir, 'other-new'))
    fs.mkdirSync(path.join(dir, 'fork-new'))
    const known = new Set(['conv-orig'])
    const stepsMap = {
      'other-new': [{ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\n无关会话\n</USER_REQUEST>' }],
      'fork-new': [{ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\n继续排查问题\n</USER_REQUEST>' }],
    }
    assert.equal(
      detectResumeFork('conv-orig', { brainRoot: dir, knownDirs: known, prompt: '继续排查问题', readSteps: id => stepsMap[id] ?? [] }),
      'fork-new'
    )
    assert.equal(
      detectResumeFork('conv-orig', { brainRoot: dir, knownDirs: known, prompt: '另一段提示词', readSteps: id => stepsMap[id] ?? [] }),
      null
    )
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('isAgyResumeReady 仅在会话更新流与首次重绘都完成时返回 true', () => {
  const cid = 'conv-123'
  assert.equal(isAgyResumeReady('', cid), false)
  assert.equal(isAgyResumeReady(`Starting conversation update stream for ${cid}\n`, cid), false)
  assert.equal(isAgyResumeReady('Full redraw completed\n', cid), false)
  assert.equal(
    isAgyResumeReady(`Starting conversation update stream for ${cid}\nFull redraw completed (RerenderAll) for conversation ${cid}\n`, cid),
    true
  )
})

// 长提示落盘：只读沙箱只读 cwd 和 PTC_RUN_READ_ROOTS，落盘目录必须并进去，否则 agent 读不到自己的任务。
test('long prompts go to their own dir, which read mode adds to the inherited read roots', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fit-'))
  try {
    const short = fitPrompt('short', () => { throw new Error('不该落盘') })
    assert.deepEqual(short, { prompt: 'short' })
    const taskDir = path.join(dir, 'task')
    const long = fitPrompt('x'.repeat(30_000), () => taskDir, '追加的消息')
    assert.equal(long.readDir, taskDir)
    assert.ok(long.prompt.length < 1000 && long.prompt.startsWith('追加的消息较长'))
    const file = long.prompt.slice(long.prompt.lastIndexOf('：') + 1)
    assert.equal(fs.readFileSync(file, 'utf8').length, 30_000)
    const base = { PATH: 'p', PTC_RUN_READ_ROOTS: 'C:/given' }
    const read = ptcEnvOf({ mode: 'read', jobId: 'j' }, 'C:/cwd', base, [taskDir])
    assert.equal(read.PTC_RUN_READONLY, '1')
    assert.deepEqual(read.PTC_RUN_READ_ROOTS.split(path.delimiter), ['C:/given', taskDir])
    assert.equal(ptcEnvOf({ mode: 'read' }, 'C:/cwd', base, []).PTC_RUN_READ_ROOTS, 'C:/given')
    assert.equal(ptcEnvOf({ mode: 'work' }, 'C:/cwd', base, [taskDir]).PTC_RUN_READ_ROOTS, 'C:/given')
    const native = ptcEnvOf({ mode: 'read', ptc: false }, 'C:/cwd', { ...base, PTC_MCP_CWD: 'x', PTC_RUN_READONLY: '1' }, [taskDir])
    assert.equal(native.PTC_MCP_CWD, undefined)
    assert.equal(native.PTC_RUN_READONLY, undefined)
    assert.equal(base.PTC_RUN_READ_ROOTS, 'C:/given')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('the read-only sandbox can read the long-prompt file through the env ptcEnvOf builds', { timeout: 60000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fit-ro-'))
  const cwd = path.join(root, 'cwd')
  fs.mkdirSync(cwd)
  try {
    const { prompt, readDir } = fitPrompt('需要读到的任务 ' + 'y'.repeat(30_000), () => path.join(root, 'jobs', 'j1', 'task'))
    const file = prompt.slice(prompt.lastIndexOf('：') + 1)
    const server = path.resolve(import.meta.dirname, '..', '..', 'ptc-run', 'mcp', 'server.mjs')
    const env = ptcEnvOf({ mode: 'read', jobId: 'fit-test' }, cwd, (({ PTC_RUN_READ_ROOTS, ...rest }) => rest)(process.env), [readDir])
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [server], { cwd, env, windowsHide: true })
      let out = ''
      child.stdout.on('data', d => { out += d })
      child.on('error', reject)
      child.on('close', () => resolve(out.split('\n').filter(Boolean).map(l => JSON.parse(l)).find(m => m.id === 1)?.result))
      const code = `console.log(tools.read({ path: ${JSON.stringify(file)} }).slice(0, 40))`
      child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_code', arguments: { description: '读任务', code } } }) + '\n')
    })
    const text = result?.content?.map(c => c.text).join('') ?? ''
    assert.ok(result && !result.isError, text)
    assert.match(text, /需要读到的任务/)
    assert.doesNotMatch(text, /POLICY_DENIED/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
