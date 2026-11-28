// delegate_agy: one delegated job through the official Antigravity CLI (agy.exe, AGY subscription).
// No proxy, no CPA, no token handling: agy uses its own cached sign-in. stdin: the job JSON;
// stdout: one JSON line with the same shape run-delegate.mjs gives (ok/text/sessionId/turns/ms/models/terminal).
// A job with jobId also gets ~/.claude/delegate/jobs/<jobId>/ like the other channels: status.json,
// events.jsonl (agy's events translated to the assistant/result lines the panel reads), result.json;
// the cancel file stops the child tree, inbox/*.json messages become follow-up turns of the same conversation.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hardRules, reportRules } from './ptc-rules.mjs'
import { fileURLToPath } from 'node:url'
import { agySessionPathOf, agySessionRecordOf, keepaliveRootOf, readAgySessionFile, releaseAgyLock, waitForAgyLock, writeAgySession } from './keepalive-lib.mjs'
import { spawnDaemon as spawnKeepaliveDaemon } from './keepalive.mjs'

// 由 launch.mjs 脱离插件进程树启动时：任务在 --input 文件里（附带宿主的环境变量），最终结果另写一份到 --reply 文件。
// 这样插件热重载、宿主退出都杀不到 runner。直接用 stdin 启动的老方式照旧可用。
const argAfter = flag => {
  const i = process.argv.indexOf(flag)
  return i === -1 ? undefined : process.argv[i + 1]
}
// 只有本文件是入口脚本时才认 --input/--reply：别的 runner 经 import 链加载本模块时（keepalive.mjs 会 import run-agy.mjs），
// 若也去读并删掉 --input，真正的 runner 就拿不到作业，报 "the job on stdin is not JSON"。
// Only the entry script consumes --input/--reply; an imported copy must not eat the other runner's job file.
const IS_ENTRY = (() => {
  if (!process.argv[1]) return false
  const real = p => { try { return fs.realpathSync(p) } catch { return path.resolve(p) } }
  return real(process.argv[1]) === real(fileURLToPath(import.meta.url))
})()
const REPLY_FILE = IS_ENTRY ? argAfter('--reply') : undefined
let INPUT_JOB
{
  const inputFile = IS_ENTRY ? argAfter('--input') : undefined
  if (inputFile !== undefined) {
    try {
      const raw = JSON.parse(fs.readFileSync(inputFile, 'utf8'))
      for (const [k, v] of Object.entries(raw.env ?? {})) if (typeof v === 'string') process.env[k] = v
      INPUT_JOB = JSON.stringify(raw.job ?? {})
    } catch {}
    try { fs.rmSync(inputFile, { force: true }) } catch {}
  }
}
const writeReply = value => {
  if (REPLY_FILE === undefined) return
  try {
    fs.writeFileSync(REPLY_FILE + '.tmp', JSON.stringify(value))
    fs.renameSync(REPLY_FILE + '.tmp', REPLY_FILE)
  } catch {}
}

const here = path.dirname(fileURLToPath(import.meta.url))

const home = os.homedir()
const JOBS_ROOT = process.env.DELEGATE_JOBS_DIR || path.join(home, '.claude', 'delegate', 'jobs')
const MAX_EVENT_BYTES = 512 * 1024
const STATUS_EVERY_MS = 400
const HEARTBEAT_MS = 5000
const POLL_MS = 500
const TIME_LIMIT_MS = 2 * 60 * 60 * 1000
// Windows caps a command line at 32767 chars; a longer task goes through a file the agent reads first.
const ARG_MAX = 24_000
const TERMINAL_RE = /TASK_TERMINAL:\s*[*`_]*\s*(completed|blocked|failed)/gi

export const agyExe = () => {
  if (process.env.DELEGATE_AGY) return process.env.DELEGATE_AGY
  const local = process.env.LOCALAPPDATA
  const exe = local ? path.join(local, 'agy', 'bin', 'agy.exe') : ''
  return exe !== '' && fs.existsSync(exe) ? exe : 'agy'
}

const terminalOf = text => {
  if (typeof text !== 'string') return null
  let found = null
  for (const m of text.matchAll(TERMINAL_RE)) found = m[1].toLowerCase()
  return found
}

const finish = (value, code = 0) => {
  writeReply(value)
  process.stdout.write(JSON.stringify(value) + '\n')
  process.exit(code)
}

const readStdin = () =>
  new Promise((resolve, reject) => {
    if (INPUT_JOB !== undefined) return resolve(INPUT_JOB)
    let s = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', d => (s += d))
    process.stdin.on('end', () => resolve(s))
    process.stdin.on('error', reject)
  })

// ── 自定义 agent：excludeDefaultComponents 去掉 agy 默认的提示词段落和内置工具（浏览器、联网搜索、子代理、
// 技能、插件……），系统提示只剩下面这段。干活只用一个工具：ptc-run 的 run_code（和 DS 通道同一个沙箱），
// 由 ptc-run/mcp/server.mjs 以 MCP 服务器提供，agy 里经通用的 call_mcp_tool（server "ptc"）调用。
// 服务器要先全局注册一次：agy mcp add ptc node <仓库>/ptc-run/mcp/server.mjs（ensurePtcServer 会做）。
// 服务器只在带 PTC_MCP_CWD 的进程里暴露工具，所以人自己开的 agy / IDE 会话看不到它。
// 只读：PTC_RUN_READONLY=1 让 run_code 走 ptc-run 的只读 broker（写文件、跑命令直接 POLICY_DENIED），是硬隔离。
// agent 不写 tools 白名单：写了 call_mcp_tool 会报 not found；不写时只剩 call_mcp_tool / list_resources /
// read_resource / manage_task。frontmatter 里也不能写 mcpServers（agent 会加载失败）。
// agy 1.5.x 起自定义 agent 默认不继承全局 MCP：不写 inheritMcp: true 会只剩 list_resources / read_resource /
// manage_task，并报 server ptc is not allowed in this context。
const AGENTS_DIR = process.env.DELEGATE_AGY_AGENTS_DIR || path.join(home, '.gemini', 'config', 'agents')
const PTC_SERVER = path.resolve(here, '..', '..', 'ptc-run', 'mcp', 'server.mjs')

// run_code 的 SDK 说明：和主会话 run_code 的工具说明同一份（ptc-run/src/register.tpl.ts 的 DESC_PARTS）。
// 派出去的活是一次性的：去掉 lib.def 登记示例，只留一句可调用全局库（全局库对每个会话都加载，会话库按作业各自独立）。
export const forDelegate = s => s.replace(/\n\/\/[^\n]*\nlib\.def\([^\n]*\nconsole\.log\(lib\.[^\n]*/, '') + ' lib.help() 列出全局库现有函数，可直接 lib.xxx() 调用。'
const sdkText = () => {
  try {
    const tpl = fs.readFileSync(path.resolve(here, '..', '..', 'ptc-run', 'src', 'register.tpl.ts'), 'utf8')
    const m = /const DESC_PARTS = \[([\s\S]*?)\]\r?\n/.exec(tpl)
    if (m) return forDelegate((0, eval)('[' + m[1] + ']').join(' '))
  } catch {}
  return 'tools.* 都是同步的（不要 .then）：tools.read/write/edit/replace/glob/grep/peek/batch/bash/sh/parallel，ref.*，lib.*；tools.help() 列出主题。'
}

// run_code 示例：read 模式只给只读的，work 模式再加一个"改+验证"。示例在 delegate/tests/run-agy.test.mjs 里真跑一遍。
const EX_SURVEY = [
  '// 示例 1：首次摸项目，独立的查询放进同一个程序',
  'const files = tools.glob({ pattern: "**/*.mjs", path: "src" })',
  'const fns = tools.grep({ pattern: "export (async )?function \\\\w+", path: "src" })',
  'const todo = tools.grep({ pattern: "TODO|FIXME", path: "src", outputMode: "count" })',
  'console.log(`文件 ${files.total} 个`)',
  'for (const h of fns.items) console.log(`${h.file}:${h.line} ${h.text.trim()}`)',
  'console.log("TODO:", todo.items.map(i => `${i.file}=${i.count}`).join(" "))',
]
const EX_LOCATE = [
  '// 示例 2：找出一个名字的全部位置，每处带上下文，只打印摘录',
  'const hits = tools.grep({ pattern: "\\\\bparseConfig\\\\b", path: "src", before: 2, after: 2 })',
  'for (const h of hits.items) console.log(`${h.file}:${h.line}${h.context ? " " : ">"} ${h.text}`)',
  'const sizes = files => files.map(f => [f, tools.read({ path: f }).split("\\n").length]).sort((a, b) => b[1] - a[1])',
  'console.log(sizes(tools.glob({ pattern: "*.mjs", path: "src" }).items).slice(0, 3))',
]
const EX_CHANGE = [
  '// 示例 3：一个阶段的全部改动 + 验证，只打印结论',
  'const e = tools.edit({ path: "src/config.mjs", old: "timeout: 30", new: "timeout: 60" })',
  'const t = tools.sh("node --test", { tail: 20 })',
  'const left = tools.grep({ pattern: "timeout: 30", path: "src" })',
  'console.log(`改 ${e.replaced} 处；测试 ${t.code === 0 ? "通过" : "失败"}；残留 ${left.total}`)',
  'if (t.code !== 0) console.log(t.text)',
]
const block = lines => ['```js', ...lines, '```']
const EX_NOTES = '- tools.* 同步返回，不要 await/.then；read 返回字符串，numbered:true 时每行带 "N: " 前缀，正则别用 ^ 锚定行首。'
export const EXAMPLES = { read: [EX_SURVEY, EX_LOCATE], work: [EX_SURVEY, EX_LOCATE, EX_CHANGE] }
const examplesOf = kind => ['', '## run_code 示例', EX_NOTES, ...EXAMPLES[kind].flatMap(block)]

const COMMON_RULES = [
  '你是主会话派出的执行代理，在 Windows 上工作。按任务说明做，不扩大范围，不再派给别人。',
  '',
  '## 唯一的工具：run_code',
  '用 call_mcp_tool 调用，ServerName 填 "ptc"，ToolName 填 "run_code"，Arguments 是 {"description": "<一句中文，说明这个程序要做什么>", "code": "<异步函数体>"}，可选 timeoutMs、root、maxChars。description 必填，用户靠它看你在做什么。',
  '每次调用只打印需要的摘录，单次输出上限约 9500 字节（中文约 3000 字），超出部分会被截掉，结尾提示“输出被截断”并写明显示到第几行：没显示的就是没读到。读文件每次约 60–80 行，一次调用只读一段。大文件用 tools.grep 定位、tools.read 带 offset/limit 分批读；看到“输出被截断”或“saved to”就说明没读全，从提示的位置接着读，不要当作已读。',
  '程序里只有 console.log 的输出和 return 的值会回来。相对路径以任务给的工作目录为准。',
  '',
  ...hardRules('sync'),
  '',
  '## SDK',
  '@@SDK@@',
  '',
  ...reportRules,
]
// 不带 ptc 的 native agent 的规则：用 agy 自带工具干活，不提 run_code。
const NATIVE_RULES = [
  '你是主会话派出的执行代理，在 Windows 上工作。按任务说明做，不扩大范围，不再派给别人。',
  '',
  '## 工具',
  '用 agy 自带的文件读写、搜索和命令工具干活（工具名以你当前可用的为准，不要猜）。',
  '',
  ...COMMON_RULES.slice(COMMON_RULES.indexOf('## 规则')),
]
const AGENTS = {
  work: {
    name: 'cc-delegate-work',
    body: [...COMMON_RULES, '- 你可以改文件、跑命令（tools.bash / tools.sh 跑的是 cmd/PowerShell 环境下的命令）；改完要读文件或跑命令核实结果。', ...examplesOf('work')],
  },
  read: {
    name: 'cc-delegate-read',
    body: [...COMMON_RULES, '- 这是只读任务：run_code 是只读沙箱，只能 read/glob/grep/peek 和 ref.*，写文件和跑命令会返回 POLICY_DENIED；不要尝试改动，需要改的写进报告。', ...examplesOf('read')],
  },
  // 不带 ptc 的对照组：不写 run_code 相关提示，启动时也不设 PTC_* 环境变量，所以 ptc 服务器不会暴露工具。
  native: {
    name: 'cc-delegate-native-work',
    body: [...NATIVE_RULES, '- 你可以改文件、跑命令（用 run_command）；改完要读文件或跑命令核实结果。'],
  },
}

export const agentFileOf = kind => {
  const a = AGENTS[kind]
  return [
    '---',
    `name: ${a.name}`,
    `description: claude-code delegate 的${kind === 'read' ? '只读' : '执行'}代理（由 delegate 插件自动生成，改动会被覆盖）`,
    'mainAgent: true',
    ...(kind === 'native' ? ['tools: [read_file, write_file, edit_file, run_command]'] : ['excludeDefaultComponents: true', 'inheritMcp: true']),
    '---',
    ...a.body.map(l => (l === '@@SDK@@' ? sdkText() : l)),
    '',
  ].join('\n')
}

// ptc 服务器全局注册一次（~/.gemini/config/mcp_config.json，IDE 和 CLI 共用）；已注册且路径相同就不动。
export const ensurePtcServer = () => {
  const file = path.join(home, '.gemini', 'config', 'mcp_config.json')
  let cfg = {}
  try { cfg = JSON.parse(fs.readFileSync(file, 'utf8') || '{}') } catch {}
  const have = cfg?.mcpServers?.ptc
  const want = PTC_SERVER.replace(/\\/g, '/')
  if (have && Array.isArray(have.args) && String(have.args[0]).replace(/\\/g, '/') === want && have.disabled !== true) return
  const run = spawnSync(agyExe(), ['mcp', 'add', 'ptc', 'node', want], { encoding: 'utf8', windowsHide: true, timeout: 60_000 })
  if (run.status !== 0) throw new Error(`agy mcp add 失败：${String(run.stderr || run.stdout).trim().slice(-200)}`)
}

export const ensureAgent = kind => {
  const file = path.join(AGENTS_DIR, AGENTS[kind].name, 'agent.md')
  const want = agentFileOf(kind)
  let have = ''
  try { have = fs.readFileSync(file, 'utf8') } catch {}
  if (have === want) return
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, want)
}

export const promptOf = (job, first) => {
  const task = String(job.task ?? '')
  if (!first) return task
  const cwd = typeof job.cwd === 'string' && job.cwd !== '' ? job.cwd : process.cwd()
  return `工作目录：${cwd}\n\n${task}`
}

// ptc:false 选不带 ptc 的 native agent（对照组）；否则按模式选 work / read。
export const agentKindOf = job => (job.ptc === false ? 'native' : job.mode === 'work' ? 'work' : 'read')

// 开关优先级：作业字段 > 环境变量 > ~/.claude/delegate/agy.json 的 mode（MCP 宿主的环境改不了，用文件开）。
export const agyModeFileOf = () => path.join(process.env.DELEGATE_AGY_CONFIG_DIR || path.join(home, '.claude', 'delegate'), 'agy.json')
const agyModeFromFile = () => {
  try { const o = JSON.parse(fs.readFileSync(agyModeFileOf(), 'utf8')); return typeof o?.mode === 'string' ? o.mode : undefined } catch { return undefined }
}
export const isInteractiveMode = job => (job?.agyMode ?? process.env.DELEGATE_AGY_MODE ?? agyModeFromFile()) === 'interactive'

export const argsOf = (job, prompt, conversation, logFile) => {
  const kind = agentKindOf(job)
  // 只读靠 agent 的工具白名单（没有写文件和命令工具），所以两种模式都自动批准：
  // print 模式下被拒的权限请求会让这一轮直接结束、报告为空。
  const args = [`--print=${prompt}`, '--output-format', 'stream-json', '--agent', AGENTS[kind].name, '--dangerously-skip-permissions']
  if (typeof job.model === 'string' && job.model !== '') args.push('--model', job.model)
  if (conversation) args.push('--conversation', conversation)
  // 每轮单独的日志文件：agy 默认按秒命名，同一秒启动的额度探测会写进同一个文件、覆盖模型标签。
  if (logFile) args.push('--log-file', logFile)
  return args
}

export const interactiveArgsOf = (job, prompt, conversation, logFile) => {
  const kind = agentKindOf(job)
  const args = ['--agent', AGENTS[kind].name, '--dangerously-skip-permissions']
  if (typeof job.model === 'string' && job.model !== '') args.push('--model', job.model)
  if (conversation) args.push('--conversation', conversation)
  if (logFile) args.push('--log-file', logFile)
  // 续跑（--conversation）时不带 -i：agy 启动时异步加载会话流，-i 会在加载完成前触发 HandleUserInput 从而分叉新会话。
  if (prompt && !conversation) args.push('-i', prompt)
  return args
}

export const ensureTrustedWorkspace = (cwd, settingsFile = path.join(home, '.gemini', 'antigravity-cli', 'settings.json')) => {
  const norm = path.resolve(cwd)
  let cfg = {}
  try {
    const raw = fs.readFileSync(settingsFile, 'utf8')
    if (raw.trim() !== '') cfg = JSON.parse(raw)
  } catch {}
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) cfg = {}
  const list = Array.isArray(cfg.trustedWorkspaces) ? cfg.trustedWorkspaces : []
  if (list.some(p => String(p).toLowerCase() === norm.toLowerCase())) return false
  cfg.trustedWorkspaces = [...list, norm]
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true })
  const tmp = `${settingsFile}.tmp.${process.pid}.${Date.now()}`
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n')
  fs.renameSync(tmp, settingsFile)
  return true
}

// 请求的模型 id → agy 日志里的标签，如 gemini-4-hydrogen-high → "Gemini 4 Hydrogen (High)"；不带档位的 id 不核对。
export const expectedLabelOf = model => {
  const m = typeof model === 'string' ? model.match(/^gemini-(\d+(?:\.\d+)?)-([a-z]+)-(low|medium|high|xhigh)$/) : null
  if (!m) return null
  const cap = s => s[0].toUpperCase() + s.slice(1)
  return `Gemini ${m[1]} ${cap(m[2])} (${m[3] === 'xhigh' ? 'XHigh' : cap(m[3])})`
}
// agy 日志里 "Propagating selected model override to backend: label=..." 的全部标签（去重，按出现顺序）。
export const servedLabelsOf = text => [...new Set([...String(text).matchAll(/override to backend: label="([^"\n]+)"/g)].map(m => m[1]))]
// 请求的模型没出现在实际标签里时给出一行提示；看不到标签（日志缺失）时不报。
export const modelCheckOf = (model, labels) => {
  const want = expectedLabelOf(model)
  if (!want || labels.length === 0 || labels.includes(want)) return null
  return `[模型核对] 请求 ${model}（${want}），agy 实际选中：${labels.join('、')}`
}
const turnLogs = []

// agy event → the Claude-stream-shaped lines liveEvents/usageOf already read.
// thinkingOf(stepIndex)：stream-json 里没有思考文本（只有 thinking_tokens），由调用方从 agy 的会话转写里取。
export const createTranslator = (model, thinkingOf = () => '') => {
  let text = ''
  let msg = 0
  const usage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
  let context = 0
  let turns = 0
  const assistant = (content, u) => ({
    type: 'assistant',
    message: { id: `agy-${++msg}`, model, role: 'assistant', content, ...(u ? { usage: u } : {}) },
  })
  return {
    usage,
    get context() { return context },
    get turns() { return turns },
    get text() { return text },
    on(o) {
      const out = []
      if (o?.event === 'step_update') {
        const s = o.step_update ?? {}
        if (s.step_type === 'agent_response') {
          if (typeof s.text_delta === 'string') text += s.text_delta
          if (s.state === 'DONE') {
            turns += 1
            const u = s.usage ?? {}
            const inp = Number(u.input_tokens) || 0
            const cr = Number(u.cache_read_tokens) || 0
            const op = (Number(u.output_tokens) || 0) + (Number(u.thinking_tokens) || 0)
            usage.input += inp
            usage.cacheRead += cr
            usage.output += op
            if (inp + cr > 0) context = inp + cr
            let thought = ''
            try { thought = String(thinkingOf(s.step_index) ?? '').trim() } catch {}
            const blocks = [...(thought === '' ? [] : [{ type: 'thinking', thinking: thought }]), ...(text.trim() === '' ? [] : [{ type: 'text', text }])]
            out.push(assistant(blocks, { input_tokens: inp, cache_read_input_tokens: cr, output_tokens: op }))
            text = ''
          }
        } else if (s.step_type === 'tool' && s.state === 'ACTIVE') {
          const info = s.tool_info ?? {}
          // ptc 的 run_code 经 call_mcp_tool（事件里也可能叫 mcp_ptc_run_code）调用：面板上显示成 run_code 和它的参数。
          const raw = String(s.tool_name ?? info.name ?? 'tool')
          const params = info.parameters ?? {}
          const ptc = raw === 'mcp_ptc_run_code' || (raw === 'call_mcp_tool' && params.ServerName === 'ptc')
          out.push(assistant([{ type: 'tool_use', name: ptc ? 'run_code' : raw, input: ptc ? (params.Arguments ?? params) : params }]))
        }
      }
      return out
    },
    onTranscriptStep(step) {
      if (!step || step.source !== 'MODEL' || step.type !== 'PLANNER_RESPONSE' || step.status !== 'DONE') return []
      const thought = typeof step.thinking === 'string' ? step.thinking.trim() : ''
      const content = typeof step.content === 'string' ? step.content : ''
      const toolCalls = Array.isArray(step.tool_calls) ? step.tool_calls : []
      const blocks = []
      if (thought !== '') blocks.push({ type: 'thinking', thinking: thought })
      if (content.trim() !== '') blocks.push({ type: 'text', text: content })
      for (const tc of toolCalls) {
        const raw = String(tc?.name ?? 'tool')
        const params = tc?.args ?? {}
        const ptc = raw === 'mcp_ptc_run_code' || (raw === 'call_mcp_tool' && params.ServerName === 'ptc')
        blocks.push({ type: 'tool_use', name: ptc ? 'run_code' : raw, input: ptc ? (params.Arguments ?? params) : params })
      }
      const inp = Number(step.input_tokens) || 0
      const cr = Number(step.cache_read_tokens) || 0
      const op = (Number(step.output_tokens) || 0) + (Number(step.thinking_tokens) || 0)
      usage.input += inp
      usage.cacheRead += cr
      usage.output += op
      if (inp + cr > 0) context = inp + cr
      turns += 1
      if (content.trim() !== '') text = content
      if (blocks.length === 0 && inp + cr + op === 0) return []
      return [assistant(blocks, { input_tokens: inp, cache_read_input_tokens: cr, output_tokens: op })]
    },
    flush() {
      if (text.trim() === '') { text = ''; return [] }
      const ev = assistant([{ type: 'text', text }])
      text = ''
      return [ev]
    },
  }
}

const createControl = (jobId, job) => {
  const dir = path.join(JOBS_ROOT, jobId)
  const files = {
    dir,
    status: path.join(dir, 'status.json'),
    events: path.join(dir, 'events.jsonl'),
    rotated: path.join(dir, 'events.1.jsonl'),
    result: path.join(dir, 'result.json'),
    inbox: path.join(dir, 'inbox'),
    cancel: path.join(dir, 'cancel'),
    errors: path.join(dir, 'errors.log'),
  }
  try { fs.mkdirSync(files.inbox, { recursive: true }) } catch {}
  let bytes = 0
  try { bytes = fs.statSync(files.events).size } catch {}
  const state = {
    jobId,
    pid: process.pid,
    childPid: null,
    sessionId: job.resume ? String(job.resume) : null,
    phase: 'starting',
    stream: job.stream === true,
    tier: 'agy',
    model: typeof job.model === 'string' ? job.model : null,
    cwd: typeof job.cwd === 'string' && job.cwd !== '' ? job.cwd : process.cwd(),
    startedAt: Date.now(),
    updatedAt: 0,
    turns: 0,
    lastTool: null,
    lastText: '',
    askWaitMs: 0,
    outputTokens: 0,
    contextTokens: 0,
    usage: null,
  }
  const noteError = (what, e) => {
    try { fs.appendFileSync(files.errors, `${new Date().toISOString()} ${what}: ${e?.message ?? e}\n`) } catch {}
  }
  let lastWrite = 0
  const write = force => {
    const now = Date.now()
    if (!force && now - lastWrite < STATUS_EVERY_MS) return
    lastWrite = now
    state.updatedAt = now
    try { fs.writeFileSync(files.status, JSON.stringify(state)) } catch (e) { noteError('status', e) }
  }
  const append = obj => {
    const line = JSON.stringify(obj)
    try {
      if (bytes > MAX_EVENT_BYTES) {
        fs.renameSync(files.events, files.rotated)
        bytes = 0
      }
      fs.appendFileSync(files.events, line + '\n')
      bytes += Buffer.byteLength(line) + 1
    } catch (e) { noteError('events', e) }
  }
  const drain = () => {
    let names = []
    try { names = fs.readdirSync(files.inbox).filter(n => n.endsWith('.json')).sort() } catch { return [] }
    const out = []
    for (const name of names) {
      const file = path.join(files.inbox, name)
      let text = ''
      try {
        const o = JSON.parse(fs.readFileSync(file, 'utf8'))
        text = typeof o?.text === 'string' ? o.text : typeof o?.message === 'string' ? o.message : ''
      } catch { continue }
      try { fs.unlinkSync(file) } catch {}
      if (text.trim() !== '') out.push(text)
    }
    return out
  }
  const isCancelled = () => { try { return fs.existsSync(files.cancel) } catch { return false } }
  const heartbeat = setInterval(() => write(true), HEARTBEAT_MS)
  heartbeat.unref?.()
  write(true)
  return {
    files, state, write, append, drain, isCancelled, noteError,
    finish(value) {
      const endedAt = Date.now()
      try { fs.writeFileSync(files.result, JSON.stringify({ ...value, jobId, endedAt })) } catch (e) { noteError('result', e) }
      state.phase = value.error === 'cancelled' ? 'cancelled' : value.ok ? 'done' : 'failed'
      state.endedAt = endedAt
      if (typeof value.sessionId === 'string' && value.sessionId !== '') state.sessionId = value.sessionId
      if (typeof value.turns === 'number') state.turns = value.turns
      if (typeof value.text === 'string' && value.text !== '') state.lastText = value.text.slice(0, 600)
      write(true)
      clearInterval(heartbeat)
    },
  }
}

export const killTree = pid => {
  if (!pid) return
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true })
    else process.kill(pid, 'SIGTERM')
  } catch {}
}

// One agy turn. Resolves with what the result event said (or why there was none).
// ptc 服务器从 agy 继承环境：PTC_MCP_CWD 让它暴露 run_code 并以此为工作目录，只读模式加 PTC_RUN_READONLY。
// 只读沙箱只能读 cwd 和 PTC_RUN_READ_ROOTS：长提示落盘的目录（readDirs）要并进去（保留继承来的），否则 agent 读不到自己的任务。
export const ptcEnvOf = (job, cwd, base, readDirs = []) => {
  const env = { ...base }
  if (job.ptc === false) {
    delete env.PTC_MCP_CWD
    delete env.PTC_MCP_SCOPE
    delete env.PTC_RUN_READONLY
    delete env.PTC_MCP_MAX_BYTES
    return env
  }
  Object.assign(env, { PTC_MCP_CWD: cwd, PTC_MCP_SCOPE: `agy-${job.jobId ?? 'job'}`, PTC_RUN_READONLY: job.mode === 'work' ? '0' : '1', PTC_MCP_MAX_BYTES: '9500' })
  if (job.mode !== 'work' && readDirs.length > 0) {
    const inherited = String(env.PTC_RUN_READ_ROOTS ?? '').split(path.delimiter).map(s => s.trim()).filter(Boolean)
    env.PTC_RUN_READ_ROOTS = [...new Set([...inherited, ...readDirs])].join(path.delimiter)
  }
  return env
}

// 超过 ARG_MAX 的提示（首个任务和后续插话都一样）写进 dirOf() 给的单独目录，命令行里只留一句指路的话。
// 返回 { prompt, readDir }：readDir 要交给 ptcEnvOf，只读模式才读得到这个文件。
export const fitPrompt = (text, dirOf, what = '任务说明') => {
  if (text.length <= ARG_MAX) return { prompt: text }
  const dir = dirOf()
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `task-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.md`)
  fs.writeFileSync(file, text)
  return { prompt: `${what}较长，完整内容在这个文件里，先读完它（只有 run_code 时用 tools.read({ path })），再严格按里面的要求执行：${file}`, readDir: dir }
}

const runTurn = (job, prompt, conversation, control, tr, deadline, readDirs = []) =>
  new Promise(resolve => {
    const exe = agyExe()
    const cwd = typeof job.cwd === 'string' && job.cwd !== '' ? job.cwd : process.cwd()
    let child
    try {
      const env = ptcEnvOf(job, cwd, process.env, readDirs)
      const logFile = path.join(control?.files.dir ?? os.tmpdir(), `agy-cli-${process.pid}-${Date.now()}.log`)
      turnLogs.push({ file: logFile, temp: !control })
      child = spawn(exe, argsOf(job, prompt, conversation, logFile), { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      resolve({ error: `agy 启动失败（${exe}）：${e?.message ?? e}` })
      return
    }
    if (control) { control.state.childPid = child.pid ?? null; control.state.phase = 'working'; control.write(true) }
    let buf = ''
    let stderr = ''
    let result = null
    let convId = conversation || null
    let cancelled = false
    let timedOut = false
    let settled = false
    const emit = ev => {
      control?.append(ev)
      if (control) {
        const blocks = ev.message.content
        const tool = blocks.find(b => b.type === 'tool_use')
        if (tool) control.state.lastTool = tool.name
        const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('').trim()
        if (text) control.state.lastText = text.slice(0, 600)
        control.state.turns = tr.turns
        control.state.outputTokens = tr.usage.output
        control.state.contextTokens = tr.context
        control.state.usage = { ...tr.usage }
        control.write(false)
      }
    }
    const onLine = line => {
      if (line.trim() === '') return
      if (process.env.DELEGATE_AGY_RAW_LOG) { try { fs.appendFileSync(process.env.DELEGATE_AGY_RAW_LOG, line + '\n') } catch {} }
      let o
      try { o = JSON.parse(line) } catch { return }
      if (o.event === 'step_update' && control) {
        const next = nextRetryState(control.state.retry, o.step_update)
        if (next !== control.state.retry) { control.state.retry = next; control.write(true) }
      }
      if (o.event === 'init' && typeof o.conversation_id === 'string') {
        const forked = detectResumeFork(conversation, { initConvId: o.conversation_id })
        if (forked) {
          if (!settled) {
            settled = true
            clearInterval(timer)
            killTree(child.pid)
            resolve({ error: resumeForkErrorOf(forked), convId: conversation })
          }
          return
        }
        convId = o.conversation_id
        if (control) { control.state.sessionId = convId; control.write(true) }
      }
      if (o.event === 'result') { result = o.result ?? {}; return }
      for (const ev of tr.on(o)) emit(ev)
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', d => {
      buf += d
      let i
      while ((i = buf.indexOf('\n')) >= 0) { onLine(buf.slice(0, i)); buf = buf.slice(i + 1) }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', d => { stderr = (stderr + d).slice(-4000) })
    const timer = setInterval(() => {
      if (!cancelled && control?.isCancelled()) { cancelled = true; killTree(child.pid) }
      if (!timedOut && Date.now() > deadline) { timedOut = true; killTree(child.pid) }
    }, POLL_MS)
    child.on('error', e => { stderr += `\n${e?.message ?? e}` })
    child.on('close', code => {
      if (settled) return
      clearInterval(timer)
      if (buf.trim() !== '') onLine(buf)
      if (settled) return
      settled = true
      const tail = tr.text
      for (const ev of tr.flush()) emit(ev)
      resolve({ code, result, convId, stderr, cancelled, timedOut, tail })
    })
  })

// agy 把每一步写进 brain/<会话>/.system_generated/logs/transcript_full.jsonl，step_index 从 0 连续编号。
export const stepsOf = conv => {
  if (!conv) return []
  const file = path.join(home, '.gemini', 'antigravity-cli', 'brain', String(conv), '.system_generated', 'logs', 'transcript_full.jsonl')
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim() !== '').map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  } catch { return [] }
}

export const matchConversation = (brainRoot, knownDirs, promptNeedle, readSteps = stepsOf) => {
  const needle = String(promptNeedle ?? '').trim().slice(0, 200)
  let entries = []
  try { entries = fs.readdirSync(brainRoot, { withFileTypes: true }) } catch { return null }
  for (const d of entries) {
    if (!d.isDirectory() || knownDirs.has(d.name)) continue
    const steps = readSteps(d.name)
    const user = steps.find(st => st.type === 'USER_INPUT')
    if (!user) continue
    if (needle === '' || (typeof user.content === 'string' && user.content.includes(needle))) return d.name
  }
  return null
}

export const resumeForkErrorOf = newId => `resume failed: agy started a new conversation ${newId}; the original context was not carried over`

export const detectResumeFork = (requestedConvId, { initConvId, brainRoot, knownDirs, prompt, readSteps = stepsOf } = {}) => {
  if (!requestedConvId) return null
  if (typeof initConvId === 'string' && initConvId !== '' && initConvId !== requestedConvId) return initConvId
  if (brainRoot && knownDirs) {
    const found = matchConversation(brainRoot, knownDirs, prompt, readSteps)
    if (found && found !== requestedConvId) return found
  }
  return null
}

export const isAgyResumeReady = (logText, convId) =>
  Boolean(convId && typeof logText === 'string' && logText.includes(`Starting conversation update stream for ${convId}`) && logText.includes('Full redraw completed'))

const INTERACTIVE_QUIET_MS = 1500
export const INTERACTIVE_ERROR_STALL_MS = 15_000

export const evaluateInteractiveTurn = (steps, startStep, quietMs, errorStallMs = INTERACTIVE_ERROR_STALL_MS, exited = false) => {
  const userStep = steps.find(st => st.step_index >= startStep && st.type === 'USER_INPUT')
  if (!userStep) {
    return exited ? { done: true, ok: false, error: 'agy 已退出，未记录本轮用户输入' } : { done: false }
  }
  const sinceUser = steps.filter(st => st.step_index > userStep.step_index)
  if (sinceUser.length === 0) {
    return exited ? { done: true, ok: false, error: 'agy 已退出，没有模型响应' } : { done: false }
  }
  const last = sinceUser[sinceUser.length - 1]
  const isFinalCandidate =
    last.source === 'MODEL' &&
    last.type === 'PLANNER_RESPONSE' &&
    last.status === 'DONE' &&
    (!Array.isArray(last.tool_calls) || last.tool_calls.length === 0)
  if (isFinalCandidate) {
    if (exited || quietMs >= INTERACTIVE_QUIET_MS) {
      return {
        done: true,
        ok: true,
        text: typeof last.content === 'string' ? last.content : '',
        interrupts: sinceUser.filter(isErrStep).length,
      }
    }
    return { done: false }
  }
  if (isErrStep(last)) {
    if (exited || quietMs >= errorStallMs) {
      return { done: true, ok: false, error: String(last.error ?? last.content ?? 'agy interactive error') }
    }
    return { done: false }
  }
  return exited ? { done: true, ok: false, error: 'agy 已退出，本轮未完成' } : { done: false }
}

const runInteractiveTurn = (job, prompt, conversation, control, tr, deadline, startLine = 0, readDirs = []) =>
  new Promise(resolve => {
    const exe = agyExe()
    const cwd = typeof job.cwd === 'string' && job.cwd !== '' ? job.cwd : process.cwd()
    const brainRoot = path.join(home, '.gemini', 'antigravity-cli', 'brain')
    const knownDirs = new Set()
    try {
      for (const d of fs.readdirSync(brainRoot, { withFileTypes: true })) {
        if (d.isDirectory()) knownDirs.add(d.name)
      }
    } catch {}
    let child
    let logFile = ''
    try {
      ensureTrustedWorkspace(cwd)
      const env = ptcEnvOf(job, cwd, process.env, readDirs)
      logFile = path.join(control?.files.dir ?? os.tmpdir(), `agy-cli-${process.pid}-${Date.now()}.log`)
      turnLogs.push({ file: logFile, temp: !control })
      const screenArgs = control ? ['--screen', path.join(control.files.dir, `agy-screen-${Date.now()}.log`)] : []
      const ptyScript = path.join(here, 'agy-pty.py')
      const agyArgs = interactiveArgsOf(job, prompt, conversation, logFile)
      child = spawn('python', ['-I', ptyScript, '--cwd', cwd, ...screenArgs, '--', exe, ...agyArgs], {
        cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (e) {
      resolve({ error: `agy 交互模式启动失败（${exe}）：${e?.message ?? e}` })
      return
    }
    if (control) { control.state.childPid = child.pid ?? null; control.state.phase = 'working'; control.write(true) }
    let agyPid = null
    let ptyBuf = ''
    let stderr = ''
    let convId = conversation || null
    let cancelled = false
    let timedOut = false
    let ptyExited = false
    let ptyExitCode = null
    let settled = false
    let killSent = false
    let lastSig = ''
    let lastChangeAt = Date.now()
    const startedAt = Date.now()
    let inputSent = !conversation
    const emittedSteps = new Set()
    const emit = ev => {
      control?.append(ev)
      if (control) {
        const blocks = ev.message.content
        const tool = blocks.find(b => b.type === 'tool_use')
        if (tool) control.state.lastTool = tool.name
        const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('').trim()
        if (text) control.state.lastText = text.slice(0, 600)
        control.state.turns = tr.turns
        control.state.outputTokens = tr.usage.output
        control.state.contextTokens = tr.context
        control.state.usage = { ...tr.usage }
        control.write(false)
      }
    }
    const stopChild = () => {
      if (!killSent) {
        killSent = true
        try { child.stdin.write(JSON.stringify({ type: 'kill' }) + '\n') } catch {}
      }
      if (agyPid) killTree(agyPid)
      killTree(child.pid)
    }
    const finishTurn = verdict => {
      if (settled) return
      settled = true
      clearInterval(timer)
      if (!ptyExited) {
        if (!killSent) {
          killSent = true
          try { child.stdin.write(JSON.stringify({ type: 'kill' }) + '\n') } catch {}
        }
        setTimeout(() => {
          if (!ptyExited) {
            if (agyPid) killTree(agyPid)
            killTree(child.pid)
          }
        }, 500).unref?.()
      }
      resolve({
        code: verdict.ok ? 0 : (ptyExitCode ?? 1),
        result: verdict.ok ? { status: 'SUCCESS', response: verdict.text } : { status: 'ERROR', error: verdict.error },
        convId,
        stderr,
        cancelled,
        timedOut,
        tail: verdict.text ?? '',
      })
    }
    const onPtyLine = line => {
      if (line.trim() === '') return
      let o
      try { o = JSON.parse(line) } catch { return }
      if (o.event === 'started' && typeof o.pid === 'number') {
        agyPid = o.pid
        if (control) { control.state.childPid = agyPid; control.write(true) }
      } else if (o.event === 'exit') {
        ptyExited = true
        ptyExitCode = typeof o.code === 'number' ? o.code : 1
      }
    }
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', d => {
      ptyBuf += d
      let i
      while ((i = ptyBuf.indexOf('\n')) >= 0) { onPtyLine(ptyBuf.slice(0, i)); ptyBuf = ptyBuf.slice(i + 1) }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', d => { stderr = (stderr + d).slice(-4000) })
    const tick = () => {
      if (settled) return
      if (!cancelled && control?.isCancelled()) { cancelled = true; stopChild(); finishTurn({ ok: false, error: 'cancelled' }); return }
      if (!timedOut && Date.now() > deadline) { timedOut = true; stopChild(); finishTurn({ ok: false, error: 'timeout' }); return }
      if (conversation) {
        const forked = detectResumeFork(conversation, { brainRoot, knownDirs, prompt })
        if (forked) {
          stopChild()
          finishTurn({ ok: false, error: resumeForkErrorOf(forked) })
          return
        }
        if (!inputSent) {
          let ready = false
          try { ready = isAgyResumeReady(fs.readFileSync(logFile, 'utf8'), conversation) } catch {}
          if (ready || (!ptyExited && Date.now() - startedAt > 5000)) {
            inputSent = true
            lastChangeAt = Date.now()
            try { child.stdin.write(JSON.stringify({ type: 'input', text: prompt, paste: true }) + '\n') } catch {}
          } else if (ptyExited) {
            finishTurn({ ok: false, error: `agy 退出 ${ptyExitCode ?? 1}，未完成会话加载` })
            return
          } else {
            return
          }
        }
      }
      if (!convId) {
        const found = matchConversation(brainRoot, knownDirs, prompt)
        if (found) {
          convId = found
          lastChangeAt = Date.now()
          if (control) { control.state.sessionId = convId; control.write(true) }
        }
      }
      if (convId) {
        const steps = stepsOf(convId)
        const turnSteps = steps.slice(startLine)
        const last = turnSteps[turnSteps.length - 1]
        const sig = last ? `${turnSteps.length}:${last.step_index}:${last.status}:${last.type}` : ''
        if (sig !== lastSig) { lastSig = sig; lastChangeAt = Date.now() }
        for (let i = 0; i < turnSteps.length; i += 1) {
          const step = turnSteps[i]
          const absIndex = startLine + i
          if (emittedSteps.has(absIndex)) continue
          if (control) {
            const stepType = isErrStep(step) ? 'error_message' : step.type === 'PLANNER_RESPONSE' ? (step.tool_calls?.length ? 'tool' : 'agent_response') : ''
            if (stepType) {
              const next = nextRetryState(control.state.retry, { step_type: stepType })
              if (next !== control.state.retry) { control.state.retry = next; control.write(true) }
            }
          }
          if (step.source === 'MODEL' && step.type === 'PLANNER_RESPONSE' && step.status === 'DONE') {
            emittedSteps.add(absIndex)
            for (const ev of tr.onTranscriptStep(step)) emit(ev)
          } else if (isErrStep(step)) {
            emittedSteps.add(absIndex)
          }
        }
        const verdict = evaluateInteractiveTurn(turnSteps, 0, Date.now() - lastChangeAt, INTERACTIVE_ERROR_STALL_MS, ptyExited)
        if (verdict.done) { finishTurn(verdict); return }
      } else if (ptyExited) {
        finishTurn({ ok: false, error: `agy 退出 ${ptyExitCode ?? 1}，未创建会话` })
      }
    }
    const timer = setInterval(tick, 250)
    child.on('error', e => { stderr += `\n${e?.message ?? e}`; ptyExited = true; tick() })
    child.on('close', code => {
      if (ptyBuf.trim() !== '') onPtyLine(ptyBuf)
      ptyExited = true
      if (ptyExitCode === null) ptyExitCode = code
      tick()
    })
  })

// 判定：agy 的 result 报了非成功，但它其实已经自己恢复并跑完这一轮。全部条件都要满足：
// 1) 本轮（step_index >= startStep，即续跑起点之后）的最后一步是模型的回复，不是错误步骤；
// 2) agy 在它自己的会话记录里留有错误步骤（ERROR_MESSAGE），且其 error 字段与 result 报的 error 完全相等（结构化的相等，不是猜文案）。
// 1)、2) 任一不满足 → null，按失败处理。agy 改文案时两边一起变，相等不成立就退化成报失败，不会误报成功。
// 返回 { interrupts }：本轮（续跑起点之后）的断流次数；续跑时历史里的旧错误不计入本轮。
const isErrStep = st => /ERROR/.test(String(st?.type ?? ''))
export const recoveredTurn = (steps, startStep, res, cancelled = false) => {
  if (cancelled) return null
  if (!res || res.status === 'SUCCESS' || typeof res.error !== 'string') return null
  const since = steps.filter(st => st.step_index >= startStep)
  const last = since[since.length - 1]
  if (!last || isErrStep(last) || last.type !== 'PLANNER_RESPONSE' || last.source !== 'MODEL') return null
  // 中间回复只发工具调用、没有正文；有正文才是这一轮的最终回复。
  if (typeof last.content !== 'string' || last.content.trim() === '') return null
  if (!steps.some(st => isErrStep(st) && st.error === res.error)) return null
  return { interrupts: since.filter(isErrStep).length }
}

// 失败时在报错后面附上本轮断流次数和最后一次真实错误（只统计续跑起点之后）。
export const retrySuffix = (steps, startStep) => {
  const errs = steps.filter(st => st.step_index >= startStep && isErrStep(st))
  if (errs.length === 0) return ''
  const last = errs[errs.length - 1]
  return `（本轮断流 ${errs.length} 次，最后一次：${String(last.error ?? last.content ?? '')}）`
}

// 实时的重试状态（给 delegate_status 看）：遇到错误步骤记为“断流、自动重试中”，之后出现 agy 的新回复或工具调用就清掉“重试中”。
export const nextRetryState = (prev, s) => {
  const type = String(s?.step_type ?? '')
  if (/ERROR/i.test(type)) return { count: (prev?.count ?? 0) + 1, retrying: true }
  if (prev?.retrying && (type === 'agent_response' || type === 'tool')) return { count: prev.count, retrying: false }
  return prev ?? null
}

const main = async () => {
  let job
  try { job = JSON.parse(await readStdin()) } catch { return finish({ ok: false, error: 'the job on stdin is not JSON' }, 2) }
  const started = Date.now()
  const control = job.jobId ? createControl(String(job.jobId), job) : null
  const model = typeof job.model === 'string' ? job.model : ''
  // agy 把每步的思考写在 ~/.gemini/antigravity-cli/brain/<会话>/.system_generated/logs/transcript_full.jsonl：
  // 按 step_index 取。文件只增不改，读过的部分记住偏移量，不重复解析。
  const thoughts = new Map()
  let tPath = ''
  let tOffset = 0
  const thinkingOf = step => {
    const conv = control?.state.sessionId ?? job.resume
    if (!conv) return ''
    const file = path.join(home, '.gemini', 'antigravity-cli', 'brain', String(conv), '.system_generated', 'logs', 'transcript_full.jsonl')
    if (file !== tPath) { tPath = file; tOffset = 0 }
    try {
      const buf = fs.readFileSync(file)
      if (buf.length > tOffset) {
        const chunk = buf.subarray(tOffset).toString('utf8')
        const cut = chunk.lastIndexOf('\n')
        if (cut >= 0) {
          for (const line of chunk.slice(0, cut).split('\n')) {
            try { const o = JSON.parse(line); if (Number.isFinite(Number(o.step_index))) thoughts.set(o.step_index, typeof o.thinking === 'string' && o.thinking.trim() !== '' ? o.thinking : '') } catch {}
          }
          tOffset += Buffer.byteLength(chunk.slice(0, cut + 1))
        }
      }
    } catch {}
    return thoughts.get(step) ?? ''
  }
  const tr = createTranslator(model, thinkingOf)
  const deadline = started + TIME_LIMIT_MS
  try { ensureAgent(agentKindOf(job)); if (job.ptc !== false) ensurePtcServer() } catch (e) {
    return finish({ ok: false, error: `准备 agy 自定义 agent / ptc 服务器失败：${e?.message ?? e}` }, 1)
  }
  const kaRoot = keepaliveRootOf()
  let conversation = job.resume ? String(job.resume) : null
  let lockedConv = null
  const releaseLock = () => {
    if (lockedConv) {
      releaseAgyLock(kaRoot, lockedConv)
      lockedConv = null
    }
  }
  if (conversation) {
    await waitForAgyLock(kaRoot, conversation, 'job')
    lockedConv = conversation
    process.on('exit', releaseLock)
  }
  // 长提示单放一个子目录：只读模式只把它加进可读目录，作业目录里的 status/events 不跟着暴露。
  let taskDir = null
  const taskDirOf = () => (taskDir ??= control ? path.join(control.files.dir, 'task') : fs.mkdtempSync(path.join(os.tmpdir(), 'agy-task-')))
  const readDirs = []
  const fit = (text, what) => {
    const r = fitPrompt(text, taskDirOf, what)
    if (r.readDir && !readDirs.includes(r.readDir)) readDirs.push(r.readDir)
    return r.prompt
  }
  let prompt = fit(promptOf(job, !conversation))
  const done = (value, code = 0) => {
    if (value?.ok === true && conversation) {
      const cwd = typeof job.cwd === 'string' && job.cwd !== '' ? job.cwd : process.cwd()
      const existing = readAgySessionFile(agySessionPathOf(kaRoot, conversation))
      const rec = agySessionRecordOf({
        conversationId: conversation,
        cwd,
        model,
        agentKind: agentKindOf(job),
        mode: job.mode,
        ptc: job.ptc,
        interactive: isInteractiveMode(job),
        contextTokens: tr.context,
        startedAt: started,
        now: Date.now(),
        existing,
      })
      writeAgySession(kaRoot, rec)
      releaseLock()
      try { spawnKeepaliveDaemon(kaRoot) } catch {}
    } else {
      releaseLock()
    }
    let labels = []
    for (const l of turnLogs) {
      try { labels.push(...servedLabelsOf(fs.readFileSync(l.file, 'utf8'))) } catch {}
      if (l.temp) try { fs.unlinkSync(l.file) } catch {}
    }
    labels = [...new Set(labels)]
    const warn = modelCheckOf(model, labels)
    if (warn) value = { ...value, modelWarning: warn, ...(typeof value.text === 'string' ? { text: `${warn}\n\n${value.text}` } : {}) }
    let out = { ...value, ms: Date.now() - started, models: model ? [model] : null, servedModels: labels.length ? labels : null, usageParts: { ...tr.usage } }
    // 最后一次 drain 之后才到的插话没人读：取出来报给主会话，不能让它以为已经送到。
    const late = control?.drain() ?? []
    if (late.length > 0) {
      const brief = late.map(t => (t.length > 120 ? t.slice(0, 120) + '…' : t).replace(/\s+/g, ' ')).join(' / ')
      const line = `⚠ 有 ${late.length} 条插话在作业收尾时才到、没送进去：${brief}；要它处理就用 resume 重发`
      out = { ...out, undelivered: late, text: typeof out.text === 'string' && out.text !== '' ? `${out.text}\n${line}` : line }
    }
    control?.finish(out)
    finish(out, code)
  }
  let lastText = ''
  let turnText = ''
  const notes = []
  const interactive = isInteractiveMode(job)
  for (;;) {
    const startLine = stepsOf(conversation).length
    const r = await (interactive
      ? runInteractiveTurn(job, prompt, conversation, control, tr, deadline, startLine, readDirs)
      : runTurn(job, prompt, conversation, control, tr, deadline, readDirs))
    if (r.error) return done({ ok: false, error: r.error, sessionId: conversation }, 1)
    conversation = r.convId ?? conversation
    const res = r.result
    const recovered = res && res.status !== 'SUCCESS' ? recoveredTurn(stepsOf(conversation).slice(startLine), 0, res, Boolean(r.cancelled || r.timedOut || control?.isCancelled())) : null
    if (recovered) notes.push(`本轮中途断流 ${recovered.interrupts} 次，agy 已自动恢复并跑完（agy 报的错误：${res.error}）`)
    // agy 有时在回复前带一段空的结构化输出 "{}"，去掉。
    turnText = (typeof res?.response === 'string' ? res.response : (r.tail ?? tr.text)).replace(/^\s*\{\}\s*/, '')
    const fallbackText = turnText || lastText
    if (r.cancelled || control?.isCancelled()) {
      return done({ ok: false, error: 'cancelled', text: fallbackText, sessionId: conversation, turns: tr.turns, terminal: terminalOf(fallbackText) })
    }
    if (r.timedOut || Date.now() > deadline) {
      return done({ ok: false, error: '超过 2 小时，已停止', text: fallbackText, sessionId: conversation, turns: tr.turns, terminal: terminalOf(fallbackText) }, 1)
    }
    if ((!res || res.status !== 'SUCCESS') && !recovered) {
      const why = res?.error ?? res?.status ?? `agy 退出 ${r.code}，没有 result 事件`
      let err = String(r.stderr ?? '').replace(/\s+/g, ' ').trim().slice(-400)
      // 找不到 agy.exe 时 agyExe 退回裸名 'agy'，报错只剩一句 ENOENT：点明查的路径和常见原因。
      if (/ENOENT/.test(err) && agyExe() === 'agy') err += `（没找到 ${path.join(process.env.LOCALAPPDATA ?? '%LOCALAPPDATA%', 'agy', 'bin', 'agy.exe')}：runner 若在 Claude 应用包外启动就看不到包内的 AppData）`
      return done({ ok: false, error: `${typeof why === 'string' ? why : JSON.stringify(why)}${err ? `：${err}` : ''}${retrySuffix(stepsOf(conversation).slice(startLine), 0)}`, text: fallbackText, sessionId: conversation, turns: tr.turns, terminal: terminalOf(fallbackText) }, 1)
    }
    if (turnText.trim() === '') {
      return done({ ok: false, error: 'agy 这一轮结束了但没有给出最终回复（可能是工具被拒或中途停下）；用 delegate_status 看事件，或 resume 让它补报告', sessionId: conversation, turns: tr.turns }, 1)
    }
    lastText = turnText
    control?.append({ type: 'result', is_error: false, result: turnText, num_turns: tr.turns, usage: { output_tokens: tr.usage.output } })
    if (control?.isCancelled()) {
      return done({ ok: false, error: 'cancelled', text: turnText, sessionId: conversation, turns: tr.turns, terminal: terminalOf(turnText) })
    }
    if (Date.now() > deadline) {
      return done({ ok: false, error: '超过 2 小时，已停止', text: turnText, sessionId: conversation, turns: tr.turns, terminal: terminalOf(turnText) }, 1)
    }
    // delegate_send 留下的话：作为同一会话的下一轮接着跑。
    const queued = control?.drain() ?? []
    if (queued.length === 0) break
    for (const q of queued) control?.append({ type: 'sent', text: q })
    prompt = fit(queued.join('\n\n'), '追加的消息')
  }
  const note = notes.map(n => `> ${n}`).join('\n')
  const text = note ? `${note}\n\n${turnText}` : turnText
  return done({ ok: true, text, sessionId: conversation, turns: tr.turns, terminal: terminalOf(turnText), ...(notes.length ? { recovered: notes } : {}) })
}

// 经链接路径运行时 argv[1] 和模块路径写法不同：两边都取 realpath 再比（测试 import 时不跑 main）。
const real = p => { try { return fs.realpathSync(p) } catch { return path.resolve(p) } }
if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  main().catch(e => finish({ ok: false, error: String(e?.message ?? e) }, 1))
}
