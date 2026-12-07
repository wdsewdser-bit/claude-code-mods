import { estimateTokens, isRelay } from './types.ts'
import type { HistoryRecord } from './types.ts'
import { isOwnRow } from './history.ts'

/** The most one reply, and one message to the model, may take of the section. */
const REPLY_TOKENS = 700
const SAID_TOKENS = 500

/** Under this the section says too little to be worth its heading. */
const MIN_TOKENS = 200

/** A fenced block with more body lines than this is folded away: the files and the history still hold it. */
const CODE_LINES = 15

/** How much of a call's input summary one index line keeps. */
const CALL_CHARS = 48

/** Calls that only drive the app's own display or the model's settings: no part of the work. */
const NOISE = /^mcp__(ccd_turn|effort-auto)__|__mark_chapter$/

const HEADING = [
  '## 最近的对话',
  '（切换前的记录，用来接上下文：话照录，超长处省略；「·」行是工具调用索引，只列最近的一部分。原文用 history 按 #编号 读，做过的事不要重做。）',
].join('\n')

export type FlowInput = {
  /** The session's rows in seq order, with the engine's injected blocks already off the user rows. */
  rows: readonly HistoryRecord[]
  /** Rows whose words another section already carries, with that section's name. */
  shownElsewhere: ReadonlyMap<number, string>
  /** Tool calls another section already lists. */
  listedCalls: ReadonlySet<number>
  /** The most the whole section may take, in estimated tokens. */
  budget: number
}

type Item = { isCall: boolean; seq: number; window: number; text: string; cost: number }

const FENCE = /^ {0,3}(`{3,}|~{3,})/

/** Replaces each long fenced block with one line saying where it is. */
const foldCode = (text: string, seq: number): string => {
  const lines = text.split('\n')
  const out: string[] = []
  for (let at = 0; at < lines.length; at += 1) {
    const open = FENCE.exec(lines[at] ?? '')?.[1]
    if (open === undefined) {
      out.push(lines[at] ?? '')
      continue
    }
    let end = at + 1
    for (; end < lines.length; end += 1) {
      const close = (lines[end] ?? '').trim()
      if (close.startsWith(open) && close === (open[0] ?? '').repeat(close.length)) break
    }
    // A fence that never closes may not be code from there on: the text stays, and the fence is closed
    // after it so it cannot swallow what follows.
    if (end === lines.length) {
      out.push(...lines.slice(at), open)
      break
    }
    const body = end - at - 1
    if (body > CODE_LINES) out.push(`[代码 ${body} 行已省略，见 #${seq}]`)
    else out.push(...lines.slice(at, end + 1))
    at = end
  }

  return out.join('\n')
}

/** As many characters from one end as fit in `tokens`, counted the way `estimateTokens` counts. */
const take = (chars: readonly string[], tokens: number, fromEnd: boolean): string => {
  let used = 0
  let count = 0
  for (; count < chars.length; count += 1) {
    const char = chars[fromEnd ? chars.length - 1 - count : count] ?? ''
    used += char.charCodeAt(0) < 128 ? 0.25 : 1
    if (used > tokens) break
  }

  return (fromEnd ? chars.slice(chars.length - count) : chars.slice(0, count)).join('')
}

const isFenceOpen = (text: string): boolean => text.split('\n').filter(line => FENCE.test(line)).length % 2 === 1

/** Keeps the head and the tail of a long text, where the point and the outcome usually are. */
const cap = (text: string, tokens: number, seq: number): string => {
  if (estimateTokens(text) <= tokens) return text
  const chars = Array.from(text)
  const head = take(chars, Math.floor(tokens * 0.6), false)
  const tail = take(chars, Math.floor(tokens * 0.4), true)

  return [
    isFenceOpen(head) ? `${head}\n\`\`\`` : head,
    `……（中间省略，用 history 读 #${seq}）……`,
    isFenceOpen(tail) ? `\`\`\`\n${tail}` : tail,
  ].join('\n')
}

/** Further lines are indented, so a heading inside a reply never reads as a section of the handoff. */
const said = (who: string, seq: number, body: string): string => `${who} #${seq}：${body.replace(/\n/g, '\n  ')}`

const itemOf = (row: HistoryRecord, input: FlowInput): Item | null => {
  // An earlier handoff, or the engine's own summary: carrying it would nest one inside the next.
  if (row.door === 'compaction' || isOwnRow(row)) return null
  const item = (isCall: boolean, text: string): Item => ({ isCall, seq: row.seq, window: row.window, text, cost: estimateTokens(text) + 1 })

  if (row.role === 'tool') {
    if (row.door !== undefined || NOISE.test(row.tool ?? '') || input.listedCalls.has(row.seq)) return null
    // A call with neither (run_code and the like) often says what it is for in its own `description` argument.
    const summary = row.input || row.path || /^description: (.+)$/m.exec(row.args ?? '')?.[1] || ''
    const about = summary.replace(/\s+/g, ' ').trim()
    const short = about.length > CALL_CHARS ? `${Array.from(about).slice(0, CALL_CHARS).join('')}…` : about

    const name = (row.tool ?? '').replace(/^mcp__.+?__/, '')

    return item(true, `· #${row.seq} ${name}${short === '' ? '' : ` ${short}`}${row.isError === true ? '（失败）' : ''}`)
  }

  const isReply = row.role === 'assistant' && row.door === undefined
  // A message typed mid-turn arrives through another door and still counts as the person's.
  const who = isReply ? '助手' : row.isPerson === true ? '用户' : isRelay(row) ? '转交' : null
  const text = row.text.trim()
  if (who === null || text === '') return null
  const elsewhere = input.shownElsewhere.get(row.seq)
  if (elsewhere !== undefined) return item(false, said(who, row.seq, `（原文见${elsewhere}）`))
  const body = isReply ? cap(foldCode(text, row.seq), REPLY_TOKENS, row.seq) : cap(text, SAID_TOKENS, row.seq)

  return item(false, said(who, row.seq, body))
}

const render = (items: readonly Item[]): string => {
  const lines = [HEADING]
  const isSpanning = new Set(items.map(item => item.window)).size > 1
  let window: number | undefined
  for (const item of items) {
    if (isSpanning && item.window !== window) lines.push(`—— 第 ${item.window} 个窗口 ——`)
    window = item.window
    lines.push(item.text)
  }

  return lines.join('\n')
}

/**
 * The tail of the conversation as it can be carried without a model: what was said,
 * word for word, and one line for each tool call, with no thinking and no tool
 * output. It is filled from the newest back, across windows; the words come first
 * and the call index takes at most a third. Empty when nothing was said or there
 * is no room.
 */
export const renderFlow = (input: FlowInput): string => {
  if (input.budget < MIN_TOKENS) return ''
  const items: Item[] = []
  // Only the newest rows can fit, so the walk starts there and stops once the words are full.
  const callRoom = Math.floor(input.budget / 3)
  let wordRoom = input.budget - estimateTokens(HEADING)
  let callsUsed = 0
  let isCallsFull = false
  let words = 0
  for (let at = input.rows.length - 1; at >= 0; at -= 1) {
    const row = input.rows[at]
    const item = row === undefined ? null : itemOf(row, input)
    if (item === null) continue
    if (item.isCall) {
      // Once one does not fit, no older one is taken: the index stays one unbroken run of the newest calls.
      isCallsFull ||= callsUsed + item.cost > callRoom
      if (isCallsFull) continue
      callsUsed += item.cost
      wordRoom -= item.cost
    } else {
      if (item.cost > wordRoom) break
      wordRoom -= item.cost
      words += 1
    }
    items.unshift(item)
  }
  if (words === 0) return ''
  // The window marks are not counted above: the oldest lines give way until the whole fits.
  while (items.length > 0 && estimateTokens(render(items)) > input.budget) items.shift()

  return items.some(item => !item.isCall) ? render(items) : ''
}
