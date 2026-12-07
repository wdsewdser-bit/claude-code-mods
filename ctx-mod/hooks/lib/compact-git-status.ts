const KEEP_UNTRACKED_PATHS = 4
const MIN_OMITTED_PATHS = 8
const STATUS = /^(?<heading>Status:\r?\n)(?<paths>[^]*?)(?=\r?\n\r?\nRecent commits:\r?\n)/m
const ENGINE_SNAPSHOT = /^This is the git status at the start of the conversation\./m
const PORCELAIN_LINE = /^(?:\?\?|!!|[ MADRCUT]{2}) .+/

/** Shortens the engine's one-time Git snapshot without hiding tracked or conflicted files. */
export const compactGitStatus = (text: string): string => {
  if (!ENGINE_SNAPSHOT.test(text)) return text

  const match = STATUS.exec(text)
  const heading = match?.groups?.heading
  const paths = match?.groups?.paths
  if (match === null || heading === undefined || paths === undefined) return text

  const newline = heading.endsWith('\r\n') ? '\r\n' : '\n'
  const rows = paths.split(newline)
  // Preserve the engine's warning when the snapshot itself stopped before git's full list.
  const truncation = rows.at(-1)?.startsWith('… (truncated') || rows.at(-1)?.startsWith('... (truncated')
    ? rows.pop()
    : undefined
  if (!rows.every(row => PORCELAIN_LINE.test(row))) return text

  let untracked = 0
  const kept = rows.filter(row => !row.startsWith('?? ') || ++untracked <= KEEP_UNTRACKED_PATHS)
  const omitted = untracked - KEEP_UNTRACKED_PATHS
  if (omitted < MIN_OMITTED_PATHS) return text

  kept.push(`[${omitted} untracked paths omitted from this snapshot. Run git status --short before editing or staging to see current paths.]`)
  if (truncation !== undefined) kept.push(truncation)

  return text.slice(0, match.index) + heading + kept.join(newline) + text.slice(match.index + match[0].length)
}
