import test from 'node:test'
import assert from 'node:assert/strict'
import { decideAgy, agySessionRecordOf } from '../scripts/keepalive-lib.mjs'

const now = 10 * 3_600_000
const rec = extra => ({ ...agySessionRecordOf({ conversationId: 'c1', contextTokens: 50000, startedAt: now - 600_000, now: now - 300_000 }), ...extra })

test('AGY 保活：上下文太小直接停', () => {
  assert.deepEqual(decideAgy(rec({ contextTokens: 9000 }), {}, now), { action: 'drop', reason: 'small' })
  assert.equal(decideAgy(rec({}), {}, now).action, 'replay')
})

test('AGY 保活：从最后一次真实使用算闲置超过 agyMaxHours 就停，可配置', () => {
  const idle = rec({ lastActivityAt: now - 2 * 3_600_000, startedAt: now - 2 * 3_600_000 })
  assert.deepEqual(decideAgy(idle, {}, now), { action: 'drop', reason: 'idle' })
  assert.equal(decideAgy(idle, { agyMaxHours: 2.5 }, now).action, 'replay')
})

test('AGY 保活记录带 contextTokens', () => {
  assert.equal(agySessionRecordOf({ conversationId: 'c', contextTokens: 12345 }).contextTokens, 12345)
  assert.equal(agySessionRecordOf({ conversationId: 'c' }).contextTokens, 0)
})

test('AGY 保活：agyEnabled:false 只关 AGY，Claude 侧总开关不受影响', () => {
  assert.deepEqual(decideAgy(rec({}), { agyEnabled: false }, now), { action: 'skip', reason: 'disabled' })
  assert.equal(decideAgy(rec({}), { agyEnabled: true }, now).action, 'replay')
})
