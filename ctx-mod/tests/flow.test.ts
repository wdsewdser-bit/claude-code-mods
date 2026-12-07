import { describe, expect, test } from 'claude-code/testing'

import { renderFlow } from '../hooks/lib/flow.ts'
import { assemble } from '../hooks/lib/handoff.ts'
import { DEFAULTS, estimateTokens } from '../hooks/lib/types.ts'
import type { HistoryRecord } from '../hooks/lib/types.ts'

const row = (seq: number, over: Partial<HistoryRecord> = {}): HistoryRecord => ({
  seq,
  uuid: `u${seq}`,
  ts: seq,
  window: 1,
  role: 'assistant',
  text: `第 ${seq} 条`,
  ...over,
})
const person = (seq: number, text: string, over: Partial<HistoryRecord> = {}): HistoryRecord =>
  row(seq, { role: 'user', isPerson: true, text, ...over })
const call = (seq: number, over: Partial<HistoryRecord> = {}): HistoryRecord =>
  row(seq, { role: 'tool', tool: 'Bash', input: `git status ${seq}`, text: '工具输出原文', ...over })

const flow = (rows: HistoryRecord[], budget = 4_000, over: { shown?: Map<number, string>; listed?: Set<number> } = {}): string =>
  renderFlow({ rows, shownElsewhere: over.shown ?? new Map(), listedCalls: over.listed ?? new Set(), budget })

describe('renderFlow', () => {
  test('carries what was said word for word and one line per call, without the tool output', () => {
    const text = flow([
      person(1, '把按钮改成蓝色'),
      call(2),
      call(3, { tool: 'Edit', input: undefined, path: 'src/Button.tsx', isError: true }),
      row(4, { text: '改好了。' }),
    ])
    expect(text.split('\n').slice(2)).toEqual(['用户 #1：把按钮改成蓝色', '· #2 Bash git status 2', '· #3 Edit src/Button.tsx（失败）', '助手 #4：改好了。'])
    expect(text.startsWith('## 最近的对话\n')).toBe(true)
    expect(text).not.toContain('工具输出原文')
  })

  test('names a call by its short tool name, falling back to its description argument', () => {
    const text = flow([
      person(1, '看看'),
      call(2, { tool: 'mcp__ptc-run__run_code', input: undefined, args: 'description: 读取配置\ncode: return 1' }),
      call(3, { tool: 'mcp__anode__seat_click', input: undefined, args: 'x: 1\ny: 2' }),
    ])
    expect(text.split('\n').slice(3)).toEqual(['· #2 run_code 读取配置', '· #3 seat_click'])
  })

  test('leaves out earlier handoffs, plugin prompts, this mod\'s calls, display calls and calls listed elsewhere', () => {
    const text = flow(
      [
        row(1, { role: 'user', door: 'compaction', origin: 'plugin', text: '这是第 2 个窗口' }),
        row(2, { role: 'user', origin: 'plugin', text: 'ctx-mod：继续' }),
        call(3, { tool: 'mcp__ctx-mod__ledger_append' }),
        call(4, { tool: 'mcp__ccd_turn__update_plan' }),
        call(5),
        row(6, { door: 'note', text: '引擎备注' }),
        row(7, { role: 'user', door: 'attachment', isPerson: true, text: '回合中间插的话' }),
        row(8, { role: 'user', origin: 'coordinator', text: '协调者派的活' }),
      ],
      4_000,
      { listed: new Set([5]) },
    )
    expect(text.split('\n').slice(2)).toEqual(['用户 #7：回合中间插的话', '转交 #8：协调者派的活'])
  })

  test('fills from the newest back and stays within the budget', () => {
    const rows = Array.from({ length: 80 }, (_, i) => row(i + 1, { text: `回复${i + 1}：${'内容'.repeat(40)}` }))
    const text = flow(rows, 600)
    expect(estimateTokens(text)).toBeLessThanOrEqual(600)
    expect(text).toContain('助手 #80：')
    expect(text).not.toContain('助手 #1：')
  })

  test('gives the call index at most a third, keeping the newest calls', () => {
    const rows = [person(1, '开始'), ...Array.from({ length: 200 }, (_, i) => call(i + 2)), row(300, { text: '做完了' })]
    const text = flow(rows, 900)
    const calls = text.split('\n').filter(line => line.startsWith('· '))
    expect(estimateTokens(calls.join('\n'))).toBeLessThanOrEqual(300)
    expect(calls.at(-1)).toContain('#201')
    expect(text).toContain('用户 #1：开始')
    expect(text).toContain('助手 #300：做完了')
  })

  test('keeps the call index one unbroken run: a short older call never jumps a longer newer one', () => {
    const long = Array.from({ length: 30 }, (_, i) => call(i + 10, { input: 'x'.repeat(48) }))
    const text = flow([person(1, '开始'), call(2, { tool: 'Read', input: 'a' }), ...long], 600)
    const seqs = text.split('\n').filter(line => line.startsWith('· ')).map(line => Number(/#(\d+)/.exec(line)?.[1]))
    expect(seqs.length).toBeGreaterThan(0)
    expect(seqs.length).toBeLessThan(30)
    expect(seqs).toEqual(seqs.map((_, i) => 39 - seqs.length + 1 + i))
  })

  test('keeps what follows a fence that never closes, and closes it', () => {
    const body = ['看这里', '```', ...Array.from({ length: 20 }, (_, i) => `第${i}行`), '结论：可以合并'].join('\n')
    const text = flow([row(7, { text: body })])
    expect(text).toContain('结论：可以合并')
    expect(text).not.toContain('行已省略')
    expect(text.split('\n').filter(line => line.trim().startsWith('```')).length % 2).toBe(0)
  })

  test('folds a long code block, keeps a short one, and indents what follows the first line', () => {
    const long = ['```ts', ...Array.from({ length: 20 }, (_, i) => `const a${i} = ${i}`), '```'].join('\n')
    const text = flow([row(5, { text: `## 小结\n${long}\n\`\`\`\nshort\n\`\`\`` })])
    expect(text).toContain('  [代码 20 行已省略，见 #5]')
    expect(text).toContain('  ```\n  short\n  ```')
    expect(text).not.toContain('const a3')
    expect(text.split('\n').filter(line => line.startsWith('## '))).toEqual(['## 最近的对话'])
  })

  test('cuts a very long message in the middle and leaves no fence open', () => {
    const body = ['开头结论', '```', ...Array.from({ length: 10 }, () => '很长的一行'.repeat(40)), '```', '结尾问题'].join('\n')
    const text = flow([row(9, { text: body })])
    expect(text).toContain('开头结论')
    expect(text).toContain('结尾问题')
    expect(text).toContain('中间省略，用 history 读 #9')
    expect(text.split('\n').filter(line => line.trim().startsWith('```')).length % 2).toBe(0)
  })

  test('only points at words another section carries', () => {
    const text = flow([person(1, '很重要的请求原文')], 4_000, { shown: new Map([[1, '「最近的用户请求」']]) })
    expect(text).toContain('用户 #1：（原文见「最近的用户请求」）')
    expect(text).not.toContain('很重要的请求原文')
  })

  test('marks the windows when the tail spans more than one', () => {
    const text = flow([row(1), row(2, { window: 2 })])
    expect(text).toContain('—— 第 1 个窗口 ——\n助手 #1：第 1 条\n—— 第 2 个窗口 ——')
    expect(flow([row(1)])).not.toContain('个窗口 ——')
  })

  test('says nothing with no words or no room', () => {
    expect(flow([call(1)])).toBe('')
    expect(flow([row(1)], 100)).toBe('')
  })
})

describe('assemble with the conversation', () => {
  const input = { window: 2, home: '## 进行中的任务\n- t1', workset: '## 待改位置\nsrc/a.ts', actions: [], isMidTurn: false }

  test('asks only for the room left under the target, capped at flowTokens', () => {
    const asked: number[] = []
    const render = (budget: number): string => {
      asked.push(budget)

      return '## 最近的对话\n助手 #1：好'
    }
    const text = assemble({ ...input, flow: render }, DEFAULTS)
    expect(asked).toEqual([DEFAULTS.flowTokens])
    expect(text.indexOf('## 最近的对话')).toBeLessThan(text.indexOf('## 待改位置'))

    const without = assemble(input, DEFAULTS)
    asked.length = 0
    assemble({ ...input, flow: render }, { ...DEFAULTS, handoffTokens: estimateTokens(without) + 300 })
    expect(asked).toEqual([299])
  })

  test('never pushes another section out, and 0 turns it off', () => {
    const asked: number[] = []
    const render = (budget: number): string => {
      asked.push(budget)

      return '## 最近的对话'
    }
    const big = { ...input, workset: `## 待改位置\n${'一行代码'.repeat(600)}`, flow: render }
    expect(assemble(big, { ...DEFAULTS, handoffTokens: 900 })).not.toContain('## 最近的对话')
    expect(assemble({ ...input, flow: render }, { ...DEFAULTS, flowTokens: 0 })).toBe(assemble(input, DEFAULTS))
    expect(asked).toEqual([])
  })
})
