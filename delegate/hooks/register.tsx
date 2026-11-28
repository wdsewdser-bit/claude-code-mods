import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderElement } from 'claude-code'

import type { Draft } from '../types'
import {
  idOf,
  isEffort,
  migrationPlan,
  clearSlot,
  normalize,
  parseTier,
  removeProvider,
  resolveTier,
  setDsDailyLimit,
  setGptHidePrefix,
  setGptSource,
  setSlot,
  TIERS,
  callLabel,
  toolDescription,
} from './lib/config.ts'
import type { Config, Result, Tier } from './lib/config.ts'
import {
  GPT_DEFAULT_MODEL,
  GPT_MODELS,
  gptDisplayModel,
  gptLabel,
  gptModelOf,
  gptSourceModelOf,
  gptToolDescription,
  gptWireModel,
} from './lib/gpt.ts'
import {
  eventLine,
  formatList,
  formatStatus,
  isJobKey,
  isStatus,
  jobKey,
  JOB_PREFIX,
  jobsRootOf,
  newJobId,
  normalizeReadPaths,
  normalizeRecord,
  normalizeStatus,
  pidMatches,
  recordFromNote,
  statusText,
  STATUSES,
  summarize,
  uuid,
} from './lib/jobs.ts'
import { createDrawGate, readEventView, spanOf, tokensOf, usageOf } from './lib/jobs.ts'
import type { Agent, JobRecord, JobStatusFile, LiveEvent, Mode, Ptc } from './lib/jobs.ts'
import { barOf, normalizeQuota, resetIn, usedColor } from './lib/quota.ts'
import {
  entryOf,
  formatTokens,
  localDate,
  normalizeEntry,
  parseTokenLimit,
  partsOf,
  percentOf,
  pruneLedger,
  summaryOf,
  upsertEntry,
  usageLabel,
  usageWarning,
} from './lib/ds-usage.ts'
import type { UsageLedger, UsageParts } from './lib/ds-usage.ts'
import type { GptQuota } from './lib/quota.ts'

const COMMAND = 'delegate'
const PANE = 'delegate'
const toolOf = (tier: Tier): string => `mcp__delegate__delegate_${tier}`
// gpt is a target like a tier, but it has no slot: the model is chosen per call and CPA supplies the endpoint.
const GPT_TOOL = 'mcp__delegate__delegate_gpt'
const AGY_TOOL = 'mcp__delegate__delegate_agy'

// ── AGY：官方 Antigravity CLI（agy.exe）走 Antigravity 订阅，不经 CPA、不碰 token。 ──
const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const
type AgyEffort = (typeof AGY_EFFORTS)[number]
const isAgyEffort = (v: unknown): v is AgyEffort => typeof v === 'string' && (AGY_EFFORTS as readonly string[]).includes(v)
/** '4h'（默认，Gemini 4 Hydrogen）/ '4c'（Gemini 4 Carbon，更难的活）/ '4n'（Gemini 4 Neon，最强，比 Carbon 便宜）/ agy models 里的完整模型名 → 实际模型名。Argon（4a）已停用。 */
const agyModelOf = (wanted: unknown, effort: unknown): string | { error: string } => {
  const w = typeof wanted === 'string' && wanted.trim() !== '' ? wanted.trim().toLowerCase() : '4h'
  const ef: AgyEffort = isAgyEffort(effort) ? effort : effort === 'max' ? 'xhigh' : 'medium'
  if (w === '4h' || w === 'hydrogen') return `gemini-4-hydrogen-${ef}`
  // Neon：agy models 列出了 xhigh，但服务端拒绝 THINKING_LEVEL_XHIGH（2026-11-18 实测 400），封顶 high
  if (w === '4n' || w === 'neon') return `gemini-4-neon-${ef === 'xhigh' ? 'high' : ef}`
  // Carbon 正在向 Pro 开放；agy models 还没列出时 agy 会报错，原样返回给调用方
  if (w === '4c' || w === 'carbon') return `gemini-4-carbon-${ef === 'xhigh' ? 'high' : ef}`
  if (/^[a-z0-9][a-z0-9.-]+$/.test(w) && w.includes('-')) return w
  return { error: `delegate_agy 不认识模型「${String(wanted)}」：用 '4h'（默认）、'4c'、'4n'，或 agy models 列出的完整名称` }
}
const agyLabel = (model: string, flags: { background: boolean; work: boolean }): string =>
  `AGY ${model}${flags.work ? ' · 可改文件' : ' · 只读'}${flags.background ? ' · 后台' : ''}`
const STORE_KEY = 'cfg'
// 旧版把全部作业挤在这一个 key 里；现在每条作业单独 job:<id>，这张表只当镜像和迁移用。
const JOBS_KEY = 'jobs'
// resume 用的是 agent id（= session id），作业 id 是 bg-/fg-；这一条索引把两者连起来。
const AGENT_PREFIX = 'agent:'
// 保留最近多少条作业（原来是 lib/jobs.ts 里的 MAX_JOBS = 200）。每条 job: 都要单独 store.get，
// 而宿主的 store 是整文件 JSON，每次 get 重读一遍，prune 一次就是 N 遍；面板最多显示 30 条、
// delegate_list 默认 20 条，留 100 条够回看，读盘和常驻条目都砍半。
// 旧表镜像沿用同一个上限：只收紧 prune 的话，被淘汰的记录会从旧表里合并回来。
const KEEP_JOBS = 100
const MAX_REPLY = 20_000
// A finished background job speaks to the model through a prompt: keep it short, the rest is in a file.
const BG_INLINE = 6_000
// 后台作业请示主会话时最多等多久；runner 只给后台作业传 askWaitMs，时长可用 DELEGATE_ASK_WAIT_MS 覆盖。
const ASK_MS = 30 * 60 * 1000

const EMPTY: Draft = {
  pName: '',
  pUrl: '',
  pKey: '',
  keyFor: '',
  keyValue: '',
  flashProvider: '',
  flashModel: '',
  proProvider: '',
  proModel: '',
  flashEffort: '',
  proEffort: '',
  dsLimit: '',
}

// DS 每日 token 用量：每条作业一个 usage:<jobId> key（与 job:<id> 一样的并发模型），
// 日总量 = 当天各作业总量之和。按钮栏/面板只读这里的内存值，渲染时不碰 store。
const USAGE_PREFIX = 'usage:'
const USAGE_TTL_MS = 3_000
const USAGE_PERSIST_MS = 30_000
let dsLedger: UsageLedger = {}
let dsToday = summaryOf({}, localDate(Date.now()))
let dsLimit = 0
let dsLoadedAt = 0
let dsPending: Promise<void> | undefined
let dsPersistAt = new Map<string, number>()
let dsPruneAt = 0

const draftAtom = atom({ plugin: 'delegate', key: 'draft' } as const, EMPTY)
const flashAtom = atom({ plugin: 'delegate', key: 'flash' } as const, '')
const versionAtom = atom({ plugin: 'delegate', key: 'version' } as const, 0)

// Calls in flight, so the status line is cleared only when the last one ends.
let running = 0

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

type CpaProvider = { id: string; name: string; prefix: string; protocol: string; baseUrl: string; keyMask: string; models: string[] }
type CpaAccount = { name: string; email?: string; disabled?: boolean; status?: string }
type AdminReply = { ok: boolean; error?: string; providers?: CpaProvider[]; models?: string[]; accounts?: CpaAccount[]; url?: string; state?: string; status?: string; usedCents?: number }
const admin = async ($: EngineInterface, command: string, input: Record<string, unknown> = {}): Promise<AdminReply> => {
  const ran = await $.process.run(['node', `${$.plugin.root}/scripts/cpa-admin.mjs`, command], { stdin: JSON.stringify(input), timeoutMs: 120_000 })
  let result: AdminReply = { ok: false }
  try { result = JSON.parse(ran.stdout.trim().split('\n').at(-1) || '{}') as AdminReply } catch { /* 非 JSON 输出，下面带上原始摘要 */ }
  if (ran.exitCode !== 0 || !result.ok) {
    // 脚本没给出原因时（崩溃、超时、被杀），带上退出码和输出末尾，否则面板只能显示一句空话。
    const tail = (ran.stderr || ran.stdout || '').trim().split('\n').slice(-2).join(' ').slice(0, 200)
    throw new Error(result.error || `${command} 退出码 ${ran.exitCode}${tail ? '：' + tail : '，无输出'}`)
  }
  return result
}
let migrationPending: Promise<Config> | undefined
const loadConfig = async ($: EngineInterface): Promise<Config> => {
  if (migrationPending) return migrationPending
  let raw: unknown
  try {
    raw = await $.store.get(STORE_KEY)
  } catch {
    const seed = normalize(undefined)
    dsLimit = seed.dsDailyLimit ?? 0

    return seed
  }
  const plan = migrationPlan(raw)
  // 每日上限跟着配置走：面板和派发返回都用这个内存值，渲染时不重读 store。
  dsLimit = plan.config.dsDailyLimit ?? 0
  if (!plan.providers.length) return plan.config
  migrationPending = (async () => {
    const existing = (await admin($, 'providers')).providers || []
    for (const p of plan.providers) await admin($, 'save', { ...p, models: [...new Set([...(existing.find(x => x.id === p.id)?.models || []), ...p.models])] })
    // No store write on failure: legacy secrets stay available for a safe retry.
    await $.store.set(STORE_KEY, plan.config)
    return plan.config
  })()
  try { return await migrationPending } finally { migrationPending = undefined }
}

// One tool per tier, so the person's tool row already reads delegate_flash / delegate_pro.
const describeTool = async ($: EngineInterface, config: Config): Promise<void> => {
  for (const tier of TIERS) await describeOne($, config, tier)
}

const describeOne = async ($: EngineInterface, config: Config, tier: Tier): Promise<void> => {
  try {
    await $.tool.register({
      name: `delegate_${tier}`,
      description: `【${tier} 档】${toolDescription(config)}`,
      inputSchema: {
        type: 'object',
        properties: {
          task: { type: 'string', description: '自包含的任务说明' },
          mode: {
            type: 'string',
            enum: ['read', 'work'],
            description: 'read 只读（默认）；work 可改文件和跑命令',
          },
          ptc: {
            type: 'string',
            enum: ['only', 'off'],
            description: "仅 read 模式：默认 'only'，子代理只用一个只读的 run_code，在程序里批量 read/glob/grep 再汇总（默认只能读 cwd，不能写文件、跑命令，另带 WebFetch 读网页）；要读 cwd 以外的目录时优先把它们列进 readPaths，不必因此改用 'off'；'off' 改用原生 Read/Grep/Glob/WebFetch（readPaths 不适用，兜底用）",
          },
          readPaths: {
            type: 'array',
            items: { type: 'string' },
            description: "可选：额外可读的绝对目录（cwd 以外的），仅 read 模式且 ptc 为 only 时生效；列在这里就能在只读 run_code 里 read/grep/glob，不必改用 ptc:'off'。只放宽读，写权限不变；不存在的目录自动忽略。resume 不传则沿用该 agent 上次的。",
          },
          cwd: { type: 'string', description: '工作目录；不填用当前会话的' },
          maxTurns: { type: 'number', description: '最多轮数，默认不限（1000）' },
          effort: {
            type: 'string',
            enum: ['low', 'medium', 'high', 'xhigh', 'max', 'off'],
            description: '只对这一次调用覆盖思考强度；不填用该档位的设置。疑难根因、复杂设计才用 max',
          },
          background: {
            type: 'boolean',
            description: 'true：立即返回，完成后自动通知你（你有别的事可做、任务较久时用）；默认 false：等它做完再继续',
          },
          resume: {
            type: 'string',
            description: '上次返回的 agent ID：接着那个代理的上下文继续，不新建（沿用它的档位、mode、ptc、readPaths 和目录；显式传 mode/ptc/readPaths 则覆盖）',
          },
        },
        required: ['task'],
      },
    })
  } catch (error) {
    $.ui.log(`delegate: tool not registered: ${messageOf(error)}`, { to: 'debug' })
  }
}

// delegate_agy: Gemini through the official Antigravity CLI (Antigravity subscription), not through CPA.
const describeAgy = async ($: EngineInterface): Promise<void> => {
  try {
    await $.tool.register({
      name: 'delegate_agy',
      description:
        '【agy 档】把执行活交给 Antigravity 订阅里的 Gemini（官方 agy CLI，无界面运行，不占 Claude 额度，也不占 DS 日额度）。日常执行默认用它（模型 4h = Gemini 4 Hydrogen）；更难的活传 model:"4c"（Gemini 4 Carbon）；最难的活、做计划、方案构思、创造性设计传 model:"4n"（Gemini 4 Neon，agy 里最强、想象力最高，且比 Carbon 便宜）。子代理是去掉 agy 默认提示词和内置工具的精简 agent，唯一工具是 ptc-run 的 run_code（和 DS 通道同一沙箱），在 cwd 下工作，做完返回最终报告和 agent ID（agy 会话 id，可 resume）。read 模式是只读沙箱（写文件、跑命令被硬拦）。返回末尾附 AGY 额度。',
      inputSchema: {
        type: 'object',
        properties: {
          task: { type: 'string', description: '自包含的任务说明' },
          model: {
            type: 'string',
            description: "默认 '4h'（Gemini 4 Hydrogen），日常都用它；'4c'（Gemini 4 Carbon）高一档，4h 不稳或真正难的活用；'4n'（Gemini 4 Neon）最强、想象力最高、比 Carbon 便宜，用于最难的活、计划和创造性设计；也可传 agy models 列出的完整模型名",
          },
          mode: { type: 'string', enum: ['read', 'work'], description: 'read 只读（默认）；work 可改文件和跑命令' },
          cwd: { type: 'string', description: '工作目录；不填用当前会话的' },
          effort: {
            type: 'string',
            enum: ['low', 'medium', 'high', 'xhigh'],
            description: '思考强度，映射到模型档位（如 gemini-4-hydrogen-high），不填 medium；Neon 最高 high',
          },
          background: {
            type: 'boolean',
            description: 'true：立即返回，完成后自动通知你（你有别的事可做、任务较久时用）；默认 false：等它做完再继续',
          },
          resume: {
            type: 'string',
            description: '上次返回的 agent ID：接着那个 agy 会话继续（沿用它的模型、mode 和目录；显式传则覆盖）',
          },
        },
        required: ['task'],
      },
    })
  } catch (error) {
    $.ui.log(`delegate: agy tool not registered: ${messageOf(error)}`, { to: 'debug' })
  }
}

// delegate_gpt: GPT through the local CPA proxy (ChatGPT subscription). No provider, no key, no slot to set up.
const describeGpt = async ($: EngineInterface): Promise<void> => {
  try {
    await $.tool.register({
      name: 'delegate_gpt',
      description: `【gpt 档】${gptToolDescription()}`,
      inputSchema: {
        type: 'object',
        properties: {
          task: { type: 'string', description: '自包含的任务说明' },
          // 不设 enum：来源可能是任意 CPA 供应商，可用模型随它变（见 gptSourceModelOf）。
          model: {
            type: 'string',
            description: `默认 ${GPT_DEFAULT_MODEL}，日常都用它。走 ChatGPT 订阅时可用：${GPT_MODELS.join('、')}；只有真正高难的问题才传 'gpt-6.2-astra'（更慢，别当默认）。走自定义供应商（/delegate 面板『GPT』卡的来源）时，可用该供应商模型列表里的任意模型，传别的会被拒绝并列出可用项`,
          },
          mode: {
            type: 'string',
            enum: ['read', 'work'],
            description: 'read 只读（默认）；work 可改文件和跑命令',
          },
          ptc: {
            type: 'string',
            enum: ['only', 'off'],
            description: "仅 read 模式：默认 'only'，子代理只用一个只读的 run_code，在程序里批量 read/glob/grep 再汇总（默认只能读 cwd，不能写文件、跑命令，另带 WebFetch 读网页）；要读 cwd 以外的目录时优先把它们列进 readPaths，不必因此改用 'off'；'off' 改用原生 Read/Grep/Glob/WebFetch（readPaths 不适用，兜底用）",
          },
          readPaths: {
            type: 'array',
            items: { type: 'string' },
            description: "可选：额外可读的绝对目录（cwd 以外的），仅 read 模式且 ptc 为 only 时生效；列在这里就能在只读 run_code 里 read/grep/glob，不必改用 ptc:'off'。只放宽读，写权限不变；不存在的目录自动忽略。resume 不传则沿用该 agent 上次的。",
          },
          cwd: { type: 'string', description: '工作目录；不填用当前会话的' },
          maxTurns: { type: 'number', description: '最多轮数，默认不限（1000）' },
          effort: {
            type: 'string',
            enum: ['medium', 'high', 'xhigh', 'max'],
            description: '思考强度（映射到 Claude Code 的 --effort），不填就是 medium。medium 是最低档；判断量较大、跨模块的改动或审查用 high；真正高难的问题用 xhigh，一般就够了；max 只在 xhigh 仍不稳时用',
          },
          background: {
            type: 'boolean',
            description: 'true：立即返回，完成后自动通知你（你有别的事可做、任务较久时用）；默认 false：等它做完再继续',
          },
          resume: {
            type: 'string',
            description: '上次返回的 agent ID：接着那个代理的上下文继续，不新建（沿用它的 mode、ptc、readPaths 和目录；显式传 mode/ptc/readPaths 则覆盖）',
          },
        },
        required: ['task'],
      },
    })
  } catch (error) {
    $.ui.log(`delegate: gpt tool not registered: ${messageOf(error)}`, { to: 'debug' })
  }
}

// ── GPT 来源：'' = ChatGPT 订阅；否则是 CPA 里一个供应商的 id，发给 CPA 的 model 是 '<id>/<model>'。 ──
const gptSourceOf = (config: Config): string => (config.gptSource ?? '').trim()

/** All knowledge of GPT model names into one place: the provider's list for a custom source, GPT_MODELS for the subscription. */
const gptPickModel = (
  provider: CpaProvider | undefined,
  wanted: unknown,
): string | { error: string } => (provider === undefined ? gptModelOf(wanted) : gptSourceModelOf(wanted, provider.models))

const cpaProviderById = async ($: EngineInterface, id: string): Promise<CpaProvider | undefined> => {
  const known = cpaProviders.find(p => p.id === id)
  if (known !== undefined) return known
  try {
    cpaProviders = (await admin($, 'providers')).providers || []
  } catch {
    return undefined
  }

  return cpaProviders.find(p => p.id === id)
}

/** The name people see for the source: the subscription, or the provider's own name. */
const gptSourceName = (config: Config, id: string): string =>
  id === '' ? '' : config.providers.find(p => p.id === id)?.name || id

/** A model name for people; the wire model keeps the prefix either way. */
const gptShownModel = (config: Config, model: string, source = gptSourceOf(config)): string =>
  gptDisplayModel(model, source, config.gptHidePrefix)

/** The prefix to hide in names that come from elsewhere (the runner's actual-model list); '' when showing it. */
const gptPrefixToStrip = (config: Config): string => {
  const source = gptSourceOf(config)

  return source === '' || config.gptHidePrefix === false ? '' : `${source}/`
}

const saveConfig = async ($: EngineInterface, config: Config): Promise<void> => {
  await $.store.set(STORE_KEY, config)
  dsLimit = config.dsDailyLimit ?? 0
  await describeTool($, config)
  await update($, versionAtom, n => n + 1)
}

type JobReply = {
  ok: boolean
  text?: string
  error?: string
  sessionId?: string | null
  turns?: number | null
  ms?: number
  // DS 作业整次运行的输入分项 + 输出；没拿到就是 null/缺省（未知，不是 0）
  usageParts?: UsageParts | null
  // 实际作答的模型（按出现顺序去重）；一个都没看到就是 null
  models?: string[] | null
  // 任务自己写的 TASK_TERMINAL（completed / blocked / failed）；没写就是 null
  terminal?: string | null
  // 作业是因为请示一直没等到回复才结束的（runner 记在 result.json 里）
  askTimeout?: boolean
  // 作业结束后还在跑的子进程（runner 在运行中记下的后代，只提醒、不替你杀）
  leftover?: { pid: number; name: string; cmd: string }[]
  // stdin 关了之后才到、没送进去的插话（runner 收尾时从 inbox 取出来的原文）
  undelivered?: string[]
}

const UNDELIVERED_MARK = '条插话在作业收尾时才到'
/** 没送进去的插话单独一行：失败分支不显示 text，成功分支的 text 可能被截断，runner 写进 text 的那行都可能丢。 */
const undeliveredNote = (reply: JobReply): string => {
  const late = Array.isArray(reply.undelivered) ? reply.undelivered.filter(t => typeof t === 'string') : []
  if (late.length === 0) return ''
  const brief = late.map(t => (t.length > 120 ? `${t.slice(0, 120)}…` : t).replace(/\s+/g, ' ')).join(' / ')
  return `\n⚠ 有 ${late.length} ${UNDELIVERED_MARK}、没送进去：${brief}；要它处理就用 resume 重发`
}

// 进程成功（ok）不等于任务完成：把任务终态和实际模型单独说一行，附在返回文本末尾。
// stripPrefix：给人看的 GPT 模型名默认不带供应商前缀（config.gptHidePrefix），runner 报的是 CPA 里的全名。
const runnerNote = (reply: JobReply, stripPrefix = ''): string => {
  const models = Array.isArray(reply.models)
    ? reply.models
        .filter(m => typeof m === 'string' && m !== '')
        .map(m => (stripPrefix !== '' && m.startsWith(stripPrefix) ? m.slice(stripPrefix.length) : m))
    : []
  const terminal = typeof reply.terminal === 'string' && reply.terminal !== '' ? reply.terminal : null
  // 完成且只有一个模型：只说实际模型，不用再报终态
  if (terminal === 'completed' && models.length === 1) return `实际模型=${models[0]}`
  const parts: string[] = []
  if (terminal !== 'completed') parts.push(`TASK_TERMINAL=${terminal ?? 'none'}`)
  if (models.length > 0) parts.push(`实际模型=${models.join(', ')}`)
  return parts.length === 0 ? '' : `runner：${parts.join('；')}`
}

const runJob = async (
  $: EngineInterface,
  job: Record<string, unknown>,
): Promise<JobReply> => {
  // 起的是启动器：它经一个立即退出的中转进程以 detached 方式起 runner，脱离插件的进程树。$.process.spawn 的子进程会随模块卸载被杀，
  // runner 直接挂在这里的话，任何一次热重载都会把所有会话正在跑的作业一起杀掉。
  const script = `${$.plugin.root}/scripts/launch.mjs`
  const input = JSON.stringify(job)
  try {
    let stdout = ''
    let stderr = ''
    let code: number | null = null
    try {
      // process.spawn, not process.run: run caps a child at ten minutes; the runner enforces its own (2 h) limit
      const child = $.process.spawn({ argv: ['node', script], input })
      let step = await child.next()
      while (!step.done) {
        if (step.value.stream === 'stdout') stdout += step.value.text
        else stderr += step.value.text
        step = await child.next()
      }
      code = step.value?.code ?? null
    } catch (error) {
      // a host without process.spawn (the test kit) falls back to run and its ten-minute cap
      if (!messageOf(error).includes('no implementation for process.spawn')) throw error
      const ran = await $.process.run(['node', script], { stdin: input, timeoutMs: 600_000 })
      stdout = ran.stdout
      stderr = ran.stderr
      code = ran.exitCode
    }
    const line = stdout.trim().split('\n').at(-1) ?? ''
    try {
      return JSON.parse(line) as JobReply
    } catch {
      return {
        ok: false,
        error: `runner gave no result (exit ${code}): ${stderr.slice(-300)}`,
      }
    }
  } catch (error) {
    return { ok: false, error: messageOf(error) }
  }
}

const setFlash = async ($: EngineInterface, text: string): Promise<void> => {
  await update($, flashAtom, () => text)
}

const setDraftField = async (
  $: EngineInterface,
  field: keyof Draft,
  value: string,
): Promise<void> => {
  await update($, draftAtom, d => ({ ...d, [field]: value }))
}

const applyResult = async (
  $: EngineInterface,
  result: Result,
  ok: string,
  clear: Partial<Draft>,
): Promise<void> => {
  if (result.error !== undefined) {
    await setFlash($, result.error)

    return
  }
  await saveConfig($, result.config)
  await update($, draftAtom, d => ({ ...d, ...clear }))
  await setFlash($, ok)
}

const EFFORT_CHOICES = ['default', 'low', 'medium', 'high', 'xhigh', 'max', 'off'] as const
let delArmed: string | undefined
let cpaProviders: CpaProvider[] = []
let cpaAccounts: CpaAccount[] = []
let paneLoaded = false
let paneTab = 'slots'
let editId: string | undefined
let editProtocol = 'chat'
let fetched: string[] = []
let selected: string[] = []
let modelPage = 0
let providerPage = 0
let addedPage = 0
let loginUrl = ''
let loginState = ''
let loginNext = 0
let loginUntil = 0
let loginPending = false
const redraw = async ($: EngineInterface): Promise<void> => { await update($, versionAtom, n => n + 1) }
const paneAction = async ($: EngineInterface, fn: () => Promise<void>): Promise<void> => {
  // 报错来自 cpa-admin，已在脚本内脱敏，直接显示原因，方便定位是哪一项填错或服务没起来。
  try { await fn() } catch (error) { await setFlash($, `CPA 操作失败：${messageOf(error).slice(0, 200) || '未知错误'}`) }
  await redraw($)
}
// 至少成功拉到过一次 CPA 名单：之前的 cpaProviders 只是初始的 []，不能拿去覆盖 cfg。
let providersFetched = false
const fetchProviders = async ($: EngineInterface): Promise<void> => {
  cpaProviders = (await admin($, 'providers')).providers || []
  providersFetched = true
}
// 把 CPA 的供应商名单同步进 cfg：会经 saveConfig 写 state，绘制路径里不能调；名单没变就不写。
// 没成功拉到过名单就不写：写进空表会让 normalize 清掉 flash/pro 档位、GPT 来源退回订阅、自定义名称丢失。
const syncProviderNames = async ($: EngineInterface): Promise<void> => {
  if (!providersFetched) return
  const config = await loadConfig($)
  const providers = cpaProviders.map(p => ({ id: p.id, name: config.providers.find(x => x.id === p.id)?.name || p.name }))
  if (JSON.stringify(providers) === JSON.stringify(config.providers)) return
  await saveConfig($, normalize({ ...config, providers }))
}
const refreshProviders = async ($: EngineInterface): Promise<void> => {
  await fetchProviders($)
  await syncProviderNames($)
  paneLoaded = true
}
const refreshAccounts = async ($: EngineInterface): Promise<void> => { cpaAccounts = (await admin($, 'gpt-accounts')).accounts || [] }
const editProvider = async ($: EngineInterface, p?: CpaProvider): Promise<void> => {
  editId = p?.id || ''; editProtocol = p?.protocol || 'chat'; fetched = []; selected = []; modelPage = 0; addedPage = 0
  const c = await loadConfig($)
  await update($, draftAtom, d => ({ ...d, pName: c.providers.find(x => x.id === p?.id)?.name || p?.name || '', pUrl: p?.baseUrl || '', pKey: '' }))
  await redraw($)
}
const saveProvider = async ($: EngineInterface, models?: string[]): Promise<void> => {
  const d = await read($, draftAtom)
  const existing = cpaProviders.find(p => p.id === editId)
  const id = editId || idOf(d.pName, cpaProviders.map(p => p.id))
  if (!d.pName.trim()) { await setFlash($, '名称不能为空'); return }
  if (!d.pUrl.trim()) { await setFlash($, 'base-url 不能为空'); return }
  if (!existing && !d.pKey.trim()) { await setFlash($, '新增供应商需要填 key'); return }
  await admin($, 'save', { id, name: d.pName, protocol: editProtocol, baseUrl: d.pUrl.trim(), ...(d.pKey.trim() ? { key: d.pKey.trim() } : {}), models: models || existing?.models || [] })
  const config = await loadConfig($)
  await saveConfig($, { ...config, providers: [...config.providers.filter(p => p.id !== id), { id, name: d.pName.trim() }] })
  editId = id
  await update($, draftAtom, d => ({ ...d, pKey: '' }))
  await refreshProviders($)
  await setFlash($, '供应商已保存到 CPA')
}
const startLogin = async ($: EngineInterface): Promise<void> => {
  if (loginState) await admin($, 'gpt-login-cancel', { state: loginState })
  const r = await admin($, 'gpt-login-start')
  loginUrl = r.url || ''; loginState = r.state || ''
  if (!/^https:\/\//.test(loginUrl) || !loginState) throw new Error('登录接口未返回 URL / state')
  loginNext = 0; loginUntil = Date.now() + 300_000
  // 不经过 cmd：URL 里的 & 会被 cmd 当成命令分隔符，%xx 还可能被展开。FileProtocolHandler 把整段原样当 URL 交给默认浏览器。
  // Pass the whole OAuth URL directly to the browser, without cmd parsing '&' or '%xx'.
  try { await $.process.run(['rundll32', 'url.dll,FileProtocolHandler', loginUrl]) } catch { /* link remains visible */ }
}
// Called by the existing session-scoped clock, never a short-lived button handler's clock.
const pollLogin = async ($: EngineInterface): Promise<void> => {
  if (!loginState || loginPending || Date.now() < loginNext) return
  loginPending = true
  const state = loginState
  try {
    const status = await admin($, 'gpt-login-status', { state })
    if (state !== loginState) return
    if (status.status === 'ok') {
      loginState = ''; loginUrl = ''
      await refreshAccounts($); await refreshQuota($, true); await setFlash($, 'Codex 登录成功')
    } else if (status.status === 'error' || Date.now() > loginUntil) {
      await admin($, 'gpt-login-cancel', { state }); loginState = ''; await setFlash($, '登录失败或超时，请重试')
    }
  } catch { if (state === loginState) { loginState = ''; await setFlash($, '登录轮询失败，请刷新后重试') } }
  finally { loginPending = false; loginNext = Date.now() + 2000; await redraw($) }
}

const effortAction = async ($: EngineInterface, tier: Tier, effort: string): Promise<void> => {
  const config = await loadConfig($)
  await applyResult(
    $,
    setSlot(config, tier, { provider: '', modelId: '', effort }),
    `${tier} 推理强度：${effort === 'default' ? '默认' : effort}`,
    {},
  )
}

const removeProviderAction = async ($: EngineInterface, id: string, name: string): Promise<void> => {
  if (delArmed !== id) {
    delArmed = id
    await setFlash($, `再点一次「确认删除？」删掉「${name}」，用到它的模型位会被清空`)

    return
  }
  delArmed = undefined
  await admin($, 'delete', { id })
  await refreshProviders($)
  await changeAction($, c => removeProvider(c, id), `已删除供应商「${name}」，用到它的模型位已清空`)
}

const changeAction = async (
  $: EngineInterface,
  make: (config: Config) => Result,
  ok: string,
): Promise<void> => {
  await applyResult($, make(await loadConfig($)), ok, {})
}

const dsLimitAction = async ($: EngineInterface): Promise<void> => {
  const text = (await read($, draftAtom)).dsLimit
  const parsed = parseTokenLimit(text)
  if ('error' in parsed) {
    await setFlash($, parsed.error)

    return
  }
  await changeAction(
    $,
    c => setDsDailyLimit(c, parsed.limit),
    parsed.limit === 0 ? 'DS 每日上限已取消（只统计，不提醒）' : `DS 每日上限：${formatTokens(parsed.limit)} token`,
  )
  await setDraftField($, 'dsLimit', '')
}

const testAction = async ($: EngineInterface, target: Agent): Promise<void> => {
  const job: Record<string, unknown> = {
    task: 'Reply with the single word OK and call no tools.',
    mode: 'read',
    maxTurns: 3,
    timeoutMs: 90_000,
  }
  if (target === 'agy') {
    Object.assign(job, { agy: true, model: agyModelOf(undefined, undefined) })
  } else if (target === 'gpt') {
    // 和 delegate_gpt 走同一条路：来源是自定义供应商时用它自己的默认模型和前缀。
    const config = await loadConfig($)
    const source = gptSourceOf(config)
    const provider = source === '' ? undefined : await cpaProviderById($, source)
    if (source !== '' && provider === undefined) {
      await setFlash($, `GPT 来源「${source}」已不在 CPA 里，请在面板换一个来源`)

      return
    }
    const model = gptPickModel(provider, undefined)
    if (typeof model !== 'string') {
      await setFlash($, model.error)

      return
    }
    Object.assign(job, { gpt: true, model: gptWireModel(source, model) })
  } else {
    const resolved = resolveTier(await loadConfig($), target)
    if ('error' in resolved) {
      await setFlash($, resolved.error)

      return
    }
    Object.assign(job, {
      model: resolved.modelId,
      effort: resolved.effort,
    })
  }
  await setFlash($, `测试 ${target} 中…`)
  const reply = await runJob($, job)
  await setFlash(
    $,
    reply.ok
      ? `测试 ${target} 通过：${(reply.text ?? '').slice(0, 60)}（${Math.round((reply.ms ?? 0) / 1000)} 秒）`
      : `测试 ${target} 失败：${reply.error ?? reply.text ?? '未知原因'}`,
  )
}

type LegacyNote = Record<string, unknown>


const loadLegacyJobs = async ($: EngineInterface): Promise<Record<string, LegacyNote>> => {
  try {
    const raw = await $.store.get(JOBS_KEY)

    return typeof raw === 'object' && raw !== null ? (raw as Record<string, LegacyNote>) : {}
  } catch {
    return {}
  }
}

// 旧版整表照写（老版本和外部脚本可能还在读它），失败不算数。
const mirrorLegacy = async ($: EngineInterface, rec: JobRecord): Promise<void> => {
  try {
    const table = await loadLegacyJobs($)
    // 旧表的键一直是 agent id（resume 就是拿它查的），没有 id 才退回作业 id。
    table[rec.sessionId ?? rec.jobId] = {
      jobId: rec.jobId,
      tier: rec.tier,
      cwd: rec.cwd,
      mode: rec.mode,
      ptc: rec.ptc,
      ...(rec.readPaths === undefined ? {} : { readPaths: rec.readPaths }),
      at: rec.at,
      status: rec.status,
      model: rec.model,
      background: rec.background,
      summary: rec.summary,
      sessionId: rec.sessionId,
      ...(rec.endedAt === undefined ? {} : { endedAt: rec.endedAt }),
      ...(typeof rec.notified === 'boolean' ? { notified: rec.notified } : {}),
    }
    const kept = Object.entries(table)
      .sort((a, b) => Number(b[1].at ?? 0) - Number(a[1].at ?? 0))
      .slice(0, KEEP_JOBS)
    await $.store.set(JOBS_KEY, Object.fromEntries(kept))
    // 旧表也参与 listJobs 的合并，写它同样要清缓存。
    invalidateJobs()
  } catch {}
}

// listJobs 一次要 $.store.keys() + 每条 job: 一次 get，而宿主的 store 是整文件 JSON（两百多条、274KB），
// 一次列作业就要重读几十 MB；计时器（2 秒一次）、面板、按钮栏都会调它，空闲时也一直在读盘。
// 所以同一进程里正在进行的调用共用一个 Promise，结果缓存 1.5 秒。
const JOBS_CACHE_TTL_MS = 1_500
let jobsCache: { at: number; list: JobRecord[] } | undefined
let jobsPending: { epoch: number; promise: Promise<JobRecord[]> } | undefined
// 凡是写 job: 键（或旧表 jobs）的地方都要调它：epoch 让「写之前开始、写之后才结束」的那次读不写进缓存。
let jobsEpoch = 0
const invalidateJobs = (): void => {
  jobsCache = undefined
  jobsEpoch += 1
}
// 调用方会就地改记录（recoverJobs 改 status/turns/sessionId、cancelAction 改 status），
// 所以缓存里存自己的一份，返回时再复制一遍，绝不把缓存里的对象交给调用方。
const copyJobs = (list: JobRecord[]): JobRecord[] =>
  list.map(rec => (rec.readPaths === undefined ? { ...rec } : { ...rec, readPaths: [...rec.readPaths] }))

/** 只写作业本身那一条，写成功才返回 true（失效的 $ 会被宿主拒绝）。 */
const claimJob = async ($: EngineInterface, rec: JobRecord): Promise<boolean> => {
  try {
    await $.store.set(jobKey(rec.jobId), rec)
    invalidateJobs()

    return true
  } catch {
    return false
  }
}

/** 一条作业一个 key：两个会话同时派活也不会互相覆盖。 */
const saveJob = async ($: EngineInterface, rec: JobRecord): Promise<void> => {
  try {
    await $.store.set(jobKey(rec.jobId), rec)
    // 新派或状态变更要立刻能被 listJobs 看到，不能让缓存拖 1.5 秒。
    invalidateJobs()
    // 有作业在跑：面板计时器不许早退（面板刷新和后台作业的请示播报都靠它）。
    if (rec.status === 'running') liveJobsRunning = true
  } catch (error) {
    $.ui.log(`delegate: 作业 ${rec.jobId} 没写进 store：${messageOf(error)}`, { to: 'debug' })
  }
  if (rec.sessionId !== null && rec.sessionId !== '') {
    try {
      await $.store.set(`${AGENT_PREFIX}${rec.sessionId}`, rec.jobId)
    } catch {}
  }
  await mirrorLegacy($, rec)
  await pruneJobs($)
}

const loadJob = async ($: EngineInterface, id: string): Promise<JobRecord | undefined> => {
  try {
    const rec = normalizeRecord(await $.store.get(jobKey(id)), id)
    if (rec !== undefined) return rec
  } catch {}
  // resume 传的是 agent id：顺着索引找回那条作业。
  try {
    const jobId = await $.store.get(`${AGENT_PREFIX}${id}`)
    if (typeof jobId === 'string' && jobId !== '') {
      const rec = normalizeRecord(await $.store.get(jobKey(jobId)), jobId)
      if (rec !== undefined) return rec
    }
  } catch {}
  const note = (await loadLegacyJobs($))[id]

  return note === undefined ? undefined : recordFromNote(id, note)
}

// 真正读 store 的那一遍（原来 listJobs 的全部内容）：排序、旧表合并都留在这里，语义不变。
const readJobs = async ($: EngineInterface): Promise<JobRecord[]> => {
  const found = new Map<string, JobRecord>()
  let keys: string[] = []
  try {
    keys = await $.store.keys()
  } catch {
    keys = []
  }
  // 快路径：keys() 之后只读一次 store 落盘文件，替掉每条 job: 一次 get（宿主每条 get 都要重读整份文件）。
  // 找不到文件、宿主正写到一半、键集合对不上都会返回 undefined，那就走下面的老路逐条 get。
  const file = keys.length === 0 ? undefined : await readStoreFile($, keys)
  let legacy: Record<string, LegacyNote> = {}
  if (file !== undefined) {
    for (const key of keys) {
      if (!isJobKey(key)) continue
      const rec = normalizeRecord(file[key], key.slice(JOB_PREFIX.length))
      if (rec !== undefined) found.set(rec.jobId, rec)
    }
    const raw = file[JOBS_KEY]
    legacy = typeof raw === 'object' && raw !== null ? (raw as Record<string, LegacyNote>) : {}
  } else {
    for (const key of keys.filter(isJobKey)) {
      const id = key.slice(JOB_PREFIX.length)
      try {
        const rec = normalizeRecord(await $.store.get(key), id)
        if (rec !== undefined) found.set(rec.jobId, rec)
      } catch {}
    }
    legacy = await loadLegacyJobs($)
  }
  const known = new Set<string>()
  for (const rec of found.values()) {
    known.add(rec.jobId)
    if (rec.sessionId !== null) known.add(rec.sessionId)
  }
  for (const [id, note] of Object.entries(legacy)) {
    if (known.has(id)) continue
    // 同一条作业在旧表里可能有两条键（计划里的 id 和跑完后的 agent id），只认一条。
    if (typeof note.jobId === 'string' && known.has(note.jobId)) continue
    const rec = recordFromNote(id, note)
    if (rec !== undefined) found.set(rec.jobId, rec)
  }

  return [...found.values()].sort((a, b) => b.at - a.at)
}

const listJobsCached = async ($: EngineInterface): Promise<JobRecord[]> => {
  const cached = jobsCache
  if (cached !== undefined && Date.now() - cached.at < JOBS_CACHE_TTL_MS) return copyJobs(cached.list)
  // 同一轮里有几个调用方就只读一次：后面到的直接等前一个的 Promise（写过的旧 Promise 不再复用）。
  const shared = jobsPending
  if (shared !== undefined && shared.epoch === jobsEpoch) return copyJobs(await shared.promise)
  const epoch = jobsEpoch
  const promise = readJobs($).then(list => {
    if (epoch === jobsEpoch) jobsCache = { at: Date.now(), list }

    return list
  })
  const entry = { epoch, promise }
  jobsPending = entry
  try {
    return copyJobs(await promise)
  } finally {
    if (jobsPending === entry) jobsPending = undefined
  }
}

const listJobs = async ($: EngineInterface): Promise<JobRecord[]> => {
  const list = await listJobsCached($)
  // 有作业在跑就记下来，面板计时器靠它决定下一轮要不要读 store（派活时 saveJob 也会先置真）。
  liveJobsRunning = list.some(r => r.status === 'running')

  return list
}

/** 按开始时间留最近 KEEP_JOBS 条；多出 10 条以上才动手，免得每次写都扫全表。 */
const pruneJobs = async ($: EngineInterface): Promise<void> => {
  let keys: string[] = []
  try {
    keys = (await $.store.keys()).filter(isJobKey)
  } catch {
    return
  }
  if (keys.length <= KEEP_JOBS + 10) return
  const records: JobRecord[] = []
  for (const key of keys) {
    try {
      const rec = normalizeRecord(await $.store.get(key), key.slice(JOB_PREFIX.length))
      if (rec !== undefined) records.push(rec)
    } catch {}
  }
  records.sort((a, b) => b.at - a.at)
  for (const rec of records.slice(KEEP_JOBS)) {
    try {
      await $.store.delete(jobKey(rec.jobId))
      if (rec.sessionId !== null && rec.sessionId !== '') await $.store.delete(`${AGENT_PREFIX}${rec.sessionId}`)
    } catch {}
    // 删掉的 job: 键（和它的 agent: 索引）必须让缓存作废，否则面板还会列出已经淘汰的作业。
    invalidateJobs()
  }
}

const homeOf = async ($: EngineInterface): Promise<string | undefined> => {
  try {
    return (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME'))
  } catch {
    return undefined
  }
}

const rootOf = async ($: EngineInterface): Promise<string | undefined> => jobsRootOf(await homeOf($))

// ── store 落盘文件的快路径 ──
// 宿主的 store 落盘成 <配置目录>/plugins/store/<插件 id>.json，内容就是扁平 {key: value}。
// 逐条 $.store.get 会让宿主每条都重读整份文件（一百多条 × 100KB+），所以 keys() 之后直接读一次文件。
// 目录里还有同前缀的别的文件（delegate_inline-*.json 之类），选错就会把别人的作业当成自己的，
// 所以只有「文件里的键集合和 keys() 完全一致」才认；宿主写到一半解析失败也一样不认。
const STORE_FILE_PREFIX = 'delegate_'
const STORE_FILE_SUFFIX = '.json'
// 找不到文件后隔多久再列一次目录：失败时别让每次 listJobs 都付一次列目录的钱。
const STORE_LIST_TTL_MS = 30_000
let storeFilePath: string | undefined
let storeListedAt = 0
const storeDirOf = (home: string): string =>
  `${home.replace(/\\/g, '/').replace(/\/+$/, '')}/.claude/plugins/store`

/** 读一次落盘文件；键集合和 keys() 对得上才返回内容，否则 undefined（调用方退回逐条 get）。 */
const readStoreFile = async (
  $: EngineInterface,
  keys: readonly string[],
): Promise<Record<string, unknown> | undefined> => {
  let paths: string[]
  if (storeFilePath !== undefined) {
    paths = [storeFilePath]
  } else {
    if (Date.now() - storeListedAt < STORE_LIST_TTL_MS) return undefined
    storeListedAt = Date.now()
    const home = await homeOf($)
    if (home === undefined) return undefined
    const dir = storeDirOf(home)
    let entries: { name: string; kind: string; mtimeMs: number }[] = []
    try {
      entries = await $.fs.list(dir)
    } catch {
      return undefined
    }
    // 新的在前：宿主刚写过的那份最可能是当前的。
    paths = entries
      .filter(e => e.kind === 'file' && e.name.startsWith(STORE_FILE_PREFIX) && e.name.endsWith(STORE_FILE_SUFFIX))
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .map(e => `${dir}/${e.name}`)
  }
  for (const path of paths) {
    const cached = path === storeFilePath
    let parsed: unknown
    try {
      parsed = JSON.parse(await $.fs.read(path))
    } catch {
      // 读不到，或者宿主正写着、读到半个文件：这次不用它，也把缓存的路径清掉。
      if (cached) storeFilePath = undefined
      continue
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      if (cached) storeFilePath = undefined
      continue
    }
    const obj = parsed as Record<string, unknown>
    const got = Object.keys(obj)
    // 键集合必须一模一样：少一个说明写了一半，多一个说明这是别的插件/旧版本的文件。
    if (got.length !== keys.length || !keys.every(k => Object.hasOwn(obj, k))) continue
    storeFilePath = path
    return obj
  }
  return undefined
}


// ── DS 每日 token 用量：store 里每条作业一个 usage:<jobId>（与 job:<id> 同一思路，两个会话不会互相覆盖）──
const usageKey = (jobId: string): string => `${USAGE_PREFIX}${jobId}`

const loadUsageLedger = async ($: EngineInterface): Promise<UsageLedger> => {
  let keys: string[] = []
  try {
    keys = await $.store.keys()
  } catch {
    return dsLedger // 读不到就沿用内存里的，别把已有读数清成 0
  }
  const usageKeys = keys.filter(key => key.startsWith(USAGE_PREFIX))
  if (usageKeys.length === 0) return {}
  const ledger: UsageLedger = {}
  // 和 listJobs 一样：keys() 之后只读一次落盘文件，替掉每条一次 store.get（宿主每次 get 都重读整份文件）。
  const file = await readStoreFile($, keys)
  if (file !== undefined) {
    for (const key of usageKeys) {
      const entry = normalizeEntry(file[key], key.slice(USAGE_PREFIX.length))
      if (entry !== undefined) ledger[entry.jobId] = entry
    }
    return ledger
  }
  for (const key of usageKeys) {
    try {
      const entry = normalizeEntry(await $.store.get(key), key.slice(USAGE_PREFIX.length))
      if (entry !== undefined) ledger[entry.jobId] = entry
    } catch {}
  }
  return ledger
}

/** 只保留最近 30 天：内存里先剪，store 里的旧 key 最多一分钟删一次。 */
const pruneUsage = async ($: EngineInterface, ledger: UsageLedger, today: string): Promise<UsageLedger> => {
  const kept = pruneLedger(ledger, today)
  const dead = Object.keys(ledger).filter(jobId => kept[jobId] === undefined)
  if (dead.length === 0 || Date.now() - dsPruneAt < 60_000) return kept
  dsPruneAt = Date.now()
  for (const jobId of dead) {
    try {
      await $.store.delete(usageKey(jobId))
    } catch {}
    dsPersistAt.delete(jobId)
  }
  return kept
}

/** 重读所有会话写下的日账本（按 TTL，最多 3 秒一次），刷新按钮栏/面板用的内存值。 */
const refreshDsUsage = async ($: EngineInterface, force = false): Promise<void> => {
  if (dsPending !== undefined) {
    await dsPending
    return
  }
  if (!force && Date.now() - dsLoadedAt < USAGE_TTL_MS) return
  dsPending = (async () => {
    const today = localDate(Date.now())
    dsLedger = await pruneUsage($, await loadUsageLedger($), today)
    dsToday = summaryOf(dsLedger, today)
    dsLoadedAt = Date.now()
  })()
  try {
    await dsPending
  } finally {
    dsPending = undefined
  }
}

/** 记一条作业到目前为止的总量：同一 jobId 只替换自己那一条，反复更新不会重复加。 */
const noteDsUsage = async (
  $: EngineInterface,
  rec: JobRecord,
  parts: UsageParts | undefined,
  force: boolean,
): Promise<void> => {
  if (rec.tier === 'gpt' || rec.tier === 'agy') return
  const entry = entryOf(rec.jobId, rec.at, parts)
  dsLedger = upsertEntry(dsLedger, entry)
  const today = localDate(Date.now())
  if (entry.date === today) dsToday = summaryOf(dsLedger, today)
  const now = Date.now()
  if (!force && now - (dsPersistAt.get(rec.jobId) ?? 0) < USAGE_PERSIST_MS) return
  try {
    await $.store.set(usageKey(rec.jobId), entry)
    dsPersistAt.set(rec.jobId, now)
  } catch (error) {
    $.ui.log(`delegate: DS 用量没写进 store（${rec.jobId}）：${messageOf(error)}`, { to: 'debug' })
  }
}

/** 按钮栏/面板/列表的一行；今日 0 用量且没设上限时是空串（什么都不显示）。 */
const dsTodayLine = (): string => usageLabel(dsToday.total, dsLimit, dsToday.missing)

/** 重启后把今天（以及还在跑的）DS 作业的 usage 从 result / status 补记进账本。 */
const syncDsUsage = async ($: EngineInterface): Promise<void> => {
  // 先把已有账本读进内存，已记过的作业就不必再写一遍。
  await refreshDsUsage($, true)
  const records = await listJobs($)
  const today = localDate(Date.now())
  const root = await rootOf($)
  for (const rec of records) {
    if (rec.tier === 'gpt' || rec.tier === 'agy') continue
    if (localDate(rec.at) !== today && rec.status !== 'running') continue
    if (dsLedger[rec.jobId] !== undefined) continue
    let parts: UsageParts | undefined
    const dir = root === undefined ? undefined : jobDir(root, rec.jobId)
    if (dir !== undefined) {
      parts = partsOf((await readResult($, dir))?.usageParts)
      if (parts === undefined) parts = partsOf((await readStatus($, dir))?.usage)
    }
    await noteDsUsage($, rec, parts, true)
  }
}

// 第一条消息之前 $.session.id() 可能迟迟不返回；按钮栏的绘制等它就会整条不出来，所以限时 300ms。
// 每次都重新问：模块级的 id 缓存会在桌面端多会话共用进程时一直返回上一个会话的 id（owner 全串）。
// 宿主没有 setTimeout（hooks 模块只有 $.clock），限时用 $.clock.after 做。
const SESSION_ID_WAIT_MS = 300
// 宿主不许把 $（或 $.session）当值传、也不许读，所以做不到「按 $ 实例」的 WeakMap。
// 折中：模块级只记「上一次成功拿到的 id」，且只在本次 300ms 超时时兜底；拿到新 id 立刻覆盖。
// 代价：桌面端多会话共用一个进程时，超时窗口内可能返回另一个会话的 id（最多 300ms，且下一次调用就纠正）。
const SESSION_FALLBACK_MS = 5_000
// 派活不画界面，可以多等：owner 拿不到的代价是重启后的通知没处可发。
const OWNER_WAIT_MS = 3_000
let lastSessionId: { id: string; at: number } | undefined
// 派活写 owner 时传更长的 waitMs：拿不到 id 的作业会变成「无主」，重启补发时不知道该发给谁。
// 投递不能使用别的会话留下的兜底 id；失效错误也必须交给计时器退场。
const invalidSession = (error: unknown): boolean =>
  /已失效|已过期|invalidat|expired|disposed|no longer (?:valid|active)|(?:scope|context|session|engine).*?(?:invalid|closed|ended)/i.test(messageOf(error))
const sessionOf = async ($: EngineInterface, waitMs = SESSION_ID_WAIT_MS, fallback = true): Promise<string | undefined> => {
  const id = await new Promise<string | undefined>((resolve, reject) => {
    let settled = false
    let timer: { cancel: () => void } | undefined
    const settle = (value: string | undefined): void => {
      if (settled) return
      settled = true
      try {
        timer?.cancel()
      } catch {}
      resolve(value)
    }
    try {
      timer = $.clock.after(waitMs, () => settle(undefined))
    } catch (error) {
      if (!fallback && invalidSession(error)) reject(error)
      settle(undefined)
    }
    void Promise.resolve()
      .then(() => $.session.id())
      .then(
        value => settle(typeof value === 'string' && value !== '' ? value : undefined),
        error => {
          if (!fallback && invalidSession(error)) reject(error)
          settle(undefined)
        },
      )
  })
  if (id !== undefined) {
    lastSessionId = { id, at: Date.now() }

    return id
  }

  // 超时兜底：只用刚刚拿到的值，太旧就当拿不到（宁可当作「无会话」，也不把别的会话的 id 当成自己的）。
  const last = lastSessionId

  return fallback && last !== undefined && Date.now() - last.at < SESSION_FALLBACK_MS ? last.id : undefined
}

/** 属于本会话的作业：旧记录没有 owner，只在「全部会话」里出现。 */
const mine = (r: JobRecord, me: string | undefined): boolean => me !== undefined && r.owner === me

// 面板的「看全部会话」开关按会话存。StateAddress 只有 plugin/key/id，liveAll 不是 StateFamily，
// 类型上不许填 id，所以会话维度放在 store 的键里：liveAll:<sessionId>。
// 共用 atom 只当重绘信号：别的会话在里面写的值不会被当成自己的。
const liveAllKey = (sessionId: string): string => `liveAll:${sessionId}`
const readLiveAll = async ($: EngineInterface): Promise<boolean> => {
  await read($, liveAllAtom) // 只为订阅重绘，值不用
  const me = await sessionOf($)
  // 拿不到会话 id 就按「只看本会话」：不读共用槽，免得显示别的会话的选择。
  if (me === undefined) return false
  try {
    return (await $.store.get(liveAllKey(me))) === true
  } catch {
    return false
  }
}
const writeLiveAll = async ($: EngineInterface, isAll: boolean): Promise<void> => {
  const me = await sessionOf($)
  if (me !== undefined) {
    try {
      await $.store.set(liveAllKey(me), isAll)
    } catch {}
  }
  // 只当重绘信号：每次都翻转，保证值一定变化（别的会话写过同样的值也会触发重绘）。
  await update($, liveAllAtom, v => !v)
}

const jobDir = (root: string, id: string): string => `${root}/${id}`

// runner 写的 status.json 不是原子写，读到一半就重读一次，还是不行就当没有。
const readStatus = async ($: EngineInterface, dir: string): Promise<JobStatusFile | undefined> => {
  try {
    return normalizeStatus(JSON.parse(await $.fs.read(`${dir}/status.json`)))
  } catch {
    return undefined
  }
}

// normalizeStatus 不带 inputClosed：直接看原始 status.json。读不到就当没关。
const inputClosedIn = async ($: EngineInterface, dir: string): Promise<boolean> => {
  try {
    const raw = JSON.parse(await $.fs.read(`${dir}/status.json`)) as { inputClosed?: unknown } | null
    return raw?.inputClosed === true
  } catch {
    return false
  }
}

const readResult = async ($: EngineInterface, dir: string): Promise<JobReply | undefined> => {
  try {
    const raw = JSON.parse(await $.fs.read(`${dir}/result.json`)) as unknown

    return typeof raw === 'object' && raw !== null ? (raw as JobReply) : undefined
  } catch {
    return undefined
  }
}

/** 事件日志只取尾巴几条，别把整个文件塞进上下文。 */
const tailEvents = async ($: EngineInterface, dir: string, count: number): Promise<string[]> => {
  let text = ''
  try {
    text = await $.fs.read(`${dir}/events.jsonl`)
  } catch {
    return []
  }

  return text
    .split('\n')
    .filter(line => line.trim() !== '')
    .slice(-count)
    .map(line => eventLine(line))
}

// 按 pid 问一句，不按进程名或命令行搜（那会杀到别人的 claude）。
/**
 * 进程在不在：查不出来（tasklist 超时、报错、$.process.run 被中止）是 unknown，不能当成死了。
 * 以前一律当死，负载高时把还在跑的 GPT 作业判成「宿主重启中断」，resume 后新旧两个 runner 同时改一个目录。
 */
type Liveness = 'alive' | 'dead' | 'unknown'
const liveness = async ($: EngineInterface, pid: number): Promise<Liveness> => {
  try {
    const run = await $.process.run(['tasklist', '/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'], {
      timeoutMs: 10_000,
    })
    if (new RegExp(`"${pid}"`).test(run.stdout)) return 'alive'
    // 只有 tasklist 正常跑完、明确说没有这个进程才算死。
    return run.exitCode === 0 && /INFO:|信息:/i.test(`${run.stdout}${run.stderr ?? ''}`) ? 'dead' : 'unknown'
  } catch {
    return 'unknown'
  }
}
const isAlive = async ($: EngineInterface, pid: number): Promise<boolean> => (await liveness($, pid)) === 'alive'
// runner 每处理一条事件就刷新 status.json 的 updatedAt：这么久以内刷新过就当它还活着，不用看 pid。
const LIVE_STATUS_MS = 3 * 60_000
const recentlyUpdated = (status: JobStatusFile | undefined): boolean =>
  status?.updatedAt !== undefined && status.endedAt === undefined && Date.now() - status.updatedAt < LIVE_STATUS_MS
/** 这条作业的 runner 是不是可能还在跑（resume 前用）：结束了或明确死了才放行。 */
const runnerMayBeAlive = async ($: EngineInterface, rec: JobRecord): Promise<{ pid?: number } | undefined> => {
  if (rec.status !== 'running' && rec.status !== 'orphaned') return undefined
  const root = await rootOf($)
  const status = root === undefined ? undefined : await readStatus($, jobDir(root, rec.jobId))
  if (status?.endedAt !== undefined) return undefined
  if (recentlyUpdated(status)) return { pid: status?.pid }
  if (status?.pid === undefined || !pidMatches(status, rec)) return undefined
  return (await liveness($, status.pid)) === 'dead' ? undefined : { pid: status.pid }
}

const sessionCwd = async ($: EngineInterface): Promise<string | undefined> => {
  try {
    const cwd = await $.session.cwd()

    return typeof cwd === 'string' && cwd !== '' ? cwd : undefined
  } catch {
    return undefined
  }
}

// 测试环境可能没有真时钟；真机上是 $.clock.sleep。
const nap = async ($: EngineInterface, ms: number): Promise<void> => {
  try {
    await $.clock.sleep(ms)
  } catch {
    await new Promise(resolve => setTimeout(resolve, ms))
  }
}

let jobSeq = 0
const nextJobId = (background: boolean): string => {
  jobSeq = (jobSeq + 1) % 1296

  return newJobId(background, Date.now(), jobSeq)
}

// Checked before the runner starts: spawn's own failure for a bad cwd says nothing useful.
const cwdProblem = async (
  $: EngineInterface,
  cwd: string | undefined,
): Promise<string | undefined> => {
  if (cwd === undefined || cwd === '') return undefined
  const stat = await $.fs.stat(cwd).catch(() => undefined)
  if (stat === undefined) return `cwd 不存在：${cwd}`
  if (stat.kind !== 'dir') return `cwd 不是目录：${cwd}`

  return undefined
}

// GPT 的提示缓存闲置久了就会被清掉（官方说法一般 5–10 分钟，最长 1 小时），续用一个闲置太久的大上下文代理，
// 第一轮整段上下文按未命中重读，吃订阅额度。这种续用先拦一次并说明代价；原样再发一次、或 10 分钟内再发就放行。
// DS 的缓存能留几小时，也不占 Claude 额度，不拦。
// 2026-10-29 实测：GPT 经 CPA 闲置 130 分钟仍命中约 98%，更久的没测；先按 3 小时拦。
const GPT_COLD_MINUTES = 180
// 2026-10-30 实测自定义来源（中转站）：闲置 20 分钟命中、30 分钟全丢，按 20 分钟拦；有保活文件（keepalive 在续）时不拦。
const GPT_CUSTOM_COLD_MINUTES = 20
const GPT_COLD_MIN_TOKENS = 60_000
const RESEND_MINUTES = 10
const heldResumes = new Map<string, { at: number; task: string }>()

const coldResumeNotice = async (
  $: EngineInterface,
  target: Agent,
  old: JobRecord | undefined,
  task: string,
): Promise<string | undefined> => {
  if (target !== 'gpt' || old === undefined || old.status === 'running' || old.endedAt === undefined) return undefined
  const id = old.sessionId ?? old.jobId
  const now = Date.now()
  const held = heldResumes.get(id)
  if (held !== undefined) {
    heldResumes.delete(id)
    if (held.task === task || now - held.at < RESEND_MINUTES * 60_000) return undefined
  }
  const idle = now - old.endedAt
  const custom = (await loadConfig($)).gptSource ? true : false
  if (idle <= (custom ? GPT_CUSTOM_COLD_MINUTES : GPT_COLD_MINUTES) * 60_000) return undefined
  const root = await rootOf($)
  if (root === undefined) return undefined
  if (custom) {
    try {
      await $.fs.read(`${root}/../keepalive/${old.jobId}.json`)
      return undefined
    } catch { /* 没在保活：按冷续处理 */ }
  }
  const { context } = usageOf(await readEventLines($, jobDir(root, old.jobId)))
  if (context <= GPT_COLD_MIN_TOKENS) return undefined
  heldResumes.set(id, { at: now, task })

  return `delegate: GPT 代理 ${id} 已闲置 ${spanOf(idle)}，提示缓存很可能已经过期，续用第一轮要按未命中重读约 ${tokensOf(context)} token 的上下文，${custom ? "按输入原价计费" : "计入 GPT 订阅额度"}。建议新建一个 GPT 代理，用它最后的报告加文件路径写个短交接；若仍要续用，原样再发一次。`
}

const callTool = async (
  $: EngineInterface,
  target: Agent,
  input: Record<string, unknown>,
): Promise<{ result: string; isError?: true }> => {
  const task = typeof input.task === 'string' ? input.task.trim() : ''
  if (task === '') return { result: 'delegate: task 不能为空', isError: true }
  const resume = typeof input.resume === 'string' ? input.resume.trim() : ''
  const old = resume === '' ? undefined : await loadJob($, resume)
  if (resume !== '' && old === undefined) {
    return {
      result: `delegate: 没有 ID 为 ${resume} 的代理（delegate_list 能列出最近的作业，包括重启前的）。去掉 resume 新建一个。`,
      isError: true,
    }
  }
  const coldNotice = await coldResumeNotice($, target, old, task)
  if (coldNotice !== undefined) return { result: coldNotice, isError: true }
  // 旧 runner 还活着就不能 resume：两个进程会同时改同一个目录、同一个会话。
  if (old !== undefined) {
    const busy = await runnerMayBeAlive($, old)
    if (busy !== undefined) {
      return {
        result: `delegate: 不能 resume：这个 agent 的上一个作业 ${old.jobId} 的 runner 还在运行或无法确认已退出${busy.pid === undefined ? '' : `（pid ${busy.pid}）`}。等它结束，或先 delegate_cancel("${old.jobId}") 停掉它，再 resume。`,
        isError: true,
      }
    }
  }
  // resume 传的也可能是作业 id（loadJob 两种都认）：交给 runner 的必须是 agent id，不能把 bg-/fg- 当 --resume。
  const resumeId = old === undefined ? '' : (old.sessionId ?? '')
  if (old !== undefined && resumeId === '') {
    return { result: `delegate: 作业 ${old.jobId} 没有记下 agent id（会话没建起来），无法 resume；去掉 resume 新建一个。`, isError: true }
  }
  const given = typeof input.cwd === 'string' && input.cwd !== '' ? input.cwd : undefined
  let cwd = given ?? old?.cwd
  let cwdNote = ''
  const badCwd = await cwdProblem($, cwd)
  if (badCwd !== undefined) {
    // 显式传的目录错了就报错；沿用旧作业的目录没了，退回本会话的目录（CLI 按 ID 全机找 transcript）。
    if (given !== undefined) return { result: `delegate: ${badCwd}`, isError: true }
    const fallback = await sessionCwd($)
    if (fallback === undefined) return { result: `delegate: ${badCwd}`, isError: true }
    cwd = fallback
    cwdNote = `（原目录 ${old?.cwd ?? '?'} 已不存在，改用 ${fallback}）`
  }
  const config = await loadConfig($)
  // gpt has no slot: this call picks the model (default gpt-6.2-sol) and the runner gets the endpoint from CPA.
  // 来源是自定义供应商时，可用的模型由那个供应商的列表决定，wire 里写成 '<供应商id>/<模型>'。
  const gptSource = target === 'gpt' ? gptSourceOf(config) : ''
  const gptProvider = gptSource === '' ? undefined : await cpaProviderById($, gptSource)
  if (gptSource !== '' && gptProvider === undefined) {
    return {
      result: `delegate: GPT 来源「${gptSource}」已不在 CPA 里，请在 /delegate 面板的『GPT』卡片换一个来源`,
      isError: true,
    }
  }
  const keptModel = old?.tier === 'gpt' && typeof old.model === 'string' ? old.model : undefined
  const resumed = keptModel === undefined ? undefined : gptPickModel(gptProvider, keptModel)
  // resume 没传 model 时沿用原作业的 GPT 模型（仍有效时），免得 Astra 续用时悄悄换成默认的 Sol
  const gptModel =
    target === 'gpt'
      ? input.model !== undefined
        ? gptPickModel(gptProvider, input.model) // 显式传的：不认识就报错，不悄悄换一个
        : typeof resumed === 'string'
          ? resumed
          : gptPickModel(gptProvider, undefined)
      : undefined
  if (gptModel !== undefined && typeof gptModel !== 'string') {
    return { result: `delegate: ${gptModel.error}`, isError: true }
  }
  // agy：模型由这次调用决定（默认 4h）。resume 没传 model 时沿用原作业的模型系列：
  // 只传 effort 就在原系列上换档（4a 续用不会悄悄变成 4h），两者都没传则原样沿用。
  const oldAgyModel = old?.tier === 'agy' && typeof old.model === 'string' && old.model !== '' ? old.model : undefined
  const agyModel =
    target === 'agy'
      ? input.model === undefined && oldAgyModel !== undefined
        ? input.effort === undefined
          ? oldAgyModel
          : agyModelOf(/^gemini-4-(hydrogen|argon|neon|carbon)-/.exec(oldAgyModel)?.[1] ?? oldAgyModel, input.effort)
        : agyModelOf(input.model, input.effort)
      : undefined
  if (agyModel !== undefined && typeof agyModel !== 'string') {
    return { result: `delegate: ${agyModel.error}`, isError: true }
  }
  const resolved = target === 'gpt' || target === 'agy' ? undefined : resolveTier(config, target)
  if (resolved !== undefined && 'error' in resolved) {
    return { result: `delegate: ${resolved.error}`, isError: true }
  }
  // A resume keeps what that agent last ran as, unless this call says otherwise.
  const mode: Mode =
    input.mode === 'read' || input.mode === 'work' ? input.mode : (old?.mode ?? 'read')
  const ptc: Ptc =
    input.ptc === 'only' || input.ptc === 'off' ? input.ptc : (old?.ptc ?? 'only')
  // 额外可读目录：没传就沿用该 agent 上次的；传了（哪怕是空数组）就以传入为准。只在 read + ptc:'only' 时有意义。
  const givenReadPaths = Array.isArray(input.readPaths) ? normalizeReadPaths(input.readPaths) : undefined
  const readPaths = givenReadPaths ?? old?.readPaths ?? []
  const readPathsActive = mode === 'read' && ptc === 'only' && readPaths.length > 0
  const background = input.background === true
  const label =
    target === 'agy'
      ? agyLabel(agyModel as string, { background, work: mode === 'work' })
      : target === 'gpt'
      ? gptLabel(
          gptShownModel(config, gptModel as string, gptSource),
          { background, work: mode === 'work' },
          gptSourceName(config, gptSource),
        )
      : callLabel(config, target, { background, work: mode === 'work' })
  const effort =
    target === 'agy'
      ? undefined // agy 的强度已经编码在模型名里
      : target === 'gpt'
      ? // GPT 最低 medium：不填或传 low 都按 medium 跑
        input.effort === 'high' || input.effort === 'xhigh' || input.effort === 'max'
        ? input.effort
        : input.effort === undefined && (old?.effort === 'high' || old?.effort === 'xhigh' || old?.effort === 'max')
          ? old.effort // resume 没传 effort：沿用原作业的档位
          : 'medium'
      : isEffort(input.effort)
        ? input.effort
        : input.effort === undefined && isEffort(old?.effort)
          ? old?.effort
          : undefined
  const recordedCwd = cwd ?? (await sessionCwd($)) ?? ''
  // resume 换了 mode 时，工具池已按新 mode 重建，但代理的对话历史里还是旧 mode 的说法：
  // 不提醒的话，它会凭记忆认定自己仍是只读、一个工具都不试就回报 blocked。
  const modeSwitch =
    old?.mode === undefined || old.mode === mode
      ? ''
      : mode === 'work'
        ? '【模式切换】从这一轮起你是 work 模式：run_code 可以写文件、改文件、跑命令，之前轮次的只读限制已经解除。不要凭之前的记忆判断权限，以本轮工具实际的返回为准。\n\n'
        : '【模式切换】从这一轮起你是 read 模式：run_code 只读，不能写文件、改文件或跑命令，之前轮次的写权限已经收回。\n\n'
  const common = {
    task: modeSwitch + task,
    mode,
    ...(mode === 'read' ? { ptc: ptc === 'off' ? false : 'only' } : {}),
    ...(readPathsActive ? { readPaths } : {}),
    cwd: cwd ?? (recordedCwd === '' ? undefined : recordedCwd),
    maxTurns: typeof input.maxTurns === 'number' ? input.maxTurns : undefined,
    resume: resumeId === '' ? undefined : resumeId,
  }
  // gpt carries no url/key: the runner asks ensure_cpa.py for them (and starts CPA if it is down).
  // The wire model keeps the provider prefix (CPA routes on it); the job record stores the bare one.
  const job =
    target === 'agy'
      ? { ...common, agy: true, model: agyModel as string }
      : resolved === undefined
      ? { ...common, gpt: true, model: gptWireModel(gptSource, gptModel as string), effort }
      : { ...common, model: resolved.modelId, effort: effort ?? resolved.effort }
  const modelId = target === 'agy' ? String(agyModel) : resolved === undefined ? String(gptModel) : resolved.modelId
  // 开跑前就记下来（status=running），宿主重启后也还能按 agent ID 找回这个代理。
  // 新建任务给一个 UUID 让 runner 用 --session-id 传下去；resume 不传，沿用旧 id。
  const at = Date.now()
  const jobId = nextJobId(background)
  // agy 自己分配会话 id（runner 从 init 事件取回），这里不预先生成。
  const sessionId = resume === '' && target !== 'agy' ? uuid() : undefined
  const record: JobRecord = {
    jobId,
    sessionId: sessionId ?? resumeId,
    tier: target,
    model: modelId,
    ...('effort' in job && typeof job.effort === 'string' ? { effort: job.effort } : {}),
    cwd: recordedCwd,
    mode,
    ptc,
    ...(readPaths.length === 0 ? {} : { readPaths }),
    background,
    status: 'running',
    at,
    summary: summarize(task),
  }
  const owner = await sessionOf($, OWNER_WAIT_MS)
  if (owner !== undefined) record.owner = owner
  else $.ui.log(`delegate: ${jobId} 没拿到会话 id，作业无主：重启后不会自动补发通知`, { to: 'debug' })
  await saveJob($, record)
  await showLive($, jobId)
  const wire: Record<string, unknown> = {
    ...job,
    jobId,
    tier: target,
    // 流式输入：任务作为第一条 user 消息写进去，stdin 保持打开，才能中途插话。
    stream: true,
    // 只有后台作业会停下来请示主会话；前台作业要等人，给它等待时长反而会卡住。
    ...(background ? { askWaitMs: ASK_MS } : {}),
    ...(sessionId === undefined ? {} : { sessionId }),
  }
  if (background) {
    void runBackground($, record, wire)
    const startQuota = target === 'gpt' ? await gptQuotaLine($) : target === 'agy' ? await agyQuotaLine($) : ''

    return {
      result: `[delegate ${target} · ${mode} · 后台任务 ${jobId}] 已启动（agent ${record.sessionId ?? '?'}）。完成后会自动通知你（结果和 agent ID 都在通知里）。期间继续做别的，不要轮询，也不要为同一件事再派一个；要看进度用 delegate_status("${jobId}")，要停用 delegate_cancel("${jobId}")，要补充要求用 delegate_send("${jobId}", "…")。${cwdNote}${startQuota === '' ? '' : `\n${startQuota}`}`,
    }
  }

  running += 1
  $.ui.status(`◆ 委派 ${label} · 运行中`)
  try {
    ownJobs.add(record.jobId)
    const done = await settle($, record, await runJob($, wire)).finally(() => ownJobs.delete(record.jobId))
    // 调用被打断（新消息插进来、用户中止）时模型看到的是“被拒”，这份失败结果它根本收不到：
    // 另外往会话里补一条通知，带上改动摘要，免得它当成没跑起来又派一次。
    if (done.isError === true && /aborted/i.test(record.error ?? '')) {
      // 计时器补一条“被中断”的通知，附改动摘要。
      record.notified = false
      await saveJob($, record).catch(() => undefined)
      notifyGeneration += 1
    }
    return done
  } finally {
    running -= 1
    if (running === 0) $.ui.status(undefined)
  }
}

const settle = async (
  $: EngineInterface,
  record: JobRecord,
  reply: JobReply,
): Promise<{ result: string; isError?: true; askTimeout?: true }> => {
  // 成功分支的 sessionId 可能是流里收集的（runner 会回退到 sid），所以以回复为准，其次才用计划里的 id。
  const sessionId =
    typeof reply.sessionId === 'string' && reply.sessionId !== '' ? reply.sessionId : (record.sessionId ?? '')
  record.sessionId = sessionId === '' ? null : sessionId
  record.status = reply.ok ? 'done' : reply.error === 'cancelled' ? 'cancelled' : 'failed'
  record.endedAt = Date.now()
  if (typeof reply.turns === 'number') record.turns = reply.turns
  if (!reply.ok) record.error = (reply.error ?? reply.text ?? '').slice(0, 300)
  await saveJob($, record)
  const id = record.sessionId ?? ''
  const quotaNote = record.tier === 'gpt' ? await gptQuotaLine($) : record.tier === 'agy' ? await agyQuotaLine($) : ''
  const head = `[delegate ${record.tier} · ${record.mode} · agent ${id === '' ? '?' : id} · ${reply.turns ?? '?'} 轮 · ${Math.round((reply.ms ?? 0) / 1000)} 秒 · ${record.jobId}]${quotaNote === '' ? '' : `\n${quotaNote}`}`
  // GPT 走自定义供应商时默认不显示前缀：runner 报的“实际模型”也照此显示。
  const config = await loadConfig($).catch(() => undefined)
  const note = runnerNote(reply, record.tier === 'gpt' && config !== undefined ? gptPrefixToStrip(config) : '')
  const tail = note === '' ? '' : `\n${note}`
  // DS 每日用量：结束时把这条作业的总量覆盖进账本（反复更新不会重复加）；跨零点仍记在开始那天。
  let usageNote = ''
  if (record.tier === 'flash' || record.tier === 'pro') {
    try {
      await refreshDsUsage($, true)
      await noteDsUsage($, record, partsOf(reply.usageParts), true)
      usageNote = usageWarning(dsToday.total, dsLimit)
    } catch {}
  }
  // 作业结束后还在跑的子进程：成功分支 runner 已经把它写进 text，失败分支的 text 不显示，这里补一句。
  const left = Array.isArray(reply.leftover) ? reply.leftover : []
  const leftoverNote =
    left.length === 0
      ? ''
      : `\n⚠ 有 ${left.length} 个子进程在作业结束后还在运行：${left.map(p => `${p.pid} ${p.name} ${p.cmd}`.trim()).join('，')}，确认没用了就 taskkill //PID <pid> //F`
  const lateNote = undeliveredNote(reply)
  if (!reply.ok) {
    const changes = record.mode === 'work' && reply.error !== 'cancelled' ? await changesIn($, record.cwd, record.at) : ''
    return { result: `${head}\n失败：${reply.error ?? reply.text ?? '未知原因'}${changes}${tail}${leftoverNote}${lateNote}${usageNote === '' ? '' : `\n${usageNote}`}`, isError: true }
  }
  // runner 也把这行写进了 text：去掉它，统一放到截断之后单独一行，免得重复或被截掉。
  const text = lateNote === '' ? (reply.text ?? '') : (reply.text ?? '').split('\n').filter(l => !(l.startsWith('⚠ 有 ') && l.includes(UNDELIVERED_MARK))).join('\n')
  // 请示没等到回复就结束了：通知里点明，别当成正常完成。
  const askNote = reply.askTimeout === true ? ASK_END_NOTE : ''

  return {
    ...(reply.askTimeout === true ? { askTimeout: true as const } : {}),
    result: `${head}\n${askNote}${text.length > MAX_REPLY ? `${text.slice(0, MAX_REPLY)}\n…（已截断）` : text}${tail}${lateNote}${usageNote === '' ? '' : `\n${usageNote}`}`,
  }
}

// 终态通知只由 session.start 起的计时器发（它的 $ 跟会话一样长）：派活钩子的 $ 在钩子返回、
// 调用被打断或热重载之后，prompt.submit 可能不报错却送不进会话，记成已通知就再也补不回来。
// 广播代数：每个会话各记进度，不能让一个会话把别人的唤醒信号清掉。
let notifyGeneration = 0
// 每分钟巡检一次：runner 结束了、或者死了，都由这里收尾和补发，不依赖发起作业的那次调用还活着。
const SWEEP_MS = 60_000
let nextSweepAt = 0
// 本进程正在跑的作业：runner 还没写出 status.json 时也不能当成孤儿。
const ownJobs = new Set<string>()
// 刚派出的作业给 runner 留这么久写出 status.json。
const START_GRACE_MS = 5 * 60_000
const NOTIFY_WINDOW_MS = 2 * 3_600_000

/** 把一条通知送进会话；被钩子 drop 或抛错都算没送到。 */
const deliver = async ($: EngineInterface, text: string): Promise<boolean> => {
  try {
    const entered = await $.prompt.submit({ text })
    if (typeof entered === 'object' && entered !== null && 'drop' in entered) {
      $.ui.log(`delegate: 通知被丢弃：${String((entered as { drop?: unknown }).drop)}`, { to: 'debug' })
      return false
    }
    return true
  } catch (error) {
    if (invalidSession(error)) throw error
    $.ui.log(`delegate: 通知没送出去：${messageOf(error)}`, { to: 'debug' })
    return false
  }
}

/** 终态的说法：以请示结束的不能看起来像正常完成。 */
const endWord = (status: string, askTimeout: boolean): string =>
  status === 'done'
    ? askTimeout
      ? '以请示结束，需要你回复'
      : '完成'
    : status === 'cancelled'
      ? '已取消'
      : status === 'orphaned'
        ? '宿主重启中断'
        : '失败'

const ASK_END_NOTE = '它发了请示、等不到回复就结束了，下面是请示内容。用 resume 把你的决定发给同一个 agent 让它接着做。\n'

/** cwd 下的改动摘要：失败或中止的作业可能已经写了文件。 */
const changesIn = async ($: EngineInterface, cwd: string, since: number): Promise<string> => {
  try {
    // 不用 --porcelain：它的路径总是相对仓库根，cwd 在子目录时拼出来的路径全不存在、mtime 过滤失效。
    // --short 加 relativePaths 的行格式相同，路径相对 cwd（cwd 外的显示成 ../x），直接拼在 cwd 上即可。
    const ran = await $.process.run(
      // status.branch=true 时 --short 会多一行 `## 分支`：关掉，下面也跳过 `## ` 行，免得当成删掉的文件。
      ['git', '-c', 'status.relativePaths=true', '-c', 'core.quotepath=false', '-c', 'color.status=false', '-c', 'status.branch=false', 'status', '--short'],
      { cwd, timeoutMs: 15_000 },
    )
    if (ran.exitCode !== 0) return `\n⚠ 子进程可能已经改了 ${cwd} 下的文件（不是 git 仓库，列不出改动），重派前先自己检查。`
    // 只算作业开始之后改过的：cwd 里别的未提交改动不归它。
    const touched: string[] = []
    for (const line of ran.stdout.split('\n')) {
      if (line.trim() === '' || line.startsWith('## ')) continue
      const name = line.slice(3).replace(/^.* -> /, '').replace(/^"|"$/g, '')
      const stat = await $.fs.stat(`${cwd.replace(/\\/g, '/')}/${name}`).catch(() => undefined)
      // 删掉的文件没法看 mtime：照样列出来。
      if (stat === undefined || stat.mtimeMs >= since) touched.push(line)
    }
    if (touched.length === 0) return `\n${cwd} 里没有作业开始后改过的未提交文件。`
    const more = touched.length > 30 ? `\n…还有 ${touched.length - 30} 处` : ''

    return `\n⚠ 子进程可能已经改了文件：${cwd} 有 ${touched.length} 处未提交改动是作业开始后改的（git status），重派前先看：\n${touched.slice(0, 30).join('\n')}${more}`
  } catch {
    return `\n⚠ 子进程可能已经改了 ${cwd} 下的文件，重派前先看 git status。`
  }
}

// A job started with background: true: it runs on, and says so through a prompt when it ends.
const runBackground = async (
  $: EngineInterface,
  record: JobRecord,
  job: Record<string, unknown>,
): Promise<void> => {
  // 直到 notified=false 存盘之前都留在 ownJobs 里：settle 存了 done 之后还要查额度等好一会儿，
  // 这段时间计时器若把它当成“没通知过”补发一次，之后这里再写 notified=false 就会重发。
  ownJobs.add(record.jobId)
  try {
    const done = await settle($, record, await runJob($, job))
    // 完整结果写进 results/<id>.md，计时器补发通知时照它发。
    try {
      const home = await homeOf($)
      if (home !== undefined) {
        const file = `${home.replace(/\\/g, '/')}/.claude/delegate/results/${record.jobId}.md`
        await $.fs.write(file, done.result)
      }
    } catch {}
    // 交给计时器投递：它用会话级的 $，送不进去会每分钟再试。
    record.notified = false
    await saveJob($, record)
  } catch (error) {
    $.ui.log(`delegate: background job ${record.jobId} failed: ${messageOf(error)}`, { to: 'debug' })
  } finally {
    // 先放出来再推代数：反过来的话那一拍会因为还在 ownJobs 里被跳过，通知要拖到下一次巡检。
    ownJobs.delete(record.jobId)
    notifyGeneration += 1
  }
}

// ---- 作业管理：列出、看进度、取消、插话 -------------------------------------

const jobTools = (): { name: string; description: string; inputSchema: Record<string, unknown> }[] => [
  {
    name: 'delegate_list',
    description:
      '列出最近的 delegate 作业（包括 Claude Code 重启之前的）：作业 id、agent/session id、档位与模型、状态、cwd、开始/结束时间、任务首行摘要。重启后想接着用之前的子代理，先用它找到 agent id，再传给 delegate_flash / delegate_pro / delegate_gpt 的 resume。',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: [...STATUSES, 'all'],
          description:
            '只看某个状态：running 运行中 / done 完成 / failed 失败 / cancelled 已取消 / orphaned 宿主重启后中断（可 resume）；不填就是全部',
        },
        limit: { type: 'number', description: '最多列几条，默认 20' },
      },
    },
  },
  {
    name: 'delegate_status',
    description:
      '看一条作业现在在做什么：状态、轮数、最后用的工具、最后输出、最近的流事件。运行中的作业每处理一条事件就更新一次状态文件，所以随时问都能看到它做到哪了。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: '作业 id（delegate_list 里的那个，如 bg-xxx）' } },
      required: ['id'],
    },
  },
  {
    name: 'delegate_cancel',
    description:
      '取消一条还在运行的作业：runner 看到标记就杀掉子进程树（含本地代理），作业以 ok:false / error:cancelled 结束并留下 agent id，之后可以用那个 id resume 接着做。只按这条作业自己记录的 pid 杀进程。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: '作业 id' } },
      required: ['id'],
    },
  },
  {
    name: 'delegate_send',
    description:
      '给正在跑的作业追加一条消息：不打断正在跑的工具，当前轮结束后它会把这条当作新一轮接着做。用来补要求、纠偏、让它顺带检查别的东西。后台作业发来请示（【请示】）时也用它回复：消息就是它正等着的那条回复，它会在原进程里接着做。已经结束的作业不能插话，改用 resume 把要求写进 task。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '作业 id' },
        message: { type: 'string', description: '要它知道的话（自包含，它看不到你的对话）' },
      },
      required: ['id', 'message'],
    },
  },
]

const describeJobTools = async ($: EngineInterface): Promise<void> => {
  for (const tool of jobTools()) {
    try {
      await $.tool.register(tool)
    } catch (error) {
      $.ui.log(`delegate: tool ${tool.name} not registered: ${messageOf(error)}`, { to: 'debug' })
    }
  }
}

const idOfInput = (input: Record<string, unknown>): string =>
  typeof input.id === 'string' ? input.id.trim() : ''

const noSuchJob = (id: string): { result: string; isError: true } => ({
  result: `delegate: 没有作业 ${id}（delegate_list 看有哪些）。`,
  isError: true,
})

const listAction = async (
  $: EngineInterface,
  input: Record<string, unknown>,
): Promise<{ result: string; isError?: true }> => {
  const filter = typeof input.status === 'string' ? input.status.trim() : ''
  if (filter !== '' && filter !== 'all' && !isStatus(filter)) {
    return { result: `delegate_list: status 只能是 ${STATUSES.join(' / ')} 或 all`, isError: true }
  }
  const limit = typeof input.limit === 'number' ? Math.min(Math.max(Math.trunc(input.limit), 1), 50) : 20
  const all = await listJobs($)
  const root = await rootOf($)
  const live: Record<string, JobStatusFile> = {}
  for (const rec of all) {
    if (rec.status !== 'running' || root === undefined) continue
    const status = await readStatus($, jobDir(root, rec.jobId))
    if (status !== undefined) live[rec.jobId] = status
  }
  const shown = filter === '' || filter === 'all' ? all : all.filter(rec => rec.status === filter)
  const listed = formatList(shown, { now: Date.now(), limit, filter: filter === 'all' ? '' : filter, live })
  // 末尾附一行 DS 今日用量（没有用量又没设上限时是空串，旧输出不变）。
  await refreshDsUsage($, true).catch(() => undefined)
  const dsLine = dsTodayLine()

  return { result: dsLine === '' ? listed : `${listed}\n${dsLine}` }
}

const statusAction = async (
  $: EngineInterface,
  input: Record<string, unknown>,
): Promise<{ result: string; isError?: true }> => {
  const id = idOfInput(input)
  if (id === '') return { result: 'delegate_status 需要 id（delegate_list 里那个作业 id）', isError: true }
  const rec = await loadJob($, id)
  const root = await rootOf($)
  // 传的可能是 agent id：目录按作业 id 拼（runner 写的是 jobs/<jobId>）；没有记录时才退回原输入。
  const dir = root === undefined ? undefined : jobDir(root, rec?.jobId ?? id)
  const status = dir === undefined ? undefined : await readStatus($, dir)
  if (rec === undefined && status === undefined) return noSuchJob(id)
  const result = dir === undefined ? undefined : await readResult($, dir)
  const events = dir === undefined ? [] : await tailEvents($, dir, 8)

  return { result: formatStatus(rec, status, events, result, Date.now()) }
}

const cancelAction = async (
  $: EngineInterface,
  input: Record<string, unknown>,
): Promise<{ result: string; isError?: true }> => {
  const id = idOfInput(input)
  if (id === '') return { result: 'delegate_cancel 需要 id（delegate_list 里那个作业 id）', isError: true }
  const rec = await loadJob($, id)
  if (rec === undefined) return noSuchJob(id)
  if (rec.status !== 'running') {
    const hint = rec.sessionId === null ? '' : `；要接着做就用 resume ${rec.sessionId}`

    return { result: `delegate: ${id} 已经结束了（${statusText(rec.status)}）${hint}`, isError: true }
  }
  const root = await rootOf($)
  if (root === undefined) return { result: 'delegate: 找不到家目录，没法取消', isError: true }
  // 传的可能是 agent id：取消标记要写进 runner 看的 jobs/<jobId>。
  const dir = jobDir(root, rec.jobId)
  try {
    await $.fs.write(`${dir}/cancel`, JSON.stringify({ at: Date.now(), by: 'delegate_cancel' }))
  } catch (error) {
    return { result: `delegate: 写不了取消标记：${messageOf(error)}`, isError: true }
  }
  // runner 每 0.5 秒看一次取消标记；等它自己收尾，等不到再按 status.json 的 pid 兜底。
  let status = await readStatus($, dir)
  const end = Date.now() + 4000
  while (Date.now() < end) {
    if (status !== undefined && (status.phase === 'cancelled' || status.phase === 'done' || status.phase === 'failed')) break
    if (status?.pid !== undefined && !(await isAlive($, status.pid))) break
    await nap($, 400)
    status = await readStatus($, dir)
  }
  const stillAlive = status?.pid !== undefined && (await isAlive($, status.pid))
  let forced = false
  if (stillAlive && pidMatches(status, rec) && status?.pid !== undefined) {
    // 兜底：只杀 status.json 里记的 pid，且开始时间对得上才算这条作业的进程。
    try {
      await $.process.run(['taskkill', '/PID', String(status.pid), '/T', '/F'], { timeoutMs: 20_000 })
      forced = true
    } catch {}
  }
  const sessionId = status?.sessionId ?? rec.sessionId
  if (forced || !stillAlive) {
    rec.status = 'cancelled'
    rec.endedAt = Date.now()
    rec.error = 'cancelled'
    await saveJob($, rec)
  }
  const how = forced ? '（runner 没来得及收尾，已按它记录的 pid 强制结束）' : stillAlive ? '（取消标记已写入，但进程还在，pid 校验不符所以没有强杀）' : ''
  const next =
    sessionId === null
      ? '它没留下 agent id，只能重新派。'
      : `agent ${sessionId} 还在，要接着做就 resume 它（delegate_flash / delegate_pro / delegate_gpt 传 resume: "${sessionId}"），它带着已经做过的内容继续。`

  return {
    result: `[delegate ${rec.jobId} 已取消${how}]\n${next}`,
    ...(stillAlive && !forced ? { isError: true as const } : {}),
  }
}

const sendAction = async (
  $: EngineInterface,
  input: Record<string, unknown>,
): Promise<{ result: string; isError?: true }> => {
  const id = idOfInput(input)
  const message = typeof input.message === 'string' ? input.message.trim() : ''
  if (id === '') return { result: 'delegate_send 需要 id（delegate_list 里那个作业 id）', isError: true }
  if (message === '') return { result: 'delegate_send: message 不能为空', isError: true }
  const rec = await loadJob($, id)
  if (rec === undefined) return noSuchJob(id)
  if (rec.status !== 'running') {
    const hint = rec.sessionId === null ? '' : `；要接着做就用 resume ${rec.sessionId}，把要求写进 task`

    return { result: `delegate: ${id} 已经结束了（${statusText(rec.status)}），插不了话${hint}`, isError: true }
  }
  const root = await rootOf($)
  if (root === undefined) return { result: 'delegate: 找不到家目录，没法送消息', isError: true }
  // 传的可能是 agent id：inbox 要写进 runner 读的 jobs/<jobId>。
  const dir = jobDir(root, rec.jobId)
  const status = await readStatus($, dir)
  if (status !== undefined && status.stream !== true) {
    return {
      result: 'delegate: 这个作业不是流式输入启动的（旧版本），插不了话；用 delegate_cancel 结束它再 resume 把要求写进 task。',
      isError: true,
    }
  }
  // runner 已关了 stdin（正在收尾）：再投进 inbox 也没人读。看 inputClosed，不看 phase。
  if (await inputClosedIn($, dir)) {
    const hint = rec.sessionId === null ? '等它结束后重新派' : `等它结束后用 resume ${rec.sessionId}，把要求写进 task`
    return { result: `delegate: ${rec.jobId} 正在收尾，已经不收插话了；${hint}。`, isError: true }
  }
  const file = `${dir}/inbox/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`
  try {
    await $.fs.write(file, JSON.stringify({ text: message, at: Date.now() }))
  } catch (error) {
    return { result: `delegate: 写不了消息文件：${messageOf(error)}`, isError: true }
  }

  return {
    result: `[delegate ${rec.jobId}] 消息已送到 runner，它会在当前轮结束后把这条当作新一轮处理（不打断正在跑的工具）。用 delegate_status("${rec.jobId}") 看它有没有接上。`,
  }
}

// 重启后补一件事：把“已完成但没通知”的后台作业补发一条，把“还在 running 但进程已经没了”的标成 orphaned。
const notifyDone = async ($: EngineInterface, rec: JobRecord): Promise<boolean> => await deliver($, await doneText($, rec))

/** 后台作业结束通知的正文：计时器补发和回合中途投递共用。 */
const doneText = async ($: EngineInterface, rec: JobRecord): Promise<string> => {
  const root = await rootOf($)
  const dir = root === undefined ? undefined : jobDir(root, rec.jobId)
  const result = dir === undefined ? undefined : await readResult($, dir)
  const status = dir === undefined ? undefined : await readStatus($, dir)
  const text = result?.text ?? status?.lastText ?? result?.error ?? ''
  const agent = result?.sessionId ?? rec.sessionId
  const askTimeout = (result as { askTimeout?: unknown } | undefined)?.askTimeout === true
  // 后台作业结束时已把完整结果（带头行和额度）写进 results/<id>.md：有就照它发。
  const home = await homeOf($).catch(() => undefined)
  const file = home === undefined ? undefined : `${home.replace(/\\/g, '/')}/.claude/delegate/results/${rec.jobId}.md`
  const saved = file === undefined ? undefined : await $.fs.read(file).then(r => (typeof r === 'string' ? r : String((r as { text?: unknown }).text ?? ''))).catch(() => undefined)
  const full = saved !== undefined && saved !== '' ? saved : text
  const body = full.length > BG_INLINE ? `${full.slice(0, BG_INLINE)}\n…（已截断）` : full
  const where = saved !== undefined && saved !== '' ? `\n完整结果：${file}` : ''
  // 给人看的模型名：GPT 走自定义供应商时默认不带前缀。
  const config = await loadConfig($).catch(() => undefined)
  const model = rec.model === '' ? '' : rec.tier === 'gpt' && config !== undefined ? gptShownModel(config, rec.model) : rec.model
  const title = rec.background
    ? `【delegate 后台任务 ${rec.jobId} ${endWord(rec.status, askTimeout)}】`
    : `【delegate 前台作业 ${rec.jobId} 被中断】这次调用虽然显示被拒或中断，作业其实已经跑过一段（现已停止）。`
  const head = `${title}\n[agent ${agent ?? '?'} · ${rec.turns ?? '?'} 轮 · ${rec.tier} / ${model === '' ? '?' : model} · ${rec.mode}]`
  const next = agent === null || agent === undefined ? '' : `\n要接着做就用 resume ${agent}`
  const changes =
    rec.mode === 'work' && (rec.status === 'failed' || rec.status === 'orphaned') && !(saved ?? '').includes('git status') ? await changesIn($, rec.cwd, rec.at) : ''
  const lead = saved !== undefined && saved !== '' ? '' : askTimeout ? ASK_END_NOTE : ''

  return `${saved !== undefined && saved !== '' ? `【delegate 后台任务 ${rec.jobId} ${endWord(rec.status, askTimeout)}】` : head}\n${lead}${body}${changes}${where}${next}`
}

// 只让同一会话的补发单飞，A 等待 submit 时不能挡住 B。
// prompt.submit 可能永远不返回：卡住超过 STUCK_MS 的那次不再挡路（claimJob 已先记已通知，不会重发同一条）。
const STUCK_MS = 15 * 60_000
const recovering = new Map<string, { promise: Promise<boolean>; at: number }>()
const recoveryRunning = (me: string): boolean => {
  const current = recovering.get(me)
  return current !== undefined && Date.now() - current.at < STUCK_MS
}
const recoverJobs = async ($: EngineInterface, me: string): Promise<boolean> => {
  const current = recovering.get(me)
  if (current !== undefined && Date.now() - current.at < STUCK_MS) return await current.promise
  const recovery = recoverOnce($, me).finally(() => {
    if (recovering.get(me)?.promise === recovery) recovering.delete(me)
  })
  recovering.set(me, { promise: recovery, at: Date.now() })
  return await recovery
}

type DeliveryState = { pending: boolean; generation: number; nextNotifyAt: number }
// 不等 submit 返回：面板刷新、别的会话、之后的请示都不该被它挡住。
// 会话回合进行中（有工具批次、还没 Stop）时，计时器不抢着认领：认领后 submit 要等回合结束才送达，
// 回合中途的 PostToolBatch 就再也看不到这条作业。留给 PostToolBatch 带进本回合；Stop 后计时器照常补发。
// 超过 TURN_BUSY_MS 没有新的工具批次就视为回合已停（Stop 漏发也不会永远压住通知）。
const TURN_BUSY_MS = 10 * 60_000
const turnBusyUntil = new Map<string, number>()
const kickRecovery = ($: EngineInterface, me: string, state: DeliveryState, fail: (error: unknown) => void): void => {
  if (Date.now() < (turnBusyUntil.get(me) ?? 0)) return
  if (recoveryRunning(me)) return
  state.pending = false
  const retry = (): void => {
    state.pending = true
    state.nextNotifyAt = Date.now() + SWEEP_MS
  }
  void recoverJobs($, me).then(ok => {
    if (!ok) retry()
  }, error => {
    retry()
    fail(error)
  })
}

// 运行中结束、明确记了没送达（notified: false）的后台作业放宽到一天：投递路径停过几小时（实测 16:00→21:04），
// 按两小时算会在恢复时被当成历史永久跳过。孤儿和别的仍按两小时，免得重启时刷出旧作业。
const UNSENT_WINDOW_MS = 24 * 3_600_000
/**
 * 兜底：投递计时器停了或卡住时（只有 session.start 能重建它，工具调用的 $ 发不了可靠的 submit），
 * 本会话结束超过 LATE_MS 仍没送达的后台作业，随下一次 delegate 工具调用的结果带回去。先记成已通知再附上，不会和计时器重发。
 */
const LATE_MS = 5 * 60_000
const unsentNotes = async ($: EngineInterface): Promise<string> => {
  try {
    const me = await sessionOf($, SESSION_ID_WAIT_MS, false)
    if (me === undefined) return ''
    const late = (await listJobs($))
      .filter(r => r.owner === me && r.background && r.notified === false && r.status !== 'running' && freshNotice(r) && Date.now() - (r.endedAt ?? r.at) > LATE_MS)
      .slice(0, 3)
    const home = late.length === 0 ? undefined : await homeOf($).catch(() => undefined)
    const parts: string[] = []
    for (const rec of late) {
      const latest = await loadJob($, rec.jobId)
      if (latest === undefined || latest.notified !== false) continue
      latest.notified = true
      if (!(await claimJob($, latest))) continue
      const file = home === undefined ? undefined : `${home.replace(/\\/g, '/')}/.claude/delegate/results/${rec.jobId}.md`
      const saved = file === undefined ? '' : await $.fs.read(file).then(r => (typeof r === 'string' ? r : String((r as { text?: unknown }).text ?? ''))).catch(() => '')
      const body = saved.length > 1_500 ? `${saved.slice(0, 1_500)}\n…（已截断）` : saved
      parts.push(`【delegate 后台任务 ${rec.jobId} ${endWord(rec.status, false)}：完成通知没送到，补在这里】（agent ${latest.sessionId ?? '?'}）\n${body === '' ? `用 delegate_status("${rec.jobId}") 看结果。` : body}${file === undefined || saved === '' ? '' : `\n完整结果：${file}`}`)
    }
    return parts.length === 0 ? '' : `\n\n${parts.join('\n\n')}`
  } catch {
    return ''
  }
}
const withUnsent = async <T,>($: EngineInterface, out: T): Promise<T> => {
  const extra = await unsentNotes($)
  if (extra === '' || typeof out !== 'object' || out === null || typeof (out as { result?: unknown }).result !== 'string') return out
  return { ...out, result: (out as unknown as { result: string }).result + extra }
}
const freshNotice = (r: JobRecord): boolean =>
  Date.now() - (r.endedAt ?? r.at) < (r.background && r.notified === false && r.status !== 'orphaned' ? UNSENT_WINDOW_MS : NOTIFY_WINDOW_MS)
// 只有不含 submit 的磁盘维护共享单飞，避免两会话同时收尾同一记录、覆盖 notified。
let collectingRecovery: Promise<JobRecord[]> | undefined
const collectRecovery = async ($: EngineInterface): Promise<JobRecord[]> => {
  if (collectingRecovery !== undefined) return copyJobs(await collectingRecovery)
  const work = collectRecoveryOnce($).finally(() => {
    if (collectingRecovery === work) collectingRecovery = undefined
  })
  collectingRecovery = work
  return copyJobs(await work)
}
const collectRecoveryOnce = async ($: EngineInterface): Promise<JobRecord[]> => {
  const records = await listJobs($)
  if (records.length === 0) return []
  const root = await rootOf($)
  const pending: JobRecord[] = []
  for (const rec of records) {
    // 本进程还在收尾的作业（已存 done、但结果文件或 notified=false 还没写完）由 runBackground 交接，巡检不碰。
    if (ownJobs.has(rec.jobId)) continue
    if (rec.status === 'running') {
      const status = root === undefined ? undefined : await readStatus($, jobDir(root, rec.jobId))
      // 还没有 pid 的新作业：runner 可能只是还没写出 status.json。
      if (status?.pid === undefined && Date.now() - rec.at < START_GRACE_MS) continue
      // 状态文件刚刷新过、或进程查不出死活：都不判孤儿，下一轮再看（误判会让人 resume 出第二个 runner）。
      if (recentlyUpdated(status)) continue
      const alive = status?.pid === undefined ? 'dead' : await liveness($, status.pid)
      if (alive !== 'dead') continue
      const result = root === undefined ? undefined : await readResult($, jobDir(root, rec.jobId))
      if (result !== undefined) {
        // runner 在宿主死后自己跑完了：按它留下的 result.json 收尾，再补一条通知。
        rec.status = result.ok ? 'done' : result.error === 'cancelled' ? 'cancelled' : 'failed'
        rec.endedAt = status?.endedAt ?? status?.updatedAt ?? Date.now()
        if (typeof result.turns === 'number') rec.turns = result.turns
        if (typeof result.sessionId === 'string' && result.sessionId !== '') rec.sessionId = result.sessionId
        if (!result.ok) rec.error = (result.error ?? '').slice(0, 300)
        await saveJob($, rec)
        if (rec.background) pending.push(rec)
      } else {
        // 宿主重启把 runner 带走了（或者它自己崩了）：还能 resume，标出来别当成还在跑。
        rec.status = 'orphaned'
        rec.endedAt = status?.updatedAt ?? status?.endedAt ?? Date.now()
        // 很久以前就停了的不再推送：只当场记成已通知，免得每次重启把历史孤儿作业刷一遍。
        if (!freshNotice(rec)) rec.notified = true
        await saveJob($, rec)
        if (rec.background && rec.notified !== true) pending.push(rec)
      }
    } else if (
      // 后台作业没通知过就补；前台作业只补被中断的（结束时显式记了 notified: false）。
      (rec.background ? rec.notified !== true : rec.notified === false) &&
      (rec.status === 'done' || rec.status === 'failed' || rec.status === 'cancelled' || rec.status === 'orphaned')
    ) {
      pending.push(rec)
    }
  }
  return pending
}

const recoverOnce = async ($: EngineInterface, me: string): Promise<boolean> => {
  const pending = await collectRecovery($)
  // 别的会话派的作业不在这里补发：那边恢复时自己会补。
  // 无主作业（派活时没拿到会话 id）也不补：否则谁先恢复就发给谁，会投到无关会话里；它们仍在面板「全部会话」里可见。
  let allSent = true
  for (const rec of pending.filter(r => r.owner === me && freshNotice(r)).slice(0, 5)) {
    try {
      // 发之前按 store 里的最新记录再确认一次：别处可能刚通知过。
      const latest = await loadJob($, rec.jobId)
      if (latest?.notified === true) continue
      // 先记成已通知再发：prompt.submit 要等会话空闲才返回，其间热重载会让这个 $ 失效，
      // 事后再记就写不进去，新实例会把同一条再发一遍。记不进去就不发，交给新实例。
      rec.notified = true
      if (!(await claimJob($, rec))) {
        allSent = false
        continue
      }
      // 不等 submit 返回：它的 promise 不可靠（实测 compact 换窗口时提示 22:50:44 已送进会话，promise 却一直不返回），
      // 等它会把这条会话之后的补发全挡在单飞后面（bg-mwlacewg-4 晚了整整一个 STUCK_MS）。
      // 已先占位，不会重发；送不进去才回滚成未通知，下一次巡检再补。
      const unclaim = async (why: string): Promise<void> => {
        rec.notified = false
        await saveJob($, rec).catch(() => undefined)
        try { $.ui.log(`delegate: 补发 ${rec.jobId} 的通知没送到：${why}`, { to: 'debug' }) } catch {}
      }
      void notifyDone($, rec).then(
        ok => (ok ? undefined : unclaim('被丢弃或失败')),
        error => unclaim(messageOf(error)),
      )
    } catch (error) {
      allSent = false
      rec.notified = false
      await saveJob($, rec).catch(() => undefined)
      if (invalidSession(error)) throw error
      $.ui.log(`delegate: 补发 ${rec.jobId} 的通知失败：${messageOf(error)}`, { to: 'debug' })
    }
  }

  return allSent
}

// ── 实时面板：左边作业列表，右边选中作业的进度、事件流、插话和取消 ──
const LIVE = 'delegate-live'
const liveSelAtom = atom({ plugin: 'delegate', key: 'liveSel' } as const, '')
const liveMsgAtom = atom({ plugin: 'delegate', key: 'liveMsg' } as const, '')
const liveNoteAtom = atom({ plugin: 'delegate', key: 'liveNote' } as const, '')
const liveTickAtom = atom({ plugin: 'delegate', key: 'liveTick' } as const, 0)
const liveMoreAtom = atom({ plugin: 'delegate', key: 'liveMore' } as const, false)
const liveAllAtom = atom({ plugin: 'delegate', key: 'liveAll' } as const, false)
// 事件区翻页：往前翻了几页（0 = 最新一页，跟着新事件走）
const livePageAtom = atom({ plugin: 'delegate', key: 'livePage' } as const, 0)
const PAGE = 12
const ROW_PICKED = '#2e2e2e'
const clip = (t: string, n: number): string => (t.length > n ? `${t.slice(0, n - 1)}…` : t)
const ROW_HOVER = '#252525'
let liveTimer: { cancel: () => void } | undefined
// 绘制闸门：上一次画还没结束时，计时器触发的重绘只记一个待刷新，画完再补画一次（见 Pane 的渲染）。
const liveGate = createDrawGate()
let livePendingTimer: { cancel: () => void } | undefined
// 上一次画成功的树：这次画出错就把它原样画出来，顶部加一行错误，别让面板变成空白。
let lastLiveTree: RenderElement | undefined
// 计时器/额度触发的重绘都走这里；用户点击走 update(...)，不经过闸门，不会被合并掉。
const requestRedraw = async ($: EngineInterface): Promise<void> => {
  if (!liveGate.request()) return
  await update($, liveTickAtom, n => n + 1)
}
// 画完了：有排队的刷新就补画一次。下一拍再 update——绘制路径里不许 set state。
const schedulePendingDraw = ($: EngineInterface): void => {
  if (livePendingTimer !== undefined) return
  try {
    livePendingTimer = $.clock.after(0, () => {
      livePendingTimer = undefined
      if (!liveGate.consume()) return
      void requestRedraw($).catch(() => undefined)
    })
  } catch {
    livePendingTimer = undefined // 没有时钟（测试环境）：待刷新标记留着，下个计时器周期顺带画
  }
}

// GPT 额度：面板重绘时顺带查，一分钟最多一次；查完 tick 一下让面板重画。
const QUOTA_TTL = 60_000
let quota: GptQuota | undefined
let quotaAt = 0
let quotaPending = false
// 自定义供应商没有订阅额度：改用它的 new-api 用量接口（key 在 cpa-admin 脚本内部读，绝不返回）。
let gptUsedCents: number | undefined
const refreshGptUsage = async ($: EngineInterface): Promise<void> => {
  const config = await loadConfig($).catch(() => undefined)
  const source = config === undefined ? '' : gptSourceOf(config)
  if (source === '') {
    gptUsedCents = undefined

    return
  }
  try {
    const reply = await admin($, 'gpt-usage', { id: source })
    gptUsedCents = typeof reply.usedCents === 'number' ? reply.usedCents : undefined
  } catch {
    gptUsedCents = undefined // 上游不支持就不显示，不打扰
  }
}

// 缓存保活：自定义来源的 GPT 作业结束后，守护会定时把最后一次请求重放一次，保住中转站的提示缓存。
// 面板只显示守护自己记的数（会话数、今日重放、花费）和一个开关，读不到就整块不显示。
type KeepaliveStatus = {
  ok: boolean
  enabled: boolean
  sessions: number
  replaysToday: number
  costToday: number
  intervalMinutes: number
  minTokens: number
  maxHours: number
}
let keepaliveInfo: KeepaliveStatus | undefined
let keepalivePending = false
const refreshKeepalive = async ($: EngineInterface): Promise<void> => {
  if (keepalivePending) return
  keepalivePending = true
  try {
    const ran = await $.process.run(['node', `${$.plugin.root}/scripts/keepalive.mjs`, '--status'], { timeoutMs: 20_000 })
    const line = ran.stdout.trim().split('\n').at(-1) ?? ''
    const parsed = JSON.parse(line) as KeepaliveStatus
    keepaliveInfo = parsed?.ok === true ? parsed : undefined
  } catch {
    keepaliveInfo = undefined
  } finally {
    keepalivePending = false
  }
}
const setKeepaliveEnabled = async ($: EngineInterface, on: boolean): Promise<void> => {
  await $.process.run(['node', `${$.plugin.root}/scripts/keepalive.mjs`, '--set-enabled', on ? 'on' : 'off'], { timeoutMs: 20_000 })
  await refreshKeepalive($)
}

const refreshQuota = async ($: EngineInterface, force = false): Promise<void> => {
  if (quotaPending || (!force && Date.now() - quotaAt < QUOTA_TTL)) return
  // 走自定义供应商时不查订阅额度（也不显示旧的读数）。
  const config = await loadConfig($).catch(() => undefined)
  if (config !== undefined && gptSourceOf(config) !== '') {
    const had = quota !== undefined
    quota = undefined
    quotaAt = Date.now()
    if (had) await requestRedraw($)

    return
  }
  quotaPending = true
  try {
    const ran = await $.process.run(['node', `${$.plugin.root}/scripts/gpt-quota.mjs`], { timeoutMs: 30_000 })
    const line = ran.stdout.trim().split('\n').at(-1) ?? ''
    try {
      quota = normalizeQuota(JSON.parse(line))
    } catch {
      quota = { ok: false, error: ran.stderr.trim().slice(0, 120) || '额度脚本没有输出' }
    }
  } catch (error) {
    quota = { ok: false, error: messageOf(error).slice(0, 120) }
  } finally {
    quotaAt = Date.now()
    quotaPending = false
  }
  await requestRedraw($)
}

// AGY（Antigravity 订阅）额度：scripts/agy-quota.mjs 跑官方 agy 的 /usage（不耗 token），形状同 GPT 额度。
// 每次要起一个 agy 进程，TTL 比 GPT 长一些。
const AGY_QUOTA_TTL = 120_000
let agyQuota: GptQuota | undefined
let agyQuotaAt = 0
let agyQuotaPending = false
// 登录失效时 agy 每次启动都会弹出登录窗口：认过一次失效后停掉自动刷新，
// 只在用户点刷新或真正派 agy 作业（force）时再试，登录恢复后自然接上。
const agyAuthFailed = (q: GptQuota | undefined): boolean =>
  q !== undefined && !q.ok && /401|UNAUTHENTICATED|unauthori[sz]ed|credential|login|登录|ETIMEDOUT|超时/i.test(q.error)
const refreshAgyQuota = async ($: EngineInterface, force = false): Promise<void> => {
  if (agyQuotaPending || (!force && (agyAuthFailed(agyQuota) || Date.now() - agyQuotaAt < AGY_QUOTA_TTL))) return
  agyQuotaPending = true
  try {
    const ran = await $.process.run(['node', `${$.plugin.root}/scripts/agy-quota.mjs`, `--max-age=${force ? 15_000 : AGY_QUOTA_TTL}`], { timeoutMs: 90_000 })
    const line = ran.stdout.trim().split('\n').at(-1) ?? ''
    try {
      agyQuota = normalizeQuota(JSON.parse(line))
    } catch {
      agyQuota = { ok: false, error: ran.stderr.trim().slice(0, 120) || '额度脚本没有输出' }
    }
  } catch (error) {
    agyQuota = { ok: false, error: messageOf(error).slice(0, 120) }
  } finally {
    agyQuotaAt = Date.now()
    agyQuotaPending = false
  }
  await requestRedraw($)
}

/** 一行额度文字（作业返回末尾用）：每个窗口剩多少、多久后重置。 */
const quotaText = (name: string, q: GptQuota | undefined): string => {
  if (q === undefined) return ''
  if (!q.ok) return `[${name} 额度查询失败：${q.error}]`
  const now = Date.now()
  const parts = q.windows.map(w => `${w.label}剩 ${Math.round(100 - w.used)}%${w.resetAt === undefined ? '' : `，${resetIn(w.resetAt, now)}`}`)
  return `[${name} 额度：${parts.join(' · ')}${q.limitReached ? '；有窗口已用完' : ''}]`
}

const agyQuotaLine = async ($: EngineInterface): Promise<string> => {
  if (Date.now() - agyQuotaAt > 15_000) await refreshAgyQuota($, true)
  return quotaText('AGY', agyQuota)
}

// GPT 作业结束时附上订阅额度，方便主会话决定还能不能接着派 GPT。15 秒内查过就复用。
const gptQuotaLine = async ($: EngineInterface): Promise<string> => {
  // 自定义供应商按自己的账单走，没有订阅窗口可报。
  const config = await loadConfig($).catch(() => undefined)
  if (config !== undefined && gptSourceOf(config) !== '') return ''
  if (Date.now() - quotaAt > 15_000) await refreshQuota($, true)
  if (quota === undefined) return ''
  if (!quota.ok) return `[GPT 额度查询失败：${quota.error}]`
  const now = Date.now()
  const at = (t: number): string => {
    const d = new Date(t)
    const p = (n: number): string => String(n).padStart(2, '0')
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
  }
  const parts = quota.windows.map(w => {
    const reset = w.resetAt === undefined ? '' : `，${resetIn(w.resetAt, now)}（${at(w.resetAt)}）`
    return `${w.label}剩 ${Math.round(100 - w.used)}%${reset}`
  })
  const stale = quota.source === 'cached' ? `；缓存值，${Math.round((now - quota.at) / 60_000)} 分钟前` : ''

  return `[GPT 额度：${parts.join(' · ')}${quota.limitReached ? '；已触顶' : ''}${stale}]`
}

const AGENT_TAG: Record<Agent, { text: string; color: string; bg: string }> = {
  flash: { text: 'DS flash', color: '#6cb6ff', bg: '#132e4a' },
  pro: { text: 'DS pro', color: '#a8a2ff', bg: '#2a2556' },
  gpt: { text: 'GPT', color: '#4ac26b', bg: '#14331f' },
  agy: { text: 'AGY', color: '#f2a65a', bg: '#3d2a14' },
}
const DOT: Record<JobRecord['status'], { glyph: string; color: string }> = {
  running: { glyph: '●', color: 'suggestion' },
  done: { glyph: '●', color: 'success' },
  failed: { glyph: '●', color: 'error' },
  cancelled: { glyph: '○', color: 'inactive' },
  orphaned: { glyph: '◌', color: 'warning' },
}

// 已经通知过主会话的请示：作业 id → 上次通知过的 seq（同一次请示只播报一次）。
const askNotified = new Map<string, number>()

/** 等回复的时长写成“几分钟”，没记就当 30 分钟。 */
const askMinutesOf = (st: JobStatusFile | undefined): number => {
  const ms = st?.askWaitMs
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return 30

  return Math.max(1, Math.round(ms / 60_000))
}

// 后台作业在请示主会话：phase 是 asking 且 seq 比上次通知过的大，就发一条 prompt。
// 只读 status.json，不碰 inbox——inbox 只由 runner 的轮询取走，两边同时 drain 会丢消息。
const notifyAsks = async (
  $: EngineInterface,
  running: readonly JobRecord[],
  statuses: Record<string, JobStatusFile>,
): Promise<void> => {
  for (const rec of running) {
    const st = statuses[rec.jobId]
    const ask = st?.phase === 'asking' ? st.ask : undefined
    if (ask === undefined || ask.seq <= (askNotified.get(rec.jobId) ?? 0)) continue
    const agent = st?.sessionId ?? rec.sessionId ?? '?'
    const body = ask.text.trim() === '' ? '（请示内容为空，用 delegate_status 看它的进度）' : ask.text.trim()
    // 先占位，submit 等待期间的新计时器也不能重复发同一 seq；失败才回滚。
    const previous = askNotified.get(rec.jobId)
    askNotified.set(rec.jobId, ask.seq)
    // 同补发：不等 submit 返回，占位后发出去，送不进去再回滚，后面的请示不被一条卡住的挡住。
    const rollback = (): void => {
      if (askNotified.get(rec.jobId) === ask.seq) {
        if (previous === undefined) askNotified.delete(rec.jobId)
        else askNotified.set(rec.jobId, previous)
      }
    }
    void deliver($, `【delegate 后台任务 ${rec.jobId} 请示】（agent ${agent}）\n${body}\n用 delegate_send("${rec.jobId}", "你的决定") 回复，它会在原进程里接着做；${askMinutesOf(st)} 分钟内没有回复，它会结束，之后可以用 resume 续做。`).then(
      sent => { if (!sent) rollback() },
      () => rollback(),
    )
  }
}

// 每 2 秒看一眼：面板开着、有作业在跑、且作业状态确实变了才重绘；作业刚停时再画一次收尾。
// 不能无条件每秒重绘：宿主里每次读取都要跨进程，一次绘制可能超过 1 秒，会被下一次重绘打断，面板永远画不出来。
// 面板/额度仍只有一条刷新路径，投递则每个 session.start 各起一条。
let liveWasRunning = false
let liveBusy = false
let liveSig = ''
// 计时器早退用的两个廉价信号，全在内存里，不读 store：
// liveJobsRunning —— store 里有没有作业在跑（派活时 saveJob 置真，listJobs 每次读完按结果置位）；
// livePaneOpen —— 实时面板开着吗（showLive、绘制 Pane 时置真，轮询问 panes() 时收回）。
// 两个都是假时，2 秒一次的计时器只做登录/额度这几个便宜刷新，不再调 listJobs（它要读整份 store 文件）。
let liveJobsRunning = false
let livePaneOpen = false
const paneOpen = async ($: EngineInterface): Promise<boolean> => {
  try {
    return (await $.ui.panes()).some(p => p.id === LIVE)
  } catch {
    return livePaneOpen // 问不出来就沿用上一轮的判断，别把面板刷新停掉
  }
}
// Map 只存控制器，不存 $（宿主不允许把 $ 当普通值保存）。
type DeliveryTimer = { serial: number; cancel: () => void }
const deliveryTimers = new Map<string, DeliveryTimer>()
// 每个会话正在播报请示的开始时间（单飞，卡住超过 STUCK_MS 让下一次接上）。
const askingFor = new Map<string, number>()
let deliverySerial = 0
const ensureLiveTimer = ($: EngineInterface): void => {
  let timer: { cancel: () => void } | undefined
  let stopped = false
  let busy = false
  let registeredId: string | undefined
  const state: DeliveryState = { pending: true, generation: notifyGeneration, nextNotifyAt: 0 }
  const control: DeliveryTimer = { serial: ++deliverySerial, cancel: () => {
    stopped = true
    try { timer?.cancel() } catch {}
    if (liveTimer === timer) liveTimer = undefined
    if (registeredId !== undefined && deliveryTimers.get(registeredId) === control) deliveryTimers.delete(registeredId)
  } }
  const fail = (error: unknown): void => {
    // 文案像“会话失效”不等于真失效（别的读写报的错也可能带 closed/ended）：误取消后这条会话再也没有投递，
    // 直到下一次 session.start。先问一次会话 id，问不到才停。
    if (invalidSession(error)) {
      void sessionOf($, 1_000, false).then(
        id => {
          if (id === undefined) control.cancel()
          else try { $.ui.log(`delegate: 投递计时遇到像失效的错误，但会话还在，继续：${messageOf(error)}`, { to: 'debug' }) } catch { control.cancel() }
        },
        () => control.cancel(),
      )
    } else {
      try { $.ui.log(`delegate: 投递计时出错：${messageOf(error)}`, { to: 'debug' }) } catch { control.cancel() }
    }
  }
  const deliverTick = (): void => {
    if (stopped || busy) return
    busy = true
    void (async () => {
      // 每拍重新取；启动时可能尚无 id，绝不能把 fallback id 固定在闭包里。
      const me = await sessionOf($, SESSION_ID_WAIT_MS, false)
      if (me === undefined || stopped) return
      if (registeredId !== me) {
        const previous = deliveryTimers.get(me)
        // 较早启动的异步取 id 不能反过来取消较新的计时器。
        if (previous !== undefined && previous.serial > control.serial) { control.cancel(); return }
        previous?.cancel()
        if (registeredId !== undefined && deliveryTimers.get(registeredId) === control) deliveryTimers.delete(registeredId)
        registeredId = me
        deliveryTimers.set(me, control)
      }
      if (Date.now() >= nextSweepAt) {
        nextSweepAt = Date.now() + SWEEP_MS
        notifyGeneration += 1
      }
      if (state.generation !== notifyGeneration) {
        state.generation = notifyGeneration
        state.pending = true
        state.nextNotifyAt = 0
      }
      if (state.pending && Date.now() >= state.nextNotifyAt) kickRecovery($, me, state, fail)
      if (!liveJobsRunning) return
      const all = await listJobs($)
      for (const rec of all) if (rec.status !== 'running') askNotified.delete(rec.jobId)
      const running = all.filter(r => r.status === 'running' && r.owner === me)
      const root = await rootOf($)
      const statuses: Record<string, JobStatusFile> = {}
      for (const rec of running) {
        const st = root === undefined ? undefined : await readStatus($, jobDir(root, rec.jobId))
        if (st !== undefined) statuses[rec.jobId] = st
      }
      // 不在这里等 submit：它要等会话空闲，卡住时 busy 一直为真，之后的补发也全被跳过。
      const asking = askingFor.get(me)
      if (!stopped && (asking === undefined || Date.now() - asking > STUCK_MS)) {
        const stamp = Date.now()
        askingFor.set(me, stamp)
        void notifyAsks($, running, statuses).catch(fail).finally(() => { if (askingFor.get(me) === stamp) askingFor.delete(me) })
      }
    })().catch(fail).finally(() => { busy = false })
  }
  const panelTick = (): void => {
    if (stopped) return
    if (liveTimer === undefined) liveTimer = timer
    if (liveTimer !== timer || liveBusy) return
    liveBusy = true
    void (async () => {
      await pollLogin($)
      // 闲着时也按 TTL 刷新 GPT 额度，按钮栏才不会停在旧读数上（refreshQuota 自己会触发重绘）。
      await refreshQuota($)
      await refreshAgyQuota($)
      // 面板没开、本进程也没有作业在跑：这一轮不读 store。新派的作业 saveJob 会置 liveJobsRunning，
      // 打开面板会置 livePaneOpen，下一轮自动接上，不用重建计时器。
      if (!liveJobsRunning && !livePaneOpen) return
      const all = await listJobs($)
      const running = all.filter(r => r.status === 'running')
      // 作业结束了就不再惦记它的请示。
      for (const r of all) if (r.status !== 'running') askNotified.delete(r.jobId)
      // 面板开着就一直刷新；这里同时把上一轮的判断收回（面板关了下一轮开头就早退）。
      livePaneOpen = await paneOpen($)
      if (running.length === 0 && !liveWasRunning) return
      const stopped = running.length === 0
      liveWasRunning = !stopped
      const root = await rootOf($)
      const statuses: Record<string, JobStatusFile> = {}
      for (const r of running) {
        const st = root === undefined ? undefined : await readStatus($, jobDir(root, r.jobId))
        if (st !== undefined) statuses[r.jobId] = st
      }
      // DS 今日用量：先按 TTL 合并别的会话的账本，再把运行中作业的最新总量覆盖进去（同一作业不会重复加）。
      await refreshDsUsage($)
      for (const r of running) {
        const parts = r.tier === 'gpt' || r.tier === 'agy' ? undefined : partsOf(statuses[r.jobId]?.usage)
        if (parts !== undefined) await noteDsUsage($, r, parts, false)
      }
      if (!stopped && !livePaneOpen) return
      let sig = ''
      for (const r of running) {
        const st = statuses[r.jobId]
        sig += `${r.jobId}:${st?.turns ?? 0};`
      }
      // 不用 updatedAt：流式作业每个事件都改它，会 2 秒重绘一次；绘制慢于 2 秒时次次被打断，面板一直空白。
      // 轮数变了才重绘，耗时显示最多 10 秒刷新一次。
      sig += String(Math.floor(Date.now() / 10_000))
      if (!stopped && sig === liveSig) return
      liveSig = sig
      await requestRedraw($)
    })().catch(fail).finally(() => { liveBusy = false })
  }
  try {
    timer = $.clock.every(2000, () => {
      deliverTick()
      panelTick()
    })
    if (liveTimer === undefined) liveTimer = timer
  } catch (error) { fail(error) }
  // 保留启动时的孤儿维护（即使尚无会话 id），它不含通知投递。
  void collectRecovery($).catch(fail)
  deliverTick()
}

// 会话的界面通道坏掉时 $.ui.open 会一直不返回，派活也跟着卡住：限时 2 秒，到点就不等面板。
const SHOW_LIVE_WAIT_MS = 2_000
const showLive = async ($: EngineInterface, jobId?: string): Promise<void> => {
  livePaneOpen = true // 面板要开了：计时器从下一轮起继续读 store（面板得跟着刷新）
  const open = (async () => {
    try {
      if (jobId !== undefined) await update($, liveSelAtom, () => jobId)
      await $.ui.open({ id: LIVE, title: '委派任务' })
    } catch (error) {
      $.ui.log(`delegate: 实时面板打不开：${messageOf(error)}`, { to: 'debug' })
    }
  })()
  let timer: { cancel: () => void } | undefined
  try {
    await Promise.race([
      open,
      new Promise<void>(resolve => {
        try {
          timer = $.clock.after(SHOW_LIVE_WAIT_MS, () => {
            $.ui.log('delegate: 实时面板 2 秒没打开，先不等它', { to: 'debug' })
            resolve()
          })
        } catch {
          // 没有时钟（测试环境）就只等 open 本身。
        }
      }),
    ])
  } finally {
    timer?.cancel()
  }
}

// runner 在 events.jsonl 超过 512KB 时把它轮转成 events.1.jsonl：先读旧的再读新的，列表才不会在轮转时清空。
const readEventLines = async ($: EngineInterface, dir: string): Promise<string[]> => {
  const view = await readEventView($, dir)

  return view.lines
}

const liveSendAction = async ($: EngineInterface, id: string): Promise<void> => {
  const text = (await read($, liveMsgAtom)).trim()
  if (text === '') {
    await update($, liveNoteAtom, () => '先写一句要说的话')

    return
  }
  const out = await sendAction($, { id, message: text })
  await update($, liveMsgAtom, () => '')
  await update($, liveNoteAtom, () =>
    out.isError === true ? out.result.replace(/^delegate[^:：]*[:：]\s*/, '') : '已送达，它这一轮结束后处理',
  )
  await update($, liveTickAtom, n => n + 1)
}

const liveCancelAction = async ($: EngineInterface, id: string): Promise<void> => {
  await update($, liveNoteAtom, () => '正在取消…')
  const out = await cancelAction($, { id })
  await update($, liveNoteAtom, () => (out.isError === true ? out.result : '已取消，可用 agent ID 续跑'))
  await update($, liveTickAtom, n => n + 1)
}

const EVENT_ICON: Record<LiveEvent['kind'], { glyph: string; color: string }> = {
  tool: { glyph: '⚙', color: 'subtle' },
  text: { glyph: '✦', color: 'claude' },
  think: { glyph: '…', color: 'inactive' },
  you: { glyph: '›', color: 'suggestion' },
  end: { glyph: '■', color: 'success' },
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    try {
      await $.command.register({
        name: COMMAND,
        description: '管理委派用的供应商、API key 与 flash / pro 两个模型位（面板）；gpt 走本机 CPA，不用配置；也列作业、看进度、取消、插话',
        argumentHint: '[live | list | status <id> | cancel <id> | send <id> <话> | test flash|pro|gpt|agy]',
        // 前台 delegate 调用会把主模型卡在工具调用上，取消只能靠人在这里下命令。
        immediate: true,
      })
    } catch (error) {
      $.ui.log(`delegate: ${messageOf(error)}`, { to: 'debug' })
    }
    // 计时器最先起，且不等任何可能卡住的步骤：通知、请示播报、孤儿收尾全靠它。
    // 以前这里先 await recoverJobs —— 里面的 prompt.submit 要等会话空闲才返回，热重载撞上
    // 忙着的会话、又恰好有待补发的作业时，计时器就一直起不来，之后所有完成通知都发不出去。
    // 每次启动各起自己的投递路径；首拍也只在后台补发，绝不等 submit 返回。
    ensureLiveTimer($)
    try {
      await describeTool($, await loadConfig($))
      await describeGpt($)
      await describeAgy($)
      await describeJobTools($)
      // 重启后把今天（和还在跑的）DS 作业的 usage 从 result / status 补进日账本。
      await syncDsUsage($)
      await redraw($) // 会话就绪后补画一次按钮栏
    } catch (error) {
      $.ui.log(`delegate: ${messageOf(error)}`, { to: 'debug' })
    }

    return next(e)
  })

  // 回合中途投递：主会话每批工具调用结束时，把本会话刚结束的后台作业结果附在这批工具结果后面，
  // 不必等回合结束后计时器的 prompt.submit。先占位（notified: true）再附上，计时器不会重发；
  // 只在有新作业结束（notifyGeneration 变了）时才扫一次作业表。
  let injectedGeneration = -1
  on('classic.Stop', async ($, e, next) => {
    if ((e as { agent_id?: unknown }).agent_id === undefined) {
      try {
        const me = await sessionOf($, SESSION_ID_WAIT_MS, false)
        if (me !== undefined) turnBusyUntil.delete(me)
      } catch {}
    }
    return next(e)
  })
  on('classic.PostToolBatch', async ($, e, next) => {
    const result = await next(e)
    if ((e as { agent_id?: unknown }).agent_id !== undefined) return result
    try {
      const me = await sessionOf($, SESSION_ID_WAIT_MS, false)
      if (me === undefined) return result
      turnBusyUntil.set(me, Date.now() + TURN_BUSY_MS)
      if (injectedGeneration === notifyGeneration) return result
      injectedGeneration = notifyGeneration
      const ready = (await listJobs($))
        .filter(r => r.owner === me && r.background && r.notified === false && r.status !== 'running' && !ownJobs.has(r.jobId) && freshNotice(r))
        .slice(0, 3)
      const notes: string[] = []
      for (const rec of ready) {
        const latest = await loadJob($, rec.jobId)
        if (latest === undefined || latest.notified !== false) continue
        latest.notified = true
        if (!(await claimJob($, latest))) continue
        notes.push(await doneText($, latest))
      }
      if (notes.length === 0) return result
      const held = (result ?? {}) as { additionalContext?: readonly string[] }
      const contexts = Array.isArray(held.additionalContext) ? held.additionalContext : []

      return { ...held, additionalContext: [...contexts, ...notes] }
    } catch (error) {
      $.ui.log(`delegate: 回合中途投递失败：${messageOf(error)}`, { to: 'debug' })

      return result
    }
  }).catch(($, e, next) => next(e))

  on('command.run', { command: COMMAND }, async ($, e) => {
    const args = e.args.trim()
    const [sub, ...rest] = args === '' ? [] : args.split(/\s+/)
    const tail = args.replace(/^\S+\s*/, '')
    if (sub === 'test') {
      await testAction($, rest[0] === 'gpt' || rest[0] === 'agy' ? rest[0] : (parseTier(rest[0]) ?? 'flash'))

      return { text: await read($, flashAtom) }
    }
    if (sub === 'live') {
      await showLive($)

      return { text: '委派任务实时面板已打开。' }
    }
    if (sub === 'list') {
      return { text: (await listAction($, { limit: 20 })).result }
    }
    if (sub === 'status') {
      const out = await statusAction($, { id: rest[0] ?? '' })
      await update($, versionAtom, n => n + 1)

      return { text: out.result }
    }
    if (sub === 'cancel') {
      const out = await cancelAction($, { id: rest[0] ?? '' })
      await update($, versionAtom, n => n + 1)

      return { text: out.result }
    }
    if (sub === 'send') {
      const id = rest[0] ?? ''
      const message = tail.replace(/^\S+\s*/, '')
      const out = await sendAction($, { id, message })

      return { text: out.result }
    }
    await $.ui.open({ id: PANE, title: '委派：供应商与模型位' })

    return { text: '委派面板已打开。' }
  })

  for (const tier of TIERS) {
    on('tool.call', { tool: toolOf(tier) }, async ($, e) => {
      try {
        return await withUnsent($, await callTool($, tier, e as unknown as Record<string, unknown>))
      } catch (error) {
        return { result: `delegate: ${messageOf(error)}`, isError: true as const }
      }
    })
  }

  for (const tier of TIERS) {
  on('ui.render', { component: 'ToolUse', tool: toolOf(tier) }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const input = (typeof e.input === 'object' && e.input !== null ? e.input : {}) as Record<string, unknown>
    const label = callLabel(await loadConfig($), tier, {
      background: input.background === true,
      work: input.mode === 'work',
    })

    return (
      <Box>
        <Text bold>delegate</Text>
        <Text> {label}</Text>
        {e.isRunning && <Text dimColor> · 运行中…</Text>}
        {e.isErrored && <Text color="red"> · 失败</Text>}
      </Box>
    )
  })
  }

  on('tool.call', { tool: 'mcp__delegate__delegate_list' }, async ($, e) => {
    try {
      return await withUnsent($, await listAction($, e as unknown as Record<string, unknown>))
    } catch (error) {
      return { result: `delegate: ${messageOf(error)}`, isError: true as const }
    }
  })

  on('tool.call', { tool: 'mcp__delegate__delegate_status' }, async ($, e) => {
    try {
      return await withUnsent($, await statusAction($, e as unknown as Record<string, unknown>))
    } catch (error) {
      return { result: `delegate: ${messageOf(error)}`, isError: true as const }
    }
  })

  on('tool.call', { tool: 'mcp__delegate__delegate_cancel' }, async ($, e) => {
    try {
      return await withUnsent($, await cancelAction($, e as unknown as Record<string, unknown>))
    } catch (error) {
      return { result: `delegate: ${messageOf(error)}`, isError: true as const }
    }
  })

  on('tool.call', { tool: 'mcp__delegate__delegate_send' }, async ($, e) => {
    try {
      return await withUnsent($, await sendAction($, e as unknown as Record<string, unknown>))
    } catch (error) {
      return { result: `delegate: ${messageOf(error)}`, isError: true as const }
    }
  })

  on('tool.call', { tool: AGY_TOOL }, async ($, e) => {
    try {
      return await withUnsent($, await callTool($, 'agy', e as unknown as Record<string, unknown>))
    } catch (error) {
      return { result: `delegate: ${messageOf(error)}`, isError: true as const }
    }
  })

  on('ui.render', { component: 'ToolUse', tool: AGY_TOOL }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const input = (typeof e.input === 'object' && e.input !== null ? e.input : {}) as Record<string, unknown>
    const m = agyModelOf(input.model, input.effort)
    const label = agyLabel(typeof m === 'string' ? m : String(input.model ?? '4h'), {
      background: input.background === true,
      work: input.mode === 'work',
    })

    return (
      <Box>
        <Text bold>delegate</Text>
        <Text> {label}</Text>
        {e.isRunning && <Text dimColor> · 运行中…</Text>}
        {e.isErrored && <Text color="red"> · 失败</Text>}
      </Box>
    )
  })

  on('tool.call', { tool: GPT_TOOL }, async ($, e) => {
    try {
      return await withUnsent($, await callTool($, 'gpt', e as unknown as Record<string, unknown>))
    } catch (error) {
      return { result: `delegate: ${messageOf(error)}`, isError: true as const }
    }
  })

  on('ui.render', { component: 'ToolUse', tool: GPT_TOOL }, async ($, e) => {
    const { Box, Text } = $.ui.resolve(e)
    const input = (typeof e.input === 'object' && e.input !== null ? e.input : {}) as Record<string, unknown>
    const model =
      typeof input.model === 'string' && input.model.trim() !== '' ? input.model.trim() : GPT_DEFAULT_MODEL
    // 来源和前缀开关都在配置里：拿不到配置就退回订阅 + 裸模型名，绘制不能因此失败。
    const config = await loadConfig($).catch(() => undefined)
    const source = config === undefined ? '' : gptSourceOf(config)
    const label = gptLabel(
      config === undefined ? model : gptShownModel(config, model, source),
      {
        background: input.background === true,
        work: input.mode === 'work',
      },
      config === undefined ? '' : gptSourceName(config, source),
    )

    return (
      <Box>
        <Text bold>delegate</Text>
        <Text> {label}</Text>
        {e.isRunning && <Text dimColor> · 运行中…</Text>}
        {e.isErrored && <Text color="red"> · 失败</Text>}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: LIVE }, async ($, e) => {
    // 记下这次绘制的开始：画完前计时器只排队，不再发起新的重绘（见 liveGate）。
    liveGate.begin()
    // 绘制出错时把错误画出来，不留空白面板。
    try {
    // 画到了就说明面板开着：计时器别早退（关掉后由计时器自己问 panes() 收回）。
    livePaneOpen = true
    const { Box, Button, Input, Text } = $.ui.resolve(e)
    // 画成功就记下这棵树：下次出错时拿它兜底，别让面板变空。
    const ok = (tree: RenderElement): RenderElement => {
      lastLiveTree = tree

      return tree
    }
    await read($, liveTickAtom)
    const now = Date.now()
    const me = await sessionOf($)
    const showAll = await readLiveAll($)
    const everyJob = await listJobs($)
    const jobs = (showAll ? everyJob : everyJob.filter(r => mine(r, me))).slice(0, 30)
    const nOther = everyJob.filter(r => !mine(r, me)).length
    const scopeToggle = (
      <Button key="live-scope" plain dimColor onPress={() => writeLiveAll($, !showAll)}>
        {showAll ? '全部会话 · 只看本会话' : `本会话${nOther > 0 ? ` · 看全部（另有 ${nOther}）` : ''}`}
      </Button>
    )
    const root = await rootOf($)
    const live: Record<string, JobStatusFile> = {}
    if (root !== undefined) {
      for (const r of jobs) {
        if (r.status !== 'running') continue
        const s = await readStatus($, jobDir(root, r.jobId))
        if (s !== undefined) live[r.jobId] = s
      }
    }
    const want = await read($, liveSelAtom)
    const sel = jobs.find(r => r.jobId === want) ?? jobs.find(r => r.status === 'running') ?? jobs[0]
    const note = await read($, liveNoteAtom)
    const msg = await read($, liveMsgAtom)
    const elapsed = (r: JobRecord): number => (r.endedAt ?? (r.status === 'running' ? now : r.at)) - r.at
    const turnsOf = (r: JobRecord): number => live[r.jobId]?.turns ?? r.turns ?? 0
    // 请示中的作业进程还活着、status 仍是 running，但它在等主会话回复，不是在干活。
    const asking = (r: JobRecord): boolean => r.status === 'running' && live[r.jobId]?.phase === 'asking'
    const statusOf = (r: JobRecord): string => (asking(r) ? '等待回复请示' : statusText(r.status))
    const nAsking = jobs.filter(asking).length
    const nRunning = jobs.filter(r => r.status === 'running').length - nAsking
    // 旧版只记了 tier/cwd/mode/开始时间：没有摘要、结束时间和事件文件。
    const legacy = (r: JobRecord): boolean => r.status !== 'running' && r.endedAt === undefined && r.summary === ''
    const titleOf = (r: JobRecord): string =>
      r.summary !== '' ? r.summary : `${r.mode === 'work' ? '改动' : '只读'} · ${r.cwd.split('/').filter(Boolean).at(-1) ?? '旧任务'}`
    const metaOf = (r: JobRecord): string =>
      legacy(r)
        ? `${statusOf(r)} · ${r.at > 0 ? `${spanOf(now - r.at)}前开始` : '时间未知'}`
        : `${statusOf(r)} · 第 ${turnsOf(r)} 轮 · ${spanOf(elapsed(r))}`
    void refreshQuota($).catch(() => undefined)
    // GPT 走自定义供应商时没有订阅额度，额度区整块不画。
    const config = await loadConfig($).catch(() => undefined)
    const showQuota = config === undefined || gptSourceOf(config) === ''

    const more = await read($, liveMoreAtom)
    const shown = more ? jobs : jobs.slice(0, 6)
    const nDone = jobs.filter(r => r.status === 'done').length

    void refreshAgyQuota($).catch(() => undefined)
    const quotaCard = (key: string, title: string, q: GptQuota | undefined, pending: boolean, refresh: () => Promise<void>) => (
      <Box flexDirection="column" borderStyle="round" borderDimColor paddingX={2} paddingY={1} overflow="hidden">
        <Box justifyContent="space-between">
          <Text>
            <Text weight="semibold">{title}</Text>
            {q?.ok === true && q.limitReached && <Text color="error"> · 有窗口已用完</Text>}
          </Text>
          <Button key={`live-${key}-refresh`} plain dimColor onPress={refresh}>
            {pending ? '查询中…' : '↻ 刷新'}
          </Button>
        </Box>
        {q === undefined && <Text dimColor>查询中…</Text>}
        {q?.ok === false && <Text dimColor>{q.error}</Text>}
        {q?.ok === true && (
          <Box flexDirection="column" marginTop={1}>
            {q.windows.map(w => {
              const [usedBar, restBar] = barOf(w.used, 12)

              return (
                <Box key={`live-${key}-${w.label}`}>
                  <Box width={18} flexShrink={0}>
                    <Text dimColor wrap="truncate">
                      {w.label}
                    </Text>
                  </Box>
                  <Text color={usedColor(w.used)}>{usedBar}</Text>
                  <Text color="inactive">{restBar}</Text>
                  <Box width={6} flexShrink={0} justifyContent="flex-end">
                    <Text weight="semibold" tabular>
                      {Math.round(w.used)}%
                    </Text>
                  </Box>
                  <Text dimColor wrap="truncate-end">
                    {'  '}
                    {resetIn(w.resetAt, now)}
                  </Text>
                </Box>
              )
            })}
          </Box>
        )}
      </Box>
    )
    const agyBox = quotaCard('agy', 'AGY 额度（已用）', agyQuota, agyQuotaPending, () => refreshAgyQuota($, true))

    const quotaBox = !showQuota ? undefined : (
      <Box flexDirection="column" borderStyle="round" borderDimColor paddingX={2} paddingY={1} overflow="hidden">
        <Box justifyContent="space-between">
          <Text>
            <Text weight="semibold">GPT 额度</Text>
            {quota?.ok === true && quota.plan !== '' && <Text dimColor> · {quota.plan}</Text>}
            {quota?.ok === true && quota.source === 'cached' && <Text color="warning"> · 缓存于 {spanOf(now - quota.at)}前</Text>}
            {quota?.ok === true && quota.limitReached && <Text color="error"> · 已触限</Text>}
          </Text>
          <Button key="live-quota-refresh" plain dimColor onPress={() => refreshQuota($, true)}>
            {quotaPending ? '查询中…' : '↻ 刷新'}
          </Button>
        </Box>
        {quota === undefined && <Text dimColor>查询中…</Text>}
        {quota?.ok === false && <Text dimColor>{quota.error}</Text>}
        {quota?.ok === true && (
          <Box flexDirection="column" marginTop={1}>
            {quota.windows.map(w => {
              const [usedBar, restBar] = barOf(w.used, 12)

              return (
                <Box key={`live-quota-${w.label}`}>
                  <Box width={10} flexShrink={0}>
                    <Text dimColor wrap="truncate">
                      {w.label}
                    </Text>
                  </Box>
                  <Text color={usedColor(w.used)}>{usedBar}</Text>
                  <Text color="inactive">{restBar}</Text>
                  <Box width={6} flexShrink={0} justifyContent="flex-end">
                    <Text weight="semibold" tabular>
                      {Math.round(w.used)}%
                    </Text>
                  </Box>
                  <Text dimColor wrap="truncate-end">
                    {'  '}
                    {resetIn(w.resetAt, now)}
                  </Text>
                </Box>
              )
            })}
          </Box>
        )}
      </Box>
    )

    // DS 今日用量：与 GPT 额度并排一块；今天没有用量又没设上限时不画（旧面板不变）。
    const dsLine = dsTodayLine()
    const dsBox = dsLine === '' ? undefined : (
      <Box borderStyle="round" borderDimColor paddingX={2}>
        {dsLimit > 0 ? (
          <Text color={usedColor(percentOf(dsToday.total, dsLimit))}>{dsLine}</Text>
        ) : (
          <Text dimColor>{dsLine}</Text>
        )}
      </Box>
    )

    if (jobs.length === 0) {
      return ok(
        <Box flexDirection="column" gap={1}>
          {quotaBox}
          {agyBox}
          {dsBox}
          <Box flexDirection="column" borderStyle="round" borderDimColor paddingX={2} paddingY={1}>
            <Text weight="semibold">{showAll ? '还没有委派任务' : '本会话还没有委派任务'}</Text>
            <Text dimColor>派出 delegate_agy / flash / pro / gpt 后，这里会实时显示它们在做什么。</Text>
            {scopeToggle}
          </Box>
        </Box>
      )
    }

    let events: LiveEvent[] = []
    let usage = { context: 0, output: 0 }
    if (sel !== undefined && root !== undefined) {
      // 同一份事件（size/mtime 没变）只读一次、只解析一次；面板仍只看最近 400 条。
      const view = await readEventView($, jobDir(root, sel.jobId))
      events = view.events.slice(-400)
      usage = view.usage
    }
    const page = await read($, livePageAtom)
    const pages = Math.max(1, Math.ceil(events.length / PAGE))
    const at = Math.min(page, pages - 1)
    const end = events.length - at * PAGE
    const shownEvents = events.slice(Math.max(0, end - PAGE), end)
    // 已结束的作业不在 live 里：真实上下文仍在它的 status.json，不能退回事件流里 CPA 偏大的预估值。
    const s =
      sel === undefined
        ? undefined
        : (live[sel.jobId] ?? (root === undefined ? undefined : await readStatus($, jobDir(root, sel.jobId))))
    const current =
      sel?.status === 'running'
        ? s?.phase === 'asking'
          ? '等待主会话回复请示（作业已停下，不在干活）'
          : s?.lastTool
          ? `正在调用 ${s.lastTool.replace(/^mcp__[^_]+(?:-[^_]+)*__/, '')}`
          : (s?.phase ?? '启动中')
        : ''
    const stat = (label: string, value: string) => (
      <Box flexDirection="column" minWidth={9}>
        <Text dimColor size="footnote">
          {label}
        </Text>
        <Text weight="semibold" size="heading" tabular>
          {value}
        </Text>
      </Box>
    )
    const tagOf = (r: JobRecord) => {
      const t = AGENT_TAG[r.tier]

      // 放在第二行右侧，不挡标题；圆角边框做成胶囊样式。
      return (
        <Box flexShrink={0} borderStyle="round" borderColor={t.color} backgroundColor={t.bg} paddingX={1}>
          <Text color={t.color} size="footnote" weight="semibold" wrap="truncate">
            {t.text}
          </Text>
        </Box>
      )
    }

    const list = (
      <Box flexDirection="column" borderStyle="round" borderDimColor flexGrow={1} minWidth={30} overflow="hidden">
        <Box justifyContent="space-between" paddingX={2} paddingY={1}>
          <Text weight="semibold">☰ 委派任务</Text>
          <Text dimColor>
            运行中 {nRunning}{nAsking > 0 ? ` · 等待回复 ${nAsking}` : ''} · 已完成 {nDone}
          </Text>
        </Box>
        <Box paddingX={2} marginTop={-1} marginBottom={1}>
          {scopeToggle}
        </Box>
        {shown.map(r => {
          const dot = DOT[r.status]
          const picked = r.jobId === sel?.jobId
          const pick = async () => {
            await update($, livePageAtom, () => 0)
            await update($, liveSelAtom, () => r.jobId)
          }

          return (
            <Box
              key={`live-row-${r.jobId}`}
              flexDirection="column"
              paddingX={2}
              paddingY={1}
              backgroundColor={picked ? ROW_PICKED : undefined}
              hover={picked ? undefined : { backgroundColor: ROW_HOVER }}
            >
              <Button key={`live-pick-${r.jobId}`} plain onPress={pick}>
                <Text color={dot.color}>● </Text>
                <Text weight={picked ? 'semibold' : 'regular'} dimColor={legacy(r)}>
                  {clip(titleOf(r), 28)}
                </Text>
              </Button>
              <Box justifyContent="space-between" alignItems="center" gap={1}>
                <Button key={`live-meta-${r.jobId}`} plain dimColor onPress={pick}>
                  {`   ${metaOf(r)}`}
                </Button>
                {tagOf(r)}
              </Box>
            </Box>
          )
        })}
        {jobs.length > 6 && (
          <Box paddingX={2} paddingY={1}>
            <Button key="live-more" plain dimColor onPress={() => update($, liveMoreAtom, v => !v)}>
              {more ? '收起' : `显示更多（${jobs.length - 6}）`}
            </Button>
          </Box>
        )}
      </Box>
    )

    const detail = sel !== undefined && (
      <Box flexDirection="column" borderStyle="round" borderDimColor flexGrow={2} minWidth={30} overflow="hidden">
        <Box justifyContent="space-between" paddingX={2} paddingY={1} gap={1}>
          <Box flexDirection="column" flexShrink={1}>
            <Text weight="semibold" size="heading" wrap="wrap">
              {clip(titleOf(sel), 80)}
            </Text>
            <Text dimColor wrap="wrap">
              {[
                AGENT_TAG[sel.tier].text,
                sel.tier === 'gpt' && config !== undefined ? gptShownModel(config, sel.model) : sel.model,
                sel.mode,
                sel.jobId,
              ]
                .filter(x => x !== '')
                .join(' · ')}
            </Text>
          </Box>
          {sel.status === 'running' && (
            <Button key={`live-cancel-${sel.jobId}`} variant="secondary" onPress={() => liveCancelAction($, sel.jobId)}>
              ◻ 取消
            </Button>
          )}
        </Box>

        {legacy(sel) ? (
          <Box flexDirection="column" paddingX={2} paddingBottom={1}>
            <Text dimColor>{metaOf(sel)}</Text>
            <Text dimColor>这是旧版记录，只存了档位、目录和开始时间，没有保存过程。</Text>
            <Text dimColor wrap="truncate-middle">
              agent {sel.sessionId ?? '?'}
            </Text>
          </Box>
        ) : (
          <Box flexDirection="column">
            <Box gap={3} paddingX={2} paddingY={1} borderStyle="single" borderDimColor>
              {stat('轮数', String(turnsOf(sel)))}
              {stat('用时', spanOf(elapsed(sel)))}
              {/* 优先用 runner 从 message_delta 取的真数；旧作业或没有该字段时退回事件流里的预估值。 */}
              {stat('上下文', tokensOf(s?.contextTokens ?? usage.context))}
              {/* 事件流里 assistant 行的 output_tokens 是 0，运行中只有 status.json 的 outputTokens 有数（runner 从
                  stream_event 里数出来）；跑完之后 result 行给的是总数，两边取大的那个。 */}
              {stat('输出', tokensOf(Math.max(usage.output, s?.outputTokens ?? 0)))}
            </Box>
            {usage.context === 0 && turnsOf(sel) > 0 && sel.tier !== 'gpt' && (
              <Box paddingX={2}>
                <Text dimColor size="footnote">
                  这条线路经 run_proxy，上游不回传用量，所以上下文和输出是空的；改走 CPA 后会有。
                </Text>
              </Box>
            )}
            <Box flexDirection="column" paddingX={2} paddingY={1} gap={1}>
              {current !== '' && <Text color="suggestion">◌ {current}</Text>}
              {sel.status !== 'running' && <Text dimColor>{statusText(sel.status)}</Text>}
              <Box flexDirection="column" {...(e.surface === 'terminal' ? { height: PAGE + 1, overflow: 'hidden' as const } : {})}>
              {events.length > PAGE && (
                <Box justifyContent="space-between">
                  <Button key="live-older" plain dimColor onPress={() => update($, livePageAtom, p => Math.min(p + 1, pages - 1))}>
                    {at < pages - 1 ? '▲ 更早' : '　'}
                  </Button>
                  <Text dimColor size="footnote">{`${Math.max(1, end - PAGE + 1)}–${end} / ${events.length}`}</Text>
                  <Button key="live-newer" plain dimColor onPress={() => update($, livePageAtom, () => 0)}>
                    {at > 0 ? '▼ 最新' : '　'}
                  </Button>
                </Box>
              )}
              {events.length === 0 && <Text dimColor>还没有事件。</Text>}
              {shownEvents.map((ev, i) => {
                const icon = EVENT_ICON[ev.kind]

                return (
                  <Box key={`live-ev-${i}`} gap={1}>
                    <Text color={icon.color}>{icon.glyph}</Text>
                    {ev.kind === 'tool' ? (
                      <Text wrap="truncate-end">
                        <Text>{ev.title} </Text>
                        <Text mono dimColor>
                          {clip(ev.detail, 72)}
                        </Text>
                      </Text>
                    ) : ev.kind === 'you' ? (
                      <Text color="suggestion" wrap="truncate-end">
                        你：{ev.detail}
                      </Text>
                    ) : ev.kind === 'end' ? (
                      <Text wrap="truncate-end">
                        <Text color="success">{ev.title} </Text>
                        <Text dimColor>{ev.detail}</Text>
                      </Text>
                    ) : ev.kind === 'think' ? (
                      <Text dimColor italic wrap="truncate-end">
                        {ev.detail}
                      </Text>
                    ) : (
                      <Text weight="medium" wrap="truncate-end">
                        {ev.detail}
                      </Text>
                    )}
                  </Box>
                )
              })}
              </Box>
            </Box>
          </Box>
        )}

        {sel.status === 'running' && (
          <Box flexDirection="column" paddingX={2} paddingY={1} borderStyle="single" borderDimColor>
            <Input
              key={`live-msg-${sel.jobId}`}
              placeholder="补充一句要求，回车发送"
              value={msg}
              submitLabel="➤ 插话"
              onInput={v => {
                void update($, liveMsgAtom, () => v)
                if (note !== '') void update($, liveNoteAtom, () => '')
              }}
              onSubmit={() => liveSendAction($, sel.jobId)}
            />
            <Text dimColor color={note.startsWith('先写') ? 'error' : undefined}>
              {note !== '' ? note : '插话会在它当前这一轮结束后处理'}
            </Text>
          </Box>
        )}
        {sel.status !== 'running' && note !== '' && (
          <Box paddingX={2} paddingBottom={1}>
            <Text dimColor>{note}</Text>
          </Box>
        )}
      </Box>
    )

    return ok(
      <Box flexDirection="column" gap={1} overflow="hidden">
        {quotaBox}
        {agyBox}
        {dsBox}
        <Box flexWrap="wrap" gap={1} alignItems="flex-start" overflow="hidden">
          {list}
          {detail}
        </Box>
      </Box>
    )
    } catch (error) {
      $.ui.log(`delegate live: ${messageOf(error)}`, { to: 'debug' })
      const { Box, Text } = $.ui.resolve(e)
      // 有上一次画成功的画面就留着它，只在顶部加一行错误；从没画成功过才整块显示错误。
      if (lastLiveTree !== undefined) {
        return (
          <Box flexDirection="column">
            <Text color="error">{`实时面板更新出错：${messageOf(error)}（显示上一次成功的画面）`}</Text>
            {lastLiveTree}
          </Box>
        )
      }
      return <Text color="error">{`实时面板出错：${messageOf(error)}`}</Text>
    } finally {
      // 画完了：这期间计时器排队的刷新，补画一次。
      if (liveGate.end()) schedulePendingDraw($)
    }
  })
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    // 绘制里出任何错都会让整条栏消失（还可能连累链下面的 hook），所以整体兜住，出错就退回别的 mod 和引擎的画。
    let drawn: Awaited<ReturnType<typeof next>> | undefined
    try {
    if (e.props.hasSurvey) return next(e)
    const below = await next(e)
    drawn = below
    const { Box, Button, Text } = $.ui.resolve(e)
    await read($, liveTickAtom)
    await read($, versionAtom)
    const me = await sessionOf($)
    const nRunning = (await listJobs($)).filter(r => r.status === 'running' && mine(r, me)).length
    // 额度只在已有的计时器（ensureLiveTimer 每 2 秒）里刷新：绘制路径里不许 update，绘制中 state.set 会被拒。
    const five = quota?.ok === true ? quota.windows.find(w => w.label === '5 小时') : undefined
    // DS 今日用量：读内存值（计时器随作业事件更新），绘制路径不读盘。
    const dsLine = dsTodayLine()
    // Button 只收字符串和 Text：条件部分先拼好，不留 false。
    const parts = [
      <Text key="d" color={nRunning > 0 ? 'suggestion' : 'inactive'}>
        {nRunning > 0 ? '◆ ' : '◇ '}
      </Text>,
      <Text key="n">委派</Text>,
      <Text key="s" dimColor>
        {nRunning > 0 ? ` · 运行中 ${nRunning}` : ' · 无运行'}
      </Text>,
    ]
    if (five !== undefined) {
      parts.push(
        <Text key="g" dimColor>
          {' · GPT 5h '}
        </Text>,
        <Text key="gp" color={usedColor(five.used)}>
          {`${Math.round(five.used)}%`}
        </Text>,
      )
    }
    // AGY：4h 所在的 Gemini 组 5 小时窗口（读内存值，计时器刷新）。
    const agyFive = agyQuota?.ok === true ? agyQuota.windows.find(w => w.label === 'Gemini 5 小时') : undefined
    if (agyFive !== undefined) {
      parts.push(
        <Text key="a" dimColor>
          {' · AGY 5h '}
        </Text>,
        <Text key="ap" color={usedColor(agyFive.used)}>
          {`${Math.round(agyFive.used)}%`}
        </Text>,
      )
    }
    if (dsLine !== '') {
      parts.push(
        dsLimit > 0 ? (
          <Text key="ds" color={usedColor(percentOf(dsToday.total, dsLimit))}>{` · ${dsLine}`}</Text>
        ) : (
          <Text key="ds" dimColor>{` · ${dsLine}`}</Text>
        ),
      )
    }
    parts.push(
      <Text key="o" dimColor>
        {' ›'}
      </Text>,
    )

    return (
      <Box flexWrap="wrap" columnGap={4} alignItems="center">
        <Button key="delegate-open-live" plain onPress={() => showLive($)}>
          {parts}
        </Button>
        {below}
      </Box>
    )
    } catch (error) {
      $.ui.log(`delegate bar: ${messageOf(error)}`, { to: 'debug' })

      // next 已经调用过就用它的结果；没调用过就让下面的 hook 和引擎照常画。
      return drawn ?? (await next(e))
    }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Input, Text, Select } = $.ui.resolve(e)
    await read($, versionAtom)
    const config = await loadConfig($)
    if (!paneLoaded) {
      // 只试一次，失败了靠「刷新」按钮重试。绘制里只做只读拉取：写 state 会被宿主拒绝。
      paneLoaded = true
      let fetched = false
      try { await fetchProviders($); fetched = true } catch { /* refresh button permits retry */ }
      try { await refreshAccounts($) } catch { /* refresh button permits retry */ }
      // 名单同步要写 cfg/state，挪到下一拍；只在这次拉取成功后才同步（失败时 cpaProviders 还是初始的 []）。
      // 没有时钟（测试环境）就跳过，点「刷新」时会同步。
      if (fetched) {
        try { $.clock.after(0, () => { void syncProviderNames($).catch(() => undefined) }) } catch { /* no clock */ }
      }
    }
    const draft = await read($, draftAtom)
    const note = await read($, flashAtom)
    const card = (key: string, title: string, body: unknown) => <Box key={key} flexDirection="column" overflow="hidden" borderStyle="round" borderDimColor paddingX={2} gap={1}><Button key={'section-' + key} plain onPress={() => paneAction($, async () => { paneTab = key; if (key === 'gpt') { await refreshQuota($); await refreshGptUsage($); await refreshKeepalive($) } })}>{title + (paneTab === key ? ' ▾' : ' ▸')}</Button>{paneTab === key ? [body] : []}</Box>
    const button = (key: string, label: string, fn: () => Promise<void>) => <Button key={key} plain onPress={() => paneAction($, fn)}>{label}</Button>
    const modelOptions = cpaProviders.flatMap(p => p.models.map(m => ({ label: (config.providers.find(x => x.id === p.id)?.name || p.name) + ' / ' + m, value: JSON.stringify([p.id, m]) })))
    const slots = TIERS.map(tier => {
      const slot = config.slots[tier]
      return <Box key={tier} flexDirection="column">
        <Select key={tier + '-model'} label={tier + ' 模型'} options={[{ label: '未设置', value: '' }, ...modelOptions]} value={slot ? JSON.stringify([slot.providerId, slot.modelId]) : ''} onSelect={v => paneAction($, async () => {
          if (!v) { await changeAction($, c => clearSlot(c, tier), '已清空'); return }
          const [provider, modelId] = JSON.parse(v) as string[]
          await changeAction($, c => setSlot(c, tier, { provider, modelId }), '模型位已保存')
        })} />
        <Select key={tier + '-effort'} label="推理强度" options={EFFORT_CHOICES.map(value => ({ value, label: value === 'default' ? '默认' : value }))} value={slot?.effort || 'default'} onSelect={v => effortAction($, tier, v)} />
      </Box>
    })
    const providerRows = cpaProviders.slice(providerPage * 2, providerPage * 2 + 2).map(p => <Box key={p.id} flexDirection="column" overflow="hidden">
      <Text weight="semibold">{config.providers.find(x => x.id === p.id)?.name || p.name}{' · ' + p.protocol + ' · ' + p.keyMask}</Text>
      <Text wrap="truncate-middle">{p.baseUrl}</Text>
      <Text wrap="truncate-end">{'模型：' + (p.models.join('、') || '未添加')}</Text>
      <Box gap={2}>{[
        button('edit-' + p.id, '编辑 / 模型', () => editProvider($, p)),
        button('delete-' + p.id, delArmed === p.id ? '确认删除？' : '删除', () => removeProviderAction($, p.id, p.name)),
      ]}</Box>
    </Box>)
    const providerControls = [
      button('refresh-cpa', '刷新', async () => { await refreshProviders($); await refreshAccounts($); await refreshQuota($, true) }),
      button('new-provider', '＋ 添加供应商', () => editProvider($)),
      button('provider-prev', '上一页', async () => { providerPage = Math.max(0, providerPage - 1) }),
      button('provider-next', '下一页', async () => { providerPage = Math.min(Math.max(0, Math.ceil(cpaProviders.length / 2) - 1), providerPage + 1) }),
    ]
    const editor = []
    if (editId !== undefined) {
      const p = cpaProviders.find(p => p.id === editId)
      const modelRows = (p?.models || []).slice(addedPage * 4, addedPage * 4 + 4).map(m => <Box key={'added-' + m} gap={1}><Text wrap="truncate-middle">{m}</Text>{button('remove-' + m, '移除', async () => {
        await saveProvider($, (p?.models || []).filter(x => x !== m))
        const c = await loadConfig($)
        for (const t of TIERS) if (c.slots[t]?.providerId === p?.id && c.slots[t]?.modelId === m) c.slots[t] = null
        await saveConfig($, c)
      })}</Box>)
      const choices = fetched.slice(modelPage * 5, modelPage * 5 + 5).map(m => button('fetch-' + m, (selected.includes(m) ? '☑ ' : '☐ ') + m, async () => { selected = selected.includes(m) ? selected.filter(x => x !== m) : [...selected, m] }))
      editor.push(<Box key="editor" flexDirection="column" borderStyle="single" borderDimColor overflow="hidden" paddingX={1}>
        <Text>{editId ? '编辑 ' + editId : '新供应商'}</Text>
        <Input key="pName" label="名称" value={draft.pName} onInput={v => setDraftField($, 'pName', v)} onSubmit={() => paneAction($, () => saveProvider($))} />
        <Select key="protocol" label="协议" options={['chat', 'responses', 'anthropic'].map(value => ({ value, label: value }))} value={editProtocol} onSelect={async v => { editProtocol = v; await redraw($) }} />
        <Input key="pUrl" label="base-url" value={draft.pUrl} onInput={v => setDraftField($, 'pUrl', v)} onSubmit={() => paneAction($, () => saveProvider($))} />
        <Input key="pKey" label="key（留空保留）" value={draft.pKey} onInput={v => setDraftField($, 'pKey', v)} onSubmit={() => paneAction($, () => saveProvider($))} />
        <Box gap={2}>{[
          button('save-provider', '保存', () => saveProvider($)),
          button('fetch-models', '获取模型', async () => { await saveProvider($); fetched = (await admin($, 'fetch-models', { id: editId })).models || []; selected = []; modelPage = 0 }),
          button('close-editor', '收起', async () => { editId = undefined; await setDraftField($, 'pKey', '') }),
        ]}</Box>
        {modelRows}
        <Box gap={1}>{[
          button('added-prev', '已添加上一页', async () => { addedPage = Math.max(0, addedPage - 1) }),
          button('added-next', '已添加下一页', async () => { addedPage = Math.min(Math.max(0, Math.ceil((p?.models.length || 0) / 4) - 1), addedPage + 1) }),
        ]}</Box>
        {choices}
        <Box gap={1}>{[
          button('model-prev', '候选上一页', async () => { modelPage = Math.max(0, modelPage - 1) }),
          button('model-next', '候选下一页', async () => { modelPage = Math.min(Math.max(0, Math.ceil(fetched.length / 5) - 1), modelPage + 1) }),
          button('add-selected', '添加选中（' + selected.length + '）', async () => { const current = cpaProviders.find(p => p.id === editId); await saveProvider($, [...new Set([...(current?.models || []), ...selected])]); selected = [] }),
        ]}</Box>
      </Box>)
    }
    // GPT 来源：订阅，或 CPA 里任何一个 chat / responses 协议的供应商（anthropic 的不能用 delegate_gpt 的路径）。
    const gptSource = gptSourceOf(config)
    const gptSourceOptions = [
      { label: 'ChatGPT 订阅', value: '' },
      ...cpaProviders
        .filter(p => p.protocol === 'chat' || p.protocol === 'responses')
        .map(p => ({ label: (config.providers.find(x => x.id === p.id)?.name || p.name) + ' · ' + p.protocol, value: p.id })),
    ]
    const gptControls = [
      button('quota', '刷新用量', async () => { await refreshQuota($, true) }),
      button('login', '登录新账号', () => startLogin($)),
      button('accounts', '刷新账号', () => refreshAccounts($)),
    ]
    if (loginState) gptControls.push(button('cancel-login', '取消登录', async () => { await admin($, 'gpt-login-cancel', { state: loginState }); loginState = ''; loginUrl = '' }))
    const gptRows = cpaAccounts.map(a => <Box key={a.name} gap={1}><Text wrap="truncate-middle">{(a.email || a.name) + (a.disabled ? ' · 禁用' : ' · 启用')}</Text>{button('use-' + a.name, '使用', async () => { await admin($, 'gpt-use', { name: a.name }); await refreshAccounts($) })}</Box>)
    const quotaRows = quota?.ok ? quota.windows.map(w => <Text key={w.label}>{w.label + ' 已用 ' + w.used + '% ' + resetIn(w.resetAt, Date.now())}</Text>) : [<Text key="no-quota" dimColor>{quota && !quota.ok ? quota.error : '点击刷新用量查看 GPT 额度'}</Text>]
    // 自定义供应商：订阅专属的额度、登录、账号都不适用，只留来源本身和（能查到时的）已用金额。
    const gptProvider = cpaProviders.find(p => p.id === gptSource)
    const gptFallback = gptPickModel(gptProvider, undefined)
    const gptModels = gptProvider === undefined ? [] : gptProvider.models.map(m => gptShownModel(config, m, gptSource))
    const subscriptionRows = <Box flexDirection="column" overflow="hidden">{quotaRows}<Box gap={1}>{gptControls}</Box><Text wrap="truncate-middle">{loginUrl}</Text>{gptRows}</Box>
    // 缓存保活：只有自定义来源才显示（订阅的额度按次算，没有冷续费这一说）。
    // --status 可能只回 ok:true 而缺字段：缺的数显示成 ?，不能让整块面板抛错。
    const kaNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
    const kaCost = kaNum(keepaliveInfo?.costToday)
    const keepaliveCost = kaCost === undefined ? '?' : kaCost < 0.01 ? kaCost.toFixed(4) : kaCost.toFixed(2)
    const keepaliveRow = <Box flexDirection="column" overflow="hidden">
      <Text wrap="truncate-end">{keepaliveInfo === undefined ? '缓存保活：读取中…' : `缓存保活：${kaNum(keepaliveInfo.sessions) ?? '?'} 个会话 · 今日重放 ${kaNum(keepaliveInfo.replaysToday) ?? '?'} 次 · 约 $${keepaliveCost}`}</Text>
      <Select
        key="gpt-keepalive"
        label="缓存保活"
        options={[
          { label: `开 · 每 ${keepaliveInfo?.intervalMinutes ?? 8} 分钟续一次`, value: 'on' },
          { label: '关 · 不再续缓存', value: 'off' },
        ]}
        value={keepaliveInfo?.enabled === false ? 'off' : 'on'}
        onSelect={(v: string) => paneAction($, async () => {
          await setKeepaliveEnabled($, v === 'on')
          await setFlash($, v === 'on' ? '缓存保活已开启' : '缓存保活已关闭')
        })}
      />
    </Box>
    const sourceRows = gptSource === ''
      ? subscriptionRows
      : <Box flexDirection="column" overflow="hidden">
          <Text dimColor>自定义供应商：在『供应商 · CPA』里管理 url/key</Text>
          <Text wrap="truncate-end">{'模型：' + (gptModels.join('、') || '未添加') + (typeof gptFallback === 'string' ? '（默认 ' + gptShownModel(config, gptFallback, gptSource) + '）' : '')}</Text>
          {gptUsedCents !== undefined && <Text>{'已用 $' + (gptUsedCents / 100).toFixed(2)}</Text>}
          <Box gap={1}>{[button('gpt-used', '刷新已用', () => refreshGptUsage($))]}</Box>
        </Box>
    return <Box flexDirection="column" overflow="hidden" gap={1}>
      <Text wrap="truncate-end">{note}</Text>
      {card('slots', '模型位', <Box flexDirection="column">{slots}</Box>)}
      {card('providers', '供应商 · CPA', <Box flexDirection="column" overflow="hidden">{providerRows}<Box gap={1}>{providerControls}</Box>{editor}</Box>)}
      {card('gpt', 'GPT', <Box flexDirection="column" overflow="hidden">
        <Select key="gpt-source" label="来源" options={gptSourceOptions} value={gptSource} onSelect={(v: string) => paneAction($, async () => {
          await changeAction(
            $,
            c => setGptSource(c, v),
            v === '' ? 'GPT 来源：ChatGPT 订阅' : 'GPT 来源：' + (config.providers.find(x => x.id === v)?.name || v),
          )
          await refreshGptUsage($)
          await refreshQuota($, true)
          await refreshKeepalive($)
        })} />
        {sourceRows}
        {gptSource === '' ? undefined : keepaliveRow}
        <Select key="gpt-prefix" label="隐藏供应商前缀" options={[{ label: '开 · 只显示 gpt-6.2-sol', value: 'on' }, { label: '关 · 显示 mypool-resp/gpt-6.2-sol', value: 'off' }]} value={config.gptHidePrefix === false ? 'off' : 'on'} onSelect={(v: string) => changeAction($, c => setGptHidePrefix(c, v === 'on'), v === 'on' ? 'GPT 模型名只显示裸名' : 'GPT 模型名显示完整前缀')} />
      </Box>)}
      {card('ds', 'DS 每日用量', <Box flexDirection="column" overflow="hidden" gap={1}>
        <Text wrap="truncate-end">{dsTodayLine() === '' ? '今天还没有 DS 用量' : dsTodayLine()}</Text>
        <Text dimColor>{'当前上限：' + (config.dsDailyLimit !== undefined && config.dsDailyLimit > 0 ? formatTokens(config.dsDailyLimit) : '不限（只统计，不提醒）')}</Text>
        <Input key="ds-limit" label="DS 每日上限（token，0=不限，可写 8亿 / 800M）" value={draft.dsLimit !== '' ? draft.dsLimit : config.dsDailyLimit !== undefined && config.dsDailyLimit > 0 ? formatTokens(config.dsDailyLimit) : ''} onInput={v => setDraftField($, 'dsLimit', v)} onSubmit={() => paneAction($, () => dsLimitAction($))} />
        <Text dimColor>只统计 delegate_flash / delegate_pro，不含 delegate_gpt；按本机日期每天重新计，超了也照常派发。</Text>
      </Box>)}
      <Text dimColor>供应商密钥仅保存在本机 CPA 配置中。</Text>
    </Box>
  })
}