// One session's state: it owns the files under `dir`, wires the pure library
// modules together and is the only thing the engine hooks talk to. Nothing here
// reaches the engine, the clock or the disk on its own — every file and every
// timestamp arrives through the injected `Io`, so the module runs in a bare
// interpreter with no fs, no DOM and no timers.

import type {
  Anchor,
  CacheState,
  Config,
  FileActivity,
  HistoryRecord,
  LedgerEntry,
  LedgerInput,
  LedgerSnapshot,
  Overflow,
  Role,
  TaskStatus,
} from './types.ts'
import { estimateTokens, isRelay, parseJsonl, toJsonl } from './types.ts'
import {

  byteLength,

  clipRecord,
  createQueue,

  loadedTools,
  personRequests,
  repliesAnswered,
  readRecord,
  recentActions,
  SEARCH_LIMIT_MAX,
  search,
  searchLimit,
  groupsWanted,
  isOwnRow,
  manifestName,
  overflowName,
  parseHistoryText,
  parseManifest,
  partOrigin,
  partsCovering,
  segmentName,
  segmentSeq,
  shardName,
  sliceBounds,
  splitParts,
  stripInjected,
  toolGroupOf,
} from './history.ts'
import type { LoadedTool, OverflowFailure, SearchHit, Shard } from './history.ts'
import {
  archiveName,
  hasFreshEntry,
  isFamily,
  MAX_FAMILY_SHOWN,
  pageOf,
  QUERY_DEFAULT_LIMIT,
  QUERY_MAX_LIMIT,
  recordKey,
  renderEntries,
  renderHome,
  renderQueryResult,
  SNAPSHOT_PREFIX,
  stamp,
  tasksOf,
  turnPage,
  validate,
} from './ledger.ts'
import type { AnchorCheck, ArchivePage, TaskState } from './ledger.ts'
import { activitiesOf, filesOf, locate, pathKey, pathsToRead, relativePath, renderWorkset, snippetsOf } from './workset.ts'
import type { FileContent, OpenTask } from './workset.ts'
import { renderFlow } from './flow.ts'
import { assemble, ENDED_STATE, renderAgents, renderCoverage, renderLoadReason, renderTools, rewriteOf } from './handoff.ts'
import type { RebuiltTool } from './handoff.ts'
import { extractDecisions, renderDecisions } from './decisions.ts'
import { BACKFILL_PREFIX, isBackfillPending, PENDING_FILE, withBackfillPrefix } from './backfill.ts'
import { cursorOf, notedFromLines, renderNoted } from './noter.ts'
import type { NotedDecision } from './noter.ts'
import { detectLineage, lineageFrom } from './lineage.ts'
import type { Lineage } from './lineage.ts'
import type { DecisionRevoke } from './decisions.ts'
import { describeFill, gateSwitch, isCold, judgeSwitch, levelOf } from './usage.ts'

// Kept exported from here: the hooks and the tests have read it from this module all along.
export { stripInjected } from './history.ts'

export type Io = {
  read: (path: string) => Promise<string>
  write: (path: string, text: string) => Promise<void>
  now: () => number
  /** Told about every failed write, so the caller can log what the queue would otherwise swallow. */
  onWriteError?: (path: string, error: unknown) => void
  /** Whether the path exists; lets a failed read be told from an absent file. */
  exists?: (path: string) => Promise<boolean>
  /** Moves `from` over `to` in one step; without it a file is written in place. */
  rename?: (from: string, to: string) => Promise<void>
  /** Deletes the file; a missing file is not an error. */
  remove?: (path: string) => Promise<void>
  /** The names of the files in a directory; without it only the older shared table is read. */
  list?: (path: string) => Promise<readonly string[]>
  /** Session directories under the data root; first import only. */
  directories?: (path: string) => Promise<readonly string[]>
  /** Physical transcript opening, when available (messages() can be tail-limited). */
  firstUser?: () => Promise<string | undefined>
  /**
   * The session's working directory. Only the handoff text uses it, to show paths inside it
   * relative to it; what is stored on disk keeps the absolute paths. Left out, paths stay as they are.
   */
  cwd?: () => string | undefined | Promise<string | undefined>
  /**
   * Runs git in a directory, for the handoff's list of files this session changed and has not committed.
   * Left out, that list is not built; a failure or timeout marks the files as unchecked, never as clean.
   */
  git?: (args: readonly string[], cwd: string) => Promise<{ code: number; stdout: string; stderr?: string }>
  /**
   * Hands the handoff's candidates to a scorer that only logs (the decision-API shadow run). Fire and
   * forget: it never changes the handoff, and its absence or failure changes nothing either.
   */
  shadow?: (job: ShadowJob) => void
}

/** What a shadow scorer is given: the latest requests and the items the handoff chose among. */
export type ShadowJob = {
  window: number
  input: string
  candidates: { id: string; kind: 'task' | 'history'; shown: boolean; text: string }[]
}

/** A file the session wrote, kept apart from the reads so no window filter or eviction loses it. */
export type WriteNote = { path: string; window: number; seq: number; ts: number }

export type Env = {
  /** The context tokens the engine last reported; unknown on the first request. */
  tokens: number | undefined
  /** The compaction threshold the fill is measured against. */
  limit: number
  /** cache-keeper's published state, when that mod is loaded at all. */
  cache: CacheState | null
  fiveHourPercent: number | undefined
}

export type ToolResult = { result: string; isError?: true }

/** What one merge of a pending backfill did: the seqs it booked, and what it refused to book. */
export type BackfillMerge = { added: number[]; dropped: { task_id: string; reason: string }[] }

/** A switch the model asked for and the gate stood behind, until the turn ends. */
/** `requests` and `seq` are the request count and history seq at approval: calls of the approving step are let through. */
export type Pending = { reason: string; at: number; requests: number; seq: number }

/** One conversation row as the engine hands it over; seq, ts and window are ours. */
export type RecordInput = {
  uuid: string
  role: Role
  isPerson?: true
  /** The engine's origin kind of a prompt row, when the caller has it. */
  origin?: string
  tool?: string
  path?: string
  /** A one-line summary of the tool call's input, when the caller has one. */
  input?: string
  isError?: true
  /** The deferred tools a ToolSearch call loaded, when the caller has them. */
  loaded?: string[]
  /** The door of a row outside prompt, response and tool-result; those three carry none. */
  door?: string
  /** The attachment type behind such a row. */
  name?: string
  /** The tool call's arguments in full, as `formatArgs` writes them. */
  args?: string
  /** The `tool_use_id` of the call behind a tool row. */
  callId?: string
  text: string
}

/**
 * One subagent as the handoff needs it. The lib declares its own shape instead
 * of importing the engine's `AgentInfo`, so it stays loadable without the
 * `claude-code` types; the register maps the engine's rows onto this.
 */
export type AgentNote = {
  id: string
  type: string
  description: string
  state: string
  /** For an ended subagent: how long it has been idle and whether its cache is cold, ready to print. */
  cache?: string
}

/**
 * A subagent the main loop started, kept in the session: the engine lists an agent
 * only while it runs, but SendMessage still reaches it by `id` after it ends, so a
 * later window has to be told about it. `ended` is set when its own turn completes.
 */
export type AgentSeen = {
  id: string
  type: string
  description: string
  model?: string
  window: number
  ts: number
  ended?: boolean
  /** The Agent call's `name`, which SendMessage also takes as a recipient. */
  name?: string
  /** When the subagent last ran: its spawn, a resume, or the end of its latest turn. */
  lastActiveAt?: number
  /** Its latest request's input size (input + cache read + cache write), as the API reported it on `turn.step`. */
  contextTokens?: number
}

/**
 * A conversation row as the engine hands it over, kept to the fields this mod
 * files: the lib declares its own shape rather than importing the engine's, so
 * it stays loadable without the `claude-code` types.
 */
export type ImportedMessage = {
  role: 'user' | 'assistant'
  text: string
  toolUses: readonly {
    tool: string
    input?: unknown
    /** The tool call's input summary, computed by whoever built the message. */
    brief?: string
    /** The engine's id of the call, which later lines the conversation up with the rows. */
    callId?: string
    /** The call's arguments in full, as `formatArgs` writes them. */
    args?: string
    text?: string
    isError?: boolean
  }[]
}

/** How `openingOf` in handoff.ts begins; kept as a pattern so the window number may vary. */
const HANDOFF_OPENING = /^这是第\s*\d+\s*个窗口，上一个窗口的对话不在上下文里/

/** Whether a text is this mod's own handoff, the row a window opens with. */
export const isHandoffText = (text: string): boolean => HANDOFF_OPENING.test(text.trim())

/** Openings that are never a person's words, even from a confirmed source: a slash command is typed in the composer too. */
const ENVELOPE_OPENINGS = [
  '<command-name>',
  '<command-message>',
  '<command-args>',
  '<local-command-stdout>',
  '<local-command-stderr>',
  '<local-command-caveat>',
  '<task-notification>',
  '<system-reminder>',
] as const

/** A project thread's wake, up to the tag of the message that triggered it: that tag says who wrote it. */
const WAKE_TRIGGER = /<wake\b[^>]*>[\s\S]*?(<message\b[^>]*\btrigger="true"[^>]*>)/

/**
 * Whether a text is a wake some agent's message triggered, not a person's. A
 * wake arrives from the same origin whoever wrote the message, so only the
 * `from` on the triggering message tells the two apart.
 */
const isAgentWake = (text: string): boolean => {
  const trigger = WAKE_TRIGGER.exec(text)?.[1]

  return trigger !== undefined && !/\bfrom="human"/.test(trigger)
}

/**
 * Whether a user row came from a person. The engine files its own notices —
 * system reminders, command envelopes, task notifications, the continuation
 * header — in the same door, and the handoff must not read them as a request.
 * When the origin already says a person sent it, a text that merely starts with
 * `<` (a pasted `<task>` or HTML) is theirs; without an origin any `<` is doubted.
 */
export const looksLikePerson = (text: string, isConfirmed = false): boolean => {
  const head = text.trim()

  return !(
    (isConfirmed ? ENVELOPE_OPENINGS.some(opening => head.startsWith(opening)) : head.startsWith('<')) ||
    isAgentWake(head) ||
    head.startsWith('This session is being continued from a previous conversation') ||
    head.startsWith('Caveat:') ||
    head.startsWith('ctx-mod：') ||
    // The opening line of this mod's own handoff, which a window starts with as a user row.
    HANDOFF_OPENING.test(head)
  )
}

/**
 * The person rows as the home page shows them. Rows written before the
 * injected-head rule may still carry the engine's `<system-reminder>` block, and
 * the home page must show only what the person actually wrote.
 */
const displayRequests = (rows: readonly HistoryRecord[]): HistoryRecord[] =>
  rows.map(row => {
    const text = stripInjected(row.text)

    return text === row.text ? row : { ...row, text }
  })

/** How long an approved switch stays valid: past this the model's turn never ended. */
const PENDING_MS = 120_000

/** The cross-session table's file name; it sits beside the sessions' own directories. */
const COSTLY_FILE = 'costly.json'
/** The directory of the sessions' own cross-session files; each session writes only its own. */
const SHARED_DIR = 'costly'

/** The held-back user messages, kept in the session's directory until they are delivered. */
const HELD_FILE = 'held.json'

/** The decisions the person took back, kept beside the ledger so a new window still knows. */
const DECISION_FILE = 'decisions.jsonl'
/** What the note-taker under `scripts/` has settled, one record per line; only it writes here. */
const NOTED_FILE = 'noted.jsonl'
/** How far the note-taker has read: messages at or below this seq never go through the rules again. */
const NOTER_CURSOR_FILE = 'noter-cursor.json'

/**
 * A non-text item a held prompt carried, as the engine names it: the kind, and
 * the media type or file name when it had them. Never its bytes, which no
 * plugin is given.
 */
export type HeldAttachment = { type: string; mediaType?: string; filename?: string }

type HeldItem = {
  id: number
  text: string
  at: number
  attachments: HeldAttachment[]
  /** Where Claude saved the pasted images, when it saved them: a re-submission points there. */
  images: string[]
  /** The origin kind of a message that was not the person's own (another session, a trigger): re-submitted framed, never as the person's. */
  from?: string
}

/** The paths a held row kept; a row written before this field has none. */
const imagesOf = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item !== '')
    : []

/** The attachments a held row carried; a row written before this field has none. */
const attachmentsOf = (value: unknown): HeldAttachment[] => {
  if (!Array.isArray(value)) return []
  const kept: HeldAttachment[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue
    const row = entry as Record<string, unknown>
    if (typeof row.type !== 'string' || row.type === '') continue
    const attachment: HeldAttachment = { type: row.type }
    if (typeof row.mediaType === 'string') attachment.mediaType = row.mediaType
    if (typeof row.filename === 'string') attachment.filename = row.filename
    kept.push(attachment)
  }

  return kept
}

/** Reads held.json; a missing or damaged file means nothing is held, never an error. */
const heldFrom = (text: string | null): HeldItem[] => {
  if (text === null) return []
  try {
    const parsed: unknown = JSON.parse(text)
    const items = typeof parsed === 'object' && parsed !== null ? (parsed as { items?: unknown }).items : undefined
    if (!Array.isArray(items)) return []
    const kept: HeldItem[] = []
    for (const item of items) {
      if (typeof item !== 'object' || item === null) continue
      const row = item as Record<string, unknown>
      if (typeof row.id !== 'number' || !Number.isInteger(row.id) || typeof row.text !== 'string') continue
      kept.push({
        id: row.id,
        text: row.text,
        at: typeof row.at === 'number' ? row.at : 0,
        attachments: attachmentsOf(row.attachments),
        images: imagesOf(row.images),
        ...(typeof row.from === 'string' && row.from !== '' ? { from: row.from } : {}),
      })
    }

    return kept.sort((a, b) => a.id - b.id)
  } catch {
    return []
  }
}

/**
 * How long a measure holds: past this the table forgets it, so a load is no longer held
 * back by it, and a rebuild that still happens is measured and recorded again.
 */
const SHARED_MS = 30 * 24 * 3_600_000

/** How much of the previous window's last assistant reply the handoff carries. */
const LAST_REPLY_CHARS = 6_000

/** What the model reads when a switch is approved: it has to end the turn now. */
const APPROVED =
  '已批准换窗口。请立即结束本回合：不要再调用任何工具，用一句话说明你停在哪里即可。'

/** Activities kept in memory (and in meta): enough for the working set, not the whole session. */
const MAX_ACTIVITIES = 500

/** Words in a request too common to point at anything in the history. */
const HINT_STOPWORDS = new Set(['https', 'http', 'claude', 'session', 'window', 'function', 'return', 'string', 'number', 'undefined', 'console', 'default', 'because', 'should', 'please', 'message'])

/** How many request identifiers get history pointers, and how many pointers each. */
const MAX_HINT_WORDS = 6
const MAX_HINT_HITS = 3

/** Files remembered as written by this session: one row per file, the oldest dropped first. */
const MAX_WRITES = 300

/** Directories git is asked about when a handoff is built: the most recently written first. */
const MAX_GIT_DIRS = 40

/** Rows of the uncommitted-files section before the rest are only counted. */
const MAX_UNCOMMITTED_SHOWN = 20

/** Subagents kept for the handoff; past this the oldest are dropped, which keeps meta.json small. */
const MAX_ROSTER = 50

/**
 * A request rebuilt the cache when it read under this share of the request before it,
 * and by more than the minimum: a small drop in a small window is not a rebuild.
 */
const REBUILT_READ_SHARE = 0.9
const REBUILT_MIN_DROP = 5_000

type StepUsage = { input: number; read: number; write: number; model?: string }

/** The assumptions used when a session has never switched and cannot say what its prefix costs. */
const DEFAULT_PREFIX = 30_000
const DEFAULT_HANDOFF = 8_000

/** The requests assumed to remain when the model does not say more work is coming. */
const REMAINING_REQUESTS = 100
const REMAINING_REQUESTS_LAST = 5

/** How many windows a default history search covers. */
const SEARCH_WINDOWS = 3

const STATUS_LABEL: Record<TaskStatus, string> = {
  in_progress: '进行中',
  done: '已完成',
  superseded: '已被取代',
  blocked: '受阻',
}

type State = {
  window: number
  part: number
  seq: number
  ledgerSeq: number
  switchTimes: number[]
  requestsSinceSwitch: number
  /** Only remembered in memory: a reloaded session has no live turn to measure the cache against. */
  lastRequestAt: number | null
  reminded: { boundary: boolean; soft: boolean; urgent: boolean }
  /** The context fill when the ledger clock last reset (an entry or a fresh window); null until first seen. */
  ledgerBase: number | null
  /** Whether this stretch of growth since `ledgerBase` has already been nudged: one stretch is said once. */
  ledgerNudged: boolean
  archive: ArchivePage[]
  activities: FileActivity[]
  /** Every file written, newest write per file: what the handoff checks against git. */
  writes: WriteNote[]
  roster: AgentSeen[]
  /** Tool group -> the tokens its first load rewrote, the latest such load's; persisted, so a reloaded session still knows. */
  costlyLoads: Record<string, number>
  /** Groups a ToolSearch loaded since the last main-loop request: not persisted, judged by the next request's usage. */
  pendingLoads: string[]
  /** The main loop's last measured request; not persisted. Null at a window's start. */
  lastStepUsage: StepUsage | null
  /** `requestsSinceSwitch` when a ledger_append last came back as an error: no switch is approved in that step. Not persisted. */
  ledgerFailedAt: number | null
  /** Groups the gate has held back in this window: each is held back once, the second try goes through. Not persisted. */
  gateAsked: string[]
  /** Groups the gate held back and no load has taken yet: a switch made now is for them. Not persisted. */
  gateWanted: string[]
  lastPrefix: number | null
  lastHandoff: number | null
  /** The `at` of the last cache-keeper snapshot booked into the ledger, so it is booked once. */
  bookedSnapshotAt: number | null
  /**
   * The backfill-created tasks whose existence was already said to the model, once each:
   * the ledger_append note and the reminder share this list, and it is persisted, so a
   * reloaded session does not say the same thing again.
   */
  backfillTold: string[]
  /** The current ledger page, exactly what ledger.jsonl holds. */
  page: LedgerEntry[]
  pending: Pending | null
}

export type Session = {
  record: (row: RecordInput) => Promise<HistoryRecord>
  activity: (tool: string, input: Readonly<Record<string, unknown>>, seq: number, isError: boolean, result?: string) => void
  noteRequest: () => void
  reminder: (env: Env) => string | null
  ledgerAppend: (input: unknown, env: Env) => Promise<ToolResult>
  /**
   * Folds the pending backfill a note-taker run left in backfill-pending.json into the
   * page, allocating its seqs here — the child never writes ledger.jsonl and never picks a
   * number. A no-op when there is nothing pending. `await ready()` first.
   */
  mergeBackfill: () => Promise<BackfillMerge>
  /**
   * Books cache-keeper's snapshot of the still-open tasks, once per snapshot: the entries
   * that pass the ledger's check, as a count. Never throws, so a switch goes on regardless.
   */
  ledgerSnapshot: (snapshot: LedgerSnapshot | null, env: Env) => Promise<number>
  ledgerRead: (input: unknown) => Promise<ToolResult>
  historyTool: (input: unknown) => Promise<ToolResult>
  /** The history write-amplification counters as one line, for the context tool's status. */
  historyWriteStats: () => string
  /** Read-only ledger and decisions view for a successor. */
  inheritanceView: () => Promise<string>
  status: (env: Env) => string
  requestSwitch: (input: unknown, env: Env) => ToolResult
  /**
   * Holds back a ToolSearch that would load a costly group while the context is large: the
   * returned text sends the model to switch windows first. `null` lets the call through.
   * `await ready()` first.
   */
  gateLoad: (query: unknown, tokens: number | undefined) => string | null
  /** Loads the files and the recent requests: `await` it before the sync readers. */
  ready: () => Promise<void>
  /** The switch the model is waiting for, if any; `await ready()` is not needed (memory only). */
  pending: () => Pending | null
  blocksCalls: () => boolean
  clearPending: () => void
  /**
   * A `ledger_append` came back as an error: a switch rests on the progress being on record,
   * so an approved one is taken back and no other is approved in the same step. True when
   * an approval was taken back.
   */
  noteLedgerFailure: () => boolean
  /** Copies a conversation that predates this mod; a no-op once anything is on disk. */
  importMessages: (messages: readonly ImportedMessage[]) => Promise<number>
  buildHandoff: (opts: { isMidTurn: boolean; agents?: readonly AgentNote[]; withFlow?: boolean }) => Promise<string>
  commitSwitch: (info: { trigger: string; tokensBefore: number | undefined; handoffText: string }) => Promise<void>
  notePrefix: (tokens: number) => void
  /** The window the conversation is in; `await ready()` first, or it reads 1. */
  window: () => number
  /** Waits for the queued writes, then retries once whatever failed to write. */
  flush: () => Promise<void>
  /** The files (names only, sorted) whose last write failed and has not succeeded since. */
  unsaved: () => string[]
  /** Takes back one decision by the history seq it was said in, so new windows stop carrying it. */
  decisionRevoke: (input: unknown) => Promise<ToolResult>
  /**
   * Keeps a user's message on disk before it is held back, so a reload cannot lose it. Resolves to
   * the item's id, or null when the write failed and the message must not be held.
   */
  hold: (
    text: string,
    attachments?: readonly HeldAttachment[],
    images?: readonly string[],
    from?: string,
  ) => Promise<number | null>
  /** The held messages, oldest first; `await ready()` first. */
  heldItems: () => HeldItem[]
  /** Drops one held message and writes the rest back; an unknown id changes nothing. */
  release: (id: number) => Promise<void>
  /** The latest person prompt's seq; `await ready()` first. */
  latestPersonSeq: () => number | null
  /** The latest hand-off's seq (a coordinator's or a schedule's, never a person's); `await ready()` first. */
  latestRelaySeq: () => number | null
  /** Whether the ledger gained an entry after the latest person prompt of this window; `await ready()` first. */
  isLedgerFresh: () => boolean
  /** Whether a compaction may skip the engine's summary: a fresh ledger with a short unrecorded tail; `await ready()` first. */
  canSkipSummary: () => boolean
  /** The time of the last noted request, or null before the first one; `await ready()` first. */
  lastRequestAt: () => number | null
  /** Notes a subagent the main loop started, by id; a repeat of the id updates its row. `await ready()` is not needed. */
  noteAgent: (input: { id: string; type: string; description: string; model?: string; name?: string }) => Promise<void>
  /** Tags a noted subagent as ended and stamps when; an id never noted changes nothing. */
  agentEnded: (id: string) => Promise<void>
  /** Records a noted subagent's latest request size (kept in memory until its turn ends); an id never noted changes nothing. */
  agentStep: (id: string, tokens: number) => Promise<void>
  /** A SendMessage is about to resume a noted subagent: it runs again from now. Unknown recipients change nothing. */
  agentResumed: (to: string) => Promise<void>
  /**
   * Whether a SendMessage to `to` (an id or a name) should be held back once: the recipient is a noted,
   * ended subagent, idle past the cold limit, whose last request was large. Returns the Chinese notice,
   * or null to let it through (including the repeat of a held-back send).
   */
  coldResend: (to: string, message: string) => Promise<string | null>
  /** Reads one main-loop request's usage: a request right after a deferred load that rewrote the cache names that load's group. `await ready()` is not needed. */
  noteStep: (usage: StepUsage) => Promise<void>
  /** The costly groups this session judges by: the cross-session table with this session's own measures on top. `await ready()` first. */
  costlyGroups: () => Record<string, number>
}

const emptyState = (): State => ({
  window: 1,
  part: 0,
  seq: 0,
  ledgerSeq: 0,
  switchTimes: [],
  requestsSinceSwitch: 0,
  lastRequestAt: null,
  reminded: { boundary: false, soft: false, urgent: false },
  ledgerBase: null,
  ledgerNudged: false,
  archive: [],
  activities: [],
  writes: [],
  roster: [],
  costlyLoads: {},
  pendingLoads: [],
  lastStepUsage: null,
  ledgerFailedAt: null,
  gateAsked: [],
  gateWanted: [],
  lastPrefix: null,
  lastHandoff: null,
  bookedSnapshotAt: null,
  backfillTold: [],
  page: [],
  pending: null,
})

const errorOf = (result: string): ToolResult => ({ isError: true, result })

/** The message of whatever a failing `io.read` threw, whatever shape it had. */
const messageOf = (problem: unknown): string => {
  if (problem instanceof Error) return problem.message
  if (typeof problem === 'string') return problem

  return ''
}

const asInt = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback

const asNumberArray = (value: unknown): number[] =>
  Array.isArray(value) ? value.filter((item): item is number => typeof item === 'number') : []

const asRecordArray = <T>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : [])

/** One roster row as meta.json holds it, or null when it lacks what a row needs. */
const seenOf = (value: unknown): AgentSeen | null => {
  if (typeof value !== 'object' || value === null) return null
  const row = value as Record<string, unknown>
  if (typeof row.id !== 'string' || typeof row.type !== 'string' || typeof row.description !== 'string') return null
  if (typeof row.window !== 'number' || !Number.isFinite(row.window)) return null
  if (typeof row.ts !== 'number' || !Number.isFinite(row.ts)) return null

  return {
    id: row.id,
    type: row.type,
    description: row.description,
    ...(typeof row.model === 'string' ? { model: row.model } : {}),
    window: row.window,
    ts: row.ts,
    ...(row.ended === true ? { ended: true } : {}),
    ...(typeof row.name === 'string' && row.name !== '' ? { name: row.name } : {}),
    ...(typeof row.lastActiveAt === 'number' && Number.isFinite(row.lastActiveAt) ? { lastActiveAt: row.lastActiveAt } : {}),
    ...(typeof row.contextTokens === 'number' && Number.isFinite(row.contextTokens) && row.contextTokens >= 0
      ? { contextTokens: row.contextTokens }
      : {}),
  }
}

/** A meta.json from before the roster has none, which reads as an empty roster; a damaged row is dropped alone. */
const rosterFrom = (value: unknown): AgentSeen[] =>
  (Array.isArray(value) ? value : []).map(seenOf).filter((seen): seen is AgentSeen => seen !== null).slice(-MAX_ROSTER)

/**
 * The costly loads as meta.json holds them. A meta.json from before the measure has
 * none, and a damaged entry is dropped alone: only a finite, positive count is a rewrite.
 */
const costlyFrom = (value: unknown): Record<string, number> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const costly: Record<string, number> = {}
  for (const [name, rewritten] of Object.entries(value)) {
    if (typeof rewritten === 'number' && Number.isFinite(rewritten) && rewritten > 0) costly[name] = rewritten
  }

  return costly
}

/** One group's measure as the cross-session table holds it; a hand-written entry may leave `context` out. */
type SharedCost = { write: number; context?: number; at: number }

/** Where the cross-session measures are: the older shared table, and each session's own file under one directory. */
type SharedPaths = { legacy: string; own: string; shards: string }

/**
 * The paths of the cross-session measures: one level above this session's directory, so every
 * session under the same mod directory reads the same measures. Each session only ever writes its
 * own file, so no two writers share one. A root with no slash has no parent, and then there are none.
 */
const sharedPathsOf = (root: string): SharedPaths | null => {
  const cut = root.lastIndexOf('/')
  if (cut < 0) return null
  const dir = root.slice(0, cut)
  const shards = `${dir}/${SHARED_DIR}`

  return { legacy: `${dir}/${COSTLY_FILE}`, own: `${shards}/${root.slice(cut + 1)}.json`, shards }
}

/**
 * The table as the file holds it, keeping only the measures that are a finite positive
 * rewrite stamped within the expiry. A missing or damaged file is an empty table, never a throw.
 */
const sharedFrom = (text: string | null, now: number): Record<string, SharedCost> => {
  const table: Record<string, SharedCost> = {}
  if (text === null) return table
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return table
  }
  const groups =
    typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>).groups : undefined
  if (typeof groups !== 'object' || groups === null || Array.isArray(groups)) return table
  for (const [name, value] of Object.entries(groups)) {
    if (typeof value !== 'object' || value === null) continue
    const { write, context, at } = value as Record<string, unknown>
    if (typeof write !== 'number' || !Number.isFinite(write) || write <= 0) continue
    if (typeof at !== 'number' || !Number.isFinite(at) || now - at > SHARED_MS) continue
    table[name] = {
      write,
      ...(typeof context === 'number' && Number.isFinite(context) ? { context } : {}),
      at,
    }
  }

  return table
}

/**
 * The table as the file holds it, or null when it is there but cannot be trusted: unreadable is
 * not the same as empty, and a file that cannot be trusted is never written over.
 */
const tableOf = (text: string | null | undefined, now: number): Record<string, SharedCost> | null => {
  if (text === null) return {}
  if (text === undefined) return null
  try {
    const parsed: unknown = JSON.parse(text)
    const groups = typeof parsed === 'object' && parsed !== null ? (parsed as { groups?: unknown }).groups : undefined
    if (typeof groups !== 'object' || groups === null || Array.isArray(groups)) return null
  } catch {
    return null
  }

  return sharedFrom(text, now)
}

/** Keeps, for each group, the newer of the two measures: the last one written wins whichever file holds it. */
const newerInto = (into: Record<string, SharedCost>, from: Record<string, SharedCost>): void => {
  for (const [name, cost] of Object.entries(from)) {
    const held = into[name]
    if (held === undefined || held.at < cost.at) into[name] = cost
  }
}

/**
 * Every measure the sessions have written, and this session's own file. A file that cannot be read
 * is left out; a session's own file that cannot be trusted comes back as null, so it is not written over.
 */
const readShared = async (
  io: Io,
  paths: SharedPaths,
): Promise<{ table: Record<string, SharedCost>; own: Record<string, SharedCost> | null }> => {
  const now = io.now()
  const table = tableOf(await readAt(io, paths.legacy), now) ?? {}
  let names: readonly string[] = []
  if (io.list !== undefined) {
    try {
      names = await io.list(paths.shards)
    } catch {
      names = []
    }
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    newerInto(table, tableOf(await readAt(io, `${paths.shards}/${name}`), now) ?? {})
  }
  const own = tableOf(await readAt(io, paths.own), now)
  newerInto(table, own ?? {})

  return { table, own }
}

/**
 * The file's text: null when the file is absent, undefined when it cannot be read though it may be
 * there. Only an absent file is empty; one that failed to read must not be written over.
 */
const readAt = async (io: Io, path: string): Promise<string | null | undefined> => {
  try {
    return await io.read(path)
  } catch (problem) {
    // An exists that cannot answer leaves it to the read's own error: only "not found" is absent.
    const isGone =
      io.exists === undefined
        ? isMissingError(problem)
        : !(await io.exists(path).catch(() => !isMissingError(problem)))

    return isGone ? null : undefined
  }
}

/** Whether a failed read says the file is simply not there (as opposed to unreadable). */
const isMissingError = (error: unknown): boolean => {
  if (typeof error !== 'object' || error === null) return false
  const { code, message } = error as { code?: unknown; message?: unknown }
  if (code === 'ENOENT' || code === 'ENOTDIR') return true

  return typeof message === 'string' && /ENOENT|no such file|not found|does not exist/i.test(message)
}

const sharedJson = (table: Record<string, SharedCost>): string => JSON.stringify({ version: 1, groups: table })

/** A tool use's arguments, as the activity reader and the path reader both want them. */
const asInput = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}

/** The file a tool call named, in the order the engine's own tools spell it. */
const pathOf = (input: Readonly<Record<string, unknown>>): string | undefined => {
  for (const key of ['file_path', 'notebook_path', 'path']) {
    if (typeof input[key] === 'string') return input[key] as string
  }

  return undefined
}

const k = (tokens: number): number => Math.round(tokens / 1000)

/** A damaged meta.json is an empty session, never a throw. */
/** The handoff a window opened with; every switch writes one, so it also marks that the window exists. */
const handoffName = (window: number): string => `handoff-w${String(window).padStart(3, '0')}.md`

const stateFrom = (raw: Record<string, unknown> | null): State => {
  const state = emptyState()
  if (raw === null) return state

  state.window = Math.max(1, asInt(raw.window, 1))
  state.part = asInt(raw.part, 0)
  state.seq = asInt(raw.seq, 0)
  state.ledgerSeq = asInt(raw.ledgerSeq, 0)
  state.switchTimes = asNumberArray(raw.switchTimes)
  state.requestsSinceSwitch = asInt(raw.requestsSinceSwitch, 0)
  state.lastRequestAt = typeof raw.lastRequestAt === 'number' && Number.isFinite(raw.lastRequestAt) ? raw.lastRequestAt : null
  state.archive = asRecordArray<ArchivePage>(raw.archive)
  state.activities = asRecordArray<FileActivity>(raw.activities)
  state.writes = asRecordArray<WriteNote>(raw.writes).filter(
    note => typeof note.path === 'string' && typeof note.seq === 'number' && typeof note.window === 'number',
  )
  state.roster = rosterFrom(raw.roster)
  state.costlyLoads = costlyFrom(raw.costlyLoads)
  state.lastPrefix = typeof raw.lastPrefix === 'number' ? raw.lastPrefix : null
  state.lastHandoff = typeof raw.lastHandoff === 'number' ? raw.lastHandoff : null
  state.bookedSnapshotAt =
    typeof raw.bookedSnapshotAt === 'number' && Number.isFinite(raw.bookedSnapshotAt) ? raw.bookedSnapshotAt : null
  const reminded = typeof raw.reminded === 'object' && raw.reminded !== null ? (raw.reminded as Record<string, unknown>) : {}
  state.reminded = {
    boundary: reminded.boundary === true,
    soft: reminded.soft === true,
    urgent: reminded.urgent === true,
  }
  state.ledgerBase = typeof raw.ledgerBase === 'number' && Number.isFinite(raw.ledgerBase) ? raw.ledgerBase : null
  state.ledgerNudged = raw.ledgerNudged === true
  state.backfillTold = Array.isArray(raw.backfillTold)
    ? raw.backfillTold.filter((id): id is string => typeof id === 'string')
    : []

  return state
}

/** The minutes a noted subagent has been idle; a row from before the stamp counts from its spawn. */
const idleMinutesOf = (seen: AgentSeen, now: number): number =>
  Math.max(0, now - (seen.lastActiveAt ?? seen.ts)) / 60_000

/** An idle time spelled for a person: minutes under an hour, hours (one decimal under ten) from there. */
const idleText = (minutes: number): string => {
  if (minutes < 60) return `${Math.round(minutes)} 分钟`
  const hours = minutes / 60

  return hours < 10 ? `${Math.round(hours * 10) / 10} 小时` : `${Math.round(hours)} 小时`
}

/** What the handoff says of an ended subagent's cache: cold past the limit, otherwise possibly still hot. */
const cacheNoteOf = (seen: AgentSeen, now: number, config: Config): string => {
  const minutes = idleMinutesOf(seen, now)
  const size = rewriteOf(seen.contextTokens ?? 0)
  if (minutes > config.agentColdMinutes) return `闲置 ${idleText(minutes)}，缓存已冷，${size} token`

  return `闲置 ${idleText(minutes)}，缓存可能仍热，${size} token`
}

/**
 * The subagents the handoff names: the engine's live list as it gave it, then the
 * noted ones it no longer lists, as ended and newest first. An id both sides hold
 * keeps the engine's row, so each agent is named once.
 */
const agentsForHandoff = (
  live: readonly AgentNote[],
  roster: readonly AgentSeen[],
  now: number,
  config: Config,
): AgentNote[] => {
  const listed = new Set(live.map(agent => agent.id))
  const ended = roster
    .filter(seen => !listed.has(seen.id))
    .sort((left, right) => right.ts - left.ts)
    .map(
      (seen): AgentNote => ({
        id: seen.id,
        type: seen.type,
        description: seen.description,
        state: ENDED_STATE,
        ...(seen.contextTokens === undefined ? {} : { cache: cacheNoteOf(seen, now, config) }),
      }),
    )

  return [...live, ...ended]
}

/**
 * The deferred tools the window loaded and used whose first load rebuilt the cache,
 * each with the tokens it rewrote. A group no request has measured is left out: the
 * handoff advises only the loads that cost the whole cached prefix.
 */
const costlyToolsOf = (tools: readonly LoadedTool[], costly: Record<string, number>): RebuiltTool[] =>
  tools.flatMap(tool => {
    if (!Object.hasOwn(costly, tool.name)) return []
    const rebuilt = costly[tool.name]

    return rebuilt === undefined ? [] : [{ name: tool.name, calls: tool.calls, rebuilt }]
  })

/** The most unrecorded steps the handoff lists one by one. */
const MAX_TAIL_ACTIONS = 25

/** Backfilled tasks one ledger note names, and how much of a record's own text it shows. */
const BACKFILL_HINT_MAX = 5
const BACKFILL_HINT_CHARS = 60

export const createSession =(dir: string, io: Io, config: Config, ancestors: readonly string[] = []): Session => {
  const root = dir.replaceAll('\\', '/').replace(/\/+$/, '')
  const ownId = root.slice(root.lastIndexOf('/') + 1)
  let lineage: Lineage | null = null
  let canDetectLineage = false
  let predecessor: Session | null | undefined
  const previous = (): Session | null => {
    if (predecessor !== undefined) return predecessor
    if (lineage === null || lineage.sessionId === ownId || ancestors.includes(lineage.sessionId) || ancestors.length >= 16) return null
    const parent = root.slice(0, root.lastIndexOf('/')) + '/' + lineage.sessionId
    predecessor = createSession(parent, { ...io, write: async () => { throw new Error('前驱会话只读') },
      rename: undefined, remove: undefined }, config, [...ancestors, ownId])
    return predecessor
  }
  const oldLabel = (): string => '## 旧会话 ' + (lineage?.sessionId ?? '') + '\n（以下编号指向旧会话；history / ledger_read 加 session_id 指定旧 id。本会话同号记录优先；旧记录只读，当前进度以本会话为准，新进展记入本会话账本。）'
  const lineageSection = async (): Promise<string> => {
    const old = previous()
    return old === null ? '' : oldLabel() + '\n' + await old.inheritanceView()
  }
  const pathIn = (name: string): string => `${root}/${name}`
  /**
   * Paths whose last write failed, with the text that did not land: a read that comes
   * back empty can say why, and `flush` can try the same content once more.
   */
  const failedWrites = new Map<string, string>()
  /** Writes through to the engine, keeping the failure visible to the readers. */
  const writeThrough = async (path: string, text: string): Promise<void> => {
    try {
      await io.write(path, text)
      failedWrites.delete(path)
    } catch (problem) {
      failedWrites.set(path, text)
      try {
        io.onWriteError?.(path, problem)
      } catch {
        // A reporter that throws must not change how the write fails.
      }

      throw problem
    }
  }
  /**
   * What the history writes cost, in memory only: the bytes the new rows add and the
   * bytes the shard files actually took. Nothing here changes a write; it only counts.
   */
  const writeStats = { logicalNewBytes: 0, physicalBytesWritten: 0, writeCalls: 0, coalesced: 0 }
  const isShardPath = (path: string): boolean => /(?:^|[\\/])history-[^\\/]+(?:\.jsonl|\.manifest\.json)$/.test(path)
  const queue = createQueue(writeThrough, undefined, {
    onWrite: (path, bytes) => {
      if (!isShardPath(path)) return
      writeStats.physicalBytesWritten += bytes
      writeStats.writeCalls += 1
    },
    onCoalesce: path => {
      if (!isShardPath(path)) return
      writeStats.coalesced += 1
    },
  })
  const state = emptyState()
  /** Every shard this session has in memory, the current one included: old windows stay searchable. */
  const shards = new Map<string, Shard>()
  /** Windows whose every part is in `shards`. */
  const fullWindows = new Set<number>()
  /** The segment each window's newest rows are in, so the next record can join it. */
  const activeSegments = new Map<number, string>()
  /** A segment rolls at either limit; one record larger than the byte cap still lands alone. */
  const segmentRecords = Math.max(1, Math.floor(config.segmentRecords))
  const segmentBytes = Math.max(1, config.segmentBytes)

  /** Whether `io.list` works here; null until a load has tried it. */
  let listWorks: boolean | null = null
  /** How often the manifest is refreshed when no directory listing is available. */
  const MANIFEST_EVERY = 64

  /** The directory's file names, or null when this host cannot list it. */
  const listDir = async (): Promise<readonly string[] | null> => {
    if (typeof io.list !== 'function') {
      listWorks = false

      return null
    }
    try {
      const names = await io.list(root)
      listWorks = true

      return names
    } catch {
      listWorks = false

      return null
    }
  }

  /** Adds one segment file to memory, and says whether it was there. */
  const addSegment = async (window: number, seq: number): Promise<boolean> => {
    const name = segmentName(window, seq)
    if (shards.has(name)) return true
    const text = await readText(pathIn(name))
    if (text === null) return false
    shards.set(name, { window, part: 0, rows: parseHistoryText(text), bytes: byteLength(text) })
    const active = activeSegments.get(window)
    if (active === undefined || seq > (segmentSeq(active, window) ?? 0)) activeSegments.set(window, name)

    return true
  }

  /**
   * Reads a window's append-format segments. A directory listing is authoritative
   * when the host has one. Without it the manifest gives the range, and the seqs
   * just past it are probed because meta.json is written after every row and may
   * be newer; with neither, the newest seq meta.json names is probed backwards.
   */
  const readSegments = async (window: number): Promise<void> => {
    const manifestText = await readText(pathIn(manifestName(window)))
    const manifest = manifestText === null ? null : parseManifest(manifestText, window)
    if (manifest !== null) {
      if (manifest.version === 2 && manifest.segments !== undefined) {
        for (const seq of manifest.segments) await addSegment(window, seq)
      } else {
        // A v1 manifest held one record per segment, so every seq in its range is a start.
        for (let seq = manifest.firstSeq; seq <= manifest.lastSeq; seq += 1) await addSegment(window, seq)
      }
    }

    const names = await listDir()
    if (names !== null) {
      const seqs = names
        .map(name => segmentSeq(name, window))
        .filter((seq): seq is number => seq !== null)
        .sort((left, right) => left - right)
      for (const seq of seqs) await addSegment(window, seq)

      return
    }

    if (manifest !== null) {
      // The active segment may have grown, and a newer one may have started, after
      // the manifest was written: read the known segments, then probe past their rows.
      let misses = 0
      for (let seq = topSeqOf(window) + 1; misses < 8; seq += 1) {
        if (await addSegment(window, seq)) misses = 0
        else misses += 1
      }

      return
    }

    // No manifest and no listing: walk back from the newest seq. A segment starts
    // at its first row, so the gap to the previous start is at most the record cap.
    let misses = 0
    const missLimit = segmentRecords + 2
    for (let seq = state.seq; seq >= 1 && misses < missLimit; seq -= 1) {
      if (await addSegment(window, seq)) misses = 0
      else misses += 1
    }
  }

  /** Writes down the window's segment starts, so a host without a listing can find it after a crash. */
  const saveManifest = (window: number): void => {
    let firstSeq = 0
    let lastSeq = 0
    let count = 0
    const segments: number[] = []
    for (const [name, shard] of shards) {
      if (shard.window !== window) continue
      const start = segmentSeq(name, window)
      if (start !== null) segments.push(start)
      for (const row of shard.rows) {
        if (!Number.isInteger(row.seq) || row.seq < 1) continue
        if (firstSeq === 0 || row.seq < firstSeq) firstSeq = row.seq
        if (row.seq > lastSeq) lastSeq = row.seq
        count += 1
      }
    }
    if (count === 0) return
    segments.sort((left, right) => left - right)
    void queue.push(
      pathIn(manifestName(window)),
      JSON.stringify({ version: 2, window, firstSeq, lastSeq, count, segments }),
    )
  }
  const archives = new Map<number, LedgerEntry[]>()
  /** The decisions the person took back, by the history seq they were said in. */
  const revokes = new Map<number, DecisionRevoke>()
  /**
   * The events file as this session knows it. Its own reads go straight to the
   * disk and miss a write still queued, so every switch appends to this text.
   */
  let eventsText: string | null = null
  /** Where the cross-session measures are, or null when this session's directory has no parent to hold them. */
  const shared = sharedPathsOf(root)
  /** The measures as this session last read or wrote them: never persisted, read again at each load. */
  let sharedCostly: Record<string, SharedCost> = {}
  /** This session's own measures as its file holds them; null when that file cannot be trusted, so it is not written. */
  let ownCostly: Record<string, SharedCost> | null = {}
  /** The messages held back and not yet delivered, as held.json has them. */
  let held: HeldItem[] = []
  /**
   * Held messages an earlier run left in a held.json that could only be read after the load
   * (see `reclaim`). They are leftovers, not this run's: kept on disk, never handed out to be
   * re-sent, and told to the person by the next load's leftover notice like any other.
   */
  let leftoverHeld: HeldItem[] = []
  const heldJson = (): string => JSON.stringify({ items: [...leftoverHeld, ...held] })

  const readText = async (path: string): Promise<string | null> => {
    try {
      return await io.read(path)
    } catch {
      // Absent, unreadable or too large: every caller here treats them the same.
      return null
    }
  }

  const allRows = (): HistoryRecord[] => {
    const rows: HistoryRecord[] = []
    for (const shard of shards.values()) rows.push(...shard.rows)

    return rows.sort((left, right) => left.seq - right.seq)
  }

  /**
   * The note-taker's list with the revokes it recorded itself folded in, and its
   * cursor; null when the switch is off or no run has written a list yet. Read only:
   * the script under `scripts/` owns both files.
   */
  const notedView = async (): Promise<{ decisions: NotedDecision[]; cursor: number } | null> => {
    if (!config.noter) return null
    const text = await readText(pathIn(NOTED_FILE))
    if (text === null) return null

    return { decisions: notedFromLines(text), cursor: cursorOf(await readText(pathIn(NOTER_CURSOR_FILE))) }
  }

  /**
   * The decisions section. With the switch off this is the deterministic section,
   * byte for byte. With it on, the messages the note-taker has already read are
   * carried as its notes and only the messages after its cursor go through the
   * rules; the two share one heading, since two would read as two different lists.
   */
  const decisionsSection = async (rows: readonly HistoryRecord[]): Promise<string> => {
    const revoked = new Set(revokes.keys())
    const noted = await notedView()
    if (noted === null) {
      return renderDecisions(extractDecisions(rows, revoked), config.decisionChars, state.window - 1)
    }
    const kept = noted.decisions.filter(decision => !revoked.has(decision.seq))
    const tail = extractDecisions(rows.filter(row => row.seq > noted.cursor), revoked)

    return renderNoted(kept, config.decisionChars, state.window - 1, tail)
  }

  const bySeq = (seq: number): HistoryRecord | undefined => {
    for (const shard of shards.values()) {
      const found = shard.rows.find(row => row.seq === seq)
      if (found !== undefined) return found
    }

    return undefined
  }

  const latestPersonRow = (): HistoryRecord | null => {
    let best: HistoryRecord | null = null
    for (const shard of shards.values()) {
      for (const row of shard.rows) {
        if (row.isPerson !== true) continue
        if (best === null || row.seq > best.seq) best = row
      }
    }

    return best
  }

  /** The latest hand-off among the loaded rows: a task's source in a session no person started. */
  const latestRelayRow = (): HistoryRecord | null => {
    let best: HistoryRecord | null = null
    for (const shard of shards.values()) {
      for (const row of shard.rows) {
        if (!isRelay(row)) continue
        if (best === null || row.seq > best.seq) best = row
      }
    }

    return best
  }

  const latestAssistantRow = (): HistoryRecord | null => {
    let best: HistoryRecord | null = null
    for (const shard of shards.values()) {
      for (const row of shard.rows) {
        // A row with a door is the engine's delivery or note, never the model's own reply.
        if (row.role !== 'assistant' || row.door !== undefined) continue
        if (best === null || row.seq > best.seq) best = row
      }
    }

    return best
  }

  const metaJson = (): string =>
    JSON.stringify({
      window: state.window,
      ...(lineage === null ? {} : { lineage }),
      part: state.part,
      seq: state.seq,
      ledgerSeq: state.ledgerSeq,
      switchTimes: state.switchTimes,
      requestsSinceSwitch: state.requestsSinceSwitch,
      reminded: state.reminded,
      ledgerBase: state.ledgerBase,
      ledgerNudged: state.ledgerNudged,
      archive: state.archive,
      activities: state.activities,
      writes: state.writes,
      roster: state.roster,
      costlyLoads: state.costlyLoads,
      lastRequestAt: state.lastRequestAt,
      lastPrefix: state.lastPrefix,
      lastHandoff: state.lastHandoff,
      bookedSnapshotAt: state.bookedSnapshotAt,
      backfillTold: state.backfillTold,
    })

  /**
   * Only ever writes what is loaded: saving before the load would erase the file. A
   * meta.json that failed to read at load is read again first, and not written over
   * while it still cannot be read.
   */
  const saveMeta = (): void => {
    if (!loaded) return
    const path = pathIn('meta.json')
    if (!untrusted.has(path)) {
      void queue.push(path, metaJson())

      return
    }
    deferred.add(path)
    void reclaim(path).then(isTrusted => {
      if (!isTrusted) return
      deferred.delete(path)
      void queue.push(path, metaJson())
    })
  }

  /**
   * This session's own files whose read failed at load though they may be there (a
   * sharing violation, a file over the read limit): memory holds them as empty, and each
   * is rewritten whole from memory, so none is written until a later read succeeds and
   * what it holds is merged back in. `recordShared` keeps the same rule for its table.
   */
  const untrusted = new Set<string>()
  /** Untrusted files whose changes since the load are in memory only: `flush` tries them again. */
  const deferred = new Set<string>()
  const reclaiming = new Map<string, Promise<boolean>>()
  const toldUntrusted = new Set<string>()

  /** meta.json as an object; absent or damaged is null. */
  const metaRawOf = (text: string | null): Record<string, unknown> | null => {
    if (text === null) return null
    try {
      const parsed: unknown = JSON.parse(text)

      return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null
    } catch {
      return null
    }
  }

  /**
   * What meta.json says, under what changed in memory since the load: the window, part
   * and archive came from the files and stay; counters keep the larger; lists are joined;
   * any other field memory has not moved off its empty value takes the file's.
   */
  const mergeMeta = (text: string | null): void => {
    const raw = metaRawOf(text)
    const disk = stateFrom(raw)
    const blank = emptyState()
    const keepUnlessMoved = <K extends keyof State>(key: K): void => {
      if (JSON.stringify(state[key]) === JSON.stringify(blank[key])) state[key] = disk[key]
    }
    for (const key of ['requestsSinceSwitch', 'lastRequestAt', 'reminded', 'ledgerBase', 'ledgerNudged', 'lastPrefix', 'lastHandoff', 'bookedSnapshotAt'] as const) {
      keepUnlessMoved(key)
    }
    state.seq = Math.max(state.seq, disk.seq)
    state.ledgerSeq = Math.max(state.ledgerSeq, disk.ledgerSeq)
    state.switchTimes = [...new Set([...disk.switchTimes, ...state.switchTimes])].sort((left, right) => left - right)
    state.backfillTold = [...new Set([...disk.backfillTold, ...state.backfillTold])]
    state.costlyLoads = { ...disk.costlyLoads, ...state.costlyLoads }
    state.activities = [...disk.activities, ...state.activities]
    if (state.activities.length > MAX_ACTIVITIES) state.activities.splice(0, state.activities.length - MAX_ACTIVITIES)
    const written = new Set(state.writes.map(note => pathKey(note.path)))
    state.writes = [...disk.writes.filter(note => !written.has(pathKey(note.path))), ...state.writes]
    if (state.writes.length > MAX_WRITES) state.writes.splice(0, state.writes.length - MAX_WRITES)
    const seen = new Set(state.roster.map(agent => agent.id))
    state.roster = [...disk.roster.filter(agent => !seen.has(agent.id)), ...state.roster]
    if (state.roster.length > MAX_ROSTER) state.roster.splice(0, state.roster.length - MAX_ROSTER)
    if (lineage === null) lineage = lineageFrom(raw?.lineage)
    canDetectLineage = text === null
  }

  /** The ledger page on disk, with the entries booked since the load after it; a seq the disk already uses is handed out anew. */
  const mergeLedger = (text: string | null): void => {
    const disk = text === null ? [] : parseJsonl<LedgerEntry>(text)
    const onDisk = new Set(disk.map(entry => entry.seq))
    for (const entry of disk) state.ledgerSeq = Math.max(state.ledgerSeq, entry.seq)
    for (const entry of state.page) {
      if (onDisk.has(entry.seq)) entry.seq = ++state.ledgerSeq
    }
    state.page = [...disk, ...state.page]
  }

  /** Folds a re-read own file back into memory. */
  const mergeOwn = (path: string, text: string | null): void => {
    if (path === pathIn('meta.json')) mergeMeta(text)
    else if (path === pathIn('ledger.jsonl')) mergeLedger(text)
    else if (path === pathIn(HELD_FILE)) {
      const mine = new Set(held.map(item => item.id))
      leftoverHeld = heldFrom(text).filter(item => !mine.has(item.id))
    } else if (path === pathIn(DECISION_FILE)) {
      for (const record of parseJsonl<DecisionRevoke>(text ?? '')) {
        if (Number.isInteger(record.seq) && record.seq > 0 && !revokes.has(record.seq)) revokes.set(record.seq, record)
      }
    }
  }

  /** An own file's whole text as memory holds it, for the retry `flush` makes. */
  const ownText = (path: string): string | undefined => {
    if (path === pathIn('meta.json')) return metaJson()
    if (path === pathIn('ledger.jsonl')) return toJsonl(state.page)
    if (path === pathIn(HELD_FILE)) return heldJson()
    if (path === pathIn(DECISION_FILE)) return toJsonl([...revokes.values()].sort((left, right) => left.seq - right.seq))

    return undefined
  }

  /**
   * Whether an own file may be written: always, unless its read failed at load. Then it
   * is read again, and once that succeeds its content is merged into memory and it is
   * trusted from then on. A read that still fails is reported once and the file is left
   * as it is.
   */
  const reclaim = (path: string): Promise<boolean> => {
    if (!untrusted.has(path)) return Promise.resolve(true)
    const running = reclaiming.get(path)
    if (running !== undefined) return running
    const attempt = (async (): Promise<boolean> => {
      const text = await readAt(io, path)
      if (text === undefined) {
        if (!toldUntrusted.has(path)) {
          toldUntrusted.add(path)
          try {
            io.onWriteError?.(path, new Error('the file could not be read at load: left as it is, changes stay in memory'))
          } catch {
            // A reporter that throws must not change how the write is refused.
          }
        }

        return false
      }
      if (untrusted.has(path)) {
        try {
          mergeOwn(path, text)
        } catch {
          // Never thrown at a writer: the file simply stays untrusted.
          return false
        }
        untrusted.delete(path)
        // Changes kept back while the file could not be read go out now, whoever reclaimed it:
        // a reclaim that writes nothing itself must not leave them in memory alone.
        if (deferred.delete(path)) {
          const text = ownText(path)
          if (text !== undefined) void queue.push(path, text)
        }
      }

      return true
    })().finally(() => reclaiming.delete(path))
    reclaiming.set(path, attempt)

    return attempt
  }

  /** Writes an own file unless it cannot be trusted yet; then the change stays in memory and `flush` tries again. */
  const pushOwn = (path: string, text: string): Promise<boolean> => {
    if (!untrusted.has(path)) return queue.push(path, text)
    deferred.add(path)

    return Promise.resolve(false)
  }

  /**
   * Reads one window's shards from part 0 up to the first absent part, and says
   * how many there were. A shard's size says nothing about a later part: a
   * rotation happens before the ceiling is reached, so a rotated shard is
   * always under it.
   */
  const readWindow = async (window: number): Promise<number> => {
    let parts = 0
    for (; ; parts += 1) {
      const name = shardName(window, parts)
      const text = await readText(pathIn(name))
      if (text === null) break
      shards.set(name, { window, part: parts, rows: parseHistoryText(text), bytes: byteLength(text) })
    }

    await readSegments(window)

    return parts
  }

  const loadWindow = async (window: number): Promise<void> => {
    if (fullWindows.has(window)) return
    await readWindow(window)
    fullWindows.add(window)
  }

  /** The highest seq among one window's rows in memory, or 0 when it has none. */
  const topSeqOf = (window: number): number => {
    let top = 0
    for (const shard of shards.values()) {
      if (shard.window !== window) continue
      for (const row of shard.rows) {
        if (Number.isInteger(row.seq) && row.seq > top) top = row.seq
      }
    }

    return top
  }

  const loadArchive = async (page: number): Promise<LedgerEntry[] | null> => {
    const cached = archives.get(page)
    if (cached !== undefined) return cached
    const text = await readText(pathIn(archiveName(page)))
    if (text === null) return null
    const entries = parseJsonl<LedgerEntry>(text)
    archives.set(page, entries)

    return entries
  }

  /** An own file at load: absent is null; one that failed to read is empty for now, and marked untrusted. */
  const readOwn = async (name: string): Promise<string | null> => {
    const text = await readAt(io, pathIn(name))
    if (text !== undefined) return text
    untrusted.add(pathIn(name))

    return null
  }

  const load = async (): Promise<void> => {
    const text = await readOwn('meta.json')
    const raw = metaRawOf(text)
    Object.assign(state, stateFrom(raw))
    lineage = lineageFrom(raw?.lineage)
    // Only a meta.json that is truly absent opens the lineage question: one that failed to read may hold the link.
    canDetectLineage = text === null && !untrusted.has(pathIn('meta.json'))

    // meta.json is written after the files it describes and can be lost, stale
    // or damaged, so the files have the last word on everything they can tell:
    // the window, the part, the seq and the archive pages. A seq or an archive
    // page handed out twice would make one name mean two things.
    for (;;) {
      const next = state.window + 1
      const isOpened =
        (await readText(pathIn(handoffName(next)))) !== null ||
        (await readText(pathIn(shardName(next, 0)))) !== null ||
        (await readText(pathIn(manifestName(next)))) !== null
      if (!isOpened) break
      state.window = next
      state.requestsSinceSwitch = 0
      state.ledgerFailedAt = null
      state.reminded = { boundary: false, soft: false, urgent: false }
      // A window opened elsewhere starts the ledger clock afresh.
      state.ledgerBase = null
      state.ledgerNudged = false
    }

    state.part = Math.max(0, (await readWindow(state.window)) - 1)
    fullWindows.add(state.window)
    // A window that was only just opened has no row yet; the seq is then in an earlier one.
    let top = topSeqOf(state.window)
    for (let window = state.window - 1; top === 0 && window >= 1; window -= 1) {
      await loadWindow(window)
      top = topSeqOf(window)
    }
    state.seq = Math.max(state.seq, top)

    const ledgerText = await readOwn('ledger.jsonl')
    state.page = ledgerText === null ? [] : parseJsonl<LedgerEntry>(ledgerText)
    for (const entry of state.page) state.ledgerSeq = Math.max(state.ledgerSeq, entry.seq)
    for (let page = state.archive.length + 1; ; page += 1) {
      const entries = await loadArchive(page)
      if (entries === null) break
      state.archive.push(pageOf(page, entries))
      for (const entry of entries) state.ledgerSeq = Math.max(state.ledgerSeq, entry.seq)
    }
    // Another session may have measured a group this one has not met, so the whole table is read.
    if (shared !== null) {
      const loaded = await readShared(io, shared)
      sharedCostly = loaded.table
      ownCostly = loaded.own
    }
    held = heldFrom(await readOwn(HELD_FILE))
    revokes.clear()
    for (const record of parseJsonl<DecisionRevoke>((await readOwn(DECISION_FILE)) ?? '')) {
      if (Number.isInteger(record.seq) && record.seq > 0) revokes.set(record.seq, record)
    }
  }

  let loading: Promise<void> | null = null
  let loaded = false
  const ensureLoaded = (): Promise<void> => {
    if (loading === null) {
      loading = load().then(() => {
        loaded = true
      })
    }

    return loading
  }

  /**
   * What every synchronous reader below needs in memory: the files, and the
   * recent person requests that may sit in an earlier window.
   */
  const ready = async (): Promise<void> => {
    await ensureLoaded()
    await ensureRequests()
  }

  /**
   * Pulls older windows in until every referenced seq and at least one person
   * prompt are in memory, so `ledger.validate` can look the whole session up.
   */
  const ensureHistory = async (seqs: readonly number[]): Promise<void> => {
    const wanted = [...new Set(seqs.filter(seq => Number.isInteger(seq) && seq > 0))]
    for (let window = state.window - 1; window >= 1; window -= 1) {
      if (wanted.every(seq => bySeq(seq) !== undefined) && latestPersonRow() !== null) break
      await loadWindow(window)
    }
  }

  /**
   * Pulls older windows in until the most recent person prompts are in memory:
   * a reloaded session holds only the current window's shard, and the handoff,
   * the page turn and the home view all have to name the requests of the session.
   */
  const ensureRequests = async (): Promise<void> => {
    for (let window = state.window - 1; window >= 1; window -= 1) {
      if (personRequests(allRows(), config.recentRequests).length >= config.recentRequests) break
      await loadWindow(window)
    }
  }

  /**
   * Pulls older windows in until each recent request has the reply it came after in
   * memory. That reply sits in the request's own window or the one before, so the
   * session's very first request never drags every window in.
   */
  const ensureAnswered = async (): Promise<void> => {
    for (let window = state.window - 1; window >= 1; window -= 1) {
      const rows = allRows()
      const requests = personRequests(rows, config.recentRequests)
      const answered = repliesAnswered(rows, requests)
      if (requests.every(request => answered.has(request.seq) || request.window - 1 > window)) break
      await loadWindow(window)
    }
  }

  /**
   * Pulls every window in, oldest last: a decision the person settled long ago is
   * still binding, and the recent requests only reach back far enough for the home
   * page. Each window is read once and then stays in memory.
   */
  const ensureAllWindows = async (): Promise<void> => {
    for (let window = state.window - 1; window >= 1; window -= 1) await loadWindow(window)
  }

  /**
   * Pulls older windows in until the last assistant reply is in memory: a
   * reloaded session holds only the current window's shard, and the handoff has
   * to carry what the model last concluded.
   */
  const ensureReplies = async (): Promise<void> => {
    for (let window = state.window - 1; window >= 1; window -= 1) {
      if (latestAssistantRow() !== null) break
      await loadWindow(window)
    }
  }

  /**
   * The hand-off the open work came from, for the home page: the one an open
   * task points at, else, in a session no person has spoken in, the latest one.
   */
  const relayForHome = async (): Promise<HistoryRecord | undefined> => {
    const refs = tasksOf(state.page)
      .filter(task => task.status === 'in_progress' || task.status === 'blocked')
      .flatMap(task => task.entries.map(entry => entry.request_ref))
    await ensureHistory(refs)
    let best: HistoryRecord | undefined
    for (const seq of refs) {
      const row = bySeq(seq)
      if (row !== undefined && isRelay(row) && (best === undefined || row.seq > best.seq)) best = row
    }
    if (best === undefined && latestPersonRow() === null) best = latestRelayRow() ?? undefined

    return best === undefined ? undefined : displayRequests([best])[0]
  }

  /** The last thing the model said, cut to its tail when it is too long to carry. */
  const lastReplyOf = (): string | null => {
    const row = latestAssistantRow()
    if (row === null) return null
    if (row.text.length <= LAST_REPLY_CHARS) return row.text

    return `（前文已省略，用 history 工具查看 #${row.seq}）\n${row.text.slice(row.text.length - LAST_REPLY_CHARS)}`
  }




  const record = async (row: RecordInput): Promise<HistoryRecord> => {
    await ensureLoaded()
    const seq = state.seq + 1
    const full: HistoryRecord = {
      seq,
      uuid: row.uuid,
      ts: io.now(),
      window: state.window,
      role: row.role,
      text: row.text,
    }
    if (row.isPerson === true) full.isPerson = true
    if (row.origin !== undefined) full.origin = row.origin
    if (row.tool !== undefined) full.tool = row.tool
    if (row.path !== undefined) full.path = row.path
    if (row.input !== undefined) full.input = row.input
    if (row.isError === true) full.isError = true
    if (row.loaded !== undefined) full.loaded = row.loaded
    if (row.door !== undefined) full.door = row.door
    if (row.name !== undefined) full.name = row.name
    if (row.args !== undefined) full.args = row.args
    if (row.callId !== undefined) full.callId = row.callId
    // A load is judged by the next request's usage, which says whether the cache was rebuilt.
    if (row.tool === 'ToolSearch' && row.loaded !== undefined) {
      for (const name of row.loaded) {
        const group = toolGroupOf(name)
        if (!state.pendingLoads.includes(group)) state.pendingLoads.push(group)
        // A group the model loaded itself, instead of switching first, no longer needs the switch.
        state.gateWanted = state.gateWanted.filter(wanted => wanted !== group)
      }
    }

    const clipped = clipRecord(full)
    // The row's own share of the shard, newline included: what the write would cost if the
    // whole file never had to be rewritten. Counted whether or not the write lands.
    writeStats.logicalNewBytes += byteLength(JSON.stringify(clipped)) + 1
    state.part = 0
    const rowBytes = byteLength(JSON.stringify(clipped)) + 1
    const active = activeSegments.get(state.window)
    const current = active === undefined ? undefined : shards.get(active)
    // A segment is rewritten whole each time it grows, so it is filled to its record
    // or byte cap first: fewer files to open later, the same bytes per record now.
    const joins =
      active !== undefined &&
      current !== undefined &&
      current.rows.length > 0 &&
      current.rows.length < segmentRecords &&
      current.bytes + rowBytes <= segmentBytes
    const name = joins && active !== undefined ? active : segmentName(state.window, seq)
    let rows: HistoryRecord[]
    if (joins && current !== undefined) {
      current.rows.push(clipped)
      current.bytes += rowBytes
      rows = current.rows
    } else {
      rows = [clipped]
      shards.set(name, { window: state.window, part: 0, rows, bytes: rowBytes })
      activeSegments.set(state.window, name)
    }
    fullWindows.add(state.window)
    state.seq = seq





    // The whole original of a clipped field goes out before the row that points at it. A part
    // that fails to land is kept by `writeThrough` like any other file, so `flush` retries it.
    for (const field of ['text', 'args'] as const) {
      if (clipped.overflow?.[field] === undefined) continue
      splitParts(field === 'text' ? full.text : full.args ?? '').parts.forEach((part, index) => {
        void queue.push(pathIn(overflowName(seq, field, index)), part)
      })
    }
    void queue.push(pathIn(name), toJsonl(rows))
    // A host that cannot list needs the manifest to find every roll; one that can
    // find the files itself only keeps the manifest fresh now and then.
    if (listWorks === false || seq % MANIFEST_EVERY === 0) saveManifest(state.window)
    saveMeta()

    return clipped
  }

  const activity = (
    tool: string,
    input: Readonly<Record<string, unknown>>,
    seq: number,
    isError: boolean,
    result?: string,
  ): void => {
    // One call can name several files (a `run_code` program), so every activity it yields is kept.
    const found = activitiesOf(tool, input, { seq, window: state.window, isError }, result)
    if (found.length === 0) return
    for (const one of found) {
      if (one.isError || (one.op !== 'edit' && one.op !== 'write')) continue
      const key = pathKey(one.path)
      state.writes = state.writes.filter(note => pathKey(note.path) !== key)
      state.writes.push({ path: one.path, window: one.window, seq: one.seq, ts: io.now() })
    }
    if (state.writes.length > MAX_WRITES) state.writes.splice(0, state.writes.length - MAX_WRITES)
    state.activities.push(...found)
    if (state.activities.length > MAX_ACTIVITIES) {
      state.activities.splice(0, state.activities.length - MAX_ACTIVITIES)
    }
    // The activity is part of what the next window reads, so it has to be on disk
    // even when no further row is recorded this turn.
    saveMeta()
  }

  /**
   * Notes a subagent the main loop started. The engine lists an agent only while it
   * runs, yet SendMessage still reaches it by this id after it ends, so the handoff
   * has to keep its id, type and task. A repeat of the id updates the row instead.
   */
  const noteAgent = async (input: { id: string; type: string; description: string; model?: string; name?: string }): Promise<void> => {
    await ensureLoaded()
    const known = state.roster.find(seen => seen.id === input.id)
    if (known === undefined) {
      state.roster.push({
        id: input.id,
        type: input.type,
        description: input.description,
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.name === undefined || input.name === '' ? {} : { name: input.name }),
        window: state.window,
        ts: io.now(),
        lastActiveAt: io.now(),
      })
      if (state.roster.length > MAX_ROSTER) state.roster.splice(0, state.roster.length - MAX_ROSTER)
    } else {
      known.type = input.type
      known.description = input.description
      if (input.model === undefined) delete known.model
      else known.model = input.model
      if (input.name !== undefined && input.name !== '') known.name = input.name
      known.lastActiveAt = io.now()
      delete known.ended
    }
    saveMeta()
  }

  /**
   * Tags a noted subagent as ended once its own turn completes. An id the roster
   * does not hold changes nothing, and a tag already set is not written again.
   */
  const agentEnded = async (id: string): Promise<void> => {
    await ensureLoaded()
    const known = state.roster.find(seen => seen.id === id)
    if (known === undefined) return
    known.ended = true
    known.lastActiveAt = io.now()
    saveMeta()
  }

  const agentStep = async (id: string, tokens: number): Promise<void> => {
    await ensureLoaded()
    const known = state.roster.find(seen => seen.id === id)
    if (known === undefined || !Number.isFinite(tokens) || tokens <= 0) return
    // Kept in memory: the turn's end writes it, so a step does not cost a write.
    known.contextTokens = Math.round(tokens)
    known.lastActiveAt = io.now()
  }

  /** The roster row a SendMessage recipient names: by id, else by the Agent call's name (a trailing ` [ref]` is not part of it). */
  const seenFor = (to: string): AgentSeen | undefined => {
    const wanted = to.trim().replace(/\s*\[[^\]]*\]$/, '')
    if (wanted === '') return undefined

    return state.roster.find(seen => seen.id === wanted) ?? state.roster.find(seen => seen.name === wanted)
  }

  /** Recipient id -> the hold-back it last got: the repeat of that message, or any within the resend window, goes through. */
  const heldResends = new Map<string, { at: number; message: string }>()

  const agentResumed = async (to: string): Promise<void> => {
    await ensureLoaded()
    const known = seenFor(to)
    if (known === undefined) return
    known.lastActiveAt = io.now()
    delete known.ended
    saveMeta()
  }

  const coldResend = async (to: string, message: string): Promise<string | null> => {
    await ensureLoaded()
    const known = seenFor(to)
    if (known === undefined || known.ended !== true) return null
    const now = io.now()
    const held = heldResends.get(known.id)
    if (held !== undefined) {
      heldResends.delete(known.id)
      if (held.message === message || now - held.at < config.agentResendMinutes * 60_000) return null
    }
    const minutes = idleMinutesOf(known, now)
    const tokens = known.contextTokens
    if (tokens === undefined || tokens <= config.agentColdMinTokens || minutes <= config.agentColdMinutes) return null
    heldResends.set(known.id, { at: now, message })

    return `子代理 ${known.name ?? known.id}（${known.type}）已闲置 ${idleText(minutes)}，提示缓存早已过期，续用第一轮要重写${rewriteOf(tokens)} token 的缓存。建议新建同类型代理，用它最后的报告加文件路径做短交接；若仍要续用，原样再发一次。`
  }

  /**
   * Judges the loads still waiting on the next main-loop request. Loading a tool group
   * changes the tool list the cached prefix was made over, so the first request after
   * a load reads far less from the cache than the request before it. A group loaded
   * again in the same window does not rebuild, so only the first load is recorded.
   */
  /**
   * Puts one measured group into the cross-session measures, in this session's own file: no other
   * session writes that file, so there is no lock. The file is written whole, from what this session
   * has recorded, and a file that could not be read at load is left as it is.
   */
  const recordShared = async (group: string, write: number, context: number): Promise<void> => {
    if (shared === null) return
    const file = shared.own
    const report = (problem: unknown): void => {
      try {
        io.onWriteError?.(file, problem)
      } catch {
        // A reporter that throws must not change how the write fails.
      }
    }
    if (ownCostly === null) {
      report(new Error('the session file could not be read or parsed: left as it is, this measure was not recorded'))

      return
    }
    const at = io.now()
    // Only this session writes this file, so it drops its own measures that have gone stale.
    const fresh = Object.fromEntries(Object.entries(ownCostly).filter(([, cost]) => at - cost.at <= SHARED_MS))
    const own = { ...fresh, [group]: { write, context, at } }
    try {
      const text = sharedJson(own)
      if (io.rename === undefined) {
        await io.write(file, text)
      } else {
        const temp = `${file}.${at}-${Math.random().toString(36).slice(2)}.tmp`
        await io.write(temp, text)
        try {
          await io.rename(temp, file)
        } catch (problem) {
          await io.remove?.(temp).catch(() => undefined)
          throw problem
        }
      }
      ownCostly = own
      sharedCostly = { ...sharedCostly, [group]: { write, context, at } }
    } catch (problem) {
      report(problem)
    }
  }

  const noteStep = async (usage: StepUsage): Promise<void> => {
    await ensureLoaded()
    const previous = state.lastStepUsage
    // A cache that expired on its own (the wait, not a load, emptied it) is no load's doing: nothing is recorded.
    const expired = isCold({ now: io.now(), cache: null, lastRequestAt: state.lastRequestAt }, config)
    // A different answering model can independently miss the previous model's cache.
    const modelChanged = previous?.model !== undefined && usage.model !== undefined && previous.model !== usage.model
    // Two groups loaded in one step rewrote the cache together: neither can be blamed for it alone.
    if (!expired && !modelChanged && state.pendingLoads.length === 1 && previous !== null) {
      const before = previous.input + previous.read + previous.write
      const rebuilt =
        usage.read < before * REBUILT_READ_SHARE && before - usage.read > REBUILT_MIN_DROP && usage.write > 0
      if (rebuilt) {
        for (const group of state.pendingLoads) {
          state.costlyLoads[group] = usage.write
          await recordShared(group, usage.write, before)
        }
        saveMeta()
      }
    }
    state.pendingLoads = []
    state.lastStepUsage = usage
  }

  /**
   * The costly groups this session judges by: the table's measures, with this session's own
   * on top where both name a group. `await ready()` first, so the table is in memory.
   */
  const costlyGroups = (): Record<string, number> => {
    const groups: Record<string, number> = {}
    for (const [name, cost] of Object.entries(sharedCostly)) groups[name] = cost.write

    return { ...groups, ...state.costlyLoads }
  }

  /**
   * Where the part of the engine's conversation the mod has not recorded begins.
   * A message has no id of its own, so it is lined up with the rows by what it
   * carries: a tool call's id, the `[#n]` this mod appended to a result, and
   * last by its words (equal once whitespace is gone, or one inside the other
   * with the shorter at least a dozen characters). The last known message
   * wins; the words are compared only with rows after the last tool row found
   * by id, since earlier rows cannot belong to the tail.
   */
  const firstUnrecorded = (messages: readonly ImportedMessage[]): number => {
    const rows = allRows()
    const seqOfCall = new Map<string, number>()
    for (const row of rows) {
      if (row.role === 'tool' && row.callId !== undefined) seqOfCall.set(row.callId, row.seq)
    }
    let last = -1
    let anchor = 0
    messages.forEach((message, index) => {
      let hit = 0
      for (const use of message.toolUses) {
        const seq = use.callId === undefined ? undefined : seqOfCall.get(use.callId)
        if (seq !== undefined) hit = Math.max(hit, seq)
        const suffix = typeof use.text === 'string' ? /\[#(\d+)\]\s*$/.exec(use.text) : null
        const number = suffix === null ? 0 : Number(suffix[1])
        if (number >= 1 && number <= state.seq) hit = Math.max(hit, number)
      }
      if (hit > 0) {
        last = index
        anchor = hit
      }
    })

    const spoken = rows
      .filter(row => row.seq > anchor && row.role !== 'tool')
      .map(row => row.text.replace(/\s+/g, ''))
      .filter(text => text !== '')
    const isSame = (left: string, right: string): boolean => {
      const [short, long] = left.length <= right.length ? [left, right] : [right, left]

      return short === long || (short.length >= 12 && long.includes(short))
    }
    // From the end: the first message found is the last known one, and nothing before it matters.
    for (let index = messages.length - 1; index > last; index -= 1) {
      const text = (messages[index]?.text ?? '').replace(/\s+/g, '')
      if (text !== '' && spoken.some(row => isSame(text, row))) {
        last = index
        break
      }
    }

    return last + 1
  }

  /**
   * Files the part of a conversation the mod has no rows for: all of a session
   * that predates the mod, or just the tail added while the mod was off or a
   * hook missed a row. Rows already on disk are recognised, so a repeated call
   * files nothing and the numbering every file rests on is never disturbed.
   */
  const importMessages = async (messages: readonly ImportedMessage[]): Promise<number> => {
    await ensureLoaded()
    if (canDetectLineage && state.seq === 0) {
      canDetectLineage = false
      const first = (await io.firstUser?.().catch(() => undefined)) ?? messages.find(message => message.role === 'user')?.text
      if (first !== undefined) {
        lineage = await detectLineage(root, first, io)
        if (lineage !== null) state.window = lineage.lastWindow + 1
      }
    }
    // With history on disk only the tail the mod has not seen is filed; with none, everything is.
    const from = state.seq === 0 ? 0 : firstUnrecorded(messages)

    let imported = 0
    for (const message of messages.slice(from)) {
      if (message.text.trim() !== '') {
        // A row that only carries the engine's reminder is nobody's request: the
        // head has to be stripped before the person check, and something has to
        // be left of it.
        const stripped = stripInjected(message.text)
        await record(
          message.role === 'user'
            ? {
                uuid: '',
                role: 'user',
                ...(stripped !== '' && looksLikePerson(stripped) ? { isPerson: true as const } : {}),
                text: message.text,
              }
            : { uuid: '', role: 'assistant', text: message.text },
        )
        imported += 1
      }
      if (message.role !== 'assistant') continue
      for (const use of message.toolUses) {
        // A call still in flight carries no text: nothing was answered, nothing to file.
        if (typeof use.text !== 'string') continue
        const input = asInput(use.input)
        const path = pathOf(input)
        const isError = use.isError === true
        const row = await record({
          uuid: '',
          role: 'tool',
          tool: use.tool,
          ...(path === undefined ? {} : { path }),
          ...(use.brief === undefined ? {} : { input: use.brief }),
          ...(use.args === undefined ? {} : { args: use.args }),
          ...(use.callId === undefined ? {} : { callId: use.callId }),
          ...(isError ? { isError: true as const } : {}),
          text: use.text,
        })
        activity(use.tool, input, row.seq, isError, use.text)
        imported += 1
      }
    }
    // The rows went through the queue; the meta is saved last, so a reader that
    // sees the new `seq` also sees the activities that came with it. An empty
    // import writes nothing at all, so a session with no history stays untouched.
    if (imported > 0) saveMeta()

    return imported
  }

  const noteRequest = (): void => {
    state.requestsSinceSwitch += 1
    state.lastRequestAt = io.now()
    // Kept on disk: a session reopened after a restart must still know how long its cache has been idle.
    saveMeta()
  }

  /**
   * The boundary sentence. The reminder and the ledger's "nothing is open any more"
   * hint share it and its flag, so a task boundary is announced once, not twice.
   */
  const boundaryReminder = (env: Env): string | null => {
    if (env.tokens === undefined) return null
    if (state.reminded.boundary || state.reminded.soft || state.reminded.urgent) return null
    state.reminded.boundary = true

    return `上下文已用 ${k(env.tokens)}k/${k(env.limit)}k。如果当前任务刚告一段落（刚完成一项、刚交付结果或在等用户回复），现在换窗口最划算：先把进度写进账本，再调用 context 工具换窗口。如果正在任务中间，就继续，不用理会。`
  }

  /**
   * The ledger nudge: how far the context has grown since the latest entry was
   * booked, said once per stretch and only while no fill reminder owns the
   * moment. It asks, never orders, and blocks nothing. The first fill seen after
   * a fresh window or a lost baseline only starts the clock: the growth before
   * that was never observed, so it is not counted against the model.
   */
  const ledgerNudge = (tokens: number): string | null => {
    if (config.ledgerNudgeTokens <= 0 || state.ledgerNudged) return null
    // A fill reminder already told the model what to do; a growth nudge would only repeat it.
    if (state.reminded.boundary || state.reminded.soft || state.reminded.urgent) return null
    if (state.ledgerBase === null) {
      state.ledgerBase = tokens
      saveMeta()

      return null
    }
    const growth = tokens - state.ledgerBase
    if (growth < config.ledgerNudgeTokens) return null
    state.ledgerNudged = true
    saveMeta()

    return `距上次记账已增长约 ${k(growth)}k token，若刚完成一个阶段，用 ledger_append 记一笔（写明下一步和锚点）；正在任务中间可忽略。`
  }

  /** Every ledger row the session holds, archive pages included: a task's first record may be on an older page. */
  const allLedgerRows = async (): Promise<LedgerEntry[]> => {
    const rows = [...state.page]
    for (let page = 1; page <= state.archive.length; page += 1) {
      const entries = await loadArchive(page)
      if (entries !== null) rows.push(...entries)
    }

    return rows
  }

  /** A backfilled record's text as a note shows it: the mark off, one line, cut short. */
  const briefBackfill = (text: string): string => {
    const body = text.startsWith(BACKFILL_PREFIX) ? text.slice(BACKFILL_PREFIX.length) : text
    const one = body.replace(/\s+/g, ' ').trim()

    return one.length > BACKFILL_HINT_CHARS ? `${one.slice(0, BACKFILL_HINT_CHARS)}…` : one
  }

  /**
   * The note a `ledger_append` earns when it opens an id the ledger never held and a task only
   * the backfill ever wrote is still open: the two are likely the same work, and only one id
   * should carry it on. Nothing is refused or changed — the entry is booked either way — and
   * each such task is named once, with the reminder sharing the same record of what was said.
   */
  const backfillNote = async (newId: string): Promise<string> => {
    // Nothing backfilled, nothing to say: the switch was never on, or nothing was ever booked.
    if (!config.backfill && !state.page.some(entry => entry.source === 'backfill')) return ''
    const rows = await allLedgerRows()
    // An id that already exists, on this page or on an older one, is not a new one.
    if (rows.some(row => row.task_id === newId)) return ''
    const told = new Set(state.backfillTold)
    const candidates = tasksOf(rows)
      .filter(
        task =>
          task.taskId !== newId &&
          (task.status === 'in_progress' || task.status === 'blocked') &&
          task.entries.every(entry => entry.source === 'backfill') &&
          !told.has(task.taskId),
      )
      .sort((left, right) => right.latest.seq - left.latest.seq || right.latest.ts - left.latest.ts)
    if (candidates.length === 0) return ''
    const shown = candidates.slice(0, BACKFILL_HINT_MAX)
    state.backfillTold = [...state.backfillTold, ...shown.map(task => task.taskId)]
    const count = candidates.length > shown.length ? `（共 ${candidates.length} 个，只列前 ${shown.length} 个）` : ''
    const lines = [
      `\n注意：账本里有只由补记写过的未结束任务${count}，可能是同一件事（新的在前）：`,
      ...shown.map(task => `- ${task.taskId}｜${task.title}｜${briefBackfill(task.latest.text)}`),
      `如果是同一件事，以后用那个 task_id 记账，并把刚记下的 ${newId} 标成 superseded、superseded_by 指向它；不是同一件事就忽略这段。`,
    ]

    return lines.join('\n')
  }

  /** Backfill-started tasks the model has not been told about yet, in the order they were booked. */
  const backfillNotices: { id: string; title: string }[] = []

  const reminder = (env: Env): string | null => {
    // What the backfill started is said first, and once per task: without it the model would
    // go on booking the same work under an id of its own. The fill reminders keep their own
    // flags, so at most one of them waits for the next tool call, and none is lost.
    for (;;) {
      const notice = backfillNotices.shift()
      if (notice === undefined) break
      if (state.backfillTold.includes(notice.id)) continue
      state.backfillTold = [...state.backfillTold, notice.id]
      saveMeta()

      return `补记新建了任务 ${notice.id}（${notice.title}）；这件事后续记账沿用这个 id。`
    }
    if (env.tokens === undefined) return null
    const level = levelOf(env.tokens, env.limit, config)

    // Below every fill, growth alone may earn a word — never on top of one of them.
    if (level === 'none') return ledgerNudge(env.tokens)

    if (level === 'boundary') return boundaryReminder(env)

    if (level === 'soft') {
      if (state.reminded.soft || state.reminded.urgent) return null
      state.reminded.soft = true
      state.reminded.boundary = true

      return `上下文已用 ${k(env.tokens)}k/${k(env.limit)}k，再过一段就该换窗口了。请边做边把进度写进账本，到下一个任务边界就换窗口。`
    }

    if (level !== 'urgent' || state.reminded.urgent) return null
    // Urgent carries the whole instruction itself, so a skipped soft is never sent late.
    state.reminded.urgent = true
    state.reminded.soft = true
    state.reminded.boundary = true
    const left = Math.max(0, k(env.limit - env.tokens))

    return `上下文已用 ${k(env.tokens)}k/${k(env.limit)}k，离上限只剩约 ${left}k。请现在开始准备换窗口：1）为每个未完成的任务追加账本记录，写明 next_step 和 anchors；2）把已完成的任务标为 done 并附证据；3）调用 context 工具（action: "new"）。`
  }

  const ledgerAppend = async (input: unknown, env: Env): Promise<ToolResult> => {
    await ensureLoaded()
    // A page that failed to read at load is read again first, so the check and the seq see the whole of it.
    await reclaim(pathIn('ledger.jsonl'))
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      return errorOf('ledger_append 的输入必须是一个对象，至少包含 task_id、title、status、text 四个字段。')
    }
    const raw = input as Record<string, unknown>
    if (typeof raw.text !== 'string') return errorOf('text 必须是字符串，请用一句话说明这一步的要点。')

    const candidate: LedgerInput = {
      task_id: raw.task_id as string,
      title: raw.title as string,
      status: raw.status as TaskStatus,
      text: raw.text,
    }
    if (typeof raw.next_step === 'string') candidate.next_step = raw.next_step
    if (typeof raw.dead_ends === 'string') candidate.dead_ends = raw.dead_ends
    if (typeof raw.done_when === 'string') candidate.done_when = raw.done_when
    if (Array.isArray(raw.anchors)) candidate.anchors = raw.anchors as Anchor[]
    if (Array.isArray(raw.evidence)) candidate.evidence = raw.evidence as number[]
    if (typeof raw.superseded_by === 'string') candidate.superseded_by = raw.superseded_by
    if (typeof raw.request_ref === 'number') candidate.request_ref = raw.request_ref

    const files = new Map<string, string>()
    const absent = new Set<string>()
    for (const anchor of candidate.anchors ?? []) {
      if (typeof anchor !== 'object' || anchor === null) continue
      const path = typeof anchor.path === 'string' ? anchor.path.trim() : ''
      if (path === '') continue
      const key = pathKey(path)
      if (files.has(key) || absent.has(key)) continue
      const text = await readText(path)
      if (text === null) absent.add(key)
      else files.set(key, text)
    }
    const checkAnchor = (anchor: Anchor): AnchorCheck => {
      const path = typeof anchor.path === 'string' ? anchor.path : ''
      const text = files.get(pathKey(path))
      if (text === undefined) return 'missing-file'

      return locate(text, typeof anchor.match === 'string' ? anchor.match : '').kind
    }

    const referenced: number[] = []
    if (typeof candidate.request_ref === 'number') referenced.push(candidate.request_ref)
    if (candidate.evidence !== undefined) referenced.push(...candidate.evidence)
    await ensureHistory(referenced)

    const latest = latestPersonRow()
    const latestPersonSeq = latest === null ? null : latest.seq
    const latestRelaySeq = latestRelayRow()?.seq ?? null
    const problems = validate(candidate, {
      entries: state.page,
      history: seq => bySeq(seq),
      latestPersonSeq,
      latestRelaySeq,
      checkAnchor,
      config,
    })
    if (problems.length > 0) {
      return errorOf(`账本记录未通过校验：\n- ${problems.join('\n- ')}`)
    }

    // An omitted next_step or anchors is stored as omitted: tasksOf reads it as "unchanged" and says which entry it came from.
    const isNewTask = !state.page.some(previous => previous.task_id === candidate.task_id)
    // A new id may be a second name for work only the backfill has written: said once, and
    // worked out before the entry joins the page, so "never seen in the ledger" stays honest.
    const backfillSaid = isNewTask ? await backfillNote(candidate.task_id) : ''
    const seq = state.ledgerSeq + 1
    const entry = stamp(candidate, {
      seq,
      ts: io.now(),
      window: state.window,
      latestPersonSeq,
      latestRelaySeq,
      through: state.seq,
    })
    state.ledgerSeq = seq
    state.page.push(entry)
    // The entry resets the ledger clock: the next nudge measures from this fill.
    state.ledgerBase = env.tokens ?? null
    state.ledgerNudged = false
    const ledgerWrite = pushOwn(pathIn('ledger.jsonl'), toJsonl(state.page))
    saveMeta()
    const isWritten = await ledgerWrite

    // The row it was bound to is said back, so a default that picked the wrong request is seen at once.
    const bound = entry.request_ref > 0 ? bySeq(entry.request_ref) : undefined
    const boundKind = bound === undefined ? '' : bound.isPerson === true ? '用户消息' : '转交'
    const isDefault = candidate.request_ref === undefined
    let result = `已记录 #L${seq}。`
    result +=
      bound === undefined
        ? '没有可对应的请求（request_ref 记为 0）。'
        : `对应请求 #${bound.seq}（${boundKind}${isDefault ? '，省略 request_ref 时取最近一条' : ''}）。`
    // A new id beside an unfinished relative is how one task quietly replaces another: said
    // once here so the model can close the old one, never decided by the code itself.
    if (isNewTask) {
      const relatives = tasksOf(state.page)
        .filter(
          task =>
            task.taskId !== entry.task_id &&
            (task.status === 'in_progress' || task.status === 'blocked') &&
            isFamily(task.taskId, entry.task_id),
        )
        .sort((left, right) => right.latest.ts - left.latest.ts || right.latest.seq - left.latest.seq)
        .slice(0, MAX_FAMILY_SHOWN)
      for (const relative of relatives) {
        result += `\n同族旧任务 ${relative.taskId} 仍是${STATUS_LABEL[relative.status]}，若已被取代请把它标成 superseded。`
      }
    }
    // Not an error: the entry is in memory, and an error would make the model record it twice.
    if (!isWritten) {
      result += '\n注意：账本这次没能写进磁盘（内存里有，本会话内仍然有效）；下次记账会重写整个文件。'
    }
    const stillOpen = tasksOf(state.page).some(task => task.status === 'in_progress')
    if (
      entry.status === 'done' &&
      !stillOpen &&
      env.tokens !== undefined &&
      levelOf(env.tokens, env.limit, config) === 'boundary'
    ) {
      // The same sentence the reminder gives at this fill: whichever comes first says it.
      const said = boundaryReminder(env)
      if (said !== null) result += `\n${said}`
    }
    // Last, so the entry it may be a twin of is already booked and numbered.
    result += backfillSaid

    return { result }
  }

  /**
   * Books what the note-taker's backfill left behind. The child could not append to
   * ledger.jsonl itself: the main process holds the page in memory and rewrites the file
   * whole, so a line added from outside would be lost by the next write, and a seq picked
   * there would collide with the one this process is about to hand out. So it leaves a
   * pending file; here the records join the page, get their numbers from this process's
   * own counter, and go out through the same queue as every other ledger write.
   *
   * Two records of the same shape never both land, so a merge that has to run twice (a
   * claim that could not be removed, a hook that was replayed) books nothing twice. A
   * record for a task that ended since the round ran is dropped, never written: an
   * `in_progress` line after a `done` one would reopen finished work.
   */
  const doMergeBackfill = async (): Promise<BackfillMerge> => {
    await ensureLoaded()
    // A ledger that cannot be read yet could not keep what is booked: the pending file waits for a later merge.
    if (!(await reclaim(pathIn('ledger.jsonl')))) return { added: [], dropped: [] }
    const path = pathIn(PENDING_FILE)
    const text = await readText(path)
    // A host without delete leaves an empty file behind: that is "nothing pending", not a fault.
    if (text === null || text.trim() === '') return { added: [], dropped: [] }
    // Claimed before it is read: a second merge must not find the same records again.
    if (io.remove === undefined) {
      // A failed claim must not come back from flush: by then the note-taker may have left a
      // newer round here. The next merge claims again, and the seen check below dedupes.
      if (!(await queue.push(path, ''))) failedWrites.delete(path)
    } else await io.remove(path).catch(() => undefined)
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      return { added: [], dropped: [{ task_id: '', reason: '待并入的补记不是合法 JSON' }] }
    }
    if (!isBackfillPending(raw)) {
      return { added: [], dropped: [{ task_id: '', reason: '待并入的补记格式不对' }] }
    }
    const referenced: number[] = [raw.round]
    for (const item of raw.entries) if (item.evidence !== undefined) referenced.push(...item.evidence)
    await ensureHistory(referenced)
    const tasks = tasksOf(state.page)
    // Whether the backfill started a task is judged on the whole ledger: its first record may
    // sit on a page that has been archived already.
    const known = new Set((await allLedgerRows()).map(row => row.task_id))
    const latestPersonSeq = latestPersonRow()?.seq ?? null
    const latestRelaySeq = latestRelayRow()?.seq ?? null
    const added: number[] = []
    const dropped: { task_id: string; reason: string }[] = []
    for (const item of raw.entries) {
      const task = tasks.find(found => found.taskId === item.task_id)
      if (task !== undefined && (task.status === 'done' || task.status === 'superseded')) {
        dropped.push({ task_id: item.task_id, reason: `已经结束（${task.status}），补记会把它重新打开` })
        continue
      }
      const body = withBackfillPrefix(item.text)
      const seen = state.page.some(
        entry => entry.task_id === item.task_id && entry.text === body && entry.request_ref === raw.round,
      )
      if (seen) {
        dropped.push({ task_id: item.task_id, reason: '同样的记录已经在账本里' })
        continue
      }
      const input: LedgerInput = {
        task_id: item.task_id,
        title: item.title,
        status: item.status,
        text: body,
        request_ref: raw.round,
      }
      if (item.evidence !== undefined) input.evidence = item.evidence
      if (item.next_step !== undefined) input.next_step = item.next_step
      // The ledger's own check, minus the one rule a backfill must not satisfy: a record
      // that carries no next step is exactly what "leave the task's own step alone" means.
      const problems = validate(input, {
        entries: state.page,
        history: seq => bySeq(seq),
        latestPersonSeq,
        latestRelaySeq,
        checkAnchor: () => 'missing-file',
        config,
      }).filter(problem => !problem.startsWith('status 是 in_progress'))
      if (problems.length > 0) {
        dropped.push({ task_id: item.task_id, reason: problems.join('；') })
        continue
      }
      const seq = state.ledgerSeq + 1
      // Stamped with the round's own window and time, never with this moment: a record of
      // an older round must not make the ledger look fresh for the window that is running.
      const entry = stamp(input, {
        seq,
        ts: raw.ts,
        window: raw.window,
        latestPersonSeq,
        latestRelaySeq,
        through: raw.through,
      })
      entry.source = 'backfill'
      state.ledgerSeq = seq
      state.page.push(entry)
      added.push(seq)
      if (!known.has(item.task_id)) {
        known.add(item.task_id)
        // The model does not know the backfill made this id: said once, at the next reminder.
        backfillNotices.push({ id: item.task_id, title: entry.title })
      }
    }
    if (added.length > 0) {
      await queue.push(pathIn('ledger.jsonl'), toJsonl(state.page))
      saveMeta()
    }
    // 并入结果留一行记录：笔记员已写好的补记在这里仍可能被丢，原因不记就查不到。
    try {
      const logPath = pathIn('backfill-merge.log')
      const old = (await readText(logPath)) ?? ''
      const line = `${new Date().toISOString()} 并入 #${raw.round}：写入 ${added.length} 条${added.length ? '（#L' + added.join('、#L') + '）' : ''}，丢弃 ${dropped.length} 条${dropped.map(x => `｜${x.task_id || '?'}：${x.reason}`).join('')}`
      await queue.push(logPath, [...old.split('\n').filter(Boolean).slice(-199), line].join('\n') + '\n')
    } catch {
      // 日志失败不影响并入。
    }

    return { added, dropped }
  }
  /** One merge at a time: two hooks in the same process must not each book the same file. */
  let merging: Promise<BackfillMerge> | null = null
  const mergeBackfill = (): Promise<BackfillMerge> => {
    if (merging !== null) return merging
    const running = doMergeBackfill().finally(() => {
      merging = null
    })
    merging = running

    return running
  }

  /** The longest a snapshot's own text may run, so the entry passes the ledger's length check. */
  const SNAPSHOT_TEXT_CHARS = 600

  /** The ledger's own check on one snapshot entry, before it is booked. */
  const checkSnapshotEntry = (input: unknown): string[] =>
    validate(input as LedgerInput, {
      entries: state.page,
      history: seq => bySeq(seq),
      latestPersonSeq: latestPersonRow()?.seq ?? null,
      latestRelaySeq: latestRelayRow()?.seq ?? null,
      checkAnchor: () => 'missing-file',
      config,
    })

  /**
   * Books what cache-keeper's last keepalive saw still open, just before a
   * window switch: that keepalive was the last request the warm cache served,
   * so its answer states the work more freshly than anything on disk.
   *
   * A snapshot is consumed once, by its `at` (which request answered), and only
   * when it is not older than the latest real main-thread request, so a stale
   * one never books over newer work. Each entry goes through the same check the
   * model's own calls pass; one that fails it is left out alone.
   */
  const ledgerSnapshot = async (snapshot: LedgerSnapshot | null, env: Env): Promise<number> => {
    if (snapshot === null || typeof snapshot.at !== 'number' || !Number.isFinite(snapshot.at)) return 0
    // Off the disk first: `bookedSnapshotAt` and `lastRequestAt` are what the last run left.
    await ensureLoaded()
    if (state.bookedSnapshotAt !== null && snapshot.at <= state.bookedSnapshotAt) return 0
    const lastRequestAt = state.lastRequestAt
    if (lastRequestAt !== null && snapshot.at < lastRequestAt) return 0
    state.bookedSnapshotAt = snapshot.at
    saveMeta()
    let booked = 0
    // The state is another mod's: a shape it did not promise is no snapshot.
    for (const item of Array.isArray(snapshot.entries) ? snapshot.entries : []) {
      const text =
        item.text.length > SNAPSHOT_TEXT_CHARS
          ? item.text.slice(0, SNAPSHOT_TEXT_CHARS) + '…'
          : item.text
      // The model names its own ids: what the ledger would refuse is made to fit,
      // so one odd character does not cost the entry.
      const taskId = item.task_id.replaceAll(/[^\w.-]/g, '-').slice(0, 64)
      if (taskId === '') continue
      const input: Record<string, unknown> = {
        task_id: taskId,
        title: item.title.slice(0, 200),
        status: item.status,
        text: SNAPSHOT_PREFIX + text,
      }
      const nextStep = (item.next_step ?? '').trim()
      // An in_progress entry without a next step fails the whole check; blocked takes none.
      if (nextStep !== '') input.next_step = nextStep
      else if (item.status === 'in_progress') continue
      // A snapshot never clears a field: what it does not carry stays omitted and is inherited.
      const deadEnds = (item.dead_ends ?? '').trim()
      if (deadEnds !== '') input.dead_ends = deadEnds
      const doneWhen = (item.done_when ?? '').trim()
      if (doneWhen !== '') input.done_when = doneWhen
      // A keepalive that only repeats the task's latest record books nothing: the same state
      // reaching a new window adds no news, and repeating it crowds out what did change. An
      // omitted next step and one written empty are different records, so both kinds book.
      let previous: LedgerEntry | undefined
      for (let at = state.page.length - 1; previous === undefined && at >= 0; at -= 1) {
        const entry = state.page[at]
        if (entry !== undefined && entry.task_id === taskId) previous = entry
      }
      if (previous !== undefined && recordKey(previous) === recordKey(input)) continue
      if (checkSnapshotEntry(input).length > 0) continue
      const result = await ledgerAppend(input, env)
      if (result.isError !== true) booked += 1
    }

    return booked
  }

  const queryLedger = async (query: string, limit: number): Promise<string> => {
    // Every page, current first: a query is a lookup over the whole ledger.
    const all: LedgerEntry[] = [...state.page]
    for (let page = 1; page <= state.archive.length; page += 1) {
      const entries = await loadArchive(page)
      if (entries !== null) all.push(...entries)
    }

    return renderQueryResult(all, query, limit)
  }

  /**
   * Takes back a decision the person has changed their mind about: that message's
   * decisions stop being carried into new windows, while history keeps the words.
   * `by` names the message that replaces it, so a reversal reads as one, not as a
   * rule that silently vanished.
   */
  const decisionRevoke = async (input: unknown): Promise<ToolResult> => {
    await ensureLoaded()
    await reclaim(pathIn(DECISION_FILE))
    const raw =
      typeof input === 'object' && input !== null && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {}
    const seq = typeof raw.seq === 'number' ? raw.seq : Number(raw.seq)
    if (!Number.isInteger(seq) || seq < 1) {
      return errorOf(`要撤销哪一条：seq 填交接里 [#123] 的数字，收到的是「${String(raw.seq)}」。`)
    }
    const by = raw.by === undefined || raw.by === null ? undefined : Number(raw.by)
    if (by !== undefined && (!Number.isInteger(by) || by < 1)) {
      return errorOf(`by 填取代它的那条的历史编号（形如 [#124] 里的数字），收到的是「${String(raw.by)}」。`)
    }
    const reason = typeof raw.reason === 'string' && raw.reason.trim() !== '' ? raw.reason.trim() : undefined
    await ensureAllWindows()
    // Whether the number named a decision at all, said back so a typo is caught at once.
    const noted = await notedView()
    const wasDecision =
      extractDecisions(allRows(), new Set(revokes.keys())).some(decision => decision.seq === seq) ||
      (noted?.decisions.some(decision => decision.seq === seq) ?? false)
    revokes.set(seq, {
      seq,
      ts: io.now(),
      window: state.window,
      ...(by === undefined ? {} : { by }),
      ...(reason === undefined ? {} : { reason }),
    })
    const isWritten = await pushOwn(
      pathIn(DECISION_FILE),
      toJsonl([...revokes.values()].sort((left, right) => left.seq - right.seq)),
    )
    let result =
      by === undefined
        ? `已撤销 #${seq} 的决策，新窗口的交接里不再出现它（history 仍可查）。`
        : `已撤销 #${seq} 的决策，由 #${by} 取代；新窗口的交接里不再出现 #${seq}（history 仍可查）。`
    if (!wasDecision) result += `这条消息里没有抽取到决策，撤销记录仍然保存。`
    if (!isWritten) {
      result += '\n注意：撤销这次没能写进磁盘（内存里有，本会话内仍然有效）；下次撤销会重写整个文件。'
    }

    return { result }
  }

  const localLedgerRead = async (input: unknown): Promise<ToolResult> => {
    await ensureLoaded()
    const raw =
      typeof input === 'object' && input !== null && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {}
    const view = typeof raw.view === 'string' && raw.view.trim() !== '' ? raw.view.trim() : 'home'
    const query = typeof raw.query === 'string' && raw.query.trim() !== '' ? raw.query.trim() : null
    const limitField = raw.limit
    if (
      limitField !== undefined &&
      (typeof limitField !== 'number' ||
        !Number.isInteger(limitField) ||
        limitField < 1 ||
        limitField > QUERY_MAX_LIMIT)
    ) {
      return errorOf(`limit 必须是 1-${QUERY_MAX_LIMIT} 之间的整数，收到的是「${String(limitField)}」。`)
    }
    const limit = typeof limitField === 'number' ? limitField : QUERY_DEFAULT_LIMIT
    if (query !== null) return { result: await queryLedger(query, limit) }

    if (view === 'home') {
      await ensureRequests()
      await ensureAnswered()
      const relay = await relayForHome()
      const rows = allRows()
      const requests = personRequests(rows, config.recentRequests)
      const archived = await archivedForHome()

      return {
        result: renderHome(
          {
            window: state.window,
            entries: state.page,
            requests: displayRequests(requests),
            ...(relay === undefined ? {} : { relay }),
            answered: repliesAnswered(rows, requests),
            archive: state.archive,
            ...(archived.length === 0 ? {} : { archived }),
            now: io.now(),
          },
          config,
        ),
      }
    }
    if (view === 'current') return { result: renderEntries(state.page) }

    const archive = /^archive:(\d+)$/.exec(view)
    if (archive !== null) {
      const page = Number(archive[1] ?? '')
      if (!Number.isInteger(page) || page < 1) return errorOf(`archive 的页号必须是正整数，收到的是「${view}」。`)
      const entries = await loadArchive(page)
      if (entries === null) {
        return errorOf(
          failedWrites.has(pathIn(archiveName(page)))
            ? `归档页 archive:${page} 读不到：归档页文件缺失，那次写入没有落盘。`
            : `没有找到归档页 archive:${page}。`,
        )
      }

      return { result: renderEntries(entries) }
    }

    return errorOf(`view 只能是 home、current 或 archive:N，收到的是「${view}」。`)
  }

  const ledgerRead = async (input: unknown): Promise<ToolResult> => {
    await ensureLoaded()
    const raw = asInput(input)
    const old = previous()
    if (typeof raw.session_id === 'string' && raw.session_id !== ownId) {
      if (old === null) return errorOf('没有链接的旧会话。')
      const answer = await old.ledgerRead(raw.session_id === lineage?.sessionId ? { ...raw, session_id: undefined } : raw)
      return { ...answer, result: oldLabel() + '\n' + answer.result }
    }
    const answer = await localLedgerRead(input)
    if (old === null || raw.session_id === ownId) return answer
    if (answer.isError && !(typeof raw.view === 'string' && /^archive:[0-9]+$/.test(raw.view))) return answer
    const inherited = await old.ledgerRead({ ...raw, session_id: undefined })
    if (answer.isError) return inherited.isError ? answer : { result: oldLabel() + '\n' + inherited.result }
    return { result: answer.result + '\n\n' + oldLabel() + '\n' + inherited.result }
  }

  const inheritanceView = async (): Promise<string> => {
    await ensureLoaded()
    await ensureAllWindows()
    const home = await localLedgerRead({})
    const decisions = await decisionsSection(allRows())
    const older = await lineageSection()
    return [home.result, decisions, older].filter(Boolean).join('\n\n')
  }

  const renderHit = (hit: SearchHit): string =>
    `#${hit.seq} w${hit.window} ${hit.role}${
      hit.door === undefined ? '' : ` <${hit.door}${hit.name === undefined ? '' : `/${hit.name}`}>`
    }${hit.tool === undefined ? '' : ` [${hit.tool}]`}${
      hit.input === undefined ? '' : ` ${hit.input}`
    }${hit.path === undefined ? '' : ` [${hit.path}]`}：${hit.excerpt}${
      hit.overflow === undefined
        ? ''
        : ` [overflow ${hit.overflow.field === 'args' ? 'input' : 'text'} offset=${hit.overflow.offset}]`
    }`

  const historySearch = async (raw: Record<string, unknown>): Promise<ToolResult> => {
    const problems: string[] = []
    const windowField = raw.window
    if (
      windowField !== undefined &&
      (typeof windowField !== 'number' || !Number.isInteger(windowField) || windowField < 1)
    ) {
      problems.push('window 必须是大于等于 1 的整数。')
    }
    // A named window is searched alone, so a scope would have nothing to widen.
    const scopeField = raw.scope
    if (
      windowField === undefined &&
      scopeField !== undefined &&
      scopeField !== 'recent' &&
      scopeField !== 'all'
    ) {
      problems.push("scope 只能是 'recent'（默认，最近几个窗口）或 'all'（第 1 个窗口到当前窗口全搜）。")
    }
    const roleField = raw.role
    if (roleField !== undefined && roleField !== 'user' && roleField !== 'assistant' && roleField !== 'tool') {
      problems.push('role 只能是 user、assistant 或 tool 之一。')
    }
    for (const name of ['query', 'tool_name', 'path', 'door'] as const) {
      if (raw[name] !== undefined && typeof raw[name] !== 'string') problems.push(`${name} 必须是字符串。`)
    }
    if (raw.limit !== undefined && (typeof raw.limit !== 'number' || !Number.isInteger(raw.limit) || raw.limit < 0)) {
      problems.push('limit 必须是非负整数。')
    }
    if (problems.length > 0) return errorOf(`history 的输入有问题：\n- ${problems.join('\n- ')}`)

    // A part that is gone or damaged is skipped by the search; the person still has to
    // learn that this answer is not the whole history, so each failure is said once.
    const overflowProblems: string[] = []
    const seenOverflowProblems = new Set<string>()
    const noteOverflowFailure = (failure: OverflowFailure): void => {
      const key = `${failure.seq}:${failure.field}:${failure.part}`
      if (seenOverflowProblems.has(key)) return
      seenOverflowProblems.add(key)
      const field = failure.field === 'args' ? 'input' : 'text'
      const why =
        failure.reason === 'missing'
          ? '文件缺失'
          : failure.reason === 'unreadable'
            ? '读取失败'
            : `内容被截短（${failure.actual ?? '?'}/${failure.expected ?? '?'} 字符）`
      overflowProblems.push(`#${failure.seq} 的 overflow ${field} 第 ${failure.part} 段${why}，已跳过`)
    }
    const withOverflowNotes = (text: string): string =>
      overflowProblems.length === 0 ? text : `${text}\n（${overflowProblems.join('；')}）`

    const target = windowField as number | undefined
    /** A scope:'all' search asks for one hit past the cap so it can say whether more exist. */
    const searchIn = async (windows: readonly number[], limitOverride?: number): Promise<SearchHit[]> => {
      for (const window of windows) await loadWindow(window)
      const wanted = new Set(windows)
      // An overflow part queued a moment ago is not on disk yet. A search reads one only
      // for a row that missed inline, so this costs an ordinary search nothing.
      await queue.idle()

      return search(
        allRows().filter(row => wanted.has(row.window)),
        {
          query: typeof raw.query === 'string' ? raw.query : '',
          window: target,
          role: raw.role as Role | undefined,
          tool: typeof raw.tool_name === 'string' ? raw.tool_name : undefined,
          path: typeof raw.path === 'string' ? raw.path : undefined,
          door: typeof raw.door === 'string' ? raw.door : undefined,
          limit: limitOverride ?? (raw.limit as number | undefined),
        },
        async (seq, field, part) => {
          const path = pathIn(overflowName(seq, field, part))

          return failedWrites.get(path) ?? (await readText(path))
        },
        { onOverflowError: noteOverflowFailure },
      )
    }

    if (target !== undefined) {
      const found = await searchIn([target])

      return {
        result: withOverflowNotes(
          found.length === 0 ? `第 ${target} 个窗口里没有匹配（只搜了这个窗口）。` : found.map(renderHit).join('\n'),
        ),
      }
    }

    const span = (from: number, to: number): string => (from === to ? `第 ${from} 个窗口` : `第 ${from}–${to} 个窗口`)

    // scope:'all' walks every window from the first to the current one: a hit nearby
    // must never hide the earlier row a person is actually after.
    if (raw.scope === 'all') {
      const every: number[] = []
      for (let window = 1; window <= state.window; window += 1) every.push(window)
      const limit = searchLimit(raw.limit)
      const found = await searchIn(every, limit + 1)
      const shown = found.slice(0, limit)
      const searched = span(1, state.window)
      if (found.length === 0) {
        return { result: withOverflowNotes(`${searched}里都没有匹配（scope:"all" 搜了全部窗口）。`) }
      }
      const tail =
        found.length > limit
          ? `还有更多命中，只列前 ${shown.length} 条；可用 limit 提高上限，或用 window 缩小范围`
          : limit >= SEARCH_LIMIT_MAX && found.length >= SEARCH_LIMIT_MAX
            ? `已达单次上限 ${SEARCH_LIMIT_MAX} 条，可能还有更多；可用 window 缩小范围`
            : `共 ${shown.length} 条，没有更多`

      return {
        result: withOverflowNotes(`${shown.map(renderHit).join('\n')}\n（搜了${searched}的全部窗口，按时间新→旧；${tail}）`),
      }
    }

    // A miss in the recent windows does not mean it never happened, so older ones are added one at a time until something hits.
    let first = Math.max(1, state.window - SEARCH_WINDOWS + 1)
    const recent: number[] = []
    for (let window = first; window <= state.window; window += 1) recent.push(window)
    let hits = await searchIn(recent)
    while (hits.length === 0 && first > 1) {
      first -= 1
      hits = await searchIn([first])
    }

    if (hits.length === 0) {
      return { result: withOverflowNotes(state.window === 1 ? '没有匹配。' : `${span(1, state.window)}里都没有匹配。`) }
    }
    const body = hits.map(renderHit).join('\n')
    if (first === 1) return { result: withOverflowNotes(body) }

    return { result: withOverflowNotes(`${body}\n（搜了${span(first, state.window)}；${span(1, first - 1)}没搜，要搜用 window 指定）`) }
  }

  const historyRead = async (raw: Record<string, unknown>): Promise<ToolResult> => {
    const problems: string[] = []
    const seqField = raw.seq
    if (seqField === undefined || typeof seqField !== 'number' || !Number.isInteger(seqField)) {
      problems.push('seq 必须是整数：用 history search 查到的历史编号。')
    }
    for (const name of ['offset', 'length'] as const) {
      if (raw[name] !== undefined && (typeof raw[name] !== 'number' || !Number.isInteger(raw[name]) || raw[name] < 0)) {
        problems.push(`${name} 必须是非负整数。`)
      }
    }
    if (raw.field !== undefined && raw.field !== 'text' && raw.field !== 'input') {
      problems.push('field 只能是 text（结果正文，默认）或 input（调用参数全文）。')
    }
    if (problems.length > 0) return errorOf(`history 的输入有问题：\n- ${problems.join('\n- ')}`)

    const seq = seqField as number
    const offset = typeof raw.offset === 'number' ? raw.offset : 0
    const length = typeof raw.length === 'number' ? raw.length : undefined
    const field = raw.field === 'input' ? 'input' : 'text'
    const readAt = (): ReturnType<typeof readRecord> => {
      const rows = allRows()

      return length === undefined ? readRecord(rows, seq, offset, undefined, field) : readRecord(rows, seq, offset, length, field)
    }

    let result = readAt()
    for (let window = state.window - 1; !result.found && window >= 1; window -= 1) {
      await loadWindow(window)
      result = readAt()
    }
    if (!result.found) return errorOf(`历史里没有 #${seq} 这条记录。`)

    let { text, total, hasMore } = result
    const notes: string[] = result.note === undefined ? [] : [result.note]
    if (result.overflow !== undefined) {
      const whole = await readOverflow(result.seq, result.field === 'input' ? 'args' : 'text', result.overflow, offset, length)
      if (whole === null) {
        // Never pass the row's head off as the whole: the reader must know the rest was lost.
        notes.push('这一段原文没有写进磁盘，下面只有行内保存的开头，不是全文。')
      } else {
        text = whole.text
        total = whole.total
        hasMore = whole.hasMore
      }
    }

    const header = `#${result.seq} w${result.window} ${result.role}${
      result.tool === undefined ? '' : ` [${result.tool}]`
    }${result.path === undefined ? '' : ` [${result.path}]`}${result.field === 'input' ? ' 调用参数' : ''} 共 ${total} 字符${
      hasMore ? '，还有后续，用 offset 继续读' : ''
    }`

    return { result: `${[header, ...notes].join('\n')}\n${text}` }
  }

  /**
   * One slice of a field whose whole original lives in the overflow files, or null when a part
   * it needs cannot be had. A part whose write failed is still in memory and serves the read.
   */
  const readOverflow = async (
    seq: number,
    field: 'text' | 'args',
    overflow: Overflow,
    offset: unknown,
    length: unknown,
  ): Promise<{ text: string; total: number; hasMore: boolean } | null> => {
    // A part queued a moment ago is not on disk yet.
    await queue.idle()
    const { start, end } = sliceBounds(overflow.chars, offset, length)
    const wanted = start < end ? partsCovering(overflow, start, end) : []
    let joined = ''
    for (const part of wanted) {
      const path = pathIn(overflowName(seq, field, part))
      const text = failedWrites.get(path) ?? (await readText(path))
      if (text === null) return null
      joined += text
    }
    const origin = wanted.length === 0 ? 0 : partOrigin(overflow, wanted[0] ?? 0)
    const slice = wanted.length === 0 ? '' : joined.slice(start - origin, end - origin)
    // A part cut short on disk would hand back a slice that is not what the offset names.
    if (slice.length !== Math.max(0, end - start)) return null

    return { text: slice, total: overflow.chars, hasMore: end < overflow.chars }
  }

  const historyTool = async (input: unknown): Promise<ToolResult> => {
    await ensureLoaded()
    const raw =
      typeof input === 'object' && input !== null && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {}
    if (raw.action !== 'search' && raw.action !== 'read') {
      return errorOf('history 工具需要 action："search" 或 "read"。')
    }

    const old = previous()
    if (typeof raw.session_id === 'string' && raw.session_id !== ownId) {
      if (old === null) return errorOf('没有链接的旧会话。')
      const answer = await old.historyTool(raw.session_id === lineage?.sessionId ? { ...raw, session_id: undefined } : raw)
      return { ...answer, result: oldLabel() + '\n' + answer.result }
    }
    const answer = await (raw.action === 'search' ? historySearch(raw) : historyRead(raw))
    if (raw.session_id === ownId) return answer
    // Local numbering stays untouched. Resolve collisions explicitly with session_id.
    const missed = raw.action === 'read' ? answer.result.startsWith('历史里没有 #') : !answer.isError && !/^#\d+ w\d+ /m.test(answer.result)
    if (old !== null && (missed || (raw.action === 'search' && raw.scope === 'all' && !answer.isError))) {
      const inherited = await old.historyTool({ ...raw, session_id: undefined })
      if (!inherited.isError && (raw.action === 'read' || /^#\d+ w\d+ /m.test(inherited.result))) {
        return { result: (missed ? '' : answer.result + '\n\n') + oldLabel() + '\n' + inherited.result }
      }
    }
    return answer
  }

  const status = (env: Env): string => {
    const now = io.now()
    const switches = state.switchTimes.filter(at => at > now - 3_600_000 && at <= now).length
    const open = tasksOf(state.page).filter(task => task.status === 'in_progress').length

    const unwritten = unsaved()

    return `${describeFill(env.tokens, env.limit, state.window)} · 距上次换窗口 ${state.requestsSinceSwitch} 次请求 · 本小时已换窗口 ${switches} 次 · 进行中任务 ${open} 个${unwritten.length === 0 ? '' : ` · 有 ${unwritten.length} 个文件没写进磁盘`}`
  }

  /** One line of the write-amplification counters; process-local and never persisted. */
  const historyWriteStats = (): string => {
    const kb = (bytes: number): string => (bytes / 1024).toFixed(1)
    const waf =
      writeStats.logicalNewBytes === 0
        ? '0.00'
        : (writeStats.physicalBytesWritten / writeStats.logicalNewBytes).toFixed(2)
    const merged = writeStats.coalesced === 0 ? '' : `，合并 ${writeStats.coalesced} 次`

    return `history 写入：逻辑 ${kb(writeStats.logicalNewBytes)} KB / 实际 ${kb(writeStats.physicalBytesWritten)} KB（WAF=${waf}），写盘 ${writeStats.writeCalls} 次${merged}`
  }

  /** Whether the current page of the ledger carries an entry made after the latest person prompt. */
  const isLedgerFresh = (): boolean => {
    const latest = latestPersonRow()

    return hasFreshEntry(state.page, latest === null ? 0 : latest.ts, state.window)
  }

  /**
   * The work done after the window's latest ledger entry: tool results of the main conversation
   * (this mod's own calls are not work) that the entry did not cover. An entry from before
   * `through` existed is compared by time instead of by history number.
   */
  /** The files this window wrote after its latest ledger entry: changes the ledger says nothing about. */
  const unbookedWrites = (): WriteNote[] => {
    let latest: LedgerEntry | null = null
    for (const entry of state.page) {
      if (entry.window === state.window && (latest === null || entry.seq > latest.seq)) latest = entry
    }
    const covered = latest

    return state.writes.filter(note => {
      if (note.window !== state.window) return false
      if (covered === null) return true

      return typeof covered.through === 'number' ? note.seq > covered.through : note.ts > covered.ts
    })
  }

  /**
   * The files this session wrote that git still shows as changed, checked when the handoff is built.
   * Only the session's own writes are claimed; other changes in the same repositories are counted apart,
   * so a new window neither forgets its own edits nor takes someone else's for them.
   */
  const uncommittedSection = async (base: string | undefined): Promise<string> => {
    const git = io.git
    if (git === undefined || state.writes.length === 0) return ''
    const dirOf = (path: string): string => path.replace(/\\/g, '/').replace(/\/[^/]*$/, '')
    const newest = [...state.writes].sort((left, right) => right.seq - left.seq)
    const dirs: string[] = []
    for (const note of newest) {
      const dir = dirOf(note.path)
      if (!dirs.some(seen => pathKey(seen) === pathKey(dir))) dirs.push(dir)
      if (dirs.length >= MAX_GIT_DIRS) break
    }
    /** dir key -> repository top, null when not in a repository (or gone), 'fail' when git could not say. */
    const topOf = new Map<string, string | null | 'fail'>()
    for (const dir of dirs) {
      try {
        if (io.exists !== undefined && !(await io.exists(dir))) {
          topOf.set(pathKey(dir), null)
          continue
        }
        const ran = await git(['rev-parse', '--show-toplevel'], dir)
        const top = ran.stdout.trim()
        if (ran.code === 0 && top !== '') topOf.set(pathKey(dir), top)
        else topOf.set(pathKey(dir), /not a git repository/i.test(`${ran.stderr ?? ''}${ran.stdout}`) ? null : 'fail')
      } catch {
        topOf.set(pathKey(dir), 'fail')
      }
    }
    const dirty = new Map<string, Set<string> | 'fail'>()
    for (const top of new Set([...topOf.values()].filter((top): top is string => typeof top === 'string' && top !== 'fail'))) {
      try {
        const ran = await git(['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall'], top)
        if (ran.code !== 0) {
          dirty.set(pathKey(top), 'fail')
          continue
        }
        const files = new Set<string>()
        for (const line of ran.stdout.split('\n')) {
          if (line.trim().length < 4) continue
          let rel = line.slice(3).trim()
          const arrow = rel.indexOf(' -> ')
          if (arrow !== -1) rel = rel.slice(arrow + 4)
          if (rel.startsWith('"') && rel.endsWith('"')) rel = rel.slice(1, -1)
          files.add(pathKey(`${top}/${rel}`))
        }
        dirty.set(pathKey(top), files)
      } catch {
        dirty.set(pathKey(top), 'fail')
      }
    }

    const mine: WriteNote[] = []
    const unchecked: WriteNote[] = []
    const claimed = new Set<string>()
    for (const note of newest) {
      const top = topOf.get(pathKey(dirOf(note.path)))
      if (top === undefined || top === null) continue
      const files = top === 'fail' ? 'fail' : dirty.get(pathKey(top))
      if (files === undefined) continue
      if (files === 'fail') {
        unchecked.push(note)
        continue
      }
      if (files.has(pathKey(note.path))) {
        mine.push(note)
        claimed.add(pathKey(note.path))
      }
    }
    if (mine.length === 0 && unchecked.length === 0) return ''
    let others = 0
    for (const top of new Set(mine.map(note => topOf.get(pathKey(dirOf(note.path)))))) {
      const files = typeof top === 'string' && top !== 'fail' ? dirty.get(pathKey(top)) : undefined
      if (files instanceof Set) for (const file of files) if (!claimed.has(file)) others += 1
    }
    const shown = (path: string): string => relativePath(path, base)
    const lines = ['## 本会话改过、仍未提交的文件', '（交接时用 git status 核对过。这些是本会话自己写的：改动的原文用 history 按编号读，提交前先确认改动是否完成）']
    for (const note of mine.slice(0, MAX_UNCOMMITTED_SHOWN)) {
      lines.push(`- ${shown(note.path)}（第 ${note.window} 窗口 #${note.seq} 最后一次改）`)
    }
    if (mine.length > MAX_UNCOMMITTED_SHOWN) lines.push(`- 另有 ${mine.length - MAX_UNCOMMITTED_SHOWN} 个`)
    if (unchecked.length > 0) {
      const names = unchecked.slice(0, 10).map(note => `${shown(note.path)}（#${note.seq}）`).join('、')
      lines.push(`- git 没能核对（报错或超时），可能仍未提交：${names}${unchecked.length > 10 ? ` 等 ${unchecked.length} 个` : ''}`)
    }
    if (others > 0) {
      lines.push(`- 同样的仓库里另有 ${others} 个未提交改动不在本会话的写入记录里（可能是子代理、其他会话或用户改的）；认领之前先用 history 搜文件名`)
    }

    return lines.join('\n')
  }

  /**
   * History pointers for the identifiers in the latest requests: rows from before the window being left
   * that name them, so a fact settled long ago is a lookup away rather than something to be reminded of.
   */
  const historyHints = (rows: readonly HistoryRecord[], requests: readonly HistoryRecord[], found: HistoryRecord[] = []): string => {
    const words = new Set<string>()
    for (const request of requests.slice(-3)) {
      for (const word of request.text.match(/[A-Za-z_][A-Za-z0-9_.-]{3,40}/g) ?? []) {
        const clean = word.replace(/[.-]+$/, '')
        const isSpecific = /[0-9_.-]/.test(clean) || /[a-z][A-Z]/.test(clean) || clean.length >= 7
        if (isSpecific && !HINT_STOPWORDS.has(clean.toLowerCase())) words.add(clean)
      }
    }
    if (words.size === 0) return ''
    const lines: string[] = []
    for (const word of [...words].slice(0, MAX_HINT_WORDS)) {
      const needle = word.toLowerCase()
      const hits: HistoryRecord[] = []
      for (let at = rows.length - 1; at >= 0 && hits.length < MAX_HINT_HITS; at -= 1) {
        const row = rows[at]
        if (row === undefined || row.window >= state.window || row.door !== undefined) continue
        if (row.text.toLowerCase().includes(needle) || (row.args ?? '').toLowerCase().includes(needle)) hits.push(row)
      }
      if (hits.length === 0) continue
      found.push(...hits)
      lines.push(`- ${word}：${hits.map(row => `#${row.seq}（第 ${row.window} 窗口）`).join('、')}`)
    }
    if (lines.length === 0) return ''

    return ['## 更早窗口里提到过的关键词（按最近请求自动检索，先判断是否相关再用 history 读）', ...lines].join('\n')
  }

  const tailOf = (): { steps: number; from: number | null; to: number | null; entrySeq: number | null } => {
    let latest: LedgerEntry | null = null
    for (const entry of state.page) {
      if (entry.window === state.window && (latest === null || entry.seq > latest.seq)) latest = entry
    }
    const covered = latest
    let steps = 0
    let from: number | null = null
    let to: number | null = null
    for (const row of allRows()) {
      if (row.window !== state.window || row.role !== 'tool' || row.door !== undefined || isOwnRow(row)) continue
      if (covered !== null) {
        const isCovered = typeof covered.through === 'number' ? row.seq <= covered.through : row.ts <= covered.ts
        if (isCovered) continue
      }
      steps += 1
      if (from === null || row.seq < from) from = row.seq
      if (to === null || row.seq > to) to = row.seq
    }

    return { steps, from, to, entrySeq: covered === null ? null : covered.seq }
  }

  /** Whether a compaction can leave the summary to the ledger: it is fresh and little happened since. */
  const canSkipSummary = (): boolean => isLedgerFresh() && tailOf().steps <= config.autoTailSteps

  /**
   * Holds back a ToolSearch that would load a costly group, once the context is past the gate:
   * the model is sent to record its progress and switch first, and the load waits for the new
   * window. A group is held back once per window, so a repeat goes through and a refused switch
   * cannot stall the session. A group this window already loaded is not held back again.
   */
  const gateLoad = (query: unknown, tokens: number | undefined): string | null => {
    if (typeof query !== 'string' || tokens === undefined || tokens <= config.gateMinTokens) return null
    const costly = costlyGroups()
    const named = groupsWanted(query, Object.keys(costly))
    if (named.length === 0) return null
    const loadedHere = new Set<string>()
    for (const row of allRows()) {
      if (row.window !== state.window || row.tool !== 'ToolSearch' || row.loaded === undefined) continue
      for (const name of row.loaded) loadedHere.add(toolGroupOf(name))
    }
    const wanted = named.filter(group => !loadedHere.has(group) && !state.gateAsked.includes(group))
    if (wanted.length === 0) return null

    state.gateAsked = [...state.gateAsked, ...wanted]
    state.gateWanted = [...new Set([...state.gateWanted, ...wanted])]
    const names = wanted.join('、')
    const biggest = Math.max(...wanted.map(group => costly[group] ?? 0))

    return `先不加载：加载 ${names} 会让整段对话的缓存重建（上次加载后重写了${rewriteOf(biggest)} token），当前上下文 ${k(tokens)}k。请先用 ledger_append 把进度记进账本，next_step 写明“换窗后第一步用 ToolSearch 加载 ${names}”，然后调用 context 工具（action: "new"），在新窗口里加载。如果换窗口被拒绝，或者只差这一步就做完，再调用一次 ToolSearch 即可照常加载。`
  }

  const requestSwitch = (input: unknown, env: Env): ToolResult => {
    // An approval already stands: asking again changes nothing, and re-stamping it
    // would only stretch the time the model has to end the turn.
    if (pending() !== null) return { result: APPROVED }
    // The other order of the same batch: the entry failed first, then the switch was asked for.
    if (state.ledgerFailedAt === state.requestsSinceSwitch) {
      return errorOf('暂不换窗口：同一批里的 ledger_append 失败了，这一步的进度还没记上。把那条记账改好，下一步再申请。')
    }

    const raw =
      typeof input === 'object' && input !== null && !Array.isArray(input)
        ? (input as Record<string, unknown>)
        : {}
    const reason = typeof raw.reason === 'string' ? raw.reason : ''
    const now = io.now()
    const judgement = judgeSwitch(
      {
        before: env.tokens ?? 0,
        prefix: state.lastPrefix ?? DEFAULT_PREFIX,
        handoff: state.lastHandoff ?? DEFAULT_HANDOFF,
        reread: config.snippetTokens,
        remainingRequests: raw.expect_more_work === false ? REMAINING_REQUESTS_LAST : REMAINING_REQUESTS,
      },
      config,
    )
    const isFresh = isLedgerFresh()
    const tail = tailOf()
    const isTailShort = tail.steps <= config.freshTailSteps
    let staleReason: string | undefined
    const unbooked = unbookedWrites()
    if (!isFresh) {
      staleReason = '账本还不新：这个窗口里在最近一次用户请求之后还没有记过账。'
    } else if (unbooked.length > 0) {
      const names = unbooked.slice(0, 3).map(note => `${note.path}（#${note.seq}）`).join('、')
      const more = unbooked.length > 3 ? ` 等 ${unbooked.length} 个文件` : ''
      staleReason = `账本还不新：最近一次记账之后改了 ${names}${more}，账本里没有这些改动。先用 ledger_append 记下改了什么、是否已提交，下个窗口才不会把它当成别人留下的。`
    } else if (!isTailShort) {
      const range = tail.from === null || tail.to === null ? '' : `（#${tail.from}–#${tail.to}）`
      staleReason = `账本还不新：最近一次记账（#L${tail.entrySeq ?? 0}）之后又有 ${tail.steps} 个工具结果没有记进账本${range}。`
    }
    const gate = gateSwitch(
      {
        requestsSinceSwitch: state.requestsSinceSwitch,
        switchTimes: state.switchTimes,
        now,
        hasFreshLedger: isFresh && isTailShort && unbooked.length === 0,
        ...(staleReason === undefined ? {} : { staleReason }),
        level: env.tokens === undefined ? 'none' : levelOf(env.tokens, env.limit, config),
        judgement,
        ...(env.tokens === undefined ? {} : { tokens: env.tokens }),
        // A switch made in front of a held-back load may skip the cooldown and the payoff.
        isForLoad: state.gateWanted.length > 0,
      },
      config,
    )
    if (!gate.isAllowed) return errorOf(`暂不换窗口：${gate.reason}`)

    state.pending = { reason, at: now, requests: state.requestsSinceSwitch, seq: state.seq }

    return { result: APPROVED }
  }

  const pending = (): Pending | null => {
    if (state.pending === null) return null
    if (io.now() - state.pending.at > PENDING_MS) {
      state.pending = null

      return null
    }

    return state.pending
  }

  /**
   * Whether a tool call must be refused because a switch stands. The calls sent in the
   * same step as the approved `new` still run, so finished edits can ride along with the
   * switch; only a call from a later step, which the model was told not to make, is refused.
   */
  const blocksCalls = (): boolean => {
    const p = pending()

    return p !== null && state.requestsSinceSwitch > p.requests
  }

  const clearPending = (): void => {
    state.pending = null
  }

  const noteLedgerFailure = (): boolean => {
    state.ledgerFailedAt = state.requestsSinceSwitch
    const wasApproved = pending() !== null
    clearPending()

    return wasApproved
  }

  /**
   * The archived records, read only when something is still open: a closed task that left
   * the page may be the sibling that took an open task's place, and the home page names it.
   */
  const archivedForHome = async (): Promise<LedgerEntry[]> => {
    const hasOpen = tasksOf(state.page).some(
      task => task.status === 'in_progress' || task.status === 'blocked',
    )
    if (!hasOpen) return []
    const entries: LedgerEntry[] = []
    for (let page = 1; page <= state.archive.length; page += 1) {
      const rows = await loadArchive(page)
      if (rows !== null) entries.push(...rows)
    }

    return entries
  }

  const buildHandoff = async (opts: { isMidTurn: boolean; agents?: readonly AgentNote[]; withFlow?: boolean }): Promise<string> => {
    await ensureLoaded()
    await ensureRequests()
    await ensureReplies()
    await ensureAnswered()
    await ensureAllWindows()
    const relay = await relayForHome()
    const rows = allRows()
    // The last two windows are the ones the model was just working in: their
    // decisions stay even when the section runs past its ceiling.
    const decisions = await decisionsSection(rows)
    const requests = displayRequests(personRequests(rows, config.recentRequests))
    const answered = repliesAnswered(rows, requests)
    const window = state.window + 1
    const agents = renderAgents(agentsForHandoff(opts.agents ?? [], state.roster, io.now(), config))
    const archived = await archivedForHome()
    const localHome = renderHome(
      {
        window,
        entries: state.page,
        requests,
        ...(relay === undefined ? {} : { relay }),
        answered,
        archive: state.archive,
        ...(archived.length === 0 ? {} : { archived }),
        now: io.now(),
      },
      config,
    )
    const home = [localHome, await lineageSection()].filter(Boolean).join('\n\n')
    // A running task is already spelled out in the home page: repeating the last
    // reply beside it would only spend the handoff's budget twice on the same turn.
    const running = tasksOf(state.page).some(task => task.status === 'in_progress')
    const lastReply = running ? null : lastReplyOf()
    const open: TaskState[] = tasksOf(state.page)
      .filter(task => task.status === 'in_progress' || task.status === 'blocked')
      .sort((left, right) => right.latest.ts - left.latest.ts || right.latest.seq - left.latest.seq)
    const tasks: OpenTask[] = open.map(task => ({ taskId: task.taskId, anchors: task.anchors?.value ?? [] }))
    const inherited = new Map<string, number>()
    for (const task of open) {
      if (task.anchors?.isInherited === true) inherited.set(task.taskId, task.anchors.seq)
    }

    const files = new Map<string, FileContent>()
    for (const path of pathsToRead(tasks, state.activities, state.window)) {
      const key = pathKey(path)
      if (files.has(key)) continue
      try {
        files.set(key, await io.read(path))
      } catch (problem) {
        files.set(key, messageOf(problem).includes('ENOENT') ? { missing: true } : { tooLarge: true })
      }
    }

    const snippets = snippetsOf(
      { tasks, files, activities: state.activities, window: state.window },
      config,
    )
    // Only the text the model reads is shortened: the activities, meta and shards keep absolute paths.
    let base: string | undefined
    try {
      base = (await io.cwd?.()) || undefined
    } catch {
      // No working directory known: the paths are shown as they are.
    }
    const workset = renderWorkset(filesOf(state.activities, state.window), snippets, inherited, base)
    const uncommitted = await uncommittedSection(base)
    const hinted: HistoryRecord[] = []
    const hints = historyHints(rows, requests, hinted)
    if (io.shadow !== undefined) {
      try {
        const candidates: ShadowJob['candidates'] = [
          ...open.map((task, at) => ({
            id: `task_${at}`,
            kind: 'task' as const,
            shown: true,
            text: `${task.taskId}：${task.title}。最新：${task.latest.text.slice(0, 300)}`,
          })),
          ...hinted.map(row => ({ id: `hist_${row.seq}`, kind: 'history' as const, shown: true, text: row.text.slice(0, 300) })),
        ]
        const input = requests.slice(-3).map(request => request.text.slice(0, 2_000)).join('\n---\n')
        io.shadow({ window, input, candidates })
      } catch {
        // A shadow run is optional: whatever goes wrong there leaves the handoff as it is.
      }
    }
    const tail = tailOf()
    // The whole uncovered stretch is listed (up to a cap), since the ledger holds nothing of it.
    const actions = recentActions(
      rows,
      state.window,
      Math.max(config.recentActions, Math.min(MAX_TAIL_ACTIONS, tail.steps)),
      state.pending?.seq,
    ).map(action => (action.path === undefined ? action : { ...action, path: relativePath(action.path, base) }))
    const coverage = renderCoverage(tail)
    const tools = renderTools(costlyToolsOf(loadedTools(rows, state.window), costlyGroups()))
    const loadReason = renderLoadReason(state.gateWanted)
    // What the home page and the last reply already spell out is only pointed at from the conversation.
    const shownElsewhere = new Map<number, string>(requests.map(request => [request.seq, '「最近的用户请求」']))
    if (relay !== undefined) shownElsewhere.set(relay.seq, '「派发来的任务」')
    const replyRow = lastReply === null ? null : latestAssistantRow()
    if (replyRow !== null) shownElsewhere.set(replyRow.seq, '「上一次助手的最后回复」')
    const flow = (budget: number): string => {
      try {
        return renderFlow({
          rows: rows.map(row => (row.role === 'user' ? { ...row, text: stripInjected(row.text) } : row)),
          shownElsewhere,
          listedCalls: new Set(actions.map(action => action.seq)),
          budget,
        })
      } catch {
        // The section is an extra: whatever goes wrong in it, the switch still happens without it.
        return ''
      }
    }

    return assemble(
      {
        window,
        home,
        workset,
        actions,
        isMidTurn: opts.isMidTurn,
        ...(opts.withFlow === false ? {} : { flow }),
        ...(decisions === '' ? {} : { decisions }),
        ...(loadReason === '' ? {} : { loadReason }),
        ...(coverage === '' ? {} : { coverage }),
        ...(uncommitted === '' ? {} : { uncommitted }),
        ...(hints === '' ? {} : { hints }),
        ...(agents === '' ? {} : { agents }),
        ...(tools === '' ? {} : { tools }),
        ...(lastReply === null ? {} : { lastReply }),
      },
      config,
    )
  }

  const commitSwitch = async (info: {
    trigger: string
    tokensBefore: number | undefined
    handoffText: string
  }): Promise<void> => {
    await ensureLoaded()
    await ensureRequests()
    const now = io.now()
    if (eventsText === null) eventsText = (await readText(pathIn('events.jsonl'))) ?? ''
    const event = {
      at: now,
      window: state.window,
      trigger: info.trigger,
      reason: state.pending === null ? null : state.pending.reason,
      tokensBefore: info.tokensBefore ?? null,
      handoffTokens: estimateTokens(info.handoffText),
      requestsSinceSwitch: state.requestsSinceSwitch,
    }
    // Kept beside the history so a person can read what each window opened with.
    void queue.push(
      pathIn(handoffName(state.window + 1)),
      info.handoffText,
    )
    eventsText = `${eventsText}${JSON.stringify(event)}\n`
    void queue.push(pathIn('events.jsonl'), eventsText)

    const requests = personRequests(allRows(), config.recentRequests)
    const requestSeqs = new Set(requests.map(row => row.seq))
    const protectedIds = new Set(
      state.page.filter(entry => requestSeqs.has(entry.request_ref)).map(entry => entry.task_id),
    )
    // A page that cannot be read yet is not turned: rewriting ledger.jsonl would erase what it holds.
    const { moved } = (await reclaim(pathIn('ledger.jsonl'))) ? turnPage(state.page, protectedIds, config) : { moved: [] as LedgerEntry[] }
    if (moved.length > 0) {
      const page = state.archive.length + 1
      const archivePath = pathIn(archiveName(page))
      // The entries leave the ledger only once their page is on disk; otherwise they would survive in memory alone.
      const isArchived = await queue.push(archivePath, toJsonl(moved))
      if (!isArchived) {
        // This attempt is abandoned and the next switch rebuilds the page, so a retry of the stale text must not land.
        failedWrites.delete(archivePath)
      } else if (state.archive.length + 1 === page) {
        state.archive.push(pageOf(page, moved))
        // Entries recorded while the page was being written stay: only the archived ones leave.
        const movedSeqs = new Set(moved.map(entry => entry.seq))
        state.page = state.page.filter(entry => !movedSeqs.has(entry.seq))
        void queue.push(pathIn('ledger.jsonl'), toJsonl(state.page))
      }
    }

    saveManifest(state.window)
    state.window += 1
    state.part = 0
    state.requestsSinceSwitch = 0
    state.ledgerFailedAt = null
    state.reminded = { boundary: false, soft: false, urgent: false }
    // A new window starts with a small context, so the old baseline means nothing.
    state.ledgerBase = null
    state.ledgerNudged = false
    state.switchTimes = [...state.switchTimes, now].filter(at => at > now - 3_600_000)
    state.lastHandoff = estimateTokens(info.handoffText)
    state.pending = null
    // The new window's first request has no earlier context to judge a load against.
    state.lastStepUsage = null
    state.pendingLoads = []
    // The gate's memory is per window: the new one may hold back its own loads again.
    state.gateAsked = []
    state.gateWanted = []


    fullWindows.add(state.window)
    saveMeta()
  }

  const notePrefix = (tokens: number): void => {
    state.lastPrefix = Math.max(0, tokens - (state.lastHandoff ?? 0))
  }

  const flush = async (): Promise<void> => {
    await ensureLoaded()
    // Own files that failed to read at load are read once more; what memory changed since goes out merged.
    for (const path of [...untrusted]) await reclaim(path)
    await queue.idle()
    if (failedWrites.size === 0) return
    // Only with the queue empty: a queued newer text for the same path would be overwritten by the old one.
    for (const [path, text] of [...failedWrites]) void queue.push(path, text)
    await queue.idle()
  }

  // Only this session's own files: the cross-session table sits outside the directory, and a
  // new window never needs it to pick the work up.
  const hold = async (
    text: string,
    attachments: readonly HeldAttachment[] = [],
    images: readonly string[] = [],
    from?: string,
  ): Promise<number | null> => {
    await ensureLoaded()
    // A held.json that cannot be read yet is not written over: the message goes in as usual.
    if (!(await reclaim(pathIn(HELD_FILE)))) return null
    const id = [...leftoverHeld, ...held].reduce((top, item) => Math.max(top, item.id), 0) + 1
    held = [
      ...held,
      {
        id,
        text,
        at: io.now(),
        attachments: attachments.map(item => ({ ...item })),
        images: [...images],
        ...(from === undefined ? {} : { from }),
      },
    ]
    const isWritten = await queue.push(pathIn(HELD_FILE), heldJson())
    if (isWritten) return id

    // Not on disk, so the message must not be held: it goes in as usual. The failed text
    // would come back from a flush retry otherwise, with this item in it.
    held = held.filter(item => item.id !== id)
    failedWrites.delete(pathIn(HELD_FILE))

    return null
  }

  const heldItems = (): HeldItem[] =>
    held.map(item => ({
      ...item,
      attachments: item.attachments.map(attachment => ({ ...attachment })),
      images: [...item.images],
    }))

  const release = async (id: number): Promise<void> => {
    await ensureLoaded()
    if (!held.some(item => item.id === id)) return
    held = held.filter(item => item.id !== id)
    // A failed write is left to flush's retry; the item is delivered either way.
    await pushOwn(pathIn(HELD_FILE), heldJson())
  }

  // An own file that still cannot be read counts too: memory holds it only in part.
  const unsaved = (): string[] =>
    [...new Set([...failedWrites.keys(), ...untrusted, ...deferred])]
      .filter(path => path.startsWith(`${root}/`))
      .map(path => path.slice(root.length + 1))
      .sort()

  const latestPersonSeq = (): number | null => {
    const latest = latestPersonRow()

    return latest === null ? null : latest.seq
  }

  const latestRelaySeq = (): number | null => latestRelayRow()?.seq ?? null

  return {
    record,
    activity,
    noteAgent,
    agentEnded,
    agentStep,
    agentResumed,
    coldResend,
    noteStep,
    costlyGroups,
    importMessages,
    noteRequest,
    reminder,
    ledgerAppend,
    mergeBackfill,
    ledgerSnapshot,
    ledgerRead,
    decisionRevoke,
    historyTool,
    historyWriteStats,
    inheritanceView,
    status,
    blocksCalls,
    requestSwitch,
    gateLoad,
    ready,
    pending,
    clearPending,
    noteLedgerFailure,
    buildHandoff,
    commitSwitch,
    notePrefix,
    window: () => state.window,
    flush,
    unsaved,
    hold,
    heldItems,
    release,
    latestPersonSeq,
    latestRelaySeq,
    isLedgerFresh,
    canSkipSummary,
    lastRequestAt: () => state.lastRequestAt,
  }
}
