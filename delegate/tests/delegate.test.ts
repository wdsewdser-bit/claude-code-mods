import { describe, expect, test } from 'claude-code/testing'

import {
  addProvider,
  clearSlot,
  normalize,
  removeProvider,
  resolveTier,
  setGptHidePrefix,
  setGptSource,
  setDsDailyLimit,
  SEED,
  migrationPlan,
  isEffort,
  setSlot,
  toolDescription,
  callLabel,
} from '../hooks/lib/config.ts'
import {
  GPT_DEFAULT_MODEL,
  GPT_MODELS,
  gptDisplayModel,
  gptLabel,
  gptModelOf,
  gptSourceModelOf,
  gptToolDescription,
  gptWireModel,
} from '../hooks/lib/gpt.ts'
import {
  eventLine,
  formatList,
  formatStatus,
  jobsRootOf,
  jobKey,
  normalizeReadPaths,
  normalizeRecord,
  normalizeStatus,
  pidMatches,
  spanOf,
  summarize,
  uuid,
} from '../hooks/lib/jobs.ts'
import { createDrawGate, liveEvents, readEventView, resetEventCache, tokensOf, usageOf } from '../hooks/lib/jobs.ts'
import type { JobRecord } from '../hooks/lib/jobs.ts'
import { barOf, normalizeQuota, resetIn, usedColor } from '../hooks/lib/quota.ts'
import {
  cutoffDate,
  entryOf,
  formatTokens,
  localDate,
  normalizeEntry,
  parseTokenLimit,
  pruneLedger,
  summaryOf,
  upsertEntry,
  usageLabel,
  usageWarning,
} from '../hooks/lib/ds-usage.ts'
import type { UsageLedger } from '../hooks/lib/ds-usage.ts'
import { addModel, terminalOf } from '../hooks/lib/terminal.ts'

const withKey = () => normalize(undefined)

describe('config', () => {
  test('starts with Command Code in both slots, key unset', () => {
    const c = normalize(undefined)
    expect(c.slots.flash?.modelId).toBe('deepseek/deepseek-v4.1-flash')
    expect(c.slots.pro).not.toBeNull()
    expect(c.providers).toEqual([{ id: 'command', name: 'Command Code' }])
    expect(resolveTier(c, 'flash')).toMatchObject({ modelId: 'command/deepseek/deepseek-v4.1-flash' })
  })

  test('resolves a tier to url, model id and key', () => {
    expect(resolveTier(withKey(), 'flash')).toMatchObject({
      modelId: 'command/deepseek/deepseek-v4.1-flash',
    })
  })

  test('points pro at another provider without touching flash', () => {
    const p = addProvider(withKey(), {
      name: 'OpenCode Go',
    })
    const s = setSlot(p.config, 'pro', { provider: 'opencode go', modelId: 'deepseek-pro' })
    expect(s.error).toBeUndefined()
    expect(resolveTier(s.config, 'pro')).toMatchObject({
      providerName: 'OpenCode Go',
      modelId: 'opencode-go/deepseek-pro',
    })
    expect(resolveTier(s.config, 'flash')).toMatchObject({ providerName: 'Command Code' })
  })

  test('an empty field keeps what the slot already has', () => {
    const c = withKey()
    const onlyModel = setSlot(c, 'flash', { provider: '', modelId: 'new-model' }).config
    expect(onlyModel.slots.flash).toEqual({ providerId: 'command', modelId: 'new-model' })
    const onlyProvider = setSlot(c, 'flash', { provider: 'Command Code', modelId: '' }).config
    expect(onlyProvider.slots.flash?.modelId).toBe('deepseek/deepseek-v4.1-flash')
  })

  test('refuses what cannot work', () => {
    const c = normalize(undefined)
    expect(addProvider(c, { name: '' }).error).toBeDefined()
    expect(setSlot(c, 'pro', { provider: 'nobody', modelId: 'm' }).error).toContain('没有叫')
    expect(
      setSlot(clearSlot(c, 'pro').config, 'pro', { provider: '', modelId: 'm' }).error,
    ).toContain('还没有供应商')
  })

  test('removing a provider empties the slots that used it', () => {
    const c = removeProvider(normalize(undefined), 'command').config
    expect(c.slots).toEqual({ flash: null, pro: null })
    expect(resolveTier(c, 'flash')).toHaveProperty('error')
  })

  test('gpt 来源跟着供应商走：保留、被删就清空、垃圾当订阅', () => {
    const cpa = [
      { id: 'mypool-chat', name: 'Pool chat' },
      { id: 'mypool-resp', name: 'Pool resp' },
    ]
    const raw = (extra: Record<string, unknown> = {}) => ({ providers: cpa, slots: {}, ...extra })
    expect(normalize(raw({ gptSource: 'mypool-resp' })).gptSource).toBe('mypool-resp')
    expect(normalize(raw({ gptSource: ' mypool-chat ' })).gptSource).toBe('mypool-chat')
    expect(normalize(raw({ providers: [cpa[0]], gptSource: 'mypool-resp' })).gptSource).toBe('')
    expect(normalize(raw()).gptSource).toBe('')
    expect(normalize({ providers: cpa, slots: {}, gptSource: 42 }).gptSource).toBe('')
    expect(normalize(undefined).gptSource).toBe('')
    // 选来源：只认已有供应商，出错的配置原样返回
    const base = normalize(raw())
    expect(setGptSource(base, 'mypool-resp').config.gptSource).toBe('mypool-resp')
    expect(setGptSource(base, '').config.gptSource).toBe('')
    expect(setGptSource(base, 'nope').error).toContain('没有叫')
    expect(setGptSource(base, 'nope').config).toBe(base)
  })

  test('gptHidePrefix 默认开，只有明确写 false 才关', () => {
    const raw = (extra: Record<string, unknown>) => ({ providers: [], slots: {}, ...extra })
    expect(normalize(raw({})).gptHidePrefix).toBe(true)
    expect(normalize(raw({ gptHidePrefix: true })).gptHidePrefix).toBe(true)
    expect(normalize(raw({ gptHidePrefix: false })).gptHidePrefix).toBe(false)
    expect(normalize(raw({ gptHidePrefix: 'no' })).gptHidePrefix).toBe(true)
    expect(normalize(undefined).gptHidePrefix).toBe(true)
    expect(setGptHidePrefix(normalize(undefined), false).config.gptHidePrefix).toBe(false)
  })

  test('survives garbage in the store', () => {
    expect(normalize({ providers: 'x', slots: [1, null] }).providers).toEqual([])
    expect(normalize(42).slots.flash).not.toBeNull()
  })

  test('the call label shows tier, provider, model and how it runs', () => {
    const c = normalize(undefined)
    expect(callLabel(c, 'flash', { background: false, work: false })).toBe('flash · Command Code / deepseek/deepseek-v4.1-flash · 前台 · 只读')
    expect(callLabel(c, 'pro', { background: true, work: true })).toContain('后台 · 可改文件')
    expect(callLabel(clearSlot(c, 'pro').config, 'pro', { background: false, work: false })).toContain('未设置')
  })

  test('effort: keeps valid values, drops invalid ones, old configs have none', () => {
    const base = normalize(undefined)
    const raw = (effort: unknown) => ({
      providers: base.providers,
      slots: { flash: { providerId: 'command', modelId: 'm', effort }, pro: { providerId: 'command', modelId: 'm' } },
    })
    expect(normalize(raw('max')).slots.flash?.effort).toBe('max')
    expect(normalize(raw('off')).slots.flash?.effort).toBe('off')
    expect(normalize(raw('high')).slots.flash?.effort).toBe('high')
    expect(normalize(raw('low')).slots.flash?.effort).toBe('low')
    expect(normalize(raw('ultra')).slots.flash).toEqual({ providerId: 'command', modelId: 'm' })
    expect(normalize(raw(3)).slots.flash?.effort).toBeUndefined()
    expect(normalize(raw('max')).slots.pro?.effort).toBeUndefined()
    expect(base.slots.flash?.effort).toBeUndefined()
  })

  test('setSlot sets, keeps, clears and rejects effort', () => {
    const c = withKey()
    const set = setSlot(c, 'flash', { provider: '', modelId: '', effort: 'max' })
    expect(set.error).toBeUndefined()
    expect(set.config.slots.flash?.effort).toBe('max')
    const kept = setSlot(set.config, 'flash', { provider: '', modelId: 'other' })
    expect(kept.config.slots.flash).toEqual({ providerId: 'command', modelId: 'other', effort: 'max' })
    const blank = setSlot(set.config, 'flash', { provider: '', modelId: 'other', effort: '' })
    expect(blank.config.slots.flash?.effort).toBe('max')
    const cleared = setSlot(set.config, 'flash', { provider: '', modelId: '', effort: 'default' })
    expect(cleared.config.slots.flash?.effort).toBeUndefined()
    expect(cleared.config.slots.flash?.modelId).toBe('deepseek/deepseek-v4.1-flash')
    const bad = setSlot(set.config, 'flash', { provider: '', modelId: '', effort: 'ultra' })
    expect(bad.error).toBe('推理强度只能是 low、medium、high、xhigh、max、off 或 default（留空不改）')
    expect(bad.config).toBe(set.config)
    expect(setSlot(c, 'pro', { provider: '', modelId: '', effort: 'off' }).config.slots.pro?.effort).toBe('off')
  })

  test('resolveTier carries effort and callLabel shows it', () => {
    const c = setSlot(withKey(), 'flash', { provider: '', modelId: 'deepseek-v4.1-flash', effort: 'max' }).config
    expect(resolveTier(c, 'flash')).toMatchObject({ effort: 'max' })
    expect(resolveTier(c, 'pro')).not.toHaveProperty('effort')
    expect(callLabel(c, 'flash', { background: false, work: false })).toBe(
      'flash · Command Code / deepseek-v4.1-flash · max · 前台 · 只读',
    )
    expect(callLabel(c, 'pro', { background: false, work: false })).not.toContain('·  max')
  })

  test('migration strips store secrets only in the returned plan and keeps both models', () => {
    const raw = { providers: [{ id: 'command', name: 'Command Code', url: 'https://example.test/v1/chat/completions', key: 'test-secret' }], slots: SEED.slots }
    const plan = migrationPlan(raw)
    expect(plan.providers).toEqual([{ id: 'command', name: 'Command Code', protocol: 'chat', baseUrl: 'https://example.test/v1', key: 'test-secret', models: ['deepseek/deepseek-v4.1-flash', 'deepseek/deepseek-v4-pro'] }])
    expect(plan.config.providers).toEqual([{ id: 'command', name: 'Command Code' }])
    expect(JSON.stringify(plan.config)).not.toContain('test-secret')
    expect(raw.providers[0].key).toBe('test-secret')
    expect(migrationPlan(plan.config).providers).toEqual([])
    expect(migrationPlan(null).providers).toEqual([])
  })
  test('CPA efforts round trip and metadata normalization deduplicates', () => {
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max', 'off']) {
      expect(isEffort(effort)).toBe(true)
      const result = setSlot(normalize(undefined), 'flash', { provider: '', modelId: '', effort })
      expect(normalize(result.config).slots.flash?.effort).toBe(effort)
      expect(resolveTier(result.config, 'flash')).toMatchObject({ effort })
    }
    expect(isEffort('default')).toBe(false)
    expect(isEffort(null)).toBe(false)
    expect(normalize({ providers: [{ id: 'x', name: 'X', key: 'secret', url: 'https://x' }, { id: 'x' }], slots: {} }).providers).toEqual([{ id: 'x', name: 'X' }])
  })
  test('the tool description names tiers and no model', () => {
    const d = toolDescription(normalize(undefined))
    expect(d).toContain('flash')
    expect(d).toContain('pro')
    expect(d).not.toContain('deepseek')
  })
})

describe('gpt', () => {
  test('defaults to gpt-6.2-sol and refuses an unknown model instead of swapping it', () => {
    expect(gptModelOf(undefined)).toBe('gpt-6.2-sol')
    expect(gptModelOf('')).toBe('gpt-6.2-sol')
    expect(gptModelOf(' gpt-6.2-astra ')).toBe('gpt-6.2-astra')
    expect(GPT_DEFAULT_MODEL).toBe('gpt-6.2-sol')
    expect(GPT_MODELS).toContain('gpt-6.2-astra')
    expect(GPT_MODELS).not.toContain('gpt-6.1-terra')
    const bad = gptModelOf('gpt-9')
    expect(typeof bad === 'object' && 'error' in bad && bad.error.includes('未知的 GPT 模型')).toBe(true)
  })

  test('the label shows the subscription and the model', () => {
    expect(gptLabel(GPT_DEFAULT_MODEL, { background: false, work: true })).toBe(
      'gpt · ChatGPT 订阅 / gpt-6.2-sol · 前台 · 可改文件',
    )
    expect(gptLabel('gpt-6.2-astra', { background: true, work: false })).toContain('后台 · 只读')
  })

  test('the description names the hard tasks, the subscription and astra as the rare choice', () => {
    const d = gptToolDescription()
    expect(d).toContain('后端实现')
    expect(d).toContain('代码审查')
    expect(d).toContain('ChatGPT 订阅')
    expect(d).toContain('gpt-6.2-astra')
    expect(d).toContain('高难')
    expect(d).not.toContain('deepseek')
  })

  test('a custom source sends "<provider id>/<model>" to CPA and keeps the subscription bare', () => {
    expect(gptWireModel('mypool-resp', 'gpt-6.2-sol')).toBe('mypool-resp/gpt-6.2-sol')
    expect(gptWireModel(' mypool-chat ', 'gpt-6-sol')).toBe('mypool-chat/gpt-6-sol')
    expect(gptWireModel('', 'gpt-6.2-sol')).toBe('gpt-6.2-sol')
  })

  test('a custom source accepts any model its provider lists, and lists them when refusing', () => {
    const models = ['gpt-6-sol', 'gpt-6.2-sol', 'gpt-5.6-terra']
    expect(gptSourceModelOf('', models)).toBe(GPT_DEFAULT_MODEL)
    expect(gptSourceModelOf(' gpt-5.6-terra ', models)).toBe('gpt-5.6-terra')
    const bad = gptSourceModelOf('gpt-9', models)
    expect(typeof bad === 'object' && 'error' in bad && bad.error.includes('未知的 GPT 模型「gpt-9」')).toBe(true)
    expect(typeof bad === 'object' && 'error' in bad && bad.error.includes('gpt-5.6-terra')).toBe(true)
    // 列表里没有默认模型时退回第一个
    expect(gptSourceModelOf('', ['gpt-6-sol'])).toBe('gpt-6-sol')
  })

  test('displayed model names drop the provider prefix unless the switch is off', () => {
    expect(gptDisplayModel('gpt-6.2-sol', 'mypool-resp', true)).toBe('gpt-6.2-sol')
    expect(gptDisplayModel('gpt-6.2-sol', 'mypool-resp', undefined)).toBe('gpt-6.2-sol')
    expect(gptDisplayModel('mypool-resp/gpt-6.2-sol', 'mypool-resp', true)).toBe('gpt-6.2-sol')
    expect(gptDisplayModel('gpt-6.2-sol', 'mypool-resp', false)).toBe('mypool-resp/gpt-6.2-sol')
    expect(gptDisplayModel('gpt-6.2-sol', '', false)).toBe('gpt-6.2-sol')
  })

  test('the label names the source instead of the subscription', () => {
    expect(gptLabel('gpt-6.2-sol', { background: false, work: true }, 'Pool resp')).toBe(
      'gpt · Pool resp / gpt-6.2-sol · 前台 · 可改文件',
    )
  })
})

describe('delegate tool', () => {
  const QUOTA = { ok: true, source: 'live', at: 0, plan: 'plus', limitReached: false, windows: [{ label: '5 小时', used: 85, resetAt: Date.now() + 7_200_000 }, { label: '本周', used: 25 }] }

  const setup = (on: never, key: string, reply: Record<string, unknown>) => {
    const store = new Map<string, unknown>([
      ['cfg', normalize(undefined)],
    ])
    const jobs: Record<string, unknown>[] = []
    const files = new Map<string, string>()
    const submitted: string[] = []
    const launched: string[] = []
    const o = on as (name: string, fn: (_$: unknown, e: never) => unknown) => void
    o('session.start', (_$, e: { cwd: string }) => ({ cwd: e.cwd }))
    o('tool.call', () => ({ deny: 'no such tool' }))
    o('store.get', (_$, e: { key: string }) => ({ value: store.get(e.key) }))
    o('store.set', (_$, e: { key: string; value: unknown }) => {
      store.set(e.key, e.value)
      return { value: undefined }
    })
    o('command.register', (_$, e: { name: string }) => ({ value: { command: e.name } }))
    o('tool.register', (_$, e: { name: string }) => ({
      value: { tool: `mcp__delegate__${e.name}` },
    }))
    o('env.get', () => ({ value: 'C:\\Users\\t' }))
    o('fs.write', (_$, e: { path: string; text: string }) => {
      files.set(e.path, e.text)
      return { value: undefined }
    })
    o('store.keys', () => ({ value: [...store.keys()] }))
    o('fs.read', (_$, e: { path: string }) => {
      const text = files.get(e.path)
      if (text === undefined) throw new Error('ENOENT')
      return { value: text }
    })
    const paths = new Map<string, 'dir' | 'file'>([
      ['/work', 'dir'],
      ['/proj', 'dir'],
      ['/file.txt', 'file'],
    ])
    o('fs.stat', (_$, e: { path: string }) => {
      // the engine hands an absolute Windows path even for '/proj': C:\proj
      const key = e.path.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '').toLowerCase()
      const kind = paths.get(key)
      if (kind === undefined) throw new Error('ENOENT')
      return { value: { kind, size: 0, mtimeMs: 0, isLink: false } }
    })
    o('prompt.submit', (_$, e: { text: string }) => {
      submitted.push(e.text)
      return { text: e.text }
    })
    o('process.run', (_$, e: { argv?: string[]; init?: { stdin?: string } }) => {
      // GPT 作业结束时会查一次额度，那不是派活。
      const quota = e.argv?.some(a => a.endsWith('gpt-quota.mjs')) === true
      if (!quota) launched.push(e.argv?.[1] ?? '')
      if (!quota) jobs.push(JSON.parse(e.init?.stdin ?? '{}'))
      return {
        value: {
          exitCode: 0,
          stdout: quota ? `${JSON.stringify(QUOTA)}\n` : `${JSON.stringify(reply)}\n`,
          stderr: '',
          isStdoutTruncated: false,
          isStderrTruncated: false,
        },
      }
    })

    return Object.assign(jobs, { files, submitted, store, launched })
  }

  const call = ($: never, input: Record<string, unknown>) =>
    ($ as { tool: { call: (i: never) => Promise<unknown> } }).tool.call({
      tool: `mcp__delegate__delegate_${input.tier ?? 'flash'}`,
      ...input,
    } as never)

  const start = ($: never) =>
    ($ as { session: { start: (i: never) => Promise<unknown> } }).session.start({
      cwd: '/work',
      surface: null,
      isInteractive: true,
    } as never)

  test('runs the job with the tier resolved and returns the text', { timeoutMs: 10_000 }, async ($, on) => {
    const jobs = setup(on as never, 'k-1', { ok: true, text: 'found it', turns: 2, ms: 3000 })
    await start($ as never)
    const ran = await call($ as never, { task: 'find x', tier: 'flash' })
    expect(JSON.stringify(ran)).toContain('found it')
    expect(jobs[0]).toMatchObject({ model: 'command/deepseek/deepseek-v4.1-flash', mode: 'read' })
  })

  test('DS usage is accumulated per job, warns at 80% and lists the day total', { timeoutMs: 10_000 }, async ($, on) => {
    const usage = { input: 700_000_000, cacheRead: 99_000_000, cacheWrite: 0, output: 1_000_000 }
    const t = jobSetup(on as never, { ok: true, text: 'done', sessionId: 'sid-u', turns: 1, ms: 1, usageParts: usage })
    t.store.set('cfg', { ...normalize(undefined), dsDailyLimit: 1_000_000_000 })
    await startSession($ as never)
    const ran = text(await jobCall($ as never, 'mcp__delegate__delegate_flash', { task: 'use tokens' }))
    expect(ran).toContain('DS 今日已用 8亿 / 10亿（80%）')
    expect(ran).toContain('接近每日上限')
    const id = String(t.runs[0]?.jobId)
    // 一条作业一个 key，四项都留着；同一作业再写一次只覆盖，不会翻倍。
    expect(t.store.get(`usage:${id}`)).toMatchObject({ ...usage, jobId: id })
    const listed = text(await jobCall($ as never, 'mcp__delegate__delegate_list', {}))
    expect(listed).toContain('DS 今日 8亿/10亿 80%')
    // 把上限调到 5亿：今日已用 16亿，100% 以上提醒更强，但作业照常返回（不拦截）。
    t.store.set('cfg', { ...normalize(undefined), dsDailyLimit: 500_000_000 })
    const more = text(await jobCall($ as never, 'mcp__delegate__delegate_pro', { task: 'keep going' }))
    expect(more).toContain('done')
    expect(more).toContain('已超出每日上限')
    expect(more).toContain('仍可继续派发')
  })

  test('no limit and no usage: no DS reminder and no bar/list line', { timeoutMs: 10_000 }, async ($, on) => {
    const t = jobSetup(on as never, { ok: true, text: 'plain', sessionId: 'sid-u3', turns: 1, ms: 1 })
    await startSession($ as never)
    const ran = text(await jobCall($ as never, 'mcp__delegate__delegate_flash', { task: 'no usage' }))
    expect(ran).toContain('plain')
    expect(ran).not.toContain('DS 今日')
    const id = String(t.runs[0]?.jobId)
    // 没有 usage 就记未知，不写四项 0。
    expect(t.store.get(`usage:${id}`)).toMatchObject({ missing: true })
    const listed = text(await jobCall($ as never, 'mcp__delegate__delegate_list', {}))
    expect(listed).not.toContain('DS 今日')
  })

  test('defaults to flash and takes pro when asked', { timeoutMs: 10_000 }, async ($, on) => {
    const jobs = setup(on as never, 'k-1', { ok: true, text: 'x', sessionId: 's', turns: 1, ms: 1 })
    await start($ as never)
    await call($ as never, { task: 'a' })
    await call($ as never, { task: 'b', tier: 'pro' })
    expect(jobs[0]).toMatchObject({ model: 'command/deepseek/deepseek-v4.1-flash' })
    expect(jobs[1]).toMatchObject({ model: 'command/deepseek/deepseek-v4-pro' })
  })

  test('CPA supplies keys; jobs never carry provider secrets', { timeoutMs: 10_000 }, async ($, on) => {
    const jobs = setup(on as never, '', { ok: true, text: 'no' })
    await start($ as never)
    const ran = await call($ as never, { task: 'find x' })
    expect(jobs).toHaveLength(1)
    expect(jobs[0]).not.toHaveProperty('key')
    expect(jobs[0]).not.toHaveProperty('url')
  })

  test('resume continues the same agent with its remembered tier and directory', { timeoutMs: 10_000 }, async ($, on) => {
    const jobs = setup(on as never, 'k-1', {
      ok: true,
      text: 'first',
      sessionId: 'sid-1',
      turns: 1,
      ms: 1000,
    })
    await start($ as never)
    const first = await call($ as never, { task: 'a', tier: 'pro', cwd: '/proj' })
    expect(JSON.stringify(first)).toContain('agent sid-1')
    await call($ as never, { task: 'b', tier: 'pro', resume: 'sid-1' })
    expect(jobs[1]).toMatchObject({ resume: 'sid-1', cwd: '/proj', model: 'command/deepseek/deepseek-v4-pro' })
    const unknown = await call($ as never, { task: 'c', resume: 'nope' })
    expect(JSON.stringify(unknown)).toContain('没有 ID')
    expect(jobs).toHaveLength(2)
  })

  test('resume keeps the mode the agent last ran with, and says which mode it used', { timeoutMs: 10_000 }, async ($: never, on: never) => {
    const jobs = setup(on as never, 'k-1', {
      ok: true,
      text: 'done',
      sessionId: 'sid-1',
      turns: 1,
      ms: 1000,
    })
    await start($ as never)
    await call($ as never, { task: 'a', tier: 'pro', cwd: '/proj', mode: 'work' })
    expect(jobs[0]).toMatchObject({ mode: 'work' })
    const resumed = await call($ as never, { task: 'b', tier: 'pro', resume: 'sid-1' })
    expect(jobs[1]).toMatchObject({ resume: 'sid-1', cwd: '/proj', mode: 'work' })
    expect(JSON.stringify(resumed)).toContain('work')
    const readAgain = await call($ as never, { task: 'c', tier: 'pro', resume: 'sid-1', mode: 'read' })
    expect(jobs[2]).toMatchObject({ resume: 'sid-1', mode: 'read', ptc: 'only' })
    expect(JSON.stringify(readAgain)).toContain('read')
  })

  test('resume that switches mode tells the agent, so it does not trust the old mode from its history', { timeoutMs: 10_000 }, async ($: never, on: never) => {
    const jobs = setup(on as never, 'k-1', { ok: true, text: 'done', sessionId: 'sid-1', turns: 1, ms: 1000 })
    await start($ as never)
    await call($ as never, { task: 'a', tier: 'pro', cwd: '/proj', mode: 'read' })
    expect(String((jobs[0] as { task: string }).task)).toBe('a')
    await call($ as never, { task: 'b', tier: 'pro', resume: 'sid-1', mode: 'work' })
    expect(jobs[1]).toMatchObject({ resume: 'sid-1', mode: 'work' })
    expect((jobs[1] as { ptc?: unknown }).ptc).toBeUndefined()
    expect(String((jobs[1] as { task: string }).task)).toMatch(new RegExp('^【模式切换】[^\n]*work 模式[^\n]*\n\nb$'))
    await call($ as never, { task: 'c', tier: 'pro', resume: 'sid-1' })
    expect(String((jobs[2] as { task: string }).task)).toBe('c')
    await call($ as never, { task: 'd', tier: 'pro', resume: 'sid-1', mode: 'read' })
    expect(String((jobs[3] as { task: string }).task)).toMatch(new RegExp('^【模式切换】[^\n]*read 模式[^\n]*\n\nd$'))
  })

  test('resume keeps ptc, and fills in mode on a note that never recorded it', { timeoutMs: 10_000 }, async ($: never, on: never) => {
    const jobs = setup(on as never, 'k-1', {
      ok: true,
      text: 'done',
      sessionId: 'sid-2',
      turns: 1,
      ms: 1000,
    })
    await start($ as never)
    await call($ as never, { task: 'a', ptc: 'off' })
    expect(jobs[0]).toMatchObject({ mode: 'read', ptc: false })
    await call($ as never, { task: 'b', resume: 'sid-2' })
    expect(jobs[1]).toMatchObject({ mode: 'read', ptc: false })

    jobs.store.set('jobs', { legacy: { tier: 'flash', cwd: '/proj', at: 1 } })
    const legacy = await call($ as never, { task: 'c', resume: 'legacy' })
    expect(jobs[2]).toMatchObject({ resume: 'legacy', mode: 'read', ptc: 'only' })
    expect(JSON.stringify(legacy)).toContain('read')
    expect(
      (jobs.store.get('jobs') as Record<string, { mode?: string; ptc?: string }>).legacy,
    ).toMatchObject({ mode: 'read', ptc: 'only' })
  })

  test('readPaths reach the runner only for read + ptc:only, and resume inherits them', { timeoutMs: 10_000 }, async ($: never, on: never) => {
    const jobs = setup(on as never, 'k-1', { ok: true, text: 'done', sessionId: 'sid-rp', turns: 1, ms: 1 })
    await start($ as never)
    // 新任务：传了就进 job，也记进作业记录
    await call($ as never, { task: 'a', cwd: '/proj', readPaths: ['/ext/one', '/ext/two/'] })
    expect(jobs[0]).toMatchObject({ mode: 'read', ptc: 'only', readPaths: ['/ext/one', '/ext/two'] })
    const rec = jobOf(jobs.store, String(jobs[0]?.jobId))
    expect(rec.readPaths).toEqual(['/ext/one', '/ext/two'])
    // 旧表镜像里也带着，外部脚本能读到
    expect((jobs.store.get('jobs') as Record<string, { readPaths?: string[] }>)['sid-rp']?.readPaths).toEqual(['/ext/one', '/ext/two'])
    // resume 没传：沿用上次的
    await call($ as never, { task: 'b', resume: 'sid-rp' })
    expect(jobs[1]).toMatchObject({ resume: 'sid-rp', readPaths: ['/ext/one', '/ext/two'] })
    // resume 传了：以传入为准（空数组 = 明确不要）
    await call($ as never, { task: 'c', resume: 'sid-rp', readPaths: ['/ext/three'] })
    expect(jobs[2]).toMatchObject({ readPaths: ['/ext/three'] })
    await call($ as never, { task: 'd', resume: 'sid-rp', readPaths: [] })
    expect(jobs[3]).not.toHaveProperty('readPaths')
    // work 模式、ptc:'off' 都不带（只读沙箱之外没有意义）
    await call($ as never, { task: 'e', mode: 'work', readPaths: ['/ext/one'] })
    expect(jobs[4]).not.toHaveProperty('readPaths')
    await call($ as never, { task: 'f', ptc: 'off', readPaths: ['/ext/one'] })
    expect(jobs[5]).not.toHaveProperty('readPaths')
  })

  test('readPaths survive garbage: only absolute-looking strings are kept, duplicates dropped', { timeoutMs: 10_000 }, async ($: never, on: never) => {
    const jobs = setup(on as never, 'k-1', { ok: true, text: 'done', sessionId: 'sid-rp2', turns: 1, ms: 1 })
    await start($ as never)
    await call($ as never, { task: 'a', readPaths: [' C:/Ext/One/ ', 'c:/ext/one', '', 'C:/ext/two', 42] })
    expect(jobs[0]).toMatchObject({ readPaths: ['C:/Ext/One', 'C:/ext/two'] })
    await call($ as never, { task: 'b', readPaths: 'not-an-array' })
    expect(jobs[1]).not.toHaveProperty('readPaths')
  })

  test('a bad cwd fails before the runner starts, foreground and background', { timeoutMs: 10_000 }, async ($: never, on: never) => {
    const jobs = setup(on as never, 'k-1', { ok: true, text: 'never' })
    await start($ as never)
    const missing = await call($ as never, { task: 'a', cwd: '/nope' })
    expect(JSON.stringify(missing)).toContain('cwd 不存在：/nope')
    const notDir = await call($ as never, { task: 'b', cwd: '/file.txt' })
    expect(JSON.stringify(notDir)).toContain('cwd 不是目录：/file.txt')
    const background = await call($ as never, { task: 'c', cwd: '/nope', background: true })
    expect(JSON.stringify(background)).toContain('cwd 不存在：/nope')
    expect(jobs).toHaveLength(0)
    expect(jobs.submitted).toHaveLength(0)
  })

  test('gpt runs through CPA: default model, no url or key in the job', { timeoutMs: 10_000 }, async ($, on) => {
    const jobs = setup(on as never, 'k-1', { ok: true, text: 'gpt did it', sessionId: 'sid-g', turns: 2, ms: 1000 })
    await start($ as never)
    const ran = await call($ as never, { task: 'fix the parser', tier: 'gpt', mode: 'work' })
    expect(JSON.stringify(ran)).toContain('gpt did it')
    expect(jobs[0]).toMatchObject({ gpt: true, model: 'gpt-6.2-sol', mode: 'work' })
    expect(jobs[0]).not.toHaveProperty('url')
    expect(jobs[0]).not.toHaveProperty('key')
    expect(JSON.stringify(ran)).toContain('gpt')
  })

  test('gpt needs no provider key at all', { timeoutMs: 10_000 }, async ($, on) => {
    const jobs = setup(on as never, '', { ok: true, text: 'no key needed' })
    await start($ as never)
    const ran = await call($ as never, { task: 'review this', tier: 'gpt' })
    expect(JSON.stringify(ran)).toContain('no key needed')
    expect(jobs[0]).toMatchObject({ gpt: true, mode: 'read', ptc: 'only' })
  })

  test('gpt takes astra when asked, passes effort, and refuses an unknown model', { timeoutMs: 10_000 }, async ($, on) => {
    const jobs = setup(on as never, 'k-1', { ok: true, text: 'hard one', sessionId: 'sid-a', turns: 1, ms: 1 })
    await start($ as never)
    await call($ as never, { task: 'think', tier: 'gpt', model: 'gpt-6.2-astra', effort: 'max' })
    expect(jobs[0]).toMatchObject({ model: 'gpt-6.2-astra', effort: 'max' })
    const bad = await call($ as never, { task: 'x', tier: 'gpt', model: 'gpt-9' })
    expect(JSON.stringify(bad)).toContain('未知的 GPT 模型')
    expect(jobs).toHaveLength(1)
  })

  test('resume keeps a gpt agent on the gpt path', { timeoutMs: 10_000 }, async ($, on) => {
    const jobs = setup(on as never, 'k-1', { ok: true, text: 'done', sessionId: 'sid-g2', turns: 1, ms: 1 })
    await start($ as never)
    await call($ as never, { task: 'a', tier: 'gpt', cwd: '/proj', mode: 'work' })
    await call($ as never, { task: 'b', tier: 'gpt', resume: 'sid-g2' })
    expect(jobs[1]).toMatchObject({ gpt: true, resume: 'sid-g2', cwd: '/proj', mode: 'work', model: 'gpt-6.2-sol' })
  })

  test('resume keeps the gpt model and effort unless new ones are passed', { timeoutMs: 10_000 }, async ($, on) => {
    const jobs = setup(on as never, 'k-1', { ok: true, text: 'done', sessionId: 'sid-g3', turns: 1, ms: 1 })
    await start($ as never)
    await call($ as never, { task: 'a', tier: 'gpt', model: 'gpt-6.2-astra', effort: 'xhigh' })
    await call($ as never, { task: 'b', tier: 'gpt', resume: 'sid-g3' })
    expect(jobs[1]).toMatchObject({ resume: 'sid-g3', model: 'gpt-6.2-astra', effort: 'xhigh' })
    await call($ as never, { task: 'c', tier: 'gpt', resume: 'sid-g3', model: 'gpt-6.2-sol', effort: 'high' })
    expect(jobs[2]).toMatchObject({ model: 'gpt-6.2-sol', effort: 'high' })
  })

  test('a gpt result carries the subscription quota, a ds result does not', { timeoutMs: 10_000 }, async ($, on) => {
    setup(on as never, 'k-1', { ok: true, text: 'done', sessionId: 'sid-q', turns: 1, ms: 1 })
    await start($ as never)
    const gptRan = JSON.stringify(await call($ as never, { task: 'a', tier: 'gpt' }))
    expect(gptRan).toContain('GPT 额度：5 小时剩 15%')
    expect(gptRan).toContain('后重置')
    expect(gptRan).toContain('本周剩 75%')
    const started = JSON.stringify(await call($ as never, { task: 'c', tier: 'gpt', background: true }))
    expect(started).toContain('后台任务 bg-')
    expect(started).toContain('GPT 额度：5 小时剩 15%')
    const dsRan = JSON.stringify(await call($ as never, { task: 'b' }))
    expect(dsRan).not.toContain('GPT 额度')
  })

  test('gpt effort never goes below medium', { timeoutMs: 10_000 }, async ($, on) => {
    const jobs = setup(on as never, 'k-1', { ok: true, text: 'done', sessionId: 'sid-g4', turns: 1, ms: 1 })
    await start($ as never)
    await call($ as never, { task: 'a', tier: 'gpt' })
    await call($ as never, { task: 'b', tier: 'gpt', effort: 'low' })
    expect(jobs[0]).toMatchObject({ effort: 'medium' })
    expect(jobs[1]).toMatchObject({ effort: 'medium' })
  })

  test('background returns at once and reports through a prompt when done', { timeoutMs: 10_000 }, async ($, on) => {
    const jobs = setup(on as never, 'k-1', { ok: true, text: 'late result', sessionId: 'sid-9', turns: 3, ms: 5000 })
    ;(on as (name: string, fn: () => unknown) => void)('session.id', () => ({ value: 'sess-me' }))
    await start($ as never)
    const ran = await call($ as never, { task: 'long job', background: true })
    expect(JSON.stringify(ran)).toContain('后台任务 bg-')
    expect(JSON.stringify(ran)).not.toContain('late result')
    await new Promise(resolve => setTimeout(resolve, 100))
    // 派活钩子的 $ 不发通知：交给会话级的计时器 / session.start 补发。
    expect(jobs.submitted).toHaveLength(0)
    await start($ as never)
    expect(jobs.submitted).toHaveLength(1)
    expect(jobs.submitted[0]).toContain('完成')
    expect(jobs.submitted[0]).toContain('late result')
    // runner 由启动器以 detached 方式起，不挂在插件模块下：热重载杀不到它。
    expect(jobs.launched.length).toBeGreaterThan(0)
    expect(jobs.launched.every(a => a.endsWith('/scripts/launch.mjs'))).toBe(true)
    expect(jobs.submitted[0]).toContain('agent sid-9')
    expect([...jobs.files.values()][0]).toContain('late result')
  })
})

// ---- 作业持久化 / 列出 / 进度 / 取消 / 插话 / 重启恢复 -------------------------

const HOME = 'C:\\Users\\t'
const ROOT = 'C:/Users/t/.claude/delegate/jobs'
const normPath = (p: string): string => p.replace(/\\/g, '/').replace(/^([a-z]):/, (_, d: string) => `${d.toUpperCase()}:`)

type Files = Map<string, string>

const jobSetup = (
  on: never,
  reply: Record<string, unknown>,
  opts: { files?: Files; alive?: number[]; git?: string; mtimes?: Record<string, number>; dropSubmit?: boolean
  hangSubmit?: boolean; submit?: (text: string) => unknown; run?: () => unknown
  onSet?: (key: string, value: unknown) => unknown } = {},
) => {
  const store = new Map<string, unknown>([
    ['cfg', normalize(undefined)],
  ])
  const runs: Record<string, unknown>[] = []
  const seen: Record<string, JobRecord>[] = []
  const files: Files = opts.files ?? new Map<string, string>()
  const alive = new Set<number>(opts.alive ?? [])
  const submitted: string[] = []
  const registered: string[] = []
  const killed: string[] = []
  const gits: string[][] = []
  const o = on as (name: string, fn: (_$: unknown, e: never) => unknown) => void

  o('session.start', (_$, e: { cwd: string }) => ({ cwd: e.cwd }))
  o('session.cwd', () => ({ value: '/work' }))
  o('tool.call', () => ({ deny: 'no such tool' }))
  o('store.get', (_$, e: { key: string }) => ({ value: store.get(e.key) }))
  o('store.set', async (_$, e: { key: string; value: unknown }) => {
    store.set(e.key, e.value)
    if (opts.onSet !== undefined) await opts.onSet(e.key, e.value)
    return { value: undefined }
  })
  o('store.keys', () => ({ value: [...store.keys()] }))
  o('store.delete', (_$, e: { key: string }) => {
    store.delete(e.key)
    return { value: undefined }
  })
  o('command.register', (_$, e: { name: string }) => ({ value: { command: e.name } }))
  o('tool.register', (_$, e: { name: string }) => {
    registered.push(e.name)
    return { value: { tool: `mcp__delegate__${e.name}` } }
  })
  o('env.get', () => ({ value: HOME }))
  o('fs.write', (_$, e: { path: string; text: string }) => {
    files.set(normPath(e.path), e.text)
    return { value: undefined }
  })
  o('fs.read', (_$, e: { path: string }) => {
    const text = files.get(normPath(e.path))
    if (text === undefined) throw new Error('ENOENT')
    return { value: text }
  })
  o('fs.exists', (_$, e: { path: string }) => ({ value: files.has(normPath(e.path)) }))
  o('fs.list', () => ({ value: [] }))
  const kinds = new Map<string, 'dir' | 'file'>([
    ['/work', 'dir'],
    ['/proj', 'dir'],
    ['/file.txt', 'file'],
  ])
  o('fs.stat', (_$, e: { path: string }) => {
    const key = e.path.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '').toLowerCase()
    const mtime = opts.mtimes?.[key]
    if (mtime !== undefined) return { value: { kind: 'file', size: 0, mtimeMs: mtime, isLink: false } }
    const kind = kinds.get(key)
    if (kind === undefined) throw new Error('ENOENT')
    return { value: { kind, size: 0, mtimeMs: 0, isLink: false } }
  })
  o('prompt.submit', (_$, e: { text: string }) => {
    if (opts.submit !== undefined) return opts.submit(e.text)
    if (opts.hangSubmit === true) {
      submitted.push(e.text)
      return new Promise(() => undefined) // 会话一直不空闲：submit 永不返回
    }
    if (opts.dropSubmit === true) return { drop: 'busy' }
    submitted.push(e.text)
    return { text: e.text }
  })
  o('clock.sleep', () => ({ value: undefined }))
  o('ui.log', () => ({ value: undefined }))
  o('process.run', (_$, e: { argv?: string[]; init?: { stdin?: string }; stdin?: string }) => {
    const argv = e.argv ?? []
    if (argv[0] === 'tasklist') {
      const pid = Number(/PID eq (\d+)/.exec(argv[2] ?? '')?.[1] ?? 0)
      return {
        value: {
          exitCode: 0,
          stdout: alive.has(pid) ? `"node.exe","${pid}","Console","1","1 K"` : 'INFO: No tasks are running',
          stderr: '',
          isStdoutTruncated: false,
          isStderrTruncated: false,
        },
      }
    }
    if (argv[0] === 'git' && opts.git !== undefined) {
      gits.push(argv)
      return { value: { exitCode: 0, stdout: opts.git, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    if (argv[0] === 'taskkill') {
      killed.push(argv.join(' '))
      return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    }
    seen.push(
      Object.fromEntries(
        [...store.entries()]
          .filter(([k]) => k.startsWith('job:'))
          .map(([k, v]) => [k, normalizeRecord(v, k.slice('job:'.length)) as JobRecord]),
      ),
    )
    runs.push(JSON.parse(e.init?.stdin ?? e.stdin ?? '{}'))
    if (opts.run !== undefined && typeof runs.at(-1)?.jobId === 'string') return opts.run()
    return {
      value: {
        exitCode: 0,
        stdout: `${JSON.stringify(reply)}\n`,
        stderr: '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      },
    }
  })

  return { store, runs, seen, files, submitted, registered, killed, alive, gits }
}

const jobCall = ($: never, tool: string, args: Record<string, unknown>) =>
  ($ as { tool: { call: (i: never) => Promise<unknown> } }).tool.call({ tool, ...args } as never)

// session.start 只把补发放到后台（不等 prompt.submit）：等它跑完再看结果。
const settle = () => new Promise(r => setTimeout(r, 150))
const startSession = async ($: never) => {
  const out = await ($ as { session: { start: (i: never) => Promise<unknown> } }).session.start({
    cwd: '/work',
    surface: null,
    isInteractive: true,
  } as never)
  await settle()
  return out
}

const text = (v: unknown): string => JSON.stringify(v)

const jobOf = (store: Map<string, unknown>, id: string): JobRecord =>
  normalizeRecord(store.get(jobKey(id)), id) as JobRecord

describe('jobs', () => {
  test('a call records itself before the runner starts and updates when it ends', { timeoutMs: 10_000 }, async ($, on) => {
    const t = jobSetup(on as never, { ok: true, text: 'found it', sessionId: 'sid-1', turns: 2, ms: 10 })
    await startSession($ as never)
    const ran = await jobCall($ as never, 'mcp__delegate__delegate_flash', { task: 'find the parser bug' })
    expect(text(ran)).toContain('found it')
    // 启动那一刻 store 里已经有这条作业（宿主重启也丢不了）
    expect(Object.keys(t.seen[0] ?? {})).toHaveLength(1)
    const id = Object.keys(t.seen[0] ?? {})[0]?.replace('job:', '') ?? ''
    expect(id.startsWith('fg-')).toBe(true)
    const started = t.seen[0]?.[jobKey(id)] as JobRecord
    expect(started.status).toBe('running')
    expect(started.sessionId).toMatch(/^[0-9a-f-]{36}$/)
    expect(started.summary).toBe('find the parser bug')
    // 跑完：状态、agent id、轮数都写回去了
    const done = jobOf(t.store, id)
    expect(done.status).toBe('done')
    expect(done.sessionId).toBe('sid-1')
    expect(done.turns).toBe(2)
    expect(t.store.get('agent:sid-1')).toBe(id)
    expect((t.store.get('jobs') as Record<string, { status: string }>)['sid-1']?.status).toBe('done')
    // runner 拿到 jobId、stream 和生成好的 session id
    expect(t.runs[0]).toMatchObject({ jobId: id, stream: true, mode: 'read', ptc: 'only' })
    expect(String(t.runs[0]?.sessionId)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })

  test('a resume passes --resume and no new session id', { timeoutMs: 10_000 }, async ($, on) => {
    const t = jobSetup(on as never, { ok: true, text: 'again', sessionId: 'sid-1', turns: 1, ms: 5 })
    await startSession($ as never)
    await jobCall($ as never, 'mcp__delegate__delegate_flash', { task: 'a' })
    await jobCall($ as never, 'mcp__delegate__delegate_flash', { task: 'b', resume: 'sid-1' })
    expect(t.runs[1]).toMatchObject({ resume: 'sid-1' })
    expect(t.runs[1]).not.toHaveProperty('sessionId')
  })

  test('a resume falls back to this session directory when the old one is gone', { timeoutMs: 10_000 }, async ($, on) => {
    const t = jobSetup(on as never, { ok: true, text: 'kept going', sessionId: 'sid-2', turns: 1, ms: 5 })
    await startSession($ as never)
    // 一条旧作业，目录已经不在了
    t.store.set('job:fg-old', {
      jobId: 'fg-old',
      sessionId: 'sid-2',
      tier: 'flash',
      model: 'm',
      cwd: '/gone',
      mode: 'read',
      ptc: 'only',
      background: false,
      status: 'done',
      at: 1,
      summary: 'old',
    })
    t.store.set('agent:sid-2', 'fg-old')
    const ran = await jobCall($ as never, 'mcp__delegate__delegate_flash', { task: 'continue', resume: 'sid-2' })
    expect(text(ran)).toContain('kept going')
    expect(t.runs[0]).toMatchObject({ resume: 'sid-2', cwd: '/work' })
    expect(text(ran)).not.toContain('cwd 不存在')
  })

  test('a gpt resume idle past the cold limit with a large context is held once', { timeoutMs: 10_000 }, async ($, on) => {
    const t = jobSetup(on as never, { ok: true, text: 'kept going', sessionId: 'sid-c', turns: 1, ms: 5 })
    await startSession($ as never)
    const old = (jobId: string, sessionId: string, tier: string) => {
      t.store.set(`job:${jobId}`, {
        jobId, sessionId, tier, model: 'm', cwd: '/work', mode: 'read', ptc: 'only',
        background: false, status: 'done', at: 1, endedAt: Date.now() - 4 * 3_600_000, summary: 'old',
      })
      t.store.set(`agent:${sessionId}`, jobId)
      const usage = { type: 'assistant', message: { id: 'm1', usage: { input_tokens: 120_000, output_tokens: 10 } } }
      t.files.set(normPath(`${HOME}/.claude/delegate/jobs/${jobId}/events.jsonl`), `${JSON.stringify(usage)}\n`)
    }
    // GPT 结束时查额度也走 process.run，只数真正的派活。
    const dispatched = () => t.runs.filter(r => r.task !== undefined)
    old('fg-c', 'sid-c', 'gpt')
    const held = text(await jobCall($ as never, 'mcp__delegate__delegate_gpt', { task: 'continue', resume: 'sid-c' }))
    expect(held).toContain('提示缓存很可能已经过期')
    expect(dispatched()).toHaveLength(0)
    const again = text(await jobCall($ as never, 'mcp__delegate__delegate_gpt', { task: 'continue', resume: 'sid-c' }))
    expect(again).toContain('kept going')
    expect(dispatched()).toHaveLength(1)
    old('fg-d', 'sid-d', 'flash')
    const ds = text(await jobCall($ as never, 'mcp__delegate__delegate_flash', { task: 'continue', resume: 'sid-d' }))
    expect(ds).not.toContain('提示缓存')
    expect(dispatched()).toHaveLength(2)
  })

  test('delegate_list shows id, agent, tier, status, cwd and summary; filters by status', { timeoutMs: 10_000 }, async ($, on) => {
    const t = jobSetup(on as never, { ok: true, text: 'x', sessionId: 'sid-3', turns: 1, ms: 5 })
    await startSession($ as never)
    await jobCall($ as never, 'mcp__delegate__delegate_pro', { task: 'review the diff', cwd: '/proj', mode: 'work' })
    const listed = await jobCall($ as never, 'mcp__delegate__delegate_list', {})
    const body = text(listed)
    expect(body).toContain('共 1 个作业')
    expect(body).toContain('review the diff')
    expect(body).toContain('sid-3')
    expect(body).toContain('pro')
    expect(body).toContain('完成')
    expect(body).toContain('cwd /proj')
    const empty = await jobCall($ as never, 'mcp__delegate__delegate_list', { status: 'running' })
    expect(text(empty)).toContain('没有状态为')
    const bad = await jobCall($ as never, 'mcp__delegate__delegate_list', { status: 'nope' })
    expect(text(bad)).toContain('status 只能是')
    expect(t.registered).toContain('delegate_list')
  })

  test('delegate_status reads the runner status file and the tail of its events', { timeoutMs: 10_000 }, async ($, on) => {
    const files: Files = new Map()
    const t = jobSetup(on as never, { ok: true, text: 'x', sessionId: 'sid-4', turns: 1, ms: 5 }, { files })
    await startSession($ as never)
    await jobCall($ as never, 'mcp__delegate__delegate_flash', { task: 'look around' })
    const id = String(t.runs[0]?.jobId)
    t.files.set(
      `${ROOT}/${id}/status.json`,
      JSON.stringify({
        jobId: id,
        pid: 4242,
        childPid: 4243,
        sessionId: 'sid-4',
        phase: 'working',
        stream: true,
        turns: 3,
        lastTool: 'Bash',
        lastText: 'checking the parser',
        startedAt: Date.now(),
        updatedAt: Date.now(),
      }),
    )
    t.files.set(
      `${ROOT}/${id}/events.jsonl`,
      [
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }] } }),
        JSON.stringify({ type: 'result', result: 'half way', is_error: false }),
        '',
      ].join('\n'),
    )
    const status = await jobCall($ as never, 'mcp__delegate__delegate_status', { id })
    const body = text(status)
    expect(body).toContain('runner 阶段 working')
    expect(body).toContain('轮数：3')
    expect(body).toContain('最后工具：Bash')
    expect(body).toContain('checking the parser')
    expect(body).toContain('runner pid 4242')
    expect(body).toContain('用工具 Read')
    expect(body).toContain('result ok：half way')
    const missing = await jobCall($ as never, 'mcp__delegate__delegate_status', { id: 'nope' })
    expect(text(missing)).toContain('没有作业')
  })

  test('delegate_cancel writes the cancel file and returns the agent id', { timeoutMs: 10_000 }, async ($, on) => {
    const files: Files = new Map()
    const t = jobSetup(on as never, { ok: true, text: 'x', sessionId: 'sid-5', turns: 1, ms: 5 }, { files })
    await startSession($ as never)
    await jobCall($ as never, 'mcp__delegate__delegate_flash', { task: 'long one' })
    const id = String(t.runs[0]?.jobId)
    // 把它当成还在跑
    const rec = jobOf(t.store, id)
    t.store.set(jobKey(id), { ...rec, status: 'running', endedAt: undefined, turns: undefined })
    t.files.set(
      `${ROOT}/${id}/status.json`,
      JSON.stringify({ jobId: id, pid: 5150, phase: 'working', startedAt: rec.at, updatedAt: Date.now() }),
    )
    const out = await jobCall($ as never, 'mcp__delegate__delegate_cancel', { id })
    expect(t.files.has(`${ROOT}/${id}/cancel`)).toBe(true)
    expect(text(out)).toContain('已取消')
    expect(text(out)).toContain('sid-5')
    expect(jobOf(t.store, id).status).toBe('cancelled')
    // 进程已经没了，不该 taskkill
    expect(t.killed).toHaveLength(0)
    const again = await jobCall($ as never, 'mcp__delegate__delegate_cancel', { id })
    expect(text(again)).toContain('已经结束')
  })

  test('delegate_cancel falls back to taskkill on the pid it recorded', { timeoutMs: 10_000 }, async ($, on) => {
    const files: Files = new Map()
    const t = jobSetup(on as never, { ok: true, text: 'x', sessionId: 'sid-6', turns: 1, ms: 5 }, { files, alive: [5151] })
    await startSession($ as never)
    await jobCall($ as never, 'mcp__delegate__delegate_flash', { task: 'stuck' })
    const id = String(t.runs[0]?.jobId)
    const rec = jobOf(t.store, id)
    t.store.set(jobKey(id), { ...rec, status: 'running', endedAt: undefined })
    t.files.set(
      `${ROOT}/${id}/status.json`,
      JSON.stringify({ jobId: id, pid: 5151, phase: 'working', startedAt: rec.at, updatedAt: Date.now() }),
    )
    const out = await jobCall($ as never, 'mcp__delegate__delegate_cancel', { id })
    expect(t.killed[0]).toBe('taskkill /PID 5151 /T /F')
    expect(text(out)).toContain('已取消')
    expect(jobOf(t.store, id).status).toBe('cancelled')
  })

  test('delegate_cancel will not kill a pid whose start time does not match', { timeoutMs: 10_000 }, async ($, on) => {
    const files: Files = new Map()
    const t = jobSetup(on as never, { ok: true, text: 'x', sessionId: 'sid-7', turns: 1, ms: 5 }, { files, alive: [5152] })
    await startSession($ as never)
    await jobCall($ as never, 'mcp__delegate__delegate_flash', { task: 'hmm' })
    const id = String(t.runs[0]?.jobId)
    const rec = jobOf(t.store, id)
    t.store.set(jobKey(id), { ...rec, status: 'running', endedAt: undefined })
    // pid 是别人的（开始时间差了一小时）
    t.files.set(
      `${ROOT}/${id}/status.json`,
      JSON.stringify({ jobId: id, pid: 5152, phase: 'working', startedAt: rec.at - 3_600_000, updatedAt: Date.now() }),
    )
    const out = await jobCall($ as never, 'mcp__delegate__delegate_cancel', { id })
    expect(t.killed).toHaveLength(0)
    expect(text(out)).toContain('没有强杀')
  })

  test('delegate_send drops a message into the job inbox', { timeoutMs: 10_000 }, async ($, on) => {
    const files: Files = new Map()
    const t = jobSetup(on as never, { ok: true, text: 'x', sessionId: 'sid-8', turns: 1, ms: 5 }, { files })
    await startSession($ as never)
    await jobCall($ as never, 'mcp__delegate__delegate_flash', { task: 'watch the tests' })
    const id = String(t.runs[0]?.jobId)
    const rec = jobOf(t.store, id)
    t.store.set(jobKey(id), { ...rec, status: 'running', endedAt: undefined })
    t.files.set(
      `${ROOT}/${id}/status.json`,
      JSON.stringify({ jobId: id, pid: 6160, phase: 'working', stream: true, startedAt: rec.at, updatedAt: Date.now() }),
    )
    const out = await jobCall($ as never, 'mcp__delegate__delegate_send', { id, message: 'also check the parser' })
    const inbox = [...t.files.keys()].filter(k => k.startsWith(`${ROOT}/${id}/inbox/`))
    expect(inbox).toHaveLength(1)
    expect(JSON.parse(t.files.get(inbox[0] ?? '') ?? '{}').text).toBe('also check the parser')
    expect(text(out)).toContain('已送到')
    const empty = await jobCall($ as never, 'mcp__delegate__delegate_send', { id, message: '  ' })
    expect(text(empty)).toContain('不能为空')
    // 结束了的作业插不了话
    t.store.set(jobKey(id), { ...rec, status: 'done', endedAt: Date.now() })
    const late = await jobCall($ as never, 'mcp__delegate__delegate_send', { id, message: 'hi' })
    expect(text(late)).toContain('插不了话')
  })

  test('session.start marks a dead running job orphaned and re-sends a missed notification once', { timeoutMs: 10_000 }, async ($, on) => {
    const files: Files = new Map()
    const t = jobSetup(on as never, { ok: true, text: 'x' }, { files })
    ;(on as (name: string, fn: () => unknown) => void)('session.id', () => ({ value: 'sess-me' }))
    const at = Date.now() - 60_000
    t.store.set('job:bg-dead', {
      owner: 'sess-me',
      jobId: 'bg-dead',
      sessionId: 'sid-dead',
      tier: 'flash',
      model: 'm',
      cwd: '/work',
      mode: 'read',
      ptc: 'only',
      background: true,
      status: 'running',
      at,
      summary: 'was still running',
    })
    // 无主作业（派活时没拿到会话 id）和别的会话的作业：都不补发到这里。
    t.store.set('job:bg-stray', { jobId: 'bg-stray', sessionId: 'sid-stray', tier: 'agy', model: 'm', cwd: '/work', mode: 'read', ptc: 'only', background: true, status: 'orphaned', at, summary: 'no owner' })
    t.store.set('job:bg-other', { owner: 'sess-other', jobId: 'bg-other', sessionId: 'sid-o', tier: 'agy', model: 'm', cwd: '/work', mode: 'read', ptc: 'only', background: true, status: 'orphaned', at, summary: 'other session' })
    t.store.set('job:bg-late', {
      owner: 'sess-me',
      jobId: 'bg-late',
      sessionId: 'sid-late',
      tier: 'gpt',
      model: 'gpt-6.2-sol',
      cwd: '/work',
      mode: 'work',
      ptc: 'only',
      background: true,
      status: 'done',
      at,
      turns: 4,
      summary: 'finished before the restart',
    })
    // 状态文件 5 分钟没刷新：超过判活窗口，才看 pid。
    t.files.set(`${ROOT}/bg-dead/status.json`, JSON.stringify({ jobId: 'bg-dead', pid: 7777, phase: 'working', startedAt: at, updatedAt: Date.now() - 5 * 60_000 }))
    t.files.set(`${ROOT}/bg-late/result.json`, JSON.stringify({ ok: true, text: 'late finding', sessionId: 'sid-late', turns: 4 }))
    await startSession($ as never)
    expect(jobOf(t.store, 'bg-dead').status).toBe('orphaned')
    expect(t.submitted).toHaveLength(2)
    const dead = t.submitted.find(s => s.includes('bg-dead')) ?? ''
    const late = t.submitted.find(s => s.includes('bg-late')) ?? ''
    expect(dead).toContain('宿主重启中断')
    expect(late).toContain('完成')
    expect(t.submitted.some(s => s.includes('bg-stray') || s.includes('bg-other'))).toBe(false)
    expect(late).toContain('late finding')
    expect(late).toContain('sid-late')
    expect(jobOf(t.store, 'bg-late').notified).toBe(true)
    // 再来一个会话：不重复补发
    await startSession($ as never)
    expect(t.submitted).toHaveLength(2)
  })

  test('a submit that never returns does not hold up session.start or the sweep timer', { timeoutMs: 10_000 }, async ($, on) => {
    ;(on as (name: string, fn: () => unknown) => void)('session.id', () => ({ value: 'sess-me' }))
    let timers = 0
    ;(on as (name: string, fn: () => unknown) => void)('clock.every', () => {
      timers++
      return { value: { cancel: () => undefined } }
    })
    const t = jobSetup(on as never, { ok: true, text: 'x' }, { files: new Map(), hangSubmit: true })
    t.store.set('job:bg-busy', {
      jobId: 'bg-busy', sessionId: 'sid-b', tier: 'gpt', model: 'm', cwd: '/work', mode: 'work', ptc: 'only',
      background: true, status: 'done', at: Date.now() - 60_000, summary: 'busy', owner: 'sess-me', notified: false,
    })
    t.files.set(`${ROOT}/bg-busy/result.json`, JSON.stringify({ ok: true, text: 'busy result', sessionId: 'sid-b', turns: 1 }))
    // 以前 session.start 会一直等在 prompt.submit 上，计时器永远起不来；现在必须准时返回。
    const started = await Promise.race([startSession($ as never).then(() => 'ok'), new Promise(r => setTimeout(() => r('hung'), 3000))])
    expect(started).toBe('ok')
    expect(timers).toBe(1)
    expect(t.submitted.filter(x => x.includes('bg-busy'))).toHaveLength(1)
    // 已先记成已通知：卡住的那次送到后不会再发第二遍
    expect(jobOf(t.store, 'bg-busy').notified).toBe(true)
  })

  test('a submit that never returns does not hold back the next job\'s notice', { timeoutMs: 10_000 }, async ($, on) => {
    // 实测：compact 换窗口时 bg-mwl971s9-1 的提示已送进会话，submit 却一直不返回；
    // 随后结束的 bg-mwlacewg-4 被挡在单飞后面 15 分钟。
    ;(on as (name: string, fn: () => unknown) => void)('session.id', () => ({ value: 'sess-me' }))
    const t = jobSetup(on as never, { ok: true, text: 'x' }, { files: new Map(), hangSubmit: true })
    const job = (id: string) => ({
      jobId: id, sessionId: `sid-${id}`, tier: 'gpt', model: 'm', cwd: '/work', mode: 'work', ptc: 'only',
      background: true, status: 'done', at: Date.now() - 60_000, endedAt: Date.now() - 30_000, summary: id, owner: 'sess-me', notified: false,
    })
    t.store.set('job:bg-first', job('bg-first'))
    t.files.set(`${ROOT}/bg-first/result.json`, JSON.stringify({ ok: true, text: 'first', sessionId: 'sid-bg-first', turns: 1 }))
    await startSession($ as never)
    expect(t.submitted.filter(x => x.includes('bg-first'))).toHaveLength(1)
    t.store.set('job:bg-second', job('bg-second'))
    t.files.set(`${ROOT}/bg-second/result.json`, JSON.stringify({ ok: true, text: 'second', sessionId: 'sid-bg-second', turns: 1 }))
    // 直接写 store 绕过了 saveJob 的缓存失效：等作业列表缓存过期。
    await new Promise(r => setTimeout(r, 1_700))
    await startSession($ as never)
    expect(t.submitted.filter(x => x.includes('bg-second'))).toHaveLength(1)
    expect(t.submitted.filter(x => x.includes('bg-first'))).toHaveLength(1)
  })

  test('two recoveries racing each other announce a finished job once', { timeoutMs: 10_000 }, async ($, on) => {
    ;(on as (name: string, fn: () => unknown) => void)('session.id', () => ({ value: 'sess-me' }))
    const t = jobSetup(on as never, { ok: true, text: 'x' }, { files: new Map() })
    t.store.set('job:bg-race', {
      jobId: 'bg-race', sessionId: 'sid-r', tier: 'agy', model: 'm', cwd: '/work', mode: 'read', ptc: 'only',
      background: true, status: 'done', at: Date.now() - 60_000, summary: 'race', owner: 'sess-me', notified: false,
    })
    t.files.set(`${ROOT}/bg-race/result.json`, JSON.stringify({ ok: true, text: 'race result', sessionId: 'sid-r', turns: 1 }))
    await Promise.all([startSession($ as never), startSession($ as never)])
    expect(t.submitted.filter(x => x.includes('bg-race'))).toHaveLength(1)
  })

  test('a notice that is dropped leaves the job un-notified so it is tried again', { timeoutMs: 10_000 }, async ($, on) => {
    ;(on as (name: string, fn: () => unknown) => void)('session.id', () => ({ value: 'sess-me' }))
    const t = jobSetup(on as never, { ok: true, text: 'x' }, { files: new Map(), dropSubmit: true })
    t.store.set('job:bg-drop', {
      jobId: 'bg-drop', sessionId: 'sid-d', tier: 'agy', model: 'm', cwd: '/work', mode: 'read', ptc: 'only',
      background: true, status: 'done', at: Date.now() - 60_000, summary: 'drop', owner: 'sess-me', notified: false,
    })
    t.files.set(`${ROOT}/bg-drop/result.json`, JSON.stringify({ ok: true, text: 'dropped', sessionId: 'sid-d', turns: 1 }))
    await startSession($ as never)
    expect(jobOf(t.store, 'bg-drop').notified).toBe(false)
  })

  test('a finished job whose notice never went out is still announced hours later', { timeoutMs: 10_000 }, async ($, on) => {
    ;(on as (name: string, fn: () => unknown) => void)('session.id', () => ({ value: 'sess-me' }))
    const t = jobSetup(on as never, { ok: true, text: 'x' }, { files: new Map() })
    // 实测：投递计时器停了约 5 小时，恢复时按两小时窗口把它当历史永久跳过。
    const ended = Date.now() - 5 * 3_600_000
    t.store.set('job:bg-stale', {
      jobId: 'bg-stale', sessionId: 'sid-s', tier: 'gpt', model: 'm', cwd: '/work', mode: 'work', ptc: 'only',
      background: true, status: 'done', at: ended - 600_000, endedAt: ended, summary: 'stale', owner: 'sess-me', notified: false,
    })
    t.files.set(`${ROOT}/bg-stale/result.json`, JSON.stringify({ ok: true, text: 'stale result', sessionId: 'sid-s', turns: 1 }))
    await startSession($ as never)
    expect(t.submitted.filter(x => x.includes('bg-stale'))).toHaveLength(1)
    expect(jobOf(t.store, 'bg-stale').notified).toBe(true)
  })

  test('a notice that cannot get in rides back on the next delegate tool result, once', { timeoutMs: 10_000 }, async ($, on) => {
    ;(on as (name: string, fn: () => unknown) => void)('session.id', () => ({ value: 'sess-me' }))
    const t = jobSetup(on as never, { ok: true, text: 'x' }, { files: new Map(), dropSubmit: true })
    const ended = Date.now() - 10 * 60_000
    t.store.set('job:bg-unsent', {
      jobId: 'bg-unsent', sessionId: 'sid-u', tier: 'agy', model: 'm', cwd: '/work', mode: 'read', ptc: 'only',
      background: true, status: 'done', at: ended - 60_000, endedAt: ended, summary: 'unsent', owner: 'sess-me', notified: false,
    })
    // 别的会话的作业不能附到这里。
    t.store.set('job:bg-theirs', {
      jobId: 'bg-theirs', sessionId: 'sid-t', tier: 'agy', model: 'm', cwd: '/work', mode: 'read', ptc: 'only',
      background: true, status: 'done', at: ended - 60_000, endedAt: ended, summary: 'theirs', owner: 'sess-other', notified: false,
    })
    await startSession($ as never)
    expect(jobOf(t.store, 'bg-unsent').notified).toBe(false)
    const first = text(await jobCall($ as never, 'mcp__delegate__delegate_list', {}))
    expect(first).toContain('bg-unsent 完成：完成通知没送到')
    expect(first).not.toContain('bg-theirs 完成：')
    expect(jobOf(t.store, 'bg-unsent').notified).toBe(true)
    const second = text(await jobCall($ as never, 'mcp__delegate__delegate_list', {}))
    expect(second).not.toContain('完成通知没送到')
  })

  test('a runner whose status is still being written is not taken for an orphan, even when tasklist cannot tell', { timeoutMs: 10_000 }, async ($, on) => {
    // 实测：tasklist 查不出（超时/报错）时被当成死了，还在跑的 GPT 作业被标成宿主重启中断，resume 出了第二个 runner。
    ;(on as (name: string, fn: () => unknown) => void)('session.id', () => ({ value: 'sess-me' }))
    const t = jobSetup(on as never, { ok: true, text: 'x' }, { files: new Map() })
    const at = Date.now() - 20 * 60_000
    const rec = (id: string) => ({
      jobId: id, sessionId: `sid-${id}`, tier: 'gpt', model: 'm', cwd: '/work', mode: 'work', ptc: 'only',
      background: true, status: 'running', at, summary: id, owner: 'sess-me',
    })
    // 刚刷新过状态文件，pid 不在 tasklist 里也算活着。
    t.store.set('job:bg-fresh', rec('bg-fresh'))
    t.files.set(`${ROOT}/bg-fresh/status.json`, JSON.stringify({ jobId: 'bg-fresh', pid: 7781, phase: 'working', startedAt: at, updatedAt: Date.now() - 20_000 }))
    await startSession($ as never)
    expect(jobOf(t.store, 'bg-fresh').status).toBe('running')
    expect(t.submitted).toHaveLength(0)
    // 旧 runner 可能还活着：resume 同一个 agent 被拒，不起第二个 runner。
    const out = text(await jobCall($ as never, 'mcp__delegate__delegate_gpt', { task: 'go on', resume: 'bg-fresh', background: true }))
    expect(out).toContain('不能 resume')
    expect(out).toContain('delegate_cancel')
  })

  test('a job started a moment ago with no status file yet is not taken for an orphan', { timeoutMs: 10_000 }, async ($, on) => {
    ;(on as (name: string, fn: () => unknown) => void)('session.id', () => ({ value: 'sess-me' }))
    const t = jobSetup(on as never, { ok: true, text: 'x' }, { files: new Map() })
    t.store.set('job:bg-new', {
      jobId: 'bg-new', sessionId: '', tier: 'agy', model: 'm', cwd: '/work', mode: 'read', ptc: 'only',
      background: true, status: 'running', at: Date.now() - 2_000, summary: 'new', owner: 'sess-me',
    })
    await startSession($ as never)
    expect(jobOf(t.store, 'bg-new').status).toBe('running')
    expect(t.submitted).toHaveLength(0)
  })

  test('a job orphaned long ago is marked notified without a prompt, and is never announced later', { timeoutMs: 10_000 }, async ($, on) => {
    const t = jobSetup(on as never, { ok: true, text: 'x' }, { files: new Map() })
    const at = Date.now() - 11 * 3_600_000
    t.store.set('job:bg-old', {
      jobId: 'bg-old', sessionId: 'sid-old', tier: 'agy', model: 'm', cwd: '/work', mode: 'work', ptc: 'only',
      background: true, status: 'running', at, summary: 'old', owner: 'sess-me',
    })
    t.files.set(`${ROOT}/bg-old/status.json`, JSON.stringify({ jobId: 'bg-old', pid: 7778, phase: 'working', startedAt: at, updatedAt: at + 60_000 }))
    await startSession($ as never)
    expect(jobOf(t.store, 'bg-old').status).toBe('orphaned')
    expect(jobOf(t.store, 'bg-old').notified).toBe(true)
    expect(t.submitted).toHaveLength(0)
    await startSession($ as never)
    expect(t.submitted).toHaveLength(0)
  })

  test('a job that ended on an unanswered ask says so, and does not read like a normal finish', { timeoutMs: 10_000 }, async ($, on) => {
    const t = jobSetup(on as never, { ok: true, text: 'x' }, { files: new Map() })
    ;(on as (name: string, fn: () => unknown) => void)('session.id', () => ({ value: 'sess-me' }))
    t.store.set('job:bg-ask', {
      owner: 'sess-me', jobId: 'bg-ask', sessionId: 'sid-ask', tier: 'gpt', model: 'gpt-6.2-sol', cwd: '/work', mode: 'work', ptc: 'only',
      background: true, status: 'done', at: Date.now() - 60_000, turns: 3, summary: 'asked', notified: false,
    })
    t.files.set(`${ROOT}/bg-ask/result.json`, JSON.stringify({ ok: true, text: '【请示】要不要继续？', sessionId: 'sid-ask', turns: 3, askTimeout: true }))
    await startSession($ as never)
    expect(t.submitted).toHaveLength(1)
    expect(t.submitted[0]).toContain('以请示结束，需要你回复')
    expect(t.submitted[0]).not.toContain('bg-ask 完成')
    expect(t.submitted[0]).toContain('要不要继续')
    expect(t.submitted[0]).toContain('resume')
  })

  test('an interrupted foreground job is announced with a hint to check the working tree', { timeoutMs: 10_000 }, async ($, on) => {
    const t = jobSetup(on as never, { ok: true, text: 'x' }, { files: new Map(), git: ' M old.rs\n M new.rs\n', mtimes: { '/work/old.rs': 1, '/work/new.rs': Date.now() } })
    ;(on as (name: string, fn: () => unknown) => void)('session.id', () => ({ value: 'sess-me' }))
    t.store.set('job:fg-cut', {
      owner: 'sess-me', jobId: 'fg-cut', sessionId: 'sid-cut', tier: 'gpt', model: 'gpt-6.2-sol', cwd: '/work', mode: 'work', ptc: 'only',
      background: false, status: 'failed', at: Date.now() - 60_000, turns: 92, summary: 'long', notified: false,
      error: 'delegate: $.process.spawn(node) aborted',
    })
    // 普通失败的前台作业（没有 notified: false）不补发。
    t.store.set('job:fg-plain', {
      owner: 'sess-me', jobId: 'fg-plain', sessionId: 'sid-p', tier: 'gpt', model: 'm', cwd: '/work', mode: 'work', ptc: 'only',
      background: false, status: 'failed', at: Date.now() - 60_000, summary: 'plain', error: 'boom',
    })
    await startSession($ as never)
    expect(t.submitted).toHaveLength(1)
    expect(t.submitted[0]).toContain('前台作业 fg-cut 被中断')
    expect(t.submitted[0]).toContain('git status')
    // 只算作业开始后改过的文件：之前就在的改动不归它。
    expect(t.submitted[0]).toContain('new.rs')
    expect(t.submitted[0]).not.toContain('old.rs')
    expect(jobOf(t.store, 'fg-cut').notified).toBe(true)
  })

  test('a live job is left running by session.start', { timeoutMs: 10_000 }, async ($, on) => {
    const files: Files = new Map()
    const t = jobSetup(on as never, { ok: true, text: 'x' }, { files, alive: [8888] })
    const at = Date.now()
    t.store.set('job:bg-live', {
      jobId: 'bg-live',
      sessionId: 'sid-live',
      tier: 'flash',
      model: 'm',
      cwd: '/work',
      mode: 'read',
      ptc: 'only',
      background: true,
      status: 'running',
      at,
      summary: 'still working',
    })
    t.files.set(`${ROOT}/bg-live/status.json`, JSON.stringify({ jobId: 'bg-live', pid: 8888, phase: 'working', startedAt: at, updatedAt: at }))
    await startSession($ as never)
    expect(jobOf(t.store, 'bg-live').status).toBe('running')
    expect(t.submitted).toHaveLength(0)
  })
})

describe('job records', () => {
  test('uuid makes a v4-shaped id', () => {
    const id = uuid()
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(uuid()).not.toBe(uuid())
  })

  test('summarize keeps one short line', () => {
    expect(summarize('  find\n the  bug ')).toBe('find the bug')
    expect(summarize('x'.repeat(300)).endsWith('…')).toBe(true)
    expect(summarize('x'.repeat(300)).length).toBe(101)
  })

  test('the jobs directory sits under the home directory', () => {
    expect(jobsRootOf('C:\\Users\\t')).toBe('C:/Users/t/.claude/delegate/jobs')
    expect(jobsRootOf('C:/Users/t/')).toBe('C:/Users/t/.claude/delegate/jobs')
    expect(jobsRootOf(undefined)).toBeUndefined()
  })

  test('readPaths are cleaned, de-duplicated and kept on the record', () => {
    expect(normalizeReadPaths([' C:/a/ ', 'c:/A', '', 'D:\\b\\', 7, null])).toEqual(['C:/a', 'D:\\b'])
    expect(normalizeReadPaths('C:/a')).toEqual([])
    expect(normalizeReadPaths(undefined)).toEqual([])
    // 盘符根保留成 C:/：光一个 'C:' 不是绝对路径，ptc-run 会把它丢掉。
    expect(normalizeReadPaths(['C:/'])).toEqual(['C:/'])
    const rec = normalizeRecord({ tier: 'pro', at: 5, readPaths: ['C:/ext/'] }, 'fg-2')
    expect(rec?.readPaths).toEqual(['C:/ext'])
    expect(normalizeRecord({ tier: 'pro', at: 5, readPaths: [] }, 'fg-3')).not.toHaveProperty('readPaths')
    expect(normalizeRecord({ tier: 'pro', at: 5 }, 'fg-4')).not.toHaveProperty('readPaths')
    // 进度里能看见额外目录
    const shown = formatStatus(rec, undefined, [], undefined, 5)
    expect(shown).toContain('额外可读目录：C:/ext')
  })

  test('a record survives garbage and fills what is missing', () => {
    expect(normalizeRecord(undefined, 'x')).toBeUndefined()
    const rec = normalizeRecord({ tier: 'pro', at: 5 }, 'fg-1')
    expect(rec).toMatchObject({ jobId: 'fg-1', tier: 'pro', mode: 'read', ptc: 'only', status: 'done', at: 5 })
    expect(normalizeStatus({ pid: 'x', turns: 2 })).toEqual({
      stream: false,
      turns: 2,
      lastTool: null,
      lastText: '',
    })
  })

  test('pid matching needs the same job and a close start time', () => {
    const rec = normalizeRecord({ jobId: 'a', at: 1_000_000 }, 'a') as JobRecord
    expect(pidMatches({ jobId: 'a', pid: 5, startedAt: 1_000_500 }, rec)).toBe(true)
    expect(pidMatches({ jobId: 'b', pid: 5, startedAt: 1_000_500 }, rec)).toBe(false)
    expect(pidMatches({ jobId: 'a', pid: 5, startedAt: 1_000_000 + 600_000 }, rec)).toBe(false)
    expect(pidMatches({ jobId: 'a', startedAt: 1_000_000 }, rec)).toBe(false)
    expect(pidMatches(undefined, rec)).toBe(false)
  })

  test('the list shows the state and how to pick the agent back up', () => {
    const now = Date.now()
    const rec = normalizeRecord(
      { jobId: 'bg-1', sessionId: 'sid-1', tier: 'flash', model: 'm', cwd: 'C:/p', mode: 'work', background: true, status: 'orphaned', at: now - 120_000, summary: 'fix the parser' },
      'bg-1',
    ) as JobRecord
    const out = formatList([rec], { now, limit: 10, filter: '', live: {} })
    expect(out).toContain('共 1 个作业')
    expect(out).toContain('bg-1')
    expect(out).toContain('已中断')
    expect(out).toContain('fix the parser')
    expect(out).toContain('resume "sid-1"')
    // 没有 agent id 的中断作业：按作业 id resume 会被拒，不能再提示。
    const noAgent = normalizeRecord({ ...rec, jobId: 'bg-2', sessionId: null }, 'bg-2') as JobRecord
    expect(formatList([noAgent], { now, limit: 10, filter: '', live: {} })).not.toContain('接着做：resume')
    expect(spanOf(120_000)).toBe('2 分 0 秒')
    expect(formatStatus(undefined, undefined, [], undefined, now)).toContain('没有这条作业')
  })

  test('an event line reads like a sentence', () => {
    expect(eventLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } }))).toBe('assistant 用工具 Bash')
    expect(eventLine(JSON.stringify({ type: 'result', result: 'done', is_error: false }))).toBe('result ok：done')
    expect(eventLine('not json')).toBe('not json')
  })
})

describe('live pane helpers', () => {
  const asst = (id: string, content: unknown[], usage: Record<string, number>) =>
    JSON.stringify({ type: 'assistant', message: { id, content, usage } })
  const lines = [
    asst('m1', [{ type: 'tool_use', name: 'mcp__ptc-run__run_code', input: { code: '// read\nawait tools.read({path:"a.py"})' } }], { input_tokens: 10, cache_read_input_tokens: 990, output_tokens: 40 }),
    asst('m1', [{ type: 'text', text: '先读  文件' }], { input_tokens: 10, cache_read_input_tokens: 990, output_tokens: 60 }),
    JSON.stringify({ type: 'sent', text: '顺便看 config.py' }),
    asst('m2', [{ type: 'tool_use', name: 'Bash', input: { command: 'pytest -q' } }], { input_tokens: 5, cache_read_input_tokens: 1995, output_tokens: 30 }),
    JSON.stringify({ type: 'result', is_error: false, result: '改好了' }),
    'not json',
  ]
  test('liveEvents keeps tools, text, your messages and the result in order', () => {
    expect(liveEvents(lines)).toEqual([
      { kind: 'tool', title: 'run_code', detail: 'await tools.read({path:"a.py"})' },
      { kind: 'text', title: '', detail: '先读 文件' },
      { kind: 'you', title: '', detail: '顺便看 config.py' },
      { kind: 'tool', title: 'Bash', detail: 'pytest -q' },
      { kind: 'end', title: '本轮结束', detail: '改好了' },
    ])
    expect(liveEvents(lines, 2).map(e => e.kind)).toEqual(['tool', 'end'])
  })
  test('thinking blocks show, thinking_tokens noise is skipped', () => {
    const t = [
      JSON.stringify({ type: 'system', subtype: 'thinking_tokens', estimated_tokens: 5 }),
      asst('m9', [{ type: 'thinking', thinking: '先看  init.go' }], {}),
    ]
    expect(liveEvents(t)).toEqual([{ kind: 'think', title: '', detail: '先看 init.go' }])
  })
  test('usageOf counts each message once and takes the latest context', () => {
    expect(usageOf(lines)).toEqual({ context: 2000, output: 90 })
  })
  test('usageOf takes the real total from the result line (assistant lines carry 0)', () => {
    // 网关只给半成品事件 usage：assistant 行的 output_tokens 全是 0，总数只在 result 里。
    const zero = (id: string) => asst(id, [{ type: 'text', text: 'hi' }], { input_tokens: 700, output_tokens: 0 })
    const run = [zero('m1'), zero('m2'), JSON.stringify({ type: 'result', usage: { input_tokens: 700, output_tokens: 186_521 } })]
    expect(usageOf(run)).toEqual({ context: 700, output: 186_521 })
    // 没有 result 时仍是各条消息之和
    expect(usageOf([zero('m1'), zero('m2')])).toEqual({ context: 700, output: 0 })
    // 同一目录里更早一次运行留下的 result 不算，取最后一条
    const rerun = [
      JSON.stringify({ type: 'result', usage: { output_tokens: 44_816 } }),
      asst('m3', [{ type: 'text', text: 'again' }], { input_tokens: 900, output_tokens: 0 }),
      JSON.stringify({ type: 'result', usage: { output_tokens: 3_273 } }),
    ]
    expect(usageOf(rerun)).toEqual({ context: 900, output: 3_273 })
    // result 行没有 usage 或不是数字时退回各条消息之和
    const partial = [asst('m4', [], { input_tokens: 10, output_tokens: 40 }), JSON.stringify({ type: 'result' })]
    expect(usageOf(partial)).toEqual({ context: 10, output: 40 })
  })
  test('status.json carries the running output count, and garbage is dropped', () => {
    expect(normalizeStatus({ outputTokens: 12_345 })?.outputTokens).toBe(12_345)
    expect(normalizeStatus({ outputTokens: 'x' })).not.toHaveProperty('outputTokens')
    expect(normalizeStatus({ outputTokens: -1 })).not.toHaveProperty('outputTokens')
  })
  test('tokensOf', () => {
    expect([tokensOf(undefined), tokensOf(950), tokensOf(56789), tokensOf(1234567)]).toEqual(['–', '950', '57K', '1.2M'])
  })
})

describe('live pane cache', () => {
  const event = (
    id: string,
    text: string,
    usage: Record<string, number> = { input_tokens: 100, output_tokens: 5 },
  ) => JSON.stringify({ type: 'assistant', message: { id, content: [{ type: 'text', text }], usage } })
  // 内存里的假文件系统：read 记下每次真实读取，stat 给出 size / mtimeMs（和 $.fs.stat 同形状）。
  const fakeFs = () => {
    const files = new Map<string, { text: string; mtimeMs: number }>()
    const reads: string[] = []
    let stamp = 1000
    const puts = (path: string, text: string): void => {
      stamp += 1
      files.set(path, { text, mtimeMs: stamp })
    }

    return {
      reads,
      puts,
      remove: (path: string): void => {
        files.delete(path)
      },
      fs: {
        read: async (path: string): Promise<string> => {
          reads.push(path)
          const f = files.get(path)
          if (f === undefined) throw new Error('ENOENT')

          return f.text
        },
        stat: async (path: string): Promise<{ size: number; mtimeMs: number }> => {
          const f = files.get(path)
          if (f === undefined) throw new Error('ENOENT')

          return { size: f.text.length, mtimeMs: f.mtimeMs }
        },
      },
    }
  }

  test('unchanged files are reused; an append is read fresh', async () => {
    resetEventCache()
    const io = fakeFs()
    const dir = 'C:/jobs/one'
    io.puts(`${dir}/events.jsonl`, `${event('m1', 'hello')}\n`)
    const first = await readEventView(io, dir)
    const reads = io.reads.length
    expect(reads).toBeGreaterThan(0)
    const second = await readEventView(io, dir)
    // 没变就一次文件都不再读，自然也不会重新解析
    expect(io.reads.length).toBe(reads)
    expect(second.lines).toEqual(first.lines)
    expect(second.events).toEqual(first.events)
    expect(second.usage).toEqual(first.usage)
    // 运行中的作业一直在追加：键要跟着变，面板不能停在旧内容上
    io.puts(`${dir}/events.jsonl`, `${event('m1', 'hello')}\n${event('m2', 'world')}\n`)
    const third = await readEventView(io, dir)
    expect(io.reads.length).toBeGreaterThan(reads)
    expect(third.lines).toHaveLength(2)
    expect(third.events.map(e => e.detail)).toEqual(['hello', 'world'])
  })

  test('rotation into events.1.jsonl shows the old lines then the new ones', async () => {
    resetEventCache()
    const io = fakeFs()
    const dir = 'C:/jobs/two'
    io.puts(`${dir}/events.jsonl`, `${event('m1', 'old')}\n`)
    expect((await readEventView(io, dir)).events.map(e => e.detail)).toEqual(['old'])
    // runner 轮转：events.jsonl 改名为 events.1.jsonl，再新建 events.jsonl
    io.puts(`${dir}/events.1.jsonl`, `${event('m1', 'old')}\n`)
    io.puts(`${dir}/events.jsonl`, `${event('m2', 'new')}\n`)
    const rotated = await readEventView(io, dir)
    expect(rotated.lines).toHaveLength(2)
    expect(rotated.events.map(e => e.detail)).toEqual(['old', 'new'])
    // 轮转后新文件还没出现（只剩 events.1.jsonl）也要刷新，不能留着旧键
    io.remove(`${dir}/events.jsonl`)
    const onlyOld = await readEventView(io, dir)
    expect(onlyOld.events.map(e => e.detail)).toEqual(['old'])
  })

  test('cached events and usage equal liveEvents / usageOf on the same input', async () => {
    resetEventCache()
    const io = fakeFs()
    const dir = 'C:/jobs/three'
    const src = [
      event('m1', 'first'),
      event('m1', 'first again'),
      JSON.stringify({ type: 'sent', text: '顺便看 config.py' }),
      event('m2', 'second', { input_tokens: 5, cache_read_input_tokens: 1995, output_tokens: 30 }),
      JSON.stringify({ type: 'result', is_error: false, result: '改好了', usage: { output_tokens: 186_521 } }),
      'not json',
    ]
    io.puts(`${dir}/events.jsonl`, `${src.join('\n')}\n`)
    const view = await readEventView(io, dir)
    expect(view.lines).toEqual(src)
    expect(view.events).toEqual(liveEvents(src, src.length))
    expect(view.events.slice(-2)).toEqual(liveEvents(src, 2))
    expect(view.usage).toEqual(usageOf(src))
    expect(view.usage).toEqual({ context: 2000, output: 186_521 })
  })

  test('the cache keeps at most 8 job directories, oldest used out first', async () => {
    resetEventCache()
    const io = fakeFs()
    for (let i = 0; i < 9; i += 1) {
      io.puts(`C:/jobs/lru${i}/events.jsonl`, `${event(`m${i}`, `job ${i}`)}\n`)
      await readEventView(io, `C:/jobs/lru${i}`)
    }
    const reads = io.reads.length
    await readEventView(io, 'C:/jobs/lru8') // 最近用过的：命中
    expect(io.reads.length).toBe(reads)
    await readEventView(io, 'C:/jobs/lru0') // 第 9 个进来时被淘汰
    expect(io.reads.length).toBeGreaterThan(reads)
  })

  test('a redraw requested while a draw is in flight queues once and catches up once', () => {
    const gate = createDrawGate()
    gate.begin() // 上一次绘制开始
    expect(gate.request()).toBe(false) // 计时器：不发起新的绘制
    expect(gate.request()).toBe(false) // 再来一次也只排一个
    expect(gate.end()).toBe(true) // 画完：有待刷新
    expect(gate.consume()).toBe(true) // 补画一次
    expect(gate.consume()).toBe(false) // 不会补第二次
    // 绘制重叠（慢绘制期间用户点击又发起一次）：最后一次画完才补
    gate.begin()
    gate.begin()
    expect(gate.request()).toBe(false)
    expect(gate.end()).toBe(false)
    expect(gate.end()).toBe(true)
    expect(gate.consume()).toBe(true)
    // 没有绘制时直接画；用户点击走 update(...)，根本不经过闸门，不会被合并掉
    expect(gate.request()).toBe(true)
    // 绘制卡住超过 15 秒：放行一次，别让面板永远停在旧画面上
    let clock = 0
    const stuck = createDrawGate(() => clock)
    stuck.begin()
    expect(stuck.request()).toBe(false)
    clock = 20_000
    expect(stuck.request()).toBe(true)
    expect(stuck.end()).toBe(false)
  })
})

// DS 每日用量：日期分桶、以作业为单位不重复计数、30 天裁剪、上限简写、80%/100% 提醒。
describe('ds daily usage', () => {
  const at = (y: number, m: number, d: number): number => new Date(y, m - 1, d, 12, 0, 0).getTime()

  test('buckets by the local start date, so a job crossing midnight stays on its start day', () => {
    const start = at(2026, 3, 1)
    const end = at(2026, 3, 2)
    expect(localDate(start)).toBe('2026-03-01')
    expect(localDate(end)).toBe('2026-03-02')
    // entryOf 只看作业开始时间：跨零点结束也记在 3-01。
    expect(entryOf('bg-1', start, { input: 1, cacheRead: 2, cacheWrite: 3, output: 4 }).date).toBe('2026-03-01')
  })

  test('the same job updated again replaces its entry instead of adding twice', () => {
    let ledger: UsageLedger = {}
    ledger = upsertEntry(ledger, entryOf('bg-1', at(2026, 3, 1), { input: 100, cacheRead: 0, cacheWrite: 0, output: 10 }))
    ledger = upsertEntry(ledger, entryOf('bg-1', at(2026, 3, 1), { input: 300, cacheRead: 200, cacheWrite: 5, output: 40 }))
    ledger = upsertEntry(ledger, entryOf('bg-2', at(2026, 3, 1), { input: 50, cacheRead: 0, cacheWrite: 0, output: 5 }))
    const sum = summaryOf(ledger, '2026-03-01')
    expect(sum.jobs).toBe(2)
    expect(sum.parts).toEqual({ input: 350, cacheRead: 200, cacheWrite: 5, output: 45 })
    expect(sum.total).toBe(600)
    expect(sum.missing).toBe(0)
  })

  test('a job without usage is marked missing, not counted as zero', () => {
    const ledger = {
      ...upsertEntry({}, entryOf('bg-1', at(2026, 3, 1), { input: 10, cacheRead: 0, cacheWrite: 0, output: 1 })),
      ...upsertEntry({}, entryOf('bg-2', at(2026, 3, 1), undefined)),
    }
    const sum = summaryOf(ledger, '2026-03-01')
    expect(sum.total).toBe(11)
    expect(sum.missing).toBe(1)
    expect(usageLabel(sum.total, 0, sum.missing)).toBe('DS 今日 11（1 个作业无用量数据）')
  })

  test('keeps the last 30 days and drops older entries', () => {
    const now = Date.now()
    const today = localDate(now)
    const daysAgo = (n: number): string => localDate(now - n * 86_400_000)
    expect(cutoffDate(today)).toBe(daysAgo(29))
    const ledger: UsageLedger = {}
    for (const [id, date] of [['a', today], ['b', daysAgo(29)], ['c', daysAgo(30)], ['d', daysAgo(90)]]) {
      ledger[id] = entryOf(id, at(2026, 3, 1), { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 })
      ledger[id].date = date
    }
    const kept = pruneLedger(ledger, today)
    expect(Object.keys(kept).sort()).toEqual(['a', 'b'])
    // 读回来的一条坏数据当没有
    expect(normalizeEntry({ jobId: 'x', date: 'not-a-date' })).toBeUndefined()
    expect(normalizeEntry({ jobId: 'x', date: today, input: 5 })?.input).toBe(5)
  })

  test('parses 800000000 / 8亿 / 800M / 0.8B and 0 means no limit', () => {
    for (const text of ['800000000', '8亿', '800M', '0.8B', '800,000,000']) {
      expect(parseTokenLimit(text)).toEqual({ limit: 800_000_000 })
    }
    expect(parseTokenLimit('80万')).toEqual({ limit: 800_000 })
    expect(parseTokenLimit('')).toEqual({ limit: 0 })
    expect(parseTokenLimit('0')).toEqual({ limit: 0 })
    expect('error' in parseTokenLimit('abc')).toBe(true)
    expect('error' in parseTokenLimit('-1')).toBe(true)
    expect(setDsDailyLimit(normalize(undefined), 800_000_000).config.dsDailyLimit).toBe(800_000_000)
    expect(normalize({ providers: [], slots: {}, dsDailyLimit: -5 }).dsDailyLimit).toBe(0)
  })

  test('warns at 80% and 100%, and says nothing without a limit', () => {
    expect(usageWarning(799, 1000)).toBe('')
    expect(usageWarning(800, 1000)).toContain('接近每日上限')
    expect(usageWarning(800, 1000)).toContain('80%')
    expect(usageWarning(1000, 1000)).toContain('已超出每日上限')
    expect(usageWarning(1200, 1000)).toContain('120%')
    expect(usageWarning(999_999, 0)).toBe('')
  })

  test('shows nothing when today has no usage and no limit', () => {
    expect(usageLabel(0, 0)).toBe('')
    expect(usageLabel(0, 0, 3)).toBe('')
    expect(usageLabel(0, 800_000_000)).toBe('DS 今日 0/8亿 0%')
    expect(usageLabel(120_000_000, 0)).toBe('DS 今日 1.2亿')
    expect(usageLabel(120_000_000, 800_000_000)).toBe('DS 今日 1.2亿/8亿 15%')
    expect(formatTokens(800_000_000)).toBe('8亿')
    expect(formatTokens(80_000_000)).toBe('8000万')
    expect(formatTokens(8000)).toBe('8000')
  })
})

describe('gpt quota', () => {
  test('normalizeQuota keeps windows and clamps percent', () => {
    const q = normalizeQuota({ ok: true, source: 'live', at: 5, plan: 'plus', windows: [{ label: '5 小时', used: 120, resetAt: 9 }, { label: 'bad' }] })
    expect(q).toEqual({ ok: true, source: 'live', at: 5, plan: 'plus', limitReached: false, windows: [{ label: '5 小时', used: 100, resetAt: 9 }] })
    expect(normalizeQuota({ ok: false, error: 'x' })).toEqual({ ok: false, error: 'x' })
    expect(normalizeQuota({ ok: true, windows: [] }).ok).toBe(false)
    expect(normalizeQuota(null).ok).toBe(false)
  })
  test('bar, color and reset text', () => {
    expect(barOf(50, 4)).toEqual(['━━', '──'])
    expect(barOf(0, 3)).toEqual(['', '───'])
    expect(barOf(1, 10)).toEqual(['━', '─────────'])
    expect([usedColor(10), usedColor(60), usedColor(90)]).toEqual(['success', 'warning', 'error'])
    const now = 0
    expect(resetIn(undefined, now)).toBe('')
    expect(resetIn(5 * 60_000, now)).toBe('5 分后重置')
    expect(resetIn(178 * 60_000, now)).toBe('2 时 58 分后重置')
    expect(resetIn((6 * 1440 + 22 * 60) * 60_000, now)).toBe('6 天 22 时后重置')
  })
})

// Exercise the mounted tree: invalid Button children or Select props fail here.
describe('CPA settings and transactional migration', () => {
  const wire = (on: never, legacy: boolean, fail: boolean, keepalive: Record<string, unknown> = { enabled: true, sessions: 0, replaysToday: 0, costToday: 0, intervalMinutes: 8, minTokens: 0, maxHours: 0 }, failProviders = false) => {
    const raw = legacy ? { ...SEED, providers: [{ id: 'command', name: 'Command Code', url: 'https://example.test/v1/chat/completions', key: 'migration-test-secret' }] } : normalize(undefined)
    const store = new Map<string, unknown>([['cfg', raw]])
    let groups = [{ id: 'command', name: 'command', prefix: 'command', protocol: 'chat', baseUrl: 'https://example.test/v1', keyMask: '已设置（••••）', models: ['deepseek/deepseek-v4.1-flash', 'deepseek/deepseek-v4-pro', 'keep-existing'] }]
    const calls: { command: string; input: Record<string, unknown>; argv: string[] }[] = []
    const o = on as (name: string, fn: (_$: unknown, e: never) => unknown) => void
    o('store.get', (_$, e: { key: string }) => ({ value: store.get(e.key) }))
    o('store.set', (_$, e: { key: string; value: unknown }) => { store.set(e.key, e.value); return { value: undefined } })
    o('store.keys', () => ({ value: [...store.keys()] }))
    o('session.start', (_$, e: { cwd: string }) => ({ cwd: e.cwd }))
    o('command.register', (_$, e: { name: string }) => ({ value: { command: e.name } }))
    o('tool.register', (_$, e: { name: string }) => ({ value: { tool: 'mcp__delegate__' + e.name } }))
    o('env.get', () => ({ value: 'C:/Users/test' }))
    o('process.run', (_$, e: { argv: string[]; init?: { stdin?: string }; stdin?: string }) => {
      const input = JSON.parse(e.init?.stdin || e.stdin || '{}') as Record<string, unknown>
      const command = e.argv[2]
      calls.push({ command, input, argv: e.argv })
      let result: Record<string, unknown> = { ok: true }
      if (command === 'providers') {
        if (failProviders) result = { ok: false, error: 'simulated providers failure' }
        else result.providers = groups
      }
      if (command === 'gpt-accounts') result.accounts = []
      if (command === 'fetch-models') result.models = ['new-one', 'new-two']
      if (command === '--status') Object.assign(result, keepalive)
      if (command === 'gpt-login-start') { result.url = 'https://auth.example.test/oauth/authorize?response_type=code&client_id=c%20x&state=s1'; result.state = 's1' }
      if (command === 'save') {
        if (fail) result = { ok: false, error: 'simulated CPA failure' }
        else groups = groups.map(g => g.id === input.id ? { ...g, models: input.models as string[] } : g)
      }
      if (command === 'delete') groups = groups.filter(g => g.id !== input.id)
      return { value: { exitCode: result.ok ? 0 : 1, stdout: JSON.stringify(result), stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    })
    return { store, calls, raw }
  }
  const session = async ($: { session: { start: (v: never) => Promise<unknown> } }) => { await $.session.start({ cwd: '/work', surface: null, isInteractive: true } as never) }
  test('successful migration strips key once and merges existing CPA models', { timeoutMs: 10000 }, async ($, on) => {
    const t = wire(on as never, true, false)
    await session($)
    const saves = t.calls.filter(c => c.command === 'save')
    expect(saves).toHaveLength(1)
    expect(saves[0].input.models).toContain('keep-existing')
    expect(saves[0].argv.join(' ')).not.toContain('migration-test-secret')
    expect(JSON.stringify(t.store.get('cfg'))).not.toContain('migration-test-secret')
    await session($)
    expect(t.calls.filter(c => c.command === 'save')).toHaveLength(1)
  })
  test('failed migration leaves the legacy key and slots available for retry', { timeoutMs: 10000 }, async ($, on) => {
    const t = wire(on as never, true, true)
    await session($)
    expect(t.store.get('cfg')).toEqual(t.raw)
    expect(JSON.stringify(t.store.get('cfg'))).toContain('migration-test-secret')
  })
  test('pane Select saves immediately, fetched models require explicit selection, delete is confirmed', { timeoutMs: 20000 }, async ($, on) => {
    const t = wire(on as never, false, false)
    const ui = await $.ui.mount({ plugin: 'delegate', surface: 'terminal', component: 'Pane', requestId: 'delegate', props: { title: 'Delegate', focused: true } })
    expect(await ui.findAll({ type: 'Select' })).toHaveLength(4)
    await ui.select({ key: 'flash-effort', value: 'xhigh' })
    expect(normalize(t.store.get('cfg')).slots.flash?.effort).toBe('xhigh')
    await ui.press({ key: 'section-providers' })
    await ui.press({ key: 'edit-command' })
    await ui.press({ key: 'fetch-models' })
    expect(t.calls.filter(c => c.command === 'save').at(-1)?.input.models).not.toContain('new-one')
    await ui.press({ key: 'fetch-new-one' })
    await ui.press({ key: 'add-selected' })
    const models = t.calls.filter(c => c.command === 'save').at(-1)?.input.models
    expect(models).toContain('new-one')
    expect(models).not.toContain('new-two')
    await ui.press({ key: 'close-editor' })
    await ui.press({ key: 'delete-command' })
    expect(t.calls.filter(c => c.command === 'delete')).toHaveLength(0)
    await ui.press({ key: 'delete-command' })
    expect(t.calls.filter(c => c.command === 'delete')).toHaveLength(1)
    expect(normalize(t.store.get('cfg')).slots.flash).toBeNull()
    await ui.unmount()
  })
  test('pane loads providers and accounts once on first draw, not on every redraw', { timeoutMs: 20000 }, async ($, on) => {
    // 绘制里写 state 会被拒：以前每次重绘都跑一遍 providers，账号列表从不自动加载。
    const t = wire(on as never, false, false)
    const ui = await $.ui.mount({ plugin: 'delegate', surface: 'terminal', component: 'Pane', requestId: 'delegate', props: { title: 'Delegate', focused: true } })
    await ui.select({ key: 'flash-effort', value: 'xhigh' })
    await ui.press({ key: 'section-providers' })
    expect(t.calls.filter(c => c.command === 'providers')).toHaveLength(1)
    expect(t.calls.filter(c => c.command === 'gpt-accounts')).toHaveLength(1)
    await ui.unmount()
  })
  for (const failProviders of [true, false]) {
    test(`first pane draw ${failProviders ? 'with providers failing leaves cfg alone' : 'syncs provider names on the next tick'}`, { timeoutMs: 20000 }, async ($, on) => {
      // 以前拉取失败也会排一次同步，用初始的空名单覆盖 cfg：flash/pro 档位被清空、自定义名称丢失。
      const t = wire(on as never, false, false, undefined, failProviders)
      const named = { ...normalize(undefined), providers: [{ id: 'command', name: 'My Command' }] }
      t.store.set('cfg', named)
      ;(on as (name: string, fn: () => unknown) => void)('clock.after', () => new Promise(r => setTimeout(() => r({ value: undefined }), 10)))
      const ui = await $.ui.mount({ plugin: 'delegate', surface: 'terminal', component: 'Pane', requestId: 'delegate', props: { title: 'Delegate', focused: true } })
      await new Promise(r => setTimeout(r, 150))
      const cfg = normalize(t.store.get('cfg'))
      expect(cfg.providers).toEqual([{ id: 'command', name: 'My Command' }])
      expect(cfg.slots.flash).not.toBeNull()
      expect(cfg.slots.pro).not.toBeNull()
      expect(t.calls.filter(c => c.command === 'providers')).toHaveLength(1)
      await ui.unmount()
    })
  }
  test('first pane draw drops a provider CPA no longer has once the fetch succeeds', { timeoutMs: 20000 }, async ($, on) => {
    const t = wire(on as never, false, false)
    t.store.set('cfg', { ...normalize(undefined), providers: [{ id: 'command', name: 'Command Code' }, { id: 'gone', name: 'Gone' }] })
    ;(on as (name: string, fn: () => unknown) => void)('clock.after', () => new Promise(r => setTimeout(() => r({ value: undefined }), 10)))
    const ui = await $.ui.mount({ plugin: 'delegate', surface: 'terminal', component: 'Pane', requestId: 'delegate', props: { title: 'Delegate', focused: true } })
    await new Promise(r => setTimeout(r, 150))
    expect(normalize(t.store.get('cfg')).providers).toEqual([{ id: 'command', name: 'Command Code' }])
    await ui.unmount()
  })
  test('login opens the full URL without going through cmd',{ timeoutMs: 20000 }, async ($, on) => {
    const t = wire(on as never, false, false)
    const ui = await $.ui.mount({ plugin: 'delegate', surface: 'terminal', component: 'Pane', requestId: 'delegate', props: { title: 'Delegate', focused: true } })
    await ui.press({ key: 'section-gpt' })
    await ui.press({ key: 'login' })
    const url = 'https://auth.example.test/oauth/authorize?response_type=code&client_id=c%20x&state=s1'
    const open = t.calls.find(c => c.argv.includes(url))
    expect(open?.argv).toEqual(['rundll32', 'url.dll,FileProtocolHandler', url])
    expect(t.calls.some(c => c.argv[0] === 'cmd')).toBe(false)
    await ui.unmount()
  })
  test('the GPT section still draws when keepalive --status says ok without the numbers', { timeoutMs: 20000 }, async ($, on) => {
    // 以前 costToday 缺省时 toFixed 抛错，整个 GPT 区画不出来，之后的按钮全点不到。
    const t = wire(on as never, false, false, {})
    const ui = await $.ui.mount({ plugin: 'delegate', surface: 'terminal', component: 'Pane', requestId: 'delegate', props: { title: 'Delegate', focused: true } })
    await ui.press({ key: 'section-gpt' })
    expect(t.calls.some(c => c.command === '--status')).toBe(true)
    await ui.press({ key: 'accounts' })
    expect(t.calls.filter(c => c.command === 'gpt-accounts').length).toBeGreaterThanOrEqual(2)
    await ui.unmount()
  })
})

// ---- 按 agent id 操作作业、resume 传作业 id、子目录里的改动摘要 -------------------

describe('job ids and agent ids', () => {
  const running = (t: ReturnType<typeof jobSetup>, id: string, status: Record<string, unknown>) => {
    const rec = jobOf(t.store, id)
    t.store.set(jobKey(id), { ...rec, status: 'running', endedAt: undefined, turns: undefined })
    t.files.set(`${ROOT}/${id}/status.json`, JSON.stringify({ jobId: id, phase: 'working', startedAt: rec.at, updatedAt: Date.now(), ...status }))
  }

  test('delegate_cancel / send / status given the agent id act on the job directory', { timeoutMs: 15_000 }, async ($, on) => {
    const t = jobSetup(on as never, { ok: true, text: 'x', sessionId: 'sid-ag', turns: 1, ms: 5 }, { files: new Map(), alive: [6161] })
    await startSession($ as never)
    await jobCall($ as never, 'mcp__delegate__delegate_flash', { task: 'long one' })
    const id = String(t.runs[0]?.jobId)
    running(t, id, { pid: 6161, stream: true, lastText: 'halfway there' })
    const st = text(await jobCall($ as never, 'mcp__delegate__delegate_status', { id: 'sid-ag' }))
    expect(st).toContain('halfway there')
    const sent = text(await jobCall($ as never, 'mcp__delegate__delegate_send', { id: 'sid-ag', message: 'also this' }))
    expect(sent).toContain(`delegate_status(\\"${id}\\")`)
    expect([...t.files.keys()].filter(k => k.startsWith(`${ROOT}/${id}/inbox/`))).toHaveLength(1)
    expect([...t.files.keys()].some(k => k.startsWith(`${ROOT}/sid-ag/`))).toBe(false)
    // runner 收到取消标记后自己收尾。
    t.alive.delete(6161)
    const out = text(await jobCall($ as never, 'mcp__delegate__delegate_cancel', { id: 'sid-ag' }))
    expect(t.files.has(`${ROOT}/${id}/cancel`)).toBe(true)
    expect(t.files.has(`${ROOT}/sid-ag/cancel`)).toBe(false)
    expect(out).toContain(`delegate ${id} 已取消`)
  })

  test('delegate_send refuses once the runner has closed its input, whatever the phase', { timeoutMs: 10_000 }, async ($, on) => {
    const t = jobSetup(on as never, { ok: true, text: 'x', sessionId: 'sid-cl', turns: 1, ms: 5 }, { files: new Map() })
    await startSession($ as never)
    await jobCall($ as never, 'mcp__delegate__delegate_flash', { task: 'closing' })
    const id = String(t.runs[0]?.jobId)
    running(t, id, { pid: 6162, stream: true, inputClosed: true })
    const out = await jobCall($ as never, 'mcp__delegate__delegate_send', { id, message: 'too late' })
    expect(text(out)).toContain('isError')
    expect(text(out)).toContain('resume sid-cl')
    expect([...t.files.keys()].some(k => k.startsWith(`${ROOT}/${id}/inbox/`))).toBe(false)
  })

  for (const ok of [false, true]) {
    test(`messages that arrived after stdin closed get their own line (${ok ? 'success' : 'failure'})`, { timeoutMs: 10_000 }, async ($, on) => {
      const runnerLine = '⚠ 有 1 条插话在作业收尾时才到、没送进去：check the parser；要它处理就用 resume 重发'
      const reply = ok
        // 成功分支：正文超长被截断时，runner 附在末尾的那行会一起被截掉。
        ? { ok: true, text: `${'x'.repeat(25_000)}\n${runnerLine}`, sessionId: 'sid-u', turns: 1, ms: 5, undelivered: ['check the parser'] }
        : { ok: false, error: 'boom', text: `partial\n${runnerLine}`, sessionId: 'sid-u', turns: 1, ms: 5, undelivered: ['check the parser'] }
      jobSetup(on as never, reply, { files: new Map() })
      await startSession($ as never)
      const out = text(await jobCall($ as never, 'mcp__delegate__delegate_flash', { task: 'late send' }))
      expect(out.split('check the parser')).toHaveLength(2) // 恰好出现一次
      expect(out).toContain('没送进去')
    })
  }

  test('resume given a job id hands the runner that job\'s agent id',{ timeoutMs: 10_000 }, async ($, on) => {
    const t = jobSetup(on as never, { ok: true, text: 'x', turns: 1, ms: 5 }, { files: new Map() })
    const base = { tier: 'flash', model: 'command/deepseek/deepseek-v4.1-flash', cwd: '/work', mode: 'read', ptc: 'only', background: false, status: 'done', at: Date.now() - 60_000, summary: 'old' }
    t.store.set('job:fg-old', { ...base, jobId: 'fg-old', sessionId: 'sid-old' })
    t.store.set('job:fg-none', { ...base, jobId: 'fg-none', sessionId: null })
    await startSession($ as never)
    await jobCall($ as never, 'mcp__delegate__delegate_flash', { task: 'continue', resume: 'fg-old' })
    expect(t.runs[0]).toMatchObject({ resume: 'sid-old' })
    const id = String(t.runs[0]?.jobId)
    expect(jobOf(t.store, id).sessionId).toBe('sid-old')
    expect(t.store.has('agent:fg-old')).toBe(false)
    const none = text(await jobCall($ as never, 'mcp__delegate__delegate_flash', { task: 'continue', resume: 'fg-none' }))
    expect(none).toContain('无法 resume')
    expect(t.runs).toHaveLength(1)
  })

  test('the change summary asks git for paths relative to a cwd below the repo root', { timeoutMs: 10_000 }, async ($, on) => {
    const t = jobSetup(on as never, { ok: true, text: 'x' }, { files: new Map(), git: ' M new.rs\n M old.rs\n', mtimes: { '/work/sub/old.rs': 1, '/work/sub/new.rs': Date.now() } })
    ;(on as (name: string, fn: () => unknown) => void)('session.id', () => ({ value: 'sess-me' }))
    t.store.set('job:fg-sub', {
      owner: 'sess-me', jobId: 'fg-sub', sessionId: 'sid-sub', tier: 'gpt', model: 'gpt-6.2-sol', cwd: '/work/sub', mode: 'work', ptc: 'only',
      background: false, status: 'failed', at: Date.now() - 60_000, summary: 'sub', notified: false,
      error: 'delegate: $.process.spawn(node) aborted',
    })
    await startSession($ as never)
    // --porcelain 的路径总是相对仓库根；要 relativePaths 的 --short，路径才能直接拼在 cwd 上。
    expect(t.gits[0]).toContain('status.relativePaths=true')
    expect(t.gits[0]).toContain('--short')
    expect(t.gits[0]).not.toContain('--porcelain')
    expect(t.submitted[0]).toContain('new.rs')
    expect(t.submitted[0]).not.toContain('old.rs')
  })

  test('a branch header from status.branch is not counted as a changed file', { timeoutMs: 10_000 }, async ($, on) => {
    const t = jobSetup(on as never, { ok: true, text: 'x' }, { files: new Map(), git: '## master...origin/master\n M old.rs\n', mtimes: { '/work/old.rs': 1 } })
    ;(on as (name: string, fn: () => unknown) => void)('session.id', () => ({ value: 'sess-me' }))
    t.store.set('job:fg-br', {
      owner: 'sess-me', jobId: 'fg-br', sessionId: 'sid-br', tier: 'gpt', model: 'gpt-6.2-sol', cwd: '/work', mode: 'work', ptc: 'only',
      background: false, status: 'failed', at: Date.now() - 60_000, summary: 'br', notified: false,
      error: 'delegate: $.process.spawn(node) aborted',
    })
    await startSession($ as never)
    expect(t.gits[0]).toContain('status.branch=false')
    expect(t.submitted[0]).not.toContain('## master')
    expect(t.submitted[0]).toContain('没有作业开始后改过的未提交文件')
  })

  test('a background job is announced once even if the timer sweeps while it is still settling',{ timeoutMs: 15_000 }, async ($, on) => {
    const o = on as (name: string, fn: (_$: unknown, e: never) => unknown) => void
    const waits: ((value: unknown) => void)[] = []
    o('session.id', () => ({ value: 'sess-me' }))
    o('clock.after', () => new Promise(() => undefined))
    o('clock.every', () => new Promise(resolve => waits.push(resolve)))
    const tick = async () => {
      expect(waits.length).toBeGreaterThan(0)
      waits.shift()?.({ value: undefined })
      await settle()
    }
    const held: ((value: unknown) => void)[] = []
    const finish = (i: number, sessionId: string, out: string) => held[i]?.({ value: {
      exitCode: 0, stdout: JSON.stringify({ ok: true, text: out, sessionId, turns: 1, ms: 5 }) + '\n',
      stderr: '', isStdoutTruncated: false, isStderrTruncated: false,
    } })
    let swept = false
    const t = jobSetup(on as never, { ok: true, text: 'x' }, {
      files: new Map(),
      run: () => new Promise(resolve => held.push(resolve)),
      // B 的 settle 存下 done、runBackground 还没置 notified=false 的那段时间里：
      // A 跑完推高通知代数，计时器这一拍就会去补发。挂在 agent 索引那次写上：此时 B 的记录已存、列表缓存也已作废。
      onSet: async (key, value) => {
        if (swept || key !== 'agent:sid-b') return
        const rec = jobOf(t.store, String(value))
        if (rec.status !== 'done' || rec.notified !== undefined) return
        swept = true
        finish(0, 'sid-a', 'a done')
        await settle()
        await tick()
      },
    })
    await startSession($ as never)
    await jobCall($ as never, 'mcp__delegate__delegate_flash', { task: 'job a', background: true })
    await jobCall($ as never, 'mcp__delegate__delegate_flash', { task: 'job b', background: true })
    await settle()
    expect(held).toHaveLength(2)
    finish(1, 'sid-b', 'b done')
    await settle()
    await settle()
    expect(swept).toBe(true)
    await tick()
    await tick()
    await tick()
    const [a, b] = t.runs.filter(r => typeof r.jobId === 'string').map(r => String(r.jobId))
    expect(t.submitted.filter(s => s.includes(`后台任务 ${a} `))).toHaveLength(1)
    // 以前这里有两条：巡检先补发一条裸文本，B 收尾时又写回 notified=false 再发一条完整的。
    const bs = t.submitted.filter(s => s.includes(`后台任务 ${b} `))
    expect(bs).toHaveLength(1)
    expect(bs[0]).toContain('b done')
  })
})


// ---- 多会话共用进程：作业归属和面板开关不能串 --------------------------------

describe('session scoping', () => {
  // 每个 clock.every 派发都记住创建它的假会话；tick 只唤醒指定会话的
  // 那一拍，而不是把所有计时器都伪装成当前打开的会话。
  const deliverySessions = (on: never, holdRunner = false) => {
    const o = on as (name: string, fn: (_$: unknown, e: never) => unknown) => void
    let sessionId = 'sess-A'
    let idError: string | undefined
    const waits: { owner: string; resolve: (value: unknown) => void }[] = []
    const delivered: { owner: string; text: string }[] = []
    const attempts: { owner: string; text: string }[] = []
    let submit: (text: string) => unknown = text => ({ text })
    let finishRunner: () => void = () => undefined
    o('session.id', () => {
      if (idError !== undefined) return { deny: idError }
      return { value: sessionId }
    })
    o('clock.after', () => new Promise(() => undefined))
    o('clock.every', () => new Promise(resolve => waits.push({ owner: sessionId, resolve })))
    const t = jobSetup(on, { ok: true, text: 'finished in B', sessionId: 'sid-B', turns: 1 }, { submit: async text => {
      const owner = sessionId
      attempts.push({ owner, text })
      const result = await submit(text)
      if (!(typeof result === 'object' && result !== null && 'drop' in result)) delivered.push({ owner, text })
      return result
    }, ...(holdRunner ? { run: () => new Promise(resolve => {
      finishRunner = () => resolve({ value: {
        exitCode: 0, stdout: JSON.stringify({ ok: true, text: 'finished in B', sessionId: 'sid-B', turns: 1 }) + '\n',
        stderr: '', isStdoutTruncated: false, isStderrTruncated: false,
      } })
    }) } : {}) })
    const seed = (id: string, owner: string | undefined, status: 'running' | 'done' = 'running') => {
      t.store.set(jobKey(id), {
        jobId: id, sessionId: 'sid-B', tier: 'agy', model: 'm', cwd: '/work', mode: 'read', ptc: 'only',
        background: true, status, at: Date.now(), summary: id, owner, notified: false,
      })
    }
    const asking = (id: string, seq = 1) => t.files.set(`${ROOT}/${id}/status.json`, JSON.stringify({
      jobId: id, phase: 'asking', sessionId: 'sid-B', ask: { seq, text: 'Should B continue?' },
    }))
    const tick = async (owner: string) => {
      const index = waits.findIndex(w => w.owner === owner)
      expect(index).toBeGreaterThanOrEqual(0)
      sessionId = owner
      waits.splice(index, 1)[0].resolve({ value: undefined })
      await settle()
    }
    return { ...t, seed, asking, tick, waits, delivered, attempts, finishRunner: () => finishRunner(),
      switchTo: (id: string) => { sessionId = id },
      failId: (error: string | undefined) => { idError = error },
      submitWith: (fn: (text: string) => unknown) => { submit = fn },
    }
  }

  test('B asks only B once while A and B share the module; ownerless asks stay silent', { timeoutMs: 10_000 }, async ($, on) => {
    const t = deliverySessions(on as never, true)
    t.seed('bg-no-owner', undefined)
    await startSession($ as never)
    t.switchTo('sess-B')
    await startSession($ as never)
    const ran = await jobCall($ as never, 'mcp__delegate__delegate_flash', { task: 'ask only B', background: true })
    expect(text(ran)).toContain('后台任务 bg-')
    await settle()
    const id = String(t.runs.find(r => typeof r.jobId === 'string')?.jobId)
    expect(jobOf(t.store, id).owner).toBe('sess-B')
    t.asking(id)
    t.asking('bg-no-owner')
    await t.tick('sess-A')
    expect(t.delivered).toHaveLength(0)
    await t.tick('sess-B')
    await t.tick('sess-A')
    await t.tick('sess-B')
    expect(t.delivered).toHaveLength(1)
    expect(t.delivered[0].owner).toBe('sess-B')
    expect(t.delivered[0].text).toContain(id + ' 请示')
    t.finishRunner()
    await settle()
  })

  test('an unresolved B id skips delivery without replacing A via its fallback id', { timeoutMs: 10_000 }, async ($, on) => {
    const t = deliverySessions(on as never)
    t.seed('bg-A-id', 'sess-A')
    t.seed('bg-B-id', 'sess-B')
    await startSession($ as never)
    t.asking('bg-A-id')
    t.asking('bg-B-id')
    t.switchTo('sess-B')
    t.failId('session id not ready')
    await startSession($ as never)
    await t.tick('sess-B')
    expect(t.attempts).toHaveLength(0)
    t.failId(undefined)
    await t.tick('sess-B')
    await t.tick('sess-A')
    expect(t.delivered.map(d => d.owner)).toEqual(['sess-B', 'sess-A'])
  })

  test('A waiting on an ask submit does not hold B delivery busy', { timeoutMs: 10_000 }, async ($, on) => {
    const t = deliverySessions(on as never)
    t.seed('bg-A-ask-busy', 'sess-A')
    t.seed('bg-B-ask-free', 'sess-B')
    await startSession($ as never)
    t.switchTo('sess-B')
    await startSession($ as never)
    let release: (value: unknown) => void = () => undefined
    t.submitWith(text => text.includes('bg-A-ask-busy') ? new Promise(resolve => { release = resolve }) : ({ text }))
    t.asking('bg-A-ask-busy')
    t.asking('bg-B-ask-free')
    await t.tick('sess-A')
    await t.tick('sess-A')
    await t.tick('sess-B')
    await t.tick('sess-B')
    expect(t.attempts).toHaveLength(2)
    expect(t.delivered).toHaveLength(1)
    expect(t.delivered[0].owner).toBe('sess-B')
    release({ text: 'accepted' })
    await settle()
    await t.tick('sess-A')
    expect(t.delivered).toHaveLength(2)
  })

  test('B completion reaches only B even when A has consumed the completion generation', { timeoutMs: 10_000 }, async ($, on) => {
    const t = deliverySessions(on as never)
    await startSession($ as never)
    t.switchTo('sess-B')
    await startSession($ as never)
    const ran = await jobCall($ as never, 'mcp__delegate__delegate_flash', { task: 'finish for B', background: true })
    expect(text(ran)).toContain('后台任务 bg-')
    await settle()
    await t.tick('sess-A')
    expect(t.delivered).toHaveLength(0)
    await t.tick('sess-B')
    await t.tick('sess-A')
    await t.tick('sess-B')
    expect(t.delivered).toHaveLength(1)
    expect(t.delivered[0].owner).toBe('sess-B')
    expect(t.delivered[0].text).toContain('完成')
    expect(t.delivered[0].text).toContain('finished in B')
  })

  for (const failure of ['throw', 'drop'] as const) {
    test(`B ask retries next tick after submit ${failure} and succeeds only once`, { timeoutMs: 10_000 }, async ($, on) => {
      const t = deliverySessions(on as never)
      t.seed('bg-B-retry', 'sess-B')
      await startSession($ as never)
      t.switchTo('sess-B')
      await startSession($ as never)
      t.asking('bg-B-retry')
      t.submitWith(() => {
        if (failure === 'throw') throw new Error('temporary submit failure')
        return { drop: 'busy' }
      })
      await t.tick('sess-B')
      expect(t.delivered).toHaveLength(0)
      t.submitWith(text => ({ text }))
      await t.tick('sess-A')
      await t.tick('sess-B')
      await t.tick('sess-B')
      expect(t.attempts).toHaveLength(2)
      expect(t.delivered).toHaveLength(1)
      expect(t.delivered[0].owner).toBe('sess-B')
    })
  }

  test('A blocked in submit does not block B asks or B terminal recovery', { timeoutMs: 10_000 }, async ($, on) => {
    const t = deliverySessions(on as never)
    t.seed('bg-A-busy', 'sess-A', 'done')
    t.seed('bg-B-ready', 'sess-B', 'done')
    t.seed('bg-B-live', 'sess-B')
    t.submitWith(text => text.includes('bg-A-busy') ? new Promise(() => undefined) : ({ text }))
    await startSession($ as never)
    expect(t.attempts.filter(a => a.owner === 'sess-A')).toHaveLength(1)
    t.switchTo('sess-B')
    await startSession($ as never)
    t.asking('bg-B-live')
    await t.tick('sess-B')
    expect(t.delivered).toHaveLength(2)
    expect(t.delivered.every(d => d.owner === 'sess-B')).toBe(true)
    expect(t.delivered.some(d => d.text.includes('bg-B-ready 完成'))).toBe(true)
    expect(t.delivered.some(d => d.text.includes('bg-B-live 请示'))).toBe(true)
  })

  test('restarting B replaces its old timer without repeating a pending ask', { timeoutMs: 10_000 }, async ($, on) => {
    const t = deliverySessions(on as never)
    t.seed('bg-B-pending', 'sess-B')
    await startSession($ as never)
    t.switchTo('sess-B')
    await startSession($ as never)
    let release: (value: unknown) => void = () => undefined
    t.submitWith(() => new Promise(resolve => { release = resolve }))
    t.asking('bg-B-pending')
    await t.tick('sess-B')
    expect(t.attempts).toHaveLength(1)
    await startSession($ as never)
    // 被取消的旧派发可能还留在假宿主队列里，但不能再次派生周期。
    await t.tick('sess-B')
    await t.tick('sess-B')
    expect(t.attempts).toHaveLength(1)
    expect(t.waits.filter(w => w.owner === 'sess-B')).toHaveLength(1)
    release({ text: 'accepted' })
    await settle()
    await t.tick('sess-B')
    expect(t.delivered).toHaveLength(1)
  })

  test('an invalid B session retires its delivery timer', { timeoutMs: 10_000 }, async ($, on) => {
    const t = deliverySessions(on as never)
    await startSession($ as never)
    t.switchTo('sess-B')
    await startSession($ as never)
    t.failId('session context is no longer valid')
    await t.tick('sess-B')
    // 再唤醒一次底层 wait：取消后的回调不能继续派发。
    if (t.waits.some(w => w.owner === 'sess-B')) await t.tick('sess-B')
    expect(t.waits.filter(w => w.owner === 'sess-B')).toHaveLength(0)
    t.failId(undefined)
    await t.tick('sess-A')
    expect(t.delivered).toHaveLength(0)
  })

  // 同一个进程服务多个会话：$.session.id() 会换成另一个会话的 id。
  const twoSessions = (on: never, reply: Record<string, unknown>) => {
    const t = jobSetup(on, reply)
    let sessionId = 'sess-A'
    const o = on as (name: string, fn: (_$: unknown, e: never) => unknown) => void
    o('session.id', () => ({ value: sessionId }))
    o('clock.after', () => ({ value: { cancel: () => undefined } }))
    o('clock.every', () => ({ value: { cancel: () => undefined } }))
    const mountLive = () =>
      ($: never) =>
        ($ as { ui: { mount: (i: never) => Promise<{ findAll: (q: never) => Promise<unknown[]>; press: (i: never) => Promise<unknown>; unmount: () => Promise<void> }> } }).ui.mount({
          plugin: 'delegate',
          surface: 'terminal',
          component: 'Pane',
          requestId: 'delegate-live',
          props: { title: '委派任务', isFocused: false },
        } as never)
    return { ...t, mountLive, switchTo: (id: string) => { sessionId = id } }
  }

  test('a job belongs to the session that started it, whichever session asks next', { timeoutMs: 30_000 }, async ($, on) => {
    const t = twoSessions(on as never, { ok: true, text: 'x', sessionId: 'sid-a', turns: 1, ms: 5 })
    await startSession($ as never)
    await jobCall($ as never, 'mcp__delegate__delegate_flash', { task: 'only for A' })
    const id = String(t.runs[0]?.jobId)
    expect(jobOf(t.store, id).owner).toBe('sess-A')
    // 另一个会话（同一进程）打开实时面板：A 的作业不算自己的
    t.switchTo('sess-B')
    const uiB = await t.mountLive()($ as never)
    expect((await uiB.findAll({ type: 'Text', text: /本会话还没有委派任务/ })).length).toBeGreaterThan(0)
    expect(await uiB.findAll({ type: 'Text', text: /only for A/ })).toHaveLength(0)
    await uiB.unmount()
    // 回到 A：作业又看得见了
    t.switchTo('sess-A')
    const uiA = await t.mountLive()($ as never)
    expect((await uiA.findAll({ type: 'Text', text: /only for A/ })).length).toBeGreaterThan(0)
    await uiA.unmount()
  })

  test('the 看全部 toggle is kept per session and defaults to this session only', { timeoutMs: 30_000 }, async ($, on) => {
    const t = twoSessions(on as never, { ok: true, text: 'x', sessionId: 'sid-b', turns: 1, ms: 5 })
    await startSession($ as never)
    const uiA = await t.mountLive()($ as never)
    // 新会话默认只看本会话
    expect(await uiA.findAll({ type: 'Button', text: /本会话/ })).toHaveLength(1)
    expect(await uiA.findAll({ type: 'Button', text: /全部会话/ })).toHaveLength(0)
    await uiA.press({ key: 'live-scope' })
    expect(t.store.get('liveAll:sess-A')).toBe(true)
    expect(await uiA.findAll({ type: 'Button', text: /全部会话/ })).toHaveLength(1)
    await uiA.unmount()
    // B 会话里打开面板：A 的选择不能漏过来
    t.switchTo('sess-B')
    const uiB = await t.mountLive()($ as never)
    expect(await uiB.findAll({ type: 'Button', text: /全部会话/ })).toHaveLength(0)
    expect(t.store.get('liveAll:sess-B')).toBeUndefined()
    await uiB.unmount()
  })
})

// ---- runner 结果：任务终态与实际模型 -----------------------------------------

describe('runner result', () => {
  test('TASK_TERMINAL parses completed', () => {
    expect(terminalOf('done\nTASK_TERMINAL: completed')).toBe('completed')
  })

  test('TASK_TERMINAL parses failed wrapped in markdown', () => {
    expect(terminalOf('**TASK_TERMINAL: failed**')).toBe('failed')
    expect(terminalOf('`TASK_TERMINAL: blocked`')).toBe('blocked')
    expect(terminalOf('**`TASK_TERMINAL:` failed**')).toBe('failed')
  })

  test('the last TASK_TERMINAL wins', () => {
    expect(terminalOf('TASK_TERMINAL: blocked\n…\nTASK_TERMINAL: completed')).toBe('completed')
    expect(terminalOf('TASK_TERMINAL: completed\nTASK_TERMINAL: failed')).toBe('failed')
  })

  test('no TASK_TERMINAL is null, not an empty string', () => {
    expect(terminalOf('all done, no marker')).toBeNull()
    expect(terminalOf('')).toBeNull()
    expect(terminalOf(undefined)).toBeNull()
  })

  test('models keep the first-seen order and drop repeats', () => {
    const models: string[] = []
    for (const model of ['m-a', 'm-b', 'm-a', 'm-c', 'm-b']) {
      addModel(models, { type: 'assistant', message: { model, content: [] } })
    }
    expect(models).toEqual(['m-a', 'm-b', 'm-c'])
    const none: string[] = []
    addModel(none, { type: 'assistant', message: { content: [] } })
    addModel(none, { type: 'assistant', message: { model: '  ', content: [] } })
    expect(none).toEqual([])
  })
})
