import { describe, expect, test } from 'claude-code/testing'

import { gapTtls } from '../scripts/gap-ttl.ts'
import { pickClaude, resolveDataDir } from '../scripts/runner-paths.ts'

const NPM = 'C:\\Users\\u\\AppData\\Roaming\\npm'
const BUNDLED = `${NPM}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`

describe('pickClaude', () => {
  test('an npm install on Windows runs the claude.exe behind the shim, not the shim', () => {
    const where = `${NPM}\\claude\r\n${NPM}\\claude.cmd\r\n`
    expect(pickClaude(where, 'win32', path => path === BUNDLED)).toBe(BUNDLED)
  })

  test('a claude.exe on PATH wins, wherever it is listed', () => {
    const where = `${NPM}\\claude\r\n${NPM}\\claude.cmd\r\nC:\\Tools\\claude.exe\r\n`
    expect(pickClaude(where, 'win32', () => true)).toBe('C:\\Tools\\claude.exe')
  })

  test('a shim with no claude.exe behind it is no answer, so the desktop app is searched', () => {
    expect(pickClaude(`${NPM}\\claude\r\n${NPM}\\claude.cmd\r\n`, 'win32', () => false)).toBeUndefined()
  })

  test('elsewhere the first line of which is used as is', () => {
    expect(pickClaude('/usr/local/bin/claude\n', 'linux', () => false)).toBe('/usr/local/bin/claude')
  })
})

describe('resolveDataDir', () => {
  test('the default is under the home directory', () => {
    expect(resolveDataDir('~/.claude/cache-keeper', 'C:\\Users\\u', 'C:\\Users\\u\\bench')).toBe(
      'C:\\Users\\u/.claude/cache-keeper',
    )
  })

  test('an absolute path is kept, without its trailing slash', () => {
    expect(resolveDataDir('D:/ck/', '/home/u', '/home/u/bench')).toBe('D:/ck')
    expect(resolveDataDir('/data/ck', '/home/u', '/home/u/bench')).toBe('/data/ck')
  })

  test('a relative path is under the cells\' working directory, as the mod reads it there', () => {
    expect(resolveDataDir('.cache-keeper', '/home/u', '/home/u/bench')).toBe('/home/u/bench/.cache-keeper')
  })
})

describe('gapTtls', () => {
  test('a 5m cache switched to 1h expires by the 5m it was written under, the rebuild priced at 1h', () => {
    expect(gapTtls('5m', '1h')).toEqual({ expiry: '5m', write: '1h', defaulted: false })
  })

  test('a 1h cache switched to 5m expires by its 1h', () => {
    expect(gapTtls('1h', '5m')).toEqual({ expiry: '1h', write: '5m', defaulted: false })
  })

  test('each side falls back on the other, and 5m when neither is known', () => {
    expect(gapTtls(null, '1h')).toEqual({ expiry: '1h', write: '1h', defaulted: false })
    expect(gapTtls('1h', null)).toEqual({ expiry: '1h', write: '1h', defaulted: false })
    expect(gapTtls(null, null)).toEqual({ expiry: '5m', write: '5m', defaulted: true })
  })
})
