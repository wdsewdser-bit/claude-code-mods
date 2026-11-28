// ptc-run as a stdio MCP server, for hosts that are not Claude Code (delegate_agy hands it to the Antigravity CLI).
// Zero dependencies: newline-delimited JSON-RPC 2.0, the MCP subset a tools-only server needs
// (initialize, tools/list, tools/call, ping). Each run_code call runs the same sandbox the plugin runs:
// `node -e BOOT` with the payload line and src/runner.js on stdin, or the read-only broker when PTC_RUN_READONLY=1.
//
// Environment (set by whoever launches the host, inherited by this server):
//   PTC_MCP_CWD        working directory for programs (default: this process's cwd)
//   PTC_RUN_READONLY   1 = read-only broker (no write/edit/bash), as delegate's read mode
//   PTC_RUN_READ_ROOTS extra readable absolute directories (path-separator list), read-only mode only
//   PTC_MCP_SCOPE      scope / session id for refs, kv and the session lib (default: 'mcp')
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const RUNNER = fs.readFileSync(path.join(root, 'src', 'runner.js'), 'utf8')
const BROKER = fs.readFileSync(path.join(root, 'src', 'broker.js'), 'utf8')
// Same bootstrap as hooks/register.ts: the first stdin line is the payload, the rest is evaluated.
const BOOT = 'const s=require("fs").readFileSync(0,"utf8"),k=s.indexOf("\\n");globalThis.__PTC_IN=s.slice(0,k);(0,eval)(s.slice(k+1))'
const RG = path.join(root, 'bin', 'rg.exe')

const env = process.env
const ro = env.PTC_RUN_READONLY === '1'
const cwd = env.PTC_MCP_CWD && fs.existsSync(env.PTC_MCP_CWD) ? env.PTC_MCP_CWD : process.cwd()
const scope = (env.PTC_MCP_SCOPE || 'mcp').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 64) || 'mcp'
const readRoots = ro ? (env.PTC_RUN_READ_ROOTS || '').split(path.delimiter).map(s => s.trim()).filter(Boolean) : []

// 工具说明和主会话的 run_code 同一份：从 src/register.tpl.ts 的 DESC_PARTS 取（build.cjs 也是这样读的）。
// 这里只给 delegate 派出的执行者用：去掉 lib.def 登记示例，只留一句可调用全局库（与 delegate/scripts/run-agy.mjs 同一条规则）。
const forDelegate = s => s.replace(/\n\/\/[^\n]*\nlib\.def\([^\n]*\nconsole\.log\(lib\.[^\n]*/, '') + ' lib.help() 列出全局库现有函数，可直接 lib.xxx() 调用。'
const descParts = () => {
  try {
    const tpl = fs.readFileSync(path.join(root, 'src', 'register.tpl.ts'), 'utf8')
    const m = /const DESC_PARTS = \[([\s\S]*?)\]\r?\n/.exec(tpl)
    if (m) return forDelegate((0, eval)('[' + m[1] + ']').join(' '))
  } catch {}
  return 'Run a JavaScript async-function body in a sandbox: tools.* are synchronous (no .then); only console.log output and the return value come back. tools.help() lists the SDK topics.'
}
const DESC = ro
  ? 'READ-ONLY sandbox: tools.read/glob/grep/peek and ref.* work; tools.write/edit/replace/batch/bash/sh throw POLICY_DENIED. ' + descParts()
  : descParts()

const TOOL = {
  name: 'run_code',
  description: DESC,
  inputSchema: {
    type: 'object',
    properties: {
      description: { type: 'string', description: '一句中文，说明这个程序要做什么（显示给用户看，写在 code 之前）。' },
      code: { type: 'string', description: 'Body of an async function; use return and console.log.' },
      timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000, description: 'whole-program timeout, default 300000' },
      root: { type: 'string', description: 'optional existing absolute directory used as the base for relative paths, glob/grep and bash' },
      maxChars: { type: 'integer', minimum: 1000, maximum: 50000, description: 'output cap in chars (default 50000)' },
    },
    required: ['description', 'code'],
  },
}

// 被杀掉的 runner 留下的流式日志和写操作日志（<tmp>/cc-ptc/<scope>/run-<logName>.log 和 .log.ops），读完即删。
// 目录名按 runner 自己的规则算（它还会把开头的点换成 _），否则会去错目录。ops 为 undefined 表示写操作日志读不到。
const PARTIAL_HEAD = 4000
const PARTIAL_TAIL = 4000
const partialOf = logName => {
  const sc = String(scope).replace(/[^A-Za-z0-9_.-]/g, '_').replace(/^\.+/, '_').slice(0, 80) || 'default'
  const base = path.join(os.tmpdir(), 'cc-ptc', sc, 'run-' + String(logName).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) + '.log')
  let log = ''
  let opsRaw
  try { log = fs.readFileSync(base, 'utf8') } catch {}
  try { opsRaw = fs.readFileSync(base + '.ops', 'utf8') } catch {}
  for (const f of [base, base + '.ops']) { try { fs.unlinkSync(f) } catch {} }
  const clip = s => (s.length <= PARTIAL_HEAD + PARTIAL_TAIL ? s : s.slice(0, PARTIAL_HEAD) + '…[省略 ' + (s.length - PARTIAL_HEAD - PARTIAL_TAIL) + ' 字]…' + s.slice(-PARTIAL_TAIL))
  let ops
  if (opsRaw !== undefined) {
    const seen = new Map()
    for (const l of opsRaw.split('\n')) {
      if (!l) continue
      try { const o = JSON.parse(l); const k = o.op + '\u0000' + o.path; seen.set(k, (seen.get(k) || 0) + 1) } catch {}
    }
    const rows = [...seen].map(([k, n]) => { const i = k.indexOf('\u0000'); return '- ' + k.slice(0, i) + ' ' + k.slice(i + 1) + (n > 1 ? ' ×' + n : '') })
    ops = rows.length ? '本程序已生效的写操作：\n' + rows.slice(0, 50).join('\n') + (rows.length > 50 ? '\n- …等 ' + rows.length + ' 项' : '') : '本程序已生效的写操作：无'
  }
  return { out: clip(log), ops }
}

const runCode = input =>
  new Promise(resolve => {
    const timeoutMs = Math.min(Math.max(Math.trunc(Number(input.timeoutMs) || 300000), 1000), 600000)
    const maxChars = Math.min(Math.max(Math.trunc(Number(input.maxChars) || 50000), 1000), 50000)
    const logName = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
    const payload = {
      cwd,
      code: String(input.code ?? ''),
      ...(fs.existsSync(RG) ? { rg: RG } : {}),
      scope,
      sessionId: scope,
      dsh: false, // 标准同步 SDK；dsh 是配 DS 专用提示词的异步写法
      root: typeof input.root === 'string' && input.root !== '' ? input.root : undefined,
      roRoots: [],
      readRoots,
      logName,
      dedup: false,
      dedupTag: 'mcp',
      dedupReset: true,
      maxChars,
    }
    const stdin = ro
      ? JSON.stringify({ ...payload, timeoutMs, boot: BOOT, runner: RUNNER }) + '\n' + BROKER
      : JSON.stringify(payload) + '\n' + RUNNER
    let out = ''
    let err = ''
    let done = false
    let killed = false
    let grace
    const child = spawn(process.execPath, ['-e', BOOT], { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    const finish = (text, isError) => {
      if (done) return
      done = true
      clearTimeout(timer)
      clearTimeout(grace)
      resolve({ content: [{ type: 'text', text }], isError })
    }
    // runner 只在最后才写 stdout；超时被杀时，已打印的内容和已生效的写操作只在它留下的流式日志里（与钩子的 PARTIAL_READER 同一套）。
    const timeoutText = () => {
      const p = partialOf(logName)
      const ops = p.ops ?? '本程序已生效的写操作：未知（无法读取写操作日志）'
      return `[RESULT_UNKNOWN] 程序在 ${timeoutMs / 1000} 秒超时被终止，以下是已打印的输出（前 4000 字 + 后 4000 字）` +
        (ro ? '\n（只读模式：不会修改项目文件）' : '') + '\n' + ops + '\n' + (p.out || out.slice(-4000) || '（无输出）')
    }
    const timer = setTimeout(() => {
      killed = true
      try { child.kill() } catch {}
      // 等子进程真正退出再读日志（Windows 上 kill 不是同步的），最多再等 2 秒
      grace = setTimeout(() => finish(timeoutText(), true), 2000)
    }, timeoutMs + 2000)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { err = (err + d).slice(-4000) })
    child.on('error', e => finish(`run_code 启动失败：${e?.message ?? e}`, true))
    child.on('close', code => finish(killed ? timeoutText() : out + (err ? '\n[stderr] ' + err.slice(0, 2000) : ''), killed || code !== 0))
    child.stdin.end(stdin)
  })

const send = msg => process.stdout.write(JSON.stringify(msg) + '\n')
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } })

const handle = async msg => {
  const { id, method, params } = msg
  if (id === undefined || id === null) return // notifications (initialized, cancelled): nothing to answer
  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'ptc-run', version: '0.2.0' },
    })
  }
  if (method === 'ping') return reply(id, {})
  // 只给 delegate 启动的会话（带 PTC_MCP_CWD）：全局注册后，人自己开的 agy 会话里看不到这个工具。
  if (method === 'tools/list') return reply(id, { tools: env.PTC_MCP_CWD ? [TOOL] : [] })
  if (method === 'tools/call') {
    if (params?.name !== 'run_code') return fail(id, -32602, `unknown tool ${params?.name}`)
    return reply(id, await runCode(params.arguments ?? {}))
  }
  return fail(id, -32601, `method not found: ${method}`)
}

let buf = ''
let pending = 0
let ended = false
const maybeExit = () => { if (ended && pending === 0) process.exit(0) }
process.stdin.setEncoding('utf8')
process.stdin.on('data', d => {
  buf += d
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim()
    buf = buf.slice(i + 1)
    if (line === '') continue
    let msg
    try { msg = JSON.parse(line) } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); continue }
    pending += 1
    handle(msg)
      .catch(e => fail(msg.id, -32603, String(e?.message ?? e)))
      .finally(() => { pending -= 1; maybeExit() })
  }
})
// 输入关了也要等还在跑的 run_code 回完再走。
process.stdin.on('end', () => { ended = true; maybeExit() })
