// mcp/server.mjs (run_code for hosts that are not Claude Code): a program killed by the server's timeout still reports
// what it printed and which writes already took effect, read from the runner's streaming log and op journal.
//   node --test tests/mcp-server.test.mjs      (from the ptc-run folder)
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const NL = String.fromCharCode(10)

const callServer = (env, args) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [path.join(root, 'mcp', 'server.mjs')], {
    windowsHide: true, env: Object.assign({}, process.env, env),
  })
  let buf = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', d => {
    buf += d
    for (const line of buf.split(NL)) {
      let msg
      try { msg = JSON.parse(line) } catch { continue }
      if (msg.id === 2) { child.stdin.end(); resolve(msg.result) }
    }
  })
  child.on('error', reject)
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + NL)
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'run_code', arguments: args } }) + NL)
})

test('a timeout reports the printed output and the writes that took effect', { timeoutMs: 60000 }, async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ptc-mcp-'))
  const scope = 'mcp-timeout-' + process.pid
  const res = await callServer({ PTC_MCP_CWD: work, PTC_MCP_SCOPE: scope, PTC_RUN_READONLY: '0' }, {
    description: 'x',
    code: 'tools.write({ path: "a.txt", content: "x" }); console.log("step one done"); while (true) {}',
    timeoutMs: 1000,
  })
  const text = res.content[0].text
  assert.equal(res.isError, true)
  assert.match(text, /^\[RESULT_UNKNOWN\] 程序在 1 秒超时被终止/)
  assert.match(text, /本程序已生效的写操作：\n- write a\.txt/, 'the write is reported: ' + text)
  assert.match(text, /step one done/, 'the printed output is reported: ' + text)
  assert.equal(fs.readFileSync(path.join(work, 'a.txt'), 'utf8'), 'x')
  const dir = path.join(os.tmpdir(), 'cc-ptc', scope)
  const left = fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => n.startsWith('run-')) : []
  assert.deepEqual(left, [], 'the log and the op journal are removed')
  fs.rmSync(dir, { recursive: true, force: true })
  fs.rmSync(work, { recursive: true, force: true })
})
