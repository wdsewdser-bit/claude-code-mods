// 查 Antigravity 订阅额度：官方 agy CLI 的 /usage 命令（print 模式直接返回，不调模型、不耗 token）。
// 输出一行 JSON，形状和 gpt-quota.mjs 相同（normalizeQuota 能直接读）：windows 里 used 是已用百分比。
import { spawnSync } from 'node:child_process'
import { closeSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agyExe } from './run-agy.mjs'

// 跨会话共用缓存：每个 Claude 会话都会加载本插件并各自轮询，不共用时整机一天要启动几千次无头 agy。
// --max-age=<ms> 指定可接受的缓存年龄（默认 2 分钟）；同一时刻只让一个进程真去查，其他进程等它写完缓存。
// Shared cross-session cache so all sessions together run agy /usage at most once per max-age.
const CACHE = process.env.AGY_QUOTA_CACHE ?? join(tmpdir(), 'claude-delegate-agy-quota.json')
const LOCK = CACHE + '.lock'
const LOCK_STALE_MS = 75_000
const maxAgeArg = process.argv.find(a => a.startsWith('--max-age='))
const MAX_AGE = maxAgeArg ? Math.max(0, Number(maxAgeArg.slice(10)) || 0) : 120_000

const readCache = () => {
  try {
    const v = JSON.parse(readFileSync(CACHE, 'utf8'))
    return typeof v?.cachedAt === 'number' ? v : undefined
  } catch {
    return undefined
  }
}
const fresh = (c, maxAge) => c !== undefined && Date.now() - c.cachedAt <= maxAge
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const tryLock = () => {
  try {
    closeSync(openSync(LOCK, 'wx'))
    return true
  } catch {
    try {
      if (Date.now() - statSync(LOCK).mtimeMs > LOCK_STALE_MS) rmSync(LOCK, { force: true })
    } catch {}
    return false
  }
}
const emit = c => {
  const { cachedAt, ...result } = c
  out(result)
}

const out = v => process.stdout.write(JSON.stringify(v) + '\n')

// 组名和窗口名尽量缩短，按钮栏和面板都窄。
const groupLabel = name =>
  /^Gemini Models$/i.test(name) ? 'Gemini' : /Claude and GPT/i.test(name) ? 'Claude/GPT' : name.replace(/^Gemini 4 /, '')
const windowLabel = w => (w === 'weekly' ? '本周' : w === '5h' || w === 'five_hour' ? '5 小时' : w)

export const windowsOf = data => {
  const windows = []
  for (const g of Array.isArray(data?.groups) ? data.groups : []) {
    for (const b of Array.isArray(g?.buckets) ? g.buckets : []) {
      if (typeof b?.remaining_fraction !== 'number') continue
      const win = typeof b.window === 'string' ? b.window : /5-?hour|five/i.test(String(b.name)) ? '5h' : 'weekly'
      const resetAt = Date.parse(b.reset_time)
      windows.push({
        label: `${groupLabel(String(g.name ?? ''))} ${windowLabel(win)}`,
        used: Math.round((1 - b.remaining_fraction) * 1000) / 10,
        ...(Number.isFinite(resetAt) ? { resetAt } : {}),
      })
    }
  }
  return windows
}

const query = () => {
  const exe = agyExe()
  const run = spawnSync(exe, ['--print=/usage', '--output-format', 'json'], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (run.error) return { ok: false, error: `agy 启动失败：${run.error.message}` }
  let parsed
  try {
    parsed = JSON.parse(String(run.stdout).trim().split('\n').at(-1) ?? '')
  } catch {
    return { ok: false, error: `agy /usage 没有返回 JSON（退出 ${run.status}）：${String(run.stderr).trim().slice(-120)}` }
  }
  const windows = windowsOf(parsed?.command?.data)
  if (windows.length === 0) return { ok: false, error: String(parsed?.response ?? 'agy /usage 没有额度数据').slice(0, 120) }
  return { ok: true, source: 'live', at: Date.now(), plan: '', limitReached: windows.some(w => w.used >= 100), windows }
}

const main = () => {
  const cached = readCache()
  if (fresh(cached, MAX_AGE)) return emit(cached)
  if (!tryLock()) {
    // 别的会话正在查：等它写完缓存再读，最多等到锁过期。
    const until = Date.now() + LOCK_STALE_MS
    while (Date.now() < until) {
      sleep(500)
      const c = readCache()
      if (c !== undefined && c.cachedAt !== cached?.cachedAt) return emit(c)
      if (!tryLock()) continue
      return runLocked()
    }
    if (cached !== undefined) return emit(cached)
    return out({ ok: false, error: '等待其他会话查询 AGY 额度超时' })
  }
  return runLocked()
}

const runLocked = () => {
  try {
    const result = { ...query(), cachedAt: Date.now() }
    const tmp = `${CACHE}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(result))
    renameSync(tmp, CACHE)
    emit(result)
  } finally {
    rmSync(LOCK, { force: true })
  }
}

if (process.argv[1] && /agy-quota\.mjs$/.test(process.argv[1])) main()
