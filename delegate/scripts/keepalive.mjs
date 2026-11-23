#!/usr/bin/env node
// 缓存保活守护：作业结束后进程就没了，转发写下的最后一次 /v1/messages 请求体还留在
// ~/.claude/delegate/keepalive/<jobId>.json。这个守护每隔几分钟把它原样重放一次
// （只改 stream=false、max_tokens 尽量小），让中转站的提示缓存不冷掉。
//
//   node scripts/keepalive.mjs               常驻（单实例，pid 文件；没有待保活会话就自己退出）
//   node scripts/keepalive.mjs --once        立即扫一遍、能续的都续一次（忽略"作业仍在运行"）
//   node scripts/keepalive.mjs --status      给面板的一行 JSON：会话数 / 今日重放次数 / 花费
//   node scripts/keepalive.mjs --set-enabled on|off
//
// 日志写在 keepalive/log.jsonl：每次重放的 status、input_tokens、cache_read_input_tokens、
// output_tokens 和花费，没有 key、没有 headers。
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  afterAgyReplay,
  afterReplay,
  agyIntervalMsOf,
  agyLogEntryOf,
  agyUsageFromTranscript,
  appendLog,
  backupAgyDb,
  decide,
  decideAgy,
  isPidAlive,
  keepaliveRootOf,
  listSessionFiles,
  logEntryOf,
  maxTokensTooSmall,
  minMaxTokensOf,
  pidPathOf,
  readAgySessionFile,
  readAnySessionFile,
  readLogText,
  readSessionFile,
  readSettings,
  releaseAgyLock,
  replayBodyOf,
  restoreAgyDb,
  summarizeLog,
  tryAcquireAgyLock,
  usageFromEvent,
  writeAgySession,
  writeSession,
  writeSettings,
} from './keepalive-lib.mjs'
import {
  agyExe,
  argsOf,
  detectResumeFork,
  ensureAgent,
  ensurePtcServer,
  ensureTrustedWorkspace,
  evaluateInteractiveTurn,
  INTERACTIVE_ERROR_STALL_MS,
  interactiveArgsOf,
  isAgyResumeReady,
  killTree,
  resumeForkErrorOf,
} from './run-agy.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = keepaliveRootOf()
const TICK_MS = 60_000
const CPA_ENSURE =
  process.env.DELEGATE_CPA_ENSURE || path.join(os.homedir(), 'tools', 'cliproxyapi', 'ensure_cpa.py')
const CPA_PYTHON = process.env.DELEGATE_CPA_PYTHON || 'python'

const say = value => process.stdout.write(JSON.stringify(value) + '\n')

/** 和 run-delegate 的 cpaEnv 一条路：ensure_cpa.py --print-env 给出 url 和 key。key 只留在内存里。 */
const cpaEnv = () => {
  let run
  try {
    run = spawnSync(CPA_PYTHON, [CPA_ENSURE, '--print-env'], { encoding: 'utf8', windowsHide: true, timeout: 90_000 })
  } catch (e) {
    return { error: `CPA 启动失败：${e?.message ?? e}` }
  }
  if (run.error) return { error: `CPA 启动失败（${CPA_PYTHON}）：${run.error.message}` }
  if (run.status !== 0) {
    const err = String(run.stderr ?? '').replace(/\s+/g, ' ').trim().slice(-200)

    return { error: `CPA 未就绪（ensure_cpa.py 退出 ${run.status}${err === '' ? '' : `：${err}`}）` }
  }
  const env = {}
  for (const line of String(run.stdout ?? '').split('\n')) {
    const m = /^(ANTHROPIC_BASE_URL|ANTHROPIC_AUTH_TOKEN)=(.*)$/.exec(line.trim())
    if (m) env[m[1]] = m[2].trim()
  }
  if (!env.ANTHROPIC_BASE_URL || !env.ANTHROPIC_AUTH_TOKEN) return { error: 'ensure_cpa.py 没有输出 ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN' }

  return { url: env.ANTHROPIC_BASE_URL, key: env.ANTHROPIC_AUTH_TOKEN }
}

const messagesUrl = baseUrl => {
  const base = new URL(baseUrl)
  const basePath = base.pathname.replace(/\/+$/, '')

  return { base, path: `${basePath}/v1/messages` }
}

/** 一次不带流的 POST /v1/messages。返回原文，key 不进任何日志。 */
const postMessages = (baseUrl, key, body) =>
  new Promise((resolve, reject) => {
    let target
    try {
      target = messagesUrl(baseUrl)
    } catch {
      reject(new Error('CPA 地址不合法'))

      return
    }
    const mod = target.base.protocol === 'https:' ? https : http
    const payload = Buffer.from(JSON.stringify(body), 'utf8')
    const req = mod.request(
      {
        protocol: target.base.protocol,
        hostname: target.base.hostname,
        port: target.base.port || undefined,
        method: 'POST',
        path: target.path,
        headers: {
          'content-type': 'application/json',
          'content-length': String(payload.length),
          'anthropic-version': '2023-06-01',
          'x-api-key': key,
          authorization: `Bearer ${key}`,
        },
      },
      res => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', chunk => {
          if (text.length < 200_000) text += chunk
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }))
        res.on('error', reject)
      },
    )
    req.on('error', reject)
    req.setTimeout(180_000, () => req.destroy(new Error('重放超时')))
    req.end(payload)
  })

const AGY_KEEPALIVE_PROMPT = 'KEEPALIVE 只回复 K'
const AGY_TURN_TIMEOUT_MS = 120_000
const agyConvDirOf = () => process.env.DELEGATE_AGY_CONVERSATIONS_DIR || path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations')
const agyBrainDirOf = () => process.env.DELEGATE_AGY_BRAIN_DIR || path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain')

const readAgySteps = (convId, brainDir = agyBrainDirOf()) => {
  if (!convId) return []
  const file = path.join(brainDir, String(convId), '.system_generated', 'logs', 'transcript_full.jsonl')
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim() !== '').map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  } catch { return [] }
}

const waitPidExit = async (pid, timeoutMs = 5000) => {
  if (!Number.isFinite(pid) || pid <= 0) return
  const deadline = Date.now() + timeoutMs
  while (isPidAlive(pid) && Date.now() < deadline) {
    await new Promise(done => setTimeout(done, 100))
  }
}

const runAgyPrintKeepalive = (job, convId, cwd, env) =>
  new Promise(resolve => {
    const exe = agyExe()
    let child
    try {
      child = spawn(exe, argsOf(job, AGY_KEEPALIVE_PROMPT, convId), { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      resolve({ ok: false, error: `agy 启动失败：${e?.message ?? e}` })
      return
    }
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child.pid)
    }, AGY_TURN_TIMEOUT_MS)
    child.stdout?.resume()
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', d => { stderr = (stderr + d).slice(-400) })
    child.on('error', e => {
      clearTimeout(timer)
      resolve({ ok: false, error: e?.message ?? String(e) })
    })
    child.on('close', code => {
      clearTimeout(timer)
      if (timedOut) resolve({ ok: false, error: 'agy keepalive timeout' })
      else if (code !== 0) resolve({ ok: false, error: `agy 退出 ${code}${stderr ? `：${stderr.trim()}` : ''}` })
      else resolve({ ok: true })
    })
  })

const runAgyInteractiveKeepalive = (job, convId, cwd, env, startLine, brainDir) =>
  new Promise(resolve => {
    const exe = agyExe()
    const ptyScript = path.join(here, 'agy-pty.py')
    const logFile = path.join(os.tmpdir(), `agy-ka-cli-${process.pid}-${Date.now()}.log`)
    const knownDirs = new Set()
    try {
      for (const d of fs.readdirSync(brainDir, { withFileTypes: true })) {
        if (d.isDirectory()) knownDirs.add(d.name)
      }
    } catch {}
    const agyArgs = interactiveArgsOf(job, AGY_KEEPALIVE_PROMPT, convId, logFile)
    let child
    try {
      child = spawn('python', ['-I', ptyScript, '--cwd', cwd, '--', exe, ...agyArgs], { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (e) {
      resolve({ ok: false, error: `agy 交互保活启动失败：${e?.message ?? e}` })
      return
    }
    let agyPid = null
    let ptyBuf = ''
    let stderr = ''
    let ptyExited = false
    let settled = false
    let killSent = false
    let lastSig = ''
    let lastChangeAt = Date.now()
    const startedAt = Date.now()
    let inputSent = false
    const deadline = Date.now() + AGY_TURN_TIMEOUT_MS

    const stopChild = () => {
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

    const doneAfterExit = verdict => {
      if (settled) return
      settled = true
      clearInterval(timer)
      stopChild()
      const finalize = async () => {
        if (!ptyExited) {
          await new Promise(done => {
            const t = setTimeout(done, 5000)
            child.once('close', () => { clearTimeout(t); done() })
          })
        }
        if (agyPid) await waitPidExit(agyPid, 3000)
        try { fs.unlinkSync(logFile) } catch {}
        resolve(verdict)
      }
      finalize()
    }

    const onPtyLine = line => {
      if (line.trim() === '') return
      let o
      try { o = JSON.parse(line) } catch { return }
      if (o.event === 'started' && typeof o.pid === 'number') agyPid = o.pid
      else if (o.event === 'exit') ptyExited = true
    }

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', d => {
      ptyBuf += d
      let i
      while ((i = ptyBuf.indexOf('\n')) >= 0) { onPtyLine(ptyBuf.slice(0, i)); ptyBuf = ptyBuf.slice(i + 1) }
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', d => { stderr = (stderr + d).slice(-400) })

    const tick = () => {
      if (settled) return
      if (Date.now() > deadline) { doneAfterExit({ ok: false, error: 'agy interactive keepalive timeout' }); return }
      const forked = detectResumeFork(convId, { brainRoot: brainDir, knownDirs, prompt: AGY_KEEPALIVE_PROMPT, readSteps: id => readAgySteps(id, brainDir) })
      if (forked) { doneAfterExit({ ok: false, error: resumeForkErrorOf(forked) }); return }
      if (!inputSent) {
        let ready = false
        try { ready = isAgyResumeReady(fs.readFileSync(logFile, 'utf8'), convId) } catch {}
        if (ready || (!ptyExited && Date.now() - startedAt > 5000)) {
          inputSent = true
          lastChangeAt = Date.now()
          try { child.stdin.write(JSON.stringify({ type: 'input', text: AGY_KEEPALIVE_PROMPT, paste: true }) + '\n') } catch {}
        } else if (ptyExited) {
          doneAfterExit({ ok: false, error: 'agy interactive keepalive exited before ready' })
          return
        } else {
          return
        }
      }
      const turnSteps = readAgySteps(convId, brainDir).slice(startLine)
      const last = turnSteps[turnSteps.length - 1]
      const sig = last ? `${turnSteps.length}:${last.step_index}:${last.status}:${last.type}` : ''
      if (sig !== lastSig) { lastSig = sig; lastChangeAt = Date.now() }
      const verdict = evaluateInteractiveTurn(turnSteps, 0, Date.now() - lastChangeAt, INTERACTIVE_ERROR_STALL_MS, ptyExited)
      if (verdict.done) doneAfterExit({ ok: verdict.ok, ...(verdict.error ? { error: verdict.error } : {}) })
    }

    const timer = setInterval(tick, 250)
    child.on('error', e => { stderr += `\n${e?.message ?? e}`; ptyExited = true; tick() })
    child.on('close', () => {
      if (ptyBuf.trim() !== '') onPtyLine(ptyBuf)
      ptyExited = true
      tick()
    })
  })

const replayAgyOne = async (session, opts = {}) => {
  const convId = session.conversationId
  const convDir = opts.convDir || agyConvDirOf()
  const brainDir = opts.brainDir || agyBrainDirOf()
  const cwd = typeof session.cwd === 'string' && session.cwd !== '' ? session.cwd : process.cwd()
  const job = { mode: session.mode, ptc: session.ptc, model: session.model }
  const kind = session.agentKind || (session.ptc === false ? 'native' : session.mode === 'work' ? 'work' : 'read')
  ensureAgent(kind)
  if (session.ptc !== false) ensurePtcServer()
  ensureTrustedWorkspace(cwd)

  const env = { ...process.env }
  if (session.ptc === false) {
    delete env.PTC_MCP_CWD
    delete env.PTC_MCP_SCOPE
    delete env.PTC_RUN_READONLY
  } else {
    Object.assign(env, {
      PTC_MCP_CWD: cwd,
      PTC_MCP_SCOPE: `agy-ka-${convId}`,
      PTC_RUN_READONLY: session.mode === 'work' ? '0' : '1',
      PTC_MCP_MAX_BYTES: '9500',
    })
  }

  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ka-bak-'))
  const existed = backupAgyDb(convDir, convId, backupDir)
  const startLine = readAgySteps(convId, brainDir).length
  let runRes
  try {
    runRes = session.interactive
      ? await runAgyInteractiveKeepalive(job, convId, cwd, env, startLine, brainDir)
      : await runAgyPrintKeepalive(job, convId, cwd, env)
  } finally {
    try { restoreAgyDb(convDir, convId, backupDir, existed) } catch {}
    try { fs.rmSync(backupDir, { recursive: true, force: true }) } catch {}
  }

  const usage = agyUsageFromTranscript(readAgySteps(convId, brainDir), startLine)
  return {
    ok: Boolean(runRes?.ok),
    usage,
    ...(runRes?.error ? { error: runRes.error } : {}),
  }
}

/** 还留着的会话文件数：守护据此决定还要不要继续跑。 */
const liveSessions = () => listSessionFiles(root).filter(f => readAnySessionFile(f) !== undefined).length

const usageOfText = text => {
  try {
    return usageFromEvent(JSON.parse(text))
  } catch {
    return undefined
  }
}

/**
 * 重放一次：先试 max_tokens=1；上游因 thinking.budget_tokens 嫌它太小（400）时，
 * 换成能通过的最小值再来一次，其余字段两次完全相同。
 */
const replayOne = async (cpa, session, now) => {
  let attempt = await postMessages(cpa.url, cpa.key, replayBodyOf(session.body, 1))
  let maxTokens = 1
  if (maxTokensTooSmall(attempt.status, attempt.text)) {
    const bigger = minMaxTokensOf(session.body)
    if (bigger !== null) {
      maxTokens = bigger
      attempt = await postMessages(cpa.url, cpa.key, replayBodyOf(session.body, bigger))
    }
  }

  return {
    status: attempt.status,
    maxTokens,
    usage: usageOfText(attempt.text),
    error: attempt.status >= 300 ? attempt.text.slice(0, 200) : undefined,
  }
}

/** 扫一遍：该删的删，该续的续一次。pending = 还留着、以后还可能续的会话数。 */
const scan = async ({ force = false, quiet = false } = {}) => {
  const settings = readSettings(root)
  const now = Date.now()
  const agyIntervalMs = agyIntervalMsOf()
  const files = listSessionFiles(root)
  const out = { ok: true, enabled: settings.enabled, scanned: files.length, replayed: 0, dropped: 0, pending: 0, results: [] }
  if (!settings.enabled) return out
  const due = []
  const agyDue = []
  // 同一对话续派会产生多个作业文件；只保活最新的那个，旧的前缀（可能是别的档位）直接删掉
  const newest = new Map()
  const keyOf = s => s?.model + '|' + JSON.stringify(s?.body?.system ?? '').length + '|' + JSON.stringify(s?.body?.messages?.[0] ?? '')
  for (const file of files) {
    const s = readSessionFile(file)
    if (s === undefined) continue
    const k = keyOf(s)
    const cur = newest.get(k)
    if (cur === undefined || Number(s.lastRequestAt) > cur.at) newest.set(k, { at: Number(s.lastRequestAt), file })
  }
  for (const file of files) {
    const agySession = readAgySessionFile(file)
    if (agySession !== undefined) {
      const d = decideAgy(agySession, settings, now, { force, intervalMs: agyIntervalMs })
      if (d.action === 'drop') {
        try { fs.unlinkSync(file) } catch {}
        out.dropped += 1
        if (!quiet) appendLog(root, { at: now, kind: 'agy', jobId: agySession.jobId, conversationId: agySession.conversationId, model: agySession.model, ok: false, drop: d.reason, cache_read: 0, input: 0, output: 0, hitRate: null, usd: 0 })
      } else if (d.action === 'skip') {
        out.pending += 1
      } else {
        agyDue.push({ file, session: agySession })
      }
      continue
    }
    const session = readSessionFile(file)
    if (session !== undefined && newest.get(keyOf(session))?.file !== file) {
      try {
        fs.unlinkSync(file)
      } catch {}
      out.dropped += 1
      if (!quiet) appendLog(root, { at: now, jobId: session.jobId, model: session.model, ok: false, status: 0, drop: 'superseded', input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0, hitRate: null, usd: 0 })
      continue
    }
    if (session === undefined) {
      try {
        fs.unlinkSync(file)
      } catch {}
      out.dropped += 1
      continue
    }
    const d = decide(session, settings, now, { force })
    if (d.action === 'drop') {
      try {
        fs.unlinkSync(file)
      } catch {}
      out.dropped += 1
      if (!quiet) appendLog(root, { at: now, jobId: session.jobId, model: session.model, ok: false, status: 0, drop: d.reason, input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0, hitRate: null, usd: 0 })
    } else if (d.action === 'skip') {
      out.pending += 1
    } else {
      due.push({ file, session })
    }
  }

  if (due.length > 0) {
    const cpa = cpaEnv()
    if (cpa.error !== undefined) {
      out.error = cpa.error
    } else {
      for (const { file, session } of due) {
        let result
        try {
          result = await replayOne(cpa, session, now)
        } catch (e) {
          result = { status: 0, usage: undefined, error: String(e?.message ?? e).slice(0, 200) }
        }
        const entry = logEntryOf({ jobId: session.jobId, model: session.model, status: result.status, usage: result.usage, now })
        if (result.error !== undefined) entry.error = result.error
        appendLog(root, entry)
        out.replayed += 1
        out.results.push({
          jobId: session.jobId,
          status: result.status,
          maxTokens: result.maxTokens ?? 1,
          input_tokens: entry.input_tokens,
          cache_read_input_tokens: entry.cache_read_input_tokens,
          output_tokens: entry.output_tokens,
          hitRate: entry.hitRate,
          usd: entry.usd,
          ...(result.error === undefined ? {} : { error: result.error }),
        })
        const next = afterReplay(session, result.usage, now)
        const drop = decide(next, settings, Date.now(), { force: false })
        if (drop.action === 'drop') {
          try {
            fs.unlinkSync(file)
          } catch {}
          out.dropped += 1
        } else {
          writeSession(root, next)
          if (drop.action === 'skip') out.pending += 1
        }
      }
    }
  }

  for (const { file, session } of agyDue) {
    const lock = tryAcquireAgyLock(root, session.conversationId, 'keepalive', now)
    if (!lock.acquired) {
      out.pending += 1
      continue
    }
    try {
      const latest = readAgySessionFile(file)
      if (latest === undefined) continue
      const recheck = decideAgy(latest, settings, Date.now(), { force, intervalMs: agyIntervalMs })
      if (recheck.action === 'drop') {
        try { fs.unlinkSync(file) } catch {}
        out.dropped += 1
        continue
      }
      if (recheck.action === 'skip') {
        out.pending += 1
        continue
      }
      let result
      try {
        result = await replayAgyOne(latest)
      } catch (e) {
        result = { ok: false, usage: undefined, error: String(e?.message ?? e).slice(0, 200) }
      }
      const entry = agyLogEntryOf({
        conversationId: latest.conversationId,
        model: latest.model,
        ok: result.ok,
        usage: result.usage,
        error: result.error,
        now: Date.now(),
      })
      appendLog(root, entry)
      out.replayed += 1
      out.results.push(entry)
      const next = afterAgyReplay(latest, result.usage, Date.now())
      const drop = decideAgy(next, settings, Date.now(), { force: false, intervalMs: agyIntervalMs })
      if (drop.action === 'drop') {
        try { fs.unlinkSync(file) } catch {}
        out.dropped += 1
      } else {
        writeAgySession(root, next)
      }
    } finally {
      releaseAgyLock(root, session.conversationId)
    }
  }

  // 剩下的文件（含刚续过的）都要继续盯着，直到超时被删。
  out.pending = liveSessions()

  return out
}

// ── 单实例：pid 文件 ─────────────────────────────────────────────────────
const alive = pid => {
  if (!Number.isFinite(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)

    return true
  } catch (e) {
    return e?.code === 'EPERM'
  }
}

const lockOwner = () => {
  try {
    const pid = Number(fs.readFileSync(pidPathOf(root), 'utf8').trim())

    return alive(pid) ? pid : undefined
  } catch {
    return undefined
  }
}

const acquireLock = () => {
  const file = pidPathOf(root)
  fs.mkdirSync(root, { recursive: true })
  for (let i = 0; i < 2; i += 1) {
    try {
      const fd = fs.openSync(file, 'wx')
      fs.writeSync(fd, String(process.pid))
      fs.closeSync(fd)

      return true
    } catch (e) {
      if (e?.code !== 'EEXIST') return false
      const owner = lockOwner()
      if (owner !== undefined && owner !== process.pid) return false
      try {
        fs.unlinkSync(file)
      } catch {}
    }
  }

  return false
}

const releaseLock = () => {
  try {
    const pid = Number(fs.readFileSync(pidPathOf(root), 'utf8').trim())
    if (pid === process.pid) fs.unlinkSync(pidPathOf(root))
  } catch {}
}

/** 由 run-delegate 在作业结束时调用：有会话要保活且没有守护在跑，就 detached 起一个。 */
export const spawnDaemon = (dir = root) => {
  try {
    if (listSessionFiles(dir).length === 0) return false
    try {
      const pid = Number(fs.readFileSync(pidPathOf(dir), 'utf8').trim())
      if (alive(pid)) return false
    } catch {}
    const child = spawn(process.execPath, [path.join(here, 'keepalive.mjs')], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, DELEGATE_KEEPALIVE_DIR: dir },
    })
    child.unref()

    return true
  } catch {
    return false
  }
}

const statusOf = () => {
  const settings = readSettings(root)
  const sessions = listSessionFiles(root).filter(f => readAnySessionFile(f) !== undefined).length
  const sum = summarizeLog(readLogText(root))
  const now = Date.now()

  return {
    ok: true,
    enabled: settings.enabled,
    intervalMinutes: settings.intervalMinutes,
    minTokens: settings.minTokens,
    maxHours: settings.maxHours,
    sessions,
    running: lockOwner() !== undefined,
    replaysToday: sum.replaysToday,
    costToday: Number(sum.costToday.toFixed(6)),
    replays: sum.replays,
    cost: Number(sum.cost.toFixed(6)),
    at: now,
  }
}

const daemonLoop = async () => {
  if (!acquireLock()) return { ok: false, error: 'another keepalive daemon is already running' }
  const bye = () => {
    releaseLock()
    process.exit(0)
  }
  process.on('exit', releaseLock)
  process.on('SIGINT', bye)
  process.on('SIGTERM', bye)
  let lastError
  for (;;) {
    let result
    try {
      result = await scan({ force: false })
      lastError = undefined
    } catch (e) {
      result = { ok: false, error: String(e?.message ?? e), pending: 0 }
      lastError = result.error
    }
    // 没有待保活会话就收工：下一次作业结束时会再被拉起来。
    if ((result.pending ?? 0) === 0) {
      releaseLock()

      return { ok: result.ok !== false, stopped: true, ...(lastError === undefined ? {} : { error: lastError }) }
    }
    const tickMs = Math.min(TICK_MS, Math.max(5_000, Math.floor(agyIntervalMsOf() / 2)))
    await new Promise(done => setTimeout(done, tickMs))
  }
}

const main = async () => {
  const args = process.argv.slice(2)
  if (args.includes('--status')) {
    say(statusOf())

    return 0
  }
  const at = args.indexOf('--set-enabled')
  if (at >= 0) {
    const on = String(args[at + 1] ?? '').trim().toLowerCase()
    const settings = writeSettings(root, { enabled: on === 'on' || on === 'true' || on === '1' })
    say({ ok: true, enabled: settings.enabled })

    return 0
  }
  if (args.includes('--once')) {
    const result = await scan({ force: true })
    say(result)

    return result.ok === false ? 1 : 0
  }
  const result = await daemonLoop()
  if (result?.ok === false && result.error !== undefined) {
    say(result)

    return 1
  }

  return 0
}

const invokedDirectly = () => {
  try {
    return process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.join(here, 'keepalive.mjs')
  } catch {
    return false
  }
}

if (invokedDirectly()) {
  main()
    .then(code => process.exit(code ?? 0))
    .catch(e => {
      say({ ok: false, error: String(e?.message ?? e) })
      process.exit(1)
    })
}

export { scan, statusOf }
