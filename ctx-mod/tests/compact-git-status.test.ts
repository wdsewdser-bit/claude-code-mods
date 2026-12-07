import { expect, test } from 'claude-code/testing'
import { compactGitStatus } from '../hooks/lib/compact-git-status.ts'

const untracked = Array.from({ length: 14 }, (_, index) => `?? fixtures/generated-${index}.json`)
const snapshot = (rows: readonly string[], newline = '\n') => [
  '<system-reminder>',
  'The user is the author of this session.',
  'This is the git status at the start of the conversation.',
  '',
  'Current branch: staged-work',
  '',
  'Status:',
  ...rows,
  '',
  'Recent commits:',
  '0000000 Keep actual commit text',
  '</system-reminder>',
].join(newline)

test('preserves tracked files, conflicts, recent commits and engine truncation', () => {
  const tracked = [' M src/work.ts', 'R  old.ts -> new.ts', 'UU src/conflict.ts', 'A  staged.ts']
  const truncated = '... (truncated: more paths exist)'
  const before = snapshot([...tracked, ...untracked, truncated], '\r\n')
  const after = compactGitStatus(before)

  expect(after).toBe(snapshot([
    ...tracked,
    ...untracked.slice(0, 4),
    '[10 untracked paths omitted from this snapshot. Run git status --short before editing or staging to see current paths.]',
    truncated,
  ], '\r\n'))
  expect(after.length).toBeLessThan(before.length)
  expect(compactGitStatus(after)).toBe(after)
})

test('leaves clean, small, or unfamiliar snapshots unchanged', () => {
  for (const before of [
    snapshot(['(clean)']),
    snapshot(untracked.slice(0, 8)),
    snapshot(['malformed status', ...untracked]),
    snapshot(untracked).replace('This is the git status at the start of the conversation.', 'Quoted git output'),
    snapshot(untracked).replace('Recent commits:', 'Unfamiliar template:'),
  ]) {
    expect(compactGitStatus(before)).toBe(before)
  }
})
