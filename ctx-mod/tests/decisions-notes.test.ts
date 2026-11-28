// The notes ctx-mod itself puts under a held message it submits again are not the
// person's words: they never become decisions, while the person's own words beside
// them still do.

import { describe, expect, test } from 'claude-code/testing'

import { extractDecisions } from '../hooks/lib/decisions.ts'
import type { HistoryRecord } from '../hooks/lib/types.ts'

const person = (seq: number, text: string): HistoryRecord => ({
  seq,
  uuid: `p${seq}`,
  ts: 1_700_000_000_000 + seq * 1_000,
  window: 1,
  role: 'user',
  isPerson: true,
  text,
})

const texts = (rows: readonly HistoryRecord[]): string[] => extractDecisions(rows).map(decision => decision.text)

const LOST = '（附件提示：这条消息原本带了 1 个附件（图片），换窗口时无法保留，只补发了文字。请不要猜测附件里是什么，等用户重新粘贴。）'
const IMAGES = '（用户原消息附了图片，已保存在：C:/tmp/57.png，请用 Read 查看。）'

describe('the mod’s own notes under a re-submitted message', () => {
  test('the lost-attachment note yields no decision', () => {
    expect(texts([person(1, `帮我看看这个报错\n\n${LOST}`)])).toEqual([])
  })

  test('both notes together are cut, and the person’s own rule above them stays', () => {
    expect(texts([person(1, `以后一律用 pnpm。\n\n${IMAGES}\n${LOST}`)])).toEqual(['以后一律用 pnpm。'])
  })

  test('a line the person wrote that opens like a note, with their words after it, is still theirs', () => {
    expect(texts([person(1, `（附件提示：不要删）\n以后不要动 vite.config。`)])).toContain('以后不要动 vite.config。')
  })
})
