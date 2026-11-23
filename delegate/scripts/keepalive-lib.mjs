// 缓存保活的纯逻辑：设置、重放体的改写、判定、用量/费用、日志统计。
// 没有网络也没有子进程，脚本（keepalive.mjs / keepalive-proxy.mjs）和测试都从这里取，
// 规则只写一份，转发和守护不会各算各的。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// 中转站的提示缓存几分钟到几十分钟就失效：默认每 8 分钟续一次，3 小时后收手。
export const DEFAULT_SETTINGS = { enabled: true, agyEnabled: true, intervalMinutes: 15, minTokens: 60000, maxHours: 3, agyMinTokens: 20000, agyMaxHours: 1 }
// 连续这么多次重放的缓存命中率都不到一半，就认为这条会话回不来了，删掉文件停止保活。
export const MAX_LOW_HITS = 2
export const MIN_HIT_RATE = 0.5
// AGY 的隐式缓存按块命中，保活这一轮自身的新输入也计入分母，短会话正常也只有四五成：低于三成才算没命中。
export const AGY_MIN_HIT_RATE = 0.3
// 面板算账用的单价（美元/百万 token）：缓存读 $0.02、输入 $0.4、输出 $2。
export const PRICE_PER_MILLION = { cacheRead: 0.02, input: 0.4, output: 2 }

const isRecord = v => typeof v === 'object' && v !== null && !Array.isArray(v)
const finite = v => Number.isFinite(Number(v))
const positive = v => Number.isFinite(Number(v)) && Number(v) > 0

/** ~/.claude/delegate/keepalive；DELEGATE_KEEPALIVE_DIR 给测试和换目录用。 */
export const keepaliveRootOf = (env = process.env, home = os.homedir()) => {
  const dir = typeof env?.DELEGATE_KEEPALIVE_DIR === 'string' ? env.DELEGATE_KEEPALIVE_DIR.trim() : ''

  return dir !== '' ? dir : path.join(home, '.claude', 'delegate', 'keepalive')
}

/** 作业 id 进文件名：只留下安全字符，避免 ../ 之类。 */
export const jobIdOf = v => String(v ?? '').trim().replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 120)

export const sessionPathOf = (root, jobId) => path.join(root, `${jobIdOf(jobId)}.json`)
export const settingsPathOf = root => path.join(root, 'config.json')
export const logPathOf = root => path.join(root, 'log.jsonl')
export const pidPathOf = root => path.join(root, 'daemon.pid')

const numOr = (v, fallback, min) => {
  const n = Number(v)

  return Number.isFinite(n) && n >= min ? n : fallback
}

/** 缺省、垃圾、越界都退回默认值；只有明确写 false 才关掉。 */
export const normalizeSettings = raw => {
  const o = isRecord(raw) ? raw : {}

  return {
    enabled: o.enabled !== false,
    // AGY 保活单独开关（交互模式续接偶发新开会话、丢上下文，查清前可单独关掉）/ AGY-only switch.
    agyEnabled: o.agyEnabled !== false,
    intervalMinutes: numOr(o.intervalMinutes, DEFAULT_SETTINGS.intervalMinutes, 1),
    minTokens: numOr(o.minTokens, DEFAULT_SETTINGS.minTokens, 0),
    maxHours: numOr(o.maxHours, DEFAULT_SETTINGS.maxHours, 0.01),
    // AGY 单独设：上下文太小（agy 系统提示就约 9k）不保活；从最后一次真实使用算起，闲置超过 agyMaxHours 就停。
    agyMinTokens: numOr(o.agyMinTokens, DEFAULT_SETTINGS.agyMinTokens, 0),
    agyMaxHours: numOr(o.agyMaxHours, DEFAULT_SETTINGS.agyMaxHours, 0.01),
  }
}

export const readSettings = root => {
  try {
    return normalizeSettings(JSON.parse(fs.readFileSync(settingsPathOf(root), 'utf8')))
  } catch {
    return normalizeSettings(undefined)
  }
}

export const writeSettings = (root, patch) => {
  const next = normalizeSettings({ ...readSettings(root), ...(isRecord(patch) ? patch : {}) })
  fs.mkdirSync(root, { recursive: true })
  fs.writeFileSync(settingsPathOf(root), JSON.stringify(next, null, 2) + '\n')

  return next
}

// ── 一次真实请求 → 一个会话文件 ────────────────────────────────────────────
// 只放请求体、时间和从响应里读到的用量：没有 headers、没有 key、没有 token。
export const sessionRecordOf = ({ jobId, body, now = Date.now() }) => ({
  jobId: jobIdOf(jobId),
  model: typeof body?.model === 'string' ? body.model : '',
  at: now,
  lastRequestAt: now,
  lowHits: 0,
  usage: null,
  body,
})

/**
 * 重放体：相对原请求只改两处 —— stream=false、max_tokens 尽量小。
 * thinking（含 budget_tokens）、output_config、metadata、system、tools、messages、model 全部原样保留：
 * 动思考设置可能让上游换一个缓存键，重放就不命中了。
 */
export const replayBodyOf = (body, maxTokens = 1) => {
  if (!isRecord(body)) return body
  const out = structuredClone(body)
  out.stream = false
  out.max_tokens = maxTokens

  return out
}

/** 上游嫌 max_tokens 小于思考预算时，能通过的最小值（budget_tokens + 1）；没有预算就是 null。 */
export const minMaxTokensOf = body => {
  const budget = Number(body?.thinking?.budget_tokens)
  if (!Number.isFinite(budget) || budget <= 0) return null

  return Math.ceil(budget) + 1
}

/** 400 是不是"max_tokens 小于 thinking.budget_tokens"这一类：是就说明该换大一点的 max_tokens 重试。 */
export const maxTokensTooSmall = (status, text) => {
  if (Number(status) !== 400) return false

  return /max_tokens/i.test(String(text ?? '')) && /budget_tokens|thinking|greater than/i.test(String(text ?? ''))
}

/** 从 SSE / JSON 响应里认出用量：message_start 带输入和缓存，message_delta 带输出。 */
const USAGE_KEYS = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'output_tokens']

export const usageFromEvent = payload => {
  if (!isRecord(payload)) return undefined
  const u = payload.type === 'message_start' ? payload.message?.usage : payload.usage
  if (!isRecord(u)) return undefined
  const out = {}
  for (const key of USAGE_KEYS) if (finite(u[key])) out[key] = Number(u[key])

  return Object.keys(out).length > 0 ? out : undefined
}

/** 输入/缓存取先看到的正数（message_start），输出取最后一次（message_delta 是累计值）。 */
export const mergeUsage = (prev, next) => {
  const out = { ...(isRecord(prev) ? prev : {}) }
  if (!isRecord(next)) return out
  for (const key of USAGE_KEYS) {
    if (!finite(next[key])) continue
    const value = Number(next[key])
    if (key === 'output_tokens') out[key] = value
    else if (value > 0) out[key] = value
  }

  return out
}

/** 这次请求真实的输入规模：优先用响应里的 usage，没有才按 body 估。 */
export const tokensOf = session => {
  const usage = isRecord(session?.usage) ? session.usage : {}
  const used = Number(usage.input_tokens || 0) + Number(usage.cache_read_input_tokens || 0)
  if (used > 0) return used

  return tokensOfBody(session?.body)
}

/** 粗估：system + tools + messages 的 JSON 长度 / 4。 */
export const tokensOfBody = body => {
  if (!isRecord(body)) return 0
  let chars = 0
  for (const key of ['system', 'tools', 'messages']) {
    const part = body[key]
    if (part === undefined || part === null) continue
    try {
      chars += JSON.stringify(part).length
    } catch {
      // 循环引用之类：估不出来就当 0，不能因此让作业或守护崩掉
    }
  }

  return Math.ceil(chars / 4)
}

/** 缓存命中率：缓存读 / 全部输入。没有输入数字时是 null（不算命中，也不算没命中）。 */
export const hitRate = usage => {
  if (!isRecord(usage)) return null
  const read = Number(usage.cache_read_input_tokens || 0)
  const input = Number(usage.input_tokens || 0)
  const total = read + input

  return total > 0 ? read / total : null
}

/** 一次重放（或一次真实请求）花了多少钱，按面板的单价。 */
export const costOf = usage => {
  const u = isRecord(usage) ? usage : {}
  const read = Number(u.cache_read_input_tokens || 0)
  const input = Number(u.input_tokens || 0)
  const output = Number(u.output_tokens || 0)

  return (read * PRICE_PER_MILLION.cacheRead + input * PRICE_PER_MILLION.input + output * PRICE_PER_MILLION.output) / 1_000_000
}

/**
 * 要不要重放：
 *   drop：超过 maxHours，或连续 MAX_LOW_HITS 次命中率不到一半 —— 删文件
 *   skip：作业仍在运行（最后一次真实请求距今 < intervalMinutes），或会话太小（< minTokens）
 *   replay：可以续一次
 * force（--once）：跳过"仍在运行"的判断，其余条件照旧。
 */
export const decide = (session, settings, now = Date.now(), options = {}) => {
  const s = normalizeSettings(settings)
  if (!s.enabled) return { action: 'skip', reason: 'disabled' }
  const last = Number(session?.lastRequestAt)
  if (!Number.isFinite(last) || last <= 0) return { action: 'drop', reason: 'no-request' } // 没有真实请求时间的文件是坏的，删掉免得守护一直等
  const age = now - last
  if (age > s.maxHours * 3_600_000) return { action: 'drop', reason: 'expired' }
  if (Number(session?.lowHits || 0) >= MAX_LOW_HITS) return { action: 'drop', reason: 'low-hit' }
  if (age < s.intervalMinutes * 60_000 && options?.force !== true) return { action: 'skip', reason: 'running' }
  // 上次重放到现在也要隔满 intervalMinutes，否则每个 tick 都会重放一次
  const replayed = Number(session?.lastReplayAt)
  if (Number.isFinite(replayed) && now - replayed < s.intervalMinutes * 60_000 && options?.force !== true) return { action: 'skip', reason: 'fresh' }
  if (tokensOf(session) < s.minTokens) return { action: 'skip', reason: 'small' }

  return { action: 'replay', reason: 'ok' }
}

/** 重放之后：命中率不到一半就累计一次，命中了就清零。 */
export const afterReplay = (session, usage, now = Date.now()) => {
  const rate = hitRate(usage)
  const lowHits = rate === null ? Number(session?.lowHits || 0) : rate < MIN_HIT_RATE ? Number(session?.lowHits || 0) + 1 : 0

  return { ...session, lastReplayAt: now, lowHits, replayUsage: isRecord(usage) ? usage : null }
}

/** 一条日志：有数字、有花费，没有 key / headers。 */
export const logEntryOf = ({ jobId, model, status, usage, now = Date.now() }) => {
  const u = isRecord(usage) ? usage : {}

  return {
    at: now,
    jobId: jobIdOf(jobId),
    model: typeof model === 'string' ? model : '',
    ok: status >= 200 && status < 300,
    status: Number(status) || 0,
    input_tokens: Number(u.input_tokens || 0),
    cache_read_input_tokens: Number(u.cache_read_input_tokens || 0),
    output_tokens: Number(u.output_tokens || 0),
    hitRate: hitRate(u),
    usd: Number(costOf(u).toFixed(6)),
  }
}

export const appendLog = (root, entry) => {
  try {
    fs.mkdirSync(root, { recursive: true })
    const file = logPathOf(root)
    try {
      if (fs.statSync(file).size > 2 * 1024 * 1024) {
        fs.renameSync(file, path.join(root, 'log.1.jsonl'))
      }
    } catch {}
    fs.appendFileSync(file, JSON.stringify(entry) + '\n')
  } catch {}
}

/** 面板那一行用的统计：今日重放次数和花费（本地日界），以及总计。 */
export const summarizeLog = (text, now = Date.now()) => {
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  const dayStart = start.getTime()
  let replays = 0
  let cost = 0
  let replaysToday = 0
  let costToday = 0
  for (const line of String(text ?? '').split('\n')) {
    if (line.trim() === '') continue
    let o
    try {
      o = JSON.parse(line)
    } catch {
      continue
    }
    if (o?.ok !== true) continue
    const at = Number(o.at)
    if (!Number.isFinite(at)) continue
    const usd = Number.isFinite(Number(o.usd)) ? Number(o.usd) : 0
    replays += 1
    cost += usd
    if (at >= dayStart) {
      replaysToday += 1
      costToday += usd
    }
  }

  return { replays, cost, replaysToday, costToday }
}

export const readLogText = root => {
  try {
    return fs.readFileSync(logPathOf(root), 'utf8')
  } catch {
    return ''
  }
}

/** 会话文件（写成 <jobId>.json，先写临时文件再改名，守护读不到半截）。 */
export const writeSession = (root, record) => {
  try {
    fs.mkdirSync(root, { recursive: true })
    const file = sessionPathOf(root, record.jobId)
    const tmp = `${file}.tmp-${process.pid}`
    fs.writeFileSync(tmp, JSON.stringify(record))
    fs.renameSync(tmp, file)

    return file
  } catch {
    return undefined
  }
}

export const readSessionFile = file => {
  try {
    const o = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!isRecord(o) || !isRecord(o.body)) return undefined

    return o
  } catch {
    return undefined
  }
}

export const listSessionFiles = root => {
  try {
    return fs
      .readdirSync(root)
      .filter(n => n.endsWith('.json') && n !== 'config.json')
      .map(n => path.join(root, n))
  } catch {
    return []
  }
}

/** 转发结束时把用量补进会话文件；文件已经被删或换过就什么都不做。 */
export const mergeSessionUsage = (root, jobId, usage, now = Date.now()) => {
  const file = sessionPathOf(root, jobId)
  const session = readSessionFile(file)
  if (session === undefined) return undefined
  const next = { ...session, usage: mergeUsage(session.usage, usage), usageAt: now }

  return writeSession(root, next)
}

// ── AGY 回滚式缓存保活 ────────────────────────────────────────────────────
export const AGY_KEEPALIVE_INTERVAL_MS = 4 * 60_000

export const agyIntervalMsOf = (env = process.env) => {
  const ms = Number(env?.DELEGATE_AGY_KEEPALIVE_INTERVAL_MS)
  if (Number.isFinite(ms) && ms >= 1000) return ms
  const mins = Number(env?.DELEGATE_AGY_KEEPALIVE_INTERVAL_MINUTES)
  if (Number.isFinite(mins) && mins > 0) return mins * 60_000

  return AGY_KEEPALIVE_INTERVAL_MS
}

export const agySessionPathOf = (root, conversationId) => path.join(root, `agy-${jobIdOf(conversationId)}.json`)
export const agyLockPathOf = (root, conversationId) => path.join(root, `agy-${jobIdOf(conversationId)}.lock`)

export const agySessionRecordOf = ({
  conversationId,
  cwd = '',
  model = '',
  agentKind = 'read',
  mode = 'read',
  ptc = true,
  interactive = false,
  contextTokens = 0,
  startedAt,
  now = Date.now(),
  existing = null,
}) => {
  const prevStart = Number(existing?.startedAt)
  const start = Number.isFinite(prevStart) && prevStart > 0
    ? prevStart
    : (Number.isFinite(Number(startedAt)) && Number(startedAt) > 0 ? Number(startedAt) : now)

  return {
    kind: 'agy',
    jobId: `agy-${jobIdOf(conversationId)}`,
    conversationId: String(conversationId),
    cwd: typeof cwd === 'string' ? cwd : '',
    model: typeof model === 'string' ? model : '',
    agentKind: typeof agentKind === 'string' && agentKind !== '' ? agentKind : 'read',
    mode: mode === 'work' ? 'work' : 'read',
    ptc: ptc !== false,
    interactive: Boolean(interactive),
    contextTokens: Number(contextTokens) > 0 ? Number(contextTokens) : 0,
    startedAt: start,
    lastActivityAt: now,
    lastReplayAt: null,
    lowHits: 0,
  }
}

export const readAgySessionFile = file => {
  try {
    const o = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!isRecord(o) || o.kind !== 'agy' || typeof o.conversationId !== 'string' || o.conversationId.trim() === '') return undefined

    return o
  } catch {
    return undefined
  }
}

export const readAnySessionFile = file => readAgySessionFile(file) ?? readSessionFile(file)

export const writeAgySession = (root, record) => {
  try {
    fs.mkdirSync(root, { recursive: true })
    const file = agySessionPathOf(root, record.conversationId)
    const tmp = `${file}.tmp-${process.pid}`
    fs.writeFileSync(tmp, JSON.stringify(record))
    fs.renameSync(tmp, file)

    return file
  } catch {
    return undefined
  }
}

export const decideAgy = (session, settings, now = Date.now(), options = {}) => {
  const s = normalizeSettings(settings)
  if (!s.enabled || !s.agyEnabled) return { action: 'skip', reason: 'disabled' }
  const started = Number(session?.startedAt)
  const last = Number(session?.lastActivityAt)
  if (!Number.isFinite(started) || started <= 0 || !Number.isFinite(last) || last <= 0) {
    return { action: 'drop', reason: 'no-activity' }
  }
  if (now - started > s.maxHours * 3_600_000) return { action: 'drop', reason: 'expired' }
  if (now - last > s.agyMaxHours * 3_600_000) return { action: 'drop', reason: 'idle' }
  if (Number(session?.contextTokens || 0) < s.agyMinTokens) return { action: 'drop', reason: 'small' }
  if (Number(session?.lowHits || 0) >= MAX_LOW_HITS) return { action: 'drop', reason: 'low-hit' }
  const intervalMs = Number.isFinite(Number(options?.intervalMs)) && Number(options.intervalMs) > 0
    ? Number(options.intervalMs)
    : AGY_KEEPALIVE_INTERVAL_MS
  if (now - last < intervalMs && options?.force !== true) return { action: 'skip', reason: 'running' }
  const replayed = Number(session?.lastReplayAt)
  if (Number.isFinite(replayed) && now - replayed < intervalMs && options?.force !== true) {
    return { action: 'skip', reason: 'fresh' }
  }

  return { action: 'replay', reason: 'ok' }
}

export const afterAgyReplay = (session, usage, now = Date.now()) => {
  const hasUsage = isRecord(usage) && (finite(usage.cache_read ?? usage.cache_read_tokens) || finite(usage.input ?? usage.input_tokens))
  const cacheRead = hasUsage ? Number(usage.cache_read ?? usage.cache_read_tokens ?? 0) : 0
  const input = hasUsage ? Number(usage.input ?? usage.input_tokens ?? 0) : 0
  const output = hasUsage ? Number(usage.output ?? usage.output_tokens ?? 0) : 0
  const rate = hasUsage ? hitRate({ cache_read_input_tokens: cacheRead, input_tokens: input }) : null
  const lowHits = rate === null ? Number(session?.lowHits || 0) : rate < AGY_MIN_HIT_RATE ? Number(session?.lowHits || 0) + 1 : 0

  return {
    ...session,
    lastReplayAt: now,
    lowHits,
    replayUsage: hasUsage ? { cache_read: cacheRead, input, output } : null,
  }
}

export const agyLogEntryOf = ({ conversationId, model, ok, usage, error, now = Date.now() }) => {
  const u = isRecord(usage) ? usage : {}
  const cache_read = Number(u.cache_read ?? u.cache_read_tokens ?? 0)
  const input = Number(u.input ?? u.input_tokens ?? 0)
  const output = Number(u.output ?? u.output_tokens ?? 0)
  const rate = hitRate({ cache_read_input_tokens: cache_read, input_tokens: input })

  return {
    at: now,
    kind: 'agy',
    jobId: `agy-${jobIdOf(conversationId)}`,
    conversationId: String(conversationId),
    model: typeof model === 'string' ? model : '',
    ok: Boolean(ok),
    cache_read,
    input,
    output,
    hitRate: rate,
    usd: Number(costOf({ cache_read_input_tokens: cache_read, input_tokens: input, output_tokens: output }).toFixed(6)),
    ...(error === undefined ? {} : { error }),
  }
}

export const agyUsageFromTranscript = (steps, startLine = 0) => {
  if (!Array.isArray(steps) || steps.length === 0) return undefined
  const slice = Number.isFinite(Number(startLine)) && Number(startLine) > 0 ? steps.slice(Number(startLine)) : steps
  for (let i = slice.length - 1; i >= 0; i -= 1) {
    const st = slice[i]
    if (!isRecord(st)) continue
    if (finite(st.cache_read_tokens) || finite(st.input_tokens)) {
      return {
        cache_read: Number(st.cache_read_tokens || 0),
        input: Number(st.input_tokens || 0),
        output: Number(st.output_tokens || 0),
      }
    }
  }

  return undefined
}

export const isPidAlive = pid => {
  if (!Number.isFinite(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)

    return true
  } catch (e) {
    return e?.code === 'EPERM'
  }
}

export const tryAcquireAgyLock = (root, conversationId, role = 'keepalive', now = Date.now()) => {
  const file = agyLockPathOf(root, conversationId)
  fs.mkdirSync(root, { recursive: true })
  for (let i = 0; i < 2; i += 1) {
    try {
      const fd = fs.openSync(file, 'wx')
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, role, at: now }))
      fs.closeSync(fd)

      return { acquired: true }
    } catch (e) {
      if (e?.code !== 'EEXIST') return { acquired: false }
      let owner = null
      try {
        owner = JSON.parse(fs.readFileSync(file, 'utf8'))
      } catch {}
      const ownerPid = Number(owner?.pid)
      if (isPidAlive(ownerPid)) {
        if (ownerPid === process.pid) return { acquired: true }

        return { acquired: false, owner }
      }
      try {
        fs.unlinkSync(file)
      } catch {}
    }
  }

  return { acquired: false }
}

export const releaseAgyLock = (root, conversationId) => {
  const file = agyLockPathOf(root, conversationId)
  try {
    const owner = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (Number(owner?.pid) === process.pid) fs.unlinkSync(file)
  } catch {}
}

export const waitForAgyLock = async (root, conversationId, role = 'job', timeoutMs = 120_000, pollMs = 250) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const res = tryAcquireAgyLock(root, conversationId, role)
    if (res.acquired) return true
    if (Date.now() >= deadline) return false
    await new Promise(done => setTimeout(done, pollMs))
  }
}

const DB_SUFFIXES = ['.db', '.db-wal', '.db-shm']

export const backupAgyDb = (convDir, conversationId, backupDir) => {
  const id = String(conversationId)
  const mainFile = path.join(convDir, `${id}.db`)
  if (!fs.existsSync(mainFile)) throw new Error(`agy 会话数据库不存在：${mainFile}`)
  fs.mkdirSync(backupDir, { recursive: true })
  const existed = {}
  for (const suf of DB_SUFFIXES) {
    const src = path.join(convDir, `${id}${suf}`)
    existed[suf] = fs.existsSync(src)
    if (existed[suf]) fs.copyFileSync(src, path.join(backupDir, `${id}${suf}`))
  }

  return existed
}

export const restoreAgyDb = (convDir, conversationId, backupDir, existed) => {
  const id = String(conversationId)
  for (const suf of DB_SUFFIXES) {
    const dst = path.join(convDir, `${id}${suf}`)
    const bak = path.join(backupDir, `${id}${suf}`)
    if (existed?.[suf]) {
      fs.copyFileSync(bak, dst)
    } else {
      try {
        fs.rmSync(dst, { force: true })
      } catch {}
    }
  }
}
