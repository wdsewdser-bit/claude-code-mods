// Paths run-experiments.ts works out before it starts a cell. No imports, so
// the mod's tests can load it.

// Which line of `where claude` / `which claude` can be spawned. On Windows an npm install lists an extensionless sh shim first and a .cmd
// second. Node spawns neither without a shell (ENOENT, and EINVAL for .cmd),
// and through cmd.exe the empty `--tools ''` and any spaced argument would be
// mangled. The shim only forwards to the claude.exe the npm package ships, so
// that is spawned directly.
export const pickClaude = (
  output: string,
  platform: string,
  exists: (path: string) => boolean,
): string | undefined => {
  const lines = output
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
  if (platform !== 'win32') return lines[0]
  const exe = lines.find(line => /\.exe$/i.test(line))
  if (exe !== undefined) return exe
  for (const line of lines) {
    if (!/(^|[\\/])claude(\.cmd|\.ps1)?$/i.test(line)) continue
    const dir = line.replace(/[\\/][^\\/]*$/, '')
    const bundled = `${dir}\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe`
    if (exists(bundled)) return bundled
  }

  return undefined
}

// The mod's dataDir as the cells see it: a leading ~ is the home directory,
// as the mod's boot() reads it; any other relative path is under the cells'
// working directory, their session cwd.
export const resolveDataDir = (value: string, home: string, workDir: string): string => {
  const trimmed = value.replace(/[\\/]+$/, '')
  if (trimmed.startsWith('~')) return `${home.replace(/[\\/]+$/, '')}${trimmed.slice(1)}`
  if (/^([a-z]:)?[\\/]/i.test(trimmed)) return trimmed

  return `${workDir.replace(/[\\/]+$/, '')}/${trimmed}`
}
