// Tests for scripts/mod-compat-check.ts. Every test builds a throwaway mods tree and a fake "binary" (a text file
// holding the quoted names the engine is supposed to have) under os.tmpdir(), so no real claude binary is read.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT = path.join(here, 'mod-compat-check.ts')

const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

// files: { 'hooks/register.ts': '...', ... } for one mod named "m"; contract: member names, or null for none.
function fixture(t, files, contract) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mod-compat-test-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const mods = path.join(base, 'mods')
  write(path.join(mods, 'm', '.claude-plugin', 'plugin.json'), '{"name":"m"}\n')
  for (const [rel, text] of Object.entries(files)) write(path.join(mods, 'm', rel), text)
  const binary = path.join(base, 'claude.bin')
  write(binary, 'xx "ev.real" yy "tool.call" zz\n')
  const contractFile = path.join(base, 'contract', 'index.d.ts')
  if (contract) write(contractFile, 'export interface Api {\n' + contract.map((m) => '  ' + m + ': unknown\n').join('') + '}\n')
  return { mods, binary, contractFile }
}

const run = (f, extra = []) => {
  const r = spawnSync(process.execPath, [SCRIPT, '--claude', f.binary, '--mods', f.mods, '--contract', f.contractFile, ...extra], {
    encoding: 'utf8',
    timeout: 120000,
  })
  return { status: r.status, out: String(r.stdout || '') + String(r.stderr || '') }
}

test('a shipped name that a test also uses is still checked as shipped', (t) => {
  const f = fixture(t, {
    'hooks/register.ts': "export const register = ($) => { $.gone.away(); $.tool.call() }\n",
    'tests/register.test.ts': "test('x', () => { $.gone.away() })\n",
  }, ['tool', 'call'])
  const r = run(f)
  assert.equal(r.status, 1, r.out)
  assert.match(r.out, /^ {2}MISSING {3}gone\.away {2}\(m, m\/hooks\/register\.ts:1\)$/m)
  assert.doesNotMatch(r.out, /gone\.away.*\(test only\)/)
})

test('a *.test.ts beside register.ts is test scope, not shipped source', (t) => {
  const f = fixture(t, {
    'hooks/register.ts': "export const register = ($) => { on('ev.real', () => {}) }\n",
    'hooks/register.test.ts': "on('mock.only', () => {})\n",
  }, ['tool', 'call'])
  const r = run(f)
  assert.equal(r.status, 0, r.out)
  assert.match(r.out, /mock\.only .*\(test only\)/)
  assert.match(r.out, /1 mods, 1 source files/)
})

test('without an engine contract plugin.root is unverified, not missing', (t) => {
  const f = fixture(t, { 'hooks/register.ts': "export const register = ($) => { const r = $.plugin.root }\n" }, null)
  const r = run(f)
  assert.equal(r.status, 0, r.out)
  assert.match(r.out, /UNVERIFIED plugin\.root/)
  assert.match(r.out, /engine contract {3}\(none found/)
  assert.match(r.out, /0 missing, 1 suspicious/)
  assert.equal(run(f, ['--strict']).status, 1, '--strict still fails on it')
})

test('without an engine contract any other $ member missing from the binary is still missing', (t) => {
  const f = fixture(t, { 'hooks/register.ts': "export const register = ($) => { $.session.vanished(); $.tool.call() }\n" }, null)
  const r = run(f)
  assert.equal(r.status, 1, r.out)
  assert.match(r.out, /^ {2}MISSING {3}session\.vanished {2}\(m, m\/hooks\/register\.ts:1\)$/m)
  assert.doesNotMatch(r.out, /UNVERIFIED/)
})

test('with an engine contract a $ member is ok when declared and missing when not', (t) => {
  const declared = fixture(t, { 'hooks/register.ts': "export const register = ($) => { const r = $.plugin.root }\n" }, ['plugin', 'root'])
  const ok = run(declared)
  assert.equal(ok.status, 0, ok.out)
  assert.match(ok.out, /0 missing, 0 suspicious/)
  const lacking = fixture(t, { 'hooks/register.ts': "export const register = ($) => { const r = $.plugin.root }\n" }, ['plugin'])
  const bad = run(lacking)
  assert.equal(bad.status, 1, bad.out)
  assert.match(bad.out, /^ {2}MISSING {3}plugin\.root/m)
})
