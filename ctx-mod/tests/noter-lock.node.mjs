import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
// The note-taker's lock and its timeout, end to end: this runs scripts/noter.mjs with
// CTX_MOD_NOTER_CMD pointing at a fake model that plays the other run (taking the lock
// over, or letting time pass on it) or hangs, so no test ever calls the model for real.
// It sits outside *.test.ts because the plugin test loader lets a test file import only
// its own files and "claude-code", and this needs a child process.
const expect = value => ({
  toBe: expected => assert.equal(value, expected),
  toContain: expected => assert.ok(value.includes(expected), String(value)),
})
const TS = 1_700_000_000_000
const person = (seq, text) => ({ seq, uuid: `p${seq}`, ts: TS + seq * 1_000, window: 1, role: 'user', isPerson: true, text })
const tool = (seq, name) => ({ seq, uuid: `t${seq}`, ts: TS + seq * 1_000, window: 1, role: 'tool', tool: name, text: `ok #${seq}` })
const reply = (seq, text) => ({ seq, uuid: `a${seq}`, ts: TS + seq * 1_000, window: 1, role: 'assistant', text })
/** A round the backfill takes, so one run makes two calls: the notes, then the backfill. */
const ROWS = [person(1, '把登录页的按钮改成蓝色'), tool(2, 'Edit'), tool(3, 'Bash'), tool(4, 'Read'), reply(5, '改好了'), person(6, '接着做')]

/**
 * A stand-in for the CLI. CTX_MOD_TEST_MODE says what it does to the lock first:
 * `takeover` writes another run's lock over it; `age` pushes the lock's mtime 20 minutes
 * back on the notes call and, on the backfill call, records how old the lock looks.
 */
const FAKE = [
  "import * as fs from 'node:fs'",
  "import path from 'node:path'",
  'const chunks = []',
  'for await (const piece of process.stdin) chunks.push(piece)',
  "const input = Buffer.concat(chunks).toString('utf8')",
  'const isBackfill = input.includes("【已有任务】")',
  "const lock = path.join(process.env.CTX_MOD_TEST_DIR, 'noter.lock')",
  "const mode = process.env.CTX_MOD_TEST_MODE",
  "if (mode === 'takeover') fs.writeFileSync(lock, JSON.stringify({ pid: 1, token: 'other', at: Date.now() }))",
  "if (mode === 'age' && !isBackfill) { const old = new Date(Date.now() - 20 * 60 * 1000); fs.utimesSync(lock, old, old) }",
  "if (mode === 'age' && isBackfill) fs.writeFileSync(path.join(process.env.CTX_MOD_TEST_DIR, 'lock-age.txt'), String(Date.now() - fs.statSync(lock).mtimeMs))",
  'const result = isBackfill',
  '  ? JSON.stringify({ entries: [{ task_id: "fix-login", title: "改登录页", status: "in_progress", text: "按钮改成了蓝色" }] })',
  '  : JSON.stringify({ add: [], revoke: [] })',
  'process.stdout.write(JSON.stringify({ is_error: false, num_turns: 1, result, usage: { input_tokens: 1200, output_tokens: 60 }, total_cost_usd: 0.0012, duration_ms: 9 }))',
].join('\n')

const makeDir = async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ctx-noter-lock-'))
  await fs.writeFile(path.join(dir, 'fake-model.mjs'), FAKE, 'utf8')
  await fs.writeFile(path.join(dir, 'history-w001.jsonl'), ROWS.map(row => `${JSON.stringify(row)}\n`).join(''), 'utf8')

  return dir
}

const runNoter = async (dir, { mode = '', command, timeoutMs } = {}) => {
  const calls = path.join(dir, 'calls.txt')
  const env = {
    ...process.env,
    CTX_MOD_NOTER_CMD: JSON.stringify(command ?? [process.execPath, path.join(dir, 'fake-model.mjs')]),
    CTX_MOD_MODEL_CALLS: calls,
    CTX_MOD_LEDGER_BACKFILL: '1',
    CTX_MOD_TEST_DIR: dir,
    CTX_MOD_TEST_MODE: mode,
  }
  if (timeoutMs !== undefined) env.CTX_MOD_NOTER_TIMEOUT_MS = String(timeoutMs)
  const started = Date.now()
  const result = spawnSync(process.execPath, [path.resolve('scripts/noter.mjs'), dir], { env, encoding: 'utf8', timeout: 60_000 })
  const text = await fs.readFile(calls, 'utf8').catch(() => '')

  return { ...result, ms: Date.now() - started, calls: text.split('\n').filter(line => line.trim() !== '').length }
}

const readOr = (file, fallback) => fs.readFile(file, 'utf8').catch(() => fallback)
const alive = pid => {
  try {
    process.kill(pid, 0)

    return true
  } catch {
    return false
  }
}

test('a fresh lock held by another run makes this run do nothing', async () => {
  const dir = await makeDir()
  try {
    const lock = JSON.stringify({ pid: 1, token: 'other', at: Date.now() })
    await fs.writeFile(path.join(dir, 'noter.lock'), lock, 'utf8')
    const run = await runNoter(dir)
    expect(run.status).toBe(0)
    expect(run.calls).toBe(0)
    expect(await readOr(path.join(dir, 'noter.lock'), '')).toBe(lock)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('a stale lock is taken over, and the run removes its own lock when done', async () => {
  const dir = await makeDir()
  try {
    const file = path.join(dir, 'noter.lock')
    await fs.writeFile(file, JSON.stringify({ pid: 1, token: 'other', at: 0 }), 'utf8')
    const old = new Date(Date.now() - 20 * 60 * 1000)
    await fs.utimes(file, old, old)
    const run = await runNoter(dir)
    expect(run.status).toBe(0)
    expect(run.calls).toBe(2)
    expect(await readOr(file, null)).toBe(null)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('a live run keeps its lock fresh before every call, so a long run never looks stale', async () => {
  const dir = await makeDir()
  try {
    const run = await runNoter(dir, { mode: 'age' })
    expect(run.status).toBe(0)
    expect(run.calls).toBe(2)
    const age = Number(await readOr(path.join(dir, 'lock-age.txt'), 'NaN'))
    expect(age < 60_000).toBe(true)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('a lock another run took over stays in place, and this run stops before paying again', async () => {
  const dir = await makeDir()
  try {
    const run = await runNoter(dir, { mode: 'takeover' })
    expect(run.status).toBe(1)
    // The notes call was made; the backfill call is not made under a lock that is not ours.
    expect(run.calls).toBe(1)
    expect(JSON.parse(await readOr(path.join(dir, 'noter.lock'), '{}')).token).toBe('other')
    expect(await readOr(path.join(dir, 'noter.log'), '')).toContain('不属于本轮')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('a call past its timeout is ended with everything it started, and the run exits', async () => {
  const dir = await makeDir()
  let pid
  try {
    // A model that hangs: it says its pid and sleeps. On Windows it is started through a
    // .cmd shim, as npm installs claude, so the hung process is a grandchild under cmd.exe.
    const pidFile = path.join(dir, 'sleeper.pid')
    const sleeper = path.join(dir, 'sleeper.mjs')
    await fs.writeFile(sleeper, `import * as fs from 'node:fs'\nfs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))\nsetTimeout(() => {}, 120_000)\n`, 'utf8')
    let command = [process.execPath, sleeper]
    if (process.platform === 'win32') {
      const shim = path.join(dir, 'fake-claude.cmd')
      await fs.writeFile(shim, `@"${process.execPath}" "${sleeper}" %*\r\n`, 'utf8')
      command = [shim]
    }
    const run = await runNoter(dir, { command, timeoutMs: 3_000 })
    pid = Number(await readOr(pidFile, 'NaN'))
    expect(run.error).toBe(undefined)
    expect(run.status).toBe(1)
    expect(run.ms < 30_000).toBe(true)
    expect(Number.isInteger(pid)).toBe(true)
    expect(alive(pid)).toBe(false)
    expect(await readOr(path.join(dir, 'noter.log'), '')).toContain('没有返回')
    expect(await readOr(path.join(dir, 'noter.lock'), null)).toBe(null)
  } finally {
    if (Number.isInteger(pid) && alive(pid)) process.kill(pid)
    await fs.rm(dir, { recursive: true, force: true })
  }
})
