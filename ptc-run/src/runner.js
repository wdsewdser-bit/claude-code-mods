"use strict";
// ptc-run sandbox runner. CommonJS, node built-ins only. Input (stdin JSON): {cwd, code, rg?, scope, maxChars}.
const fs = require("fs"), path = require("path"), os = require("os"), cp = require("child_process"), crypto = require("crypto");
// Launched by a tiny bootstrap (the full source exceeds the Windows 32K command-line limit): the bootstrap
// puts the input JSON in globalThis.__PTC_IN and evals this file. Falls back to stdin when run directly.
const input = JSON.parse(typeof globalThis.__PTC_IN === "string" ? globalThis.__PTC_IN : fs.readFileSync(0, "utf8"));
let cwd = input.cwd || process.cwd();
const MAX = input.maxChars || 8000;
const NL = "\n";
const WIN = process.platform === "win32";

// Windows：沙箱及其 node 子孙进程的 child_process 默认 windowsHide:true。无控制台（detached）的脚本再起控制台程序时
// 会新建控制台，Windows Terminal 是默认终端时就成了用户桌面上的可见窗口。补丁源码写到临时文件，经 NODE_OPTIONS 传给子孙。
// Windows: default windowsHide:true for child_process here and in every descendant node process (via NODE_OPTIONS),
// so console-less detached scripts don't pop visible Windows Terminal windows. Explicit windowsHide:false still wins.
const HIDE_WINDOWS_SRC = "'use strict'\n// 经 NODE_OPTIONS=--require 注入 run_code 沙箱及其所有 node 子孙进程：child_process 调用默认 windowsHide:true。\n// 原因：Windows 上无控制台的进程（detached 启动的脚本）再起控制台程序时会新建控制台，\n// Windows Terminal 是默认终端时这个控制台会变成用户桌面上的可见窗口。显式传 windowsHide:false 仍然尊重。\n// Injected into the run_code sandbox and every descendant node process: default windowsHide:true for child_process\n// so console-less (detached) scripts don't pop visible Windows Terminal windows. Explicit windowsHide:false wins.\nif (process.platform === 'win32' && !globalThis.__ptcHideWindows) {\n  globalThis.__ptcHideWindows = true\n  const cp = require('child_process')\n  const util = require('util')\n  const isOpts = v => v !== null && typeof v === 'object' && !Array.isArray(v)\n  const adjust = args => {\n    args = args.slice()\n    while (args.length > 1 && args[args.length - 1] === undefined) args.pop()\n    const i = args.findIndex((v, k) => k > 0 && isOpts(v))\n    if (i !== -1) {\n      if (args[i].windowsHide === undefined) args[i] = { ...args[i], windowsHide: true }\n      return args\n    }\n    let at = args.length\n    while (at > 1 && typeof args[at - 1] === 'function') at--\n    if (at > 1 && args[at - 1] == null) args[at - 1] = { windowsHide: true }\n    else args.splice(Math.max(at, 1), 0, { windowsHide: true })\n    return args\n  }\n  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {\n    const orig = cp[name]\n    if (typeof orig !== 'function') continue\n    const wrapped = function (...args) { return orig.apply(this, adjust(args)) }\n    const custom = orig[util.promisify.custom]\n    if (typeof custom === 'function') wrapped[util.promisify.custom] = function (...args) { return custom.apply(this, adjust(args)) }\n    cp[name] = wrapped\n  }\n  try { require('module').syncBuiltinESMExports() } catch {}\n}\n";
if (WIN && input.readonly !== true) {
  try {
    const f = path.join(os.tmpdir(), "ptc-hide-windows-" + crypto.createHash("sha1").update(HIDE_WINDOWS_SRC).digest("hex").slice(0, 10) + ".cjs");
    if (!fs.existsSync(f)) { const t = f + "." + process.pid + ".tmp"; fs.writeFileSync(t, HIDE_WINDOWS_SRC); fs.renameSync(t, f); }
    require(f);
    const cur = process.env.NODE_OPTIONS || "";
    if (!cur.includes("ptc-hide-windows-")) process.env.NODE_OPTIONS = (cur ? cur + " " : "") + "--require \"" + f.replace(/\\/g, "/") + "\"";
  } catch {}
}
// Read-only mode: started by src/broker.js under the Node permission model (no child processes, writes only in the
// scope dir). rg runs through the broker; write/edit/replace/batch/bash/parallel/job_output are refused.
const RO = input.readonly === true;
// "bash" alone would make Windows search System32 before PATH and pick the WSL launcher, which runs the
// command in Linux and re-parses it ($VAR expanded twice). Prefer a real bash from PATH (Git Bash).
const BASH = (() => {
  if (input.readonly === true) return "bash"; // read-only mode: bash is refused, and probing PATH would hit the read sandbox
  if (!WIN) return "bash";
  const skip = /[\\/](windows[\\/]system32|windowsapps)[\\/]/i;
  for (const d of (process.env.PATH || "").split(";")) {
    if (!d) continue;
    const f = path.join(d, "bash.exe");
    if (!skip.test(f) && fs.existsSync(f)) return f;
  }
  const git = path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe");
  return fs.existsSync(git) ? git : "bash";
})();

// ---------- structured errors ----------
class PtcError extends Error {
  constructor(code, msg, nextAction, extra) {
    super("[" + code + "] " + msg);
    this.name = "PtcError"; this.code = code; this.nextAction = nextAction || "";
    if (extra) for (const k of Object.keys(extra)) if (k !== "message") this[k] = extra[k];
  }
}
const E = (code, msg, next, extra) => new PtcError(code, msg, next, extra);
const SYS = {
  ENOENT: ["NOT_FOUND", "Check the path with tools.glob; paths are relative to cwd."],
  ENOTDIR: ["NOT_FOUND", "A path component is not a directory; check the path."],
  EEXIST: ["EXISTS", "The target already exists; choose another name or remove it first."],
  EACCES: ["POLICY_DENIED", "Permission denied by the OS; check file permissions / locks."],
  EPERM: ["POLICY_DENIED", "Operation not permitted by the OS; check permissions / read-only attribute / locks."],
  EROFS: ["POLICY_DENIED", "Read-only file system."],
  EBUSY: ["BUSY", "File is in use by another process; release it, then retry (tools.batch resume for batch jobs)."],
  EISDIR: ["INVALID_ARGUMENT", "The path is a directory; pass a file path."],
  EINVAL: ["INVALID_ARGUMENT", "Invalid argument for this operation."],
  ENAMETOOLONG: ["INVALID_ARGUMENT", "Path is too long."],
};
if (RO) SYS.ERR_ACCESS_DENIED = ["POLICY_DENIED", "Blocked by the read-only sandbox (read-only mode: no writes outside the session scope, no child processes)."];
const sysErr = (e) => {
  if (e instanceof PtcError) return e;
  // BUSY: EBUSY / sharing-violation text. On Windows a lock can also surface as EPERM/EACCES, so those are classified
  // by classifyPerm (read-only attribute, deny ACE, no write permission => POLICY_DENIED; otherwise BUSY).
  const busy = e && (e.code === "EBUSY" || /sharing violation|being used by another process/i.test(String(e.message || "")));
  let m = busy ? SYS.EBUSY : e && SYS[e.code], note = "";
  if (!busy && e && (e.code === "EPERM" || e.code === "EACCES") && WIN && typeof e.path === "string") {
    let c = null; try { c = classifyPerm(e); } catch {}
    if (c) { m = c.code === "BUSY" ? SYS.EBUSY : SYS[e.code]; note = c.note; }
  }
  if (!m) return e;
  const x = E(m[0], String(e.message || e.code) + note, m[1], { sys: e.code || "EBUSY" });
  if (e.effect) x.effect = e.effect;
  return x;
};
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// short backoff for transient EPERM/EACCES (antivirus / indexer locks): 60+120+180 ms = 360 ms at most
const withRetry = (fn) => {
  const waits = [60, 120, 180];
  for (let i = 0; ; i++) {
    try { return fn(); } catch (e) { if (i >= waits.length || !(e && (e.code === "EPERM" || e.code === "EACCES"))) throw e; sleepSync(waits[i]); }
  }
};
// icacls: is there an explicit DENY ACE for the current user / Everyone / Users on p?
const hasDenyAce = (p) => {
  if (RO) return false; // read-only mode: no child processes (icacls)
  const r = cp.spawnSync("icacls.exe", [p], { encoding: "utf8", timeout: 5000, windowsHide: true });
  if (r.error || r.status !== 0) return false;
  const me = String(os.userInfo().username || "").toLowerCase();
  return String(r.stdout).toLowerCase().split("\n").some((l) => /\(deny\)/.test(l) && (l.includes(me + ":(deny)") || /(everyone|users):\(deny\)/.test(l)));
};
// Decide whether an EPERM/EACCES on a Windows path is a lock (BUSY) or a real permission problem (POLICY_DENIED).
const classifyPerm = (e) => {
  if (RO) return null; // read-only mode: no probe files / icacls; keep the plain EPERM/EACCES mapping
  const p = e.path;
  let st; try { st = fs.lstatSync(p); } catch { return null; }
  const denied = (why) => ({ code: "POLICY_DENIED", note: " (permission denied: " + why + ")" });
  if (st.isFile() && (st.mode & 0o200) === 0) return denied("read-only attribute is set");
  const parents = [path.dirname(p)]; if (typeof e.dest === "string") parents.push(path.dirname(e.dest));
  for (const q of [p, ...parents]) if (hasDenyAce(q)) return denied("explicit deny ACE on " + q);
  for (const d of parents) {
    const probe = path.join(d, ".ptc-probe-" + process.pid + "-" + crypto.randomBytes(3).toString("hex"));
    try { fs.closeSync(fs.openSync(probe, "wx")); } catch (er) { if (er.code === "EPERM" || er.code === "EACCES") return denied("cannot create files in " + d); continue; }
    try { fs.unlinkSync(probe); } catch { return denied("cannot delete in " + d + " (probe file " + probe + " left behind)"); }
  }
  if (st.isFile()) {
    try { fs.closeSync(fs.openSync(p, "r+")); } catch (er) {
      if (er.code === "EBUSY" || /sharing violation|being used by another process/i.test(String(er.message))) return { code: "BUSY", note: " (in use by another process: sharing violation on open; raw " + e.code + ")" };
      if (er.code === "EPERM" || er.code === "EACCES") return denied("file cannot be opened for writing");
    }
  }
  return { code: "BUSY", note: " (inferred in use by another process (" + e.code + "): no read-only attribute, deny ACE or missing write permission found)" };
};
const guard = (fn) => (...a) => { try { return fn(...a); } catch (e) { throw sysErr(e); } };
const A = (a, name) => { if (a === null || typeof a !== "object" || Array.isArray(a)) throw E("INVALID_ARGUMENT", (name || "tool") + " expects one object argument", "Pass an options object, e.g. tools.x({path: 'a.txt'})."); return a; };
const reqStr = (v, name) => { if (typeof v !== "string" || v === "") throw E("INVALID_ARGUMENT", name + " must be a non-empty string", "Fix the '" + name + "' argument."); return v; };
const optInt = (v, name, def, min, max) => {
  if (v === undefined || v === null) return def;
  if (!Number.isInteger(v) || v < min || v > max) throw E("INVALID_ARGUMENT", name + " must be an integer in [" + min + ", " + max + "]", "Fix the '" + name + "' argument.");
  return v;
};

// ---------- optional root: an existing absolute directory that becomes the working directory ----------
let rootErr = null;
if (input.root !== undefined) {
  try {
    if (typeof input.root !== "string" || input.root === "" || !path.isAbsolute(input.root)) {
      throw E("INVALID_ARGUMENT", "root must be an absolute path: " + String(input.root), 'Pass an existing absolute directory, e.g. root: "D:/proj".');
    }
    let st;
    try { st = fs.statSync(input.root); } catch (e) {
      if (e.code === "ENOENT") throw E("NOT_FOUND", "root not found: " + input.root, "Pass an existing absolute directory.");
      throw e;
    }
    if (!st.isDirectory()) throw E("INVALID_ARGUMENT", "root is not a directory: " + input.root, "Pass a directory path.");
    cwd = path.resolve(input.root);
    process.chdir(cwd);
  } catch (e) { rootErr = sysErr(e); }
}

// ---------- state dirs (per session scope) ----------
const scope = (String(input.scope || "default").replace(/[^A-Za-z0-9_.-]/g, "_").replace(/^\.+/, "_").slice(0, 80)) || "default";
const dir = RO && typeof input.stateDir === "string" ? input.stateDir : path.join(os.tmpdir(), "cc-ptc", scope);
const jobsDir = path.join(dir, "jobs");
const bgDir = path.join(dir, "bg");
fs.mkdirSync(jobsDir, { recursive: true });
fs.mkdirSync(bgDir, { recursive: true });
try { // sweep refs older than 24h in this scope (jobs are kept)
  const cut = Date.now() - 24 * 3600 * 1000;
  for (const n of fs.readdirSync(dir)) {
    if (!/\.(json|tmp|log|ops)$/.test(n)) continue;
    const p = path.join(dir, n);
    try { const st = fs.lstatSync(p); if (st.isFile() && st.mtimeMs < cut) fs.unlinkSync(p); } catch {}
  }
} catch {}

const abs = (p) => path.resolve(cwd, p);
const rel = (f) => { const r = path.relative(cwd, f).split(path.sep).join("/"); return r.startsWith("..") || path.isAbsolute(r) ? f.split(path.sep).join("/") : r; };
const lines = [];
const fmt = (v) => typeof v === "string" ? v : JSON.stringify(v, null, 1);
// Streaming log + write-op journal: the hook reads these if the outer timeout kills this process.
const logFile = input.logName ? path.join(dir, "run-" + String(input.logName).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) + ".log") : null;
const opsFile = logFile ? logFile + ".ops" : null;
let logFd = null, opsFd = null;
try { if (logFile) logFd = fs.openSync(logFile, "a"); } catch {}
try { if (opsFile) opsFd = fs.openSync(opsFile, "a"); } catch {}
const writeOps = new Map();
const noteWrite = (op, p, places, lines) => {
  const key = op + "\u0000" + p;
  const e = writeOps.get(key) || { op, path: p, count: 0, places: 0, lines: [] };
  e.count++; e.places += places || 0; if (lines) e.lines.push(...lines); writeOps.set(key, e);
  if (opsFd !== null) { try { fs.writeSync(opsFd, JSON.stringify({ op, path: p }) + NL); } catch {} }
};
// Line numbers (1-based, in the text before the change) of every match of a literal needle.
const lineNosOf = (text, needle) => {
  const out = []; let i = text.indexOf(needle), ln = 1, last = 0;
  while (i >= 0) { for (let k = last; k < i; k++) if (text.charCodeAt(k) === 10) ln++; last = i; out.push(ln); i = text.indexOf(needle, i + needle.length); }
  return out;
};
const lineNosAt = (text, offsets) => {
  const out = []; let ln = 1, last = 0;
  for (const i of offsets) { for (let k = last; k < i; k++) if (text.charCodeAt(k) === 10) ln++; last = i; out.push(ln); }
  return out;
};
const placesText = (e) => e.places > 1 ? "（共 " + e.places + " 处，行 " + e.lines.slice(0, 15).join(",") + (e.lines.length > 15 ? ",…" : "") + "）" : "";
// Shown even on success: one call that changed several places is easy to miss (e.g. replacing every "break" in a file).
const multiText = () => {
  const rows = [...writeOps.values()].filter((e) => e.places > 1).map((e) => "- " + e.op + " " + e.path + placesText(e));
  return rows.length ? "注意：以下写操作一次改了多处，确认每处都是有意改的：\n" + rows.slice(0, 20).join("\n") : "";
};
const countCheck = (expect, n, what, p) => {
  if (expect === undefined) return;
  if (!Number.isInteger(expect) || expect < 0) throw E("INVALID_ARGUMENT", what + " must be a non-negative integer", "Pass the number of places you intend to change.");
  if (n !== expect) throw E("COUNT_MISMATCH", "expected " + expect + " match(es) but found " + n + " in " + p + "; nothing was written", "Re-read the matches (tools.grep) and fix the pattern/old text or the expected count.");
};
// Windows files usually have CRLF line endings, while an old string typed in a program has LF. Exact match first; only
// when that finds nothing, the file contains CRLF and old is LF-only, retry once with CRLF in both old and new. The
// retried pair is then used for counting, NOT_UNIQUE, expect and the write, so the file keeps its CRLF endings.
const crlfMatch = (text, old, nw) => {
  if (text.split(old).length - 1 > 0) return { old, nw };
  if (!text.includes("\r\n") || !old.includes(NL) || old.includes("\r")) return { old, nw };
  const crlf = (s) => s.replace(/\r?\n/g, "\r\n");
  return { old: crlf(old), nw: crlf(nw) };
};
const opsText = () => {
  if (!writeOps.size) return "本程序已生效的写操作：无";
  const rows = [...writeOps.values()].map((e) => "- " + e.op + " " + e.path + (e.count > 1 ? " ×" + e.count : "") + placesText(e));
  return "本程序已生效的写操作：\n" + rows.slice(0, 50).join("\n") + (rows.length > 50 ? "\n- …等 " + rows.length + " 项" : "");
};
// The call in flight, so an uncaught throw can name it (tools.* calls run synchronously, so this is the failing one).
let curCall = null;
const markCall = (k, a) => { curCall = { k, path: a && typeof a === "object" ? (a.path || a.file_path) : undefined }; };
// code/message of the throw, and the call name + path when known (falls back to the code and message alone)
const failInfo = (err) => {
  const r = { code: "", msg: String((err && err.message) || err) };
  if (err && typeof err.code === "string") r.code = err.code;
  else { const m = /^\[([A-Z_]+)\]/.exec(r.msg); if (m) r.code = m[1]; }
  r.msg = r.msg.replace(/^\[[A-Z_]+\]\s*/, "").split(NL)[0];
  if (err && err.name === "ToolCallError") r.call = err.toolName;
  else if (err && err.name === "PtcError" && curCall) r.call = curCall.k;
  if (curCall && typeof curCall.path === "string" && r.call === curCall.k) r.path = curCall.path;
  if (!r.path) { const m = /\b(?:in|:)\s+([^\s:]+\.[A-Za-z0-9_]+)/.exec(r.msg); if (m) r.path = m[1]; }
  return r;
};
// Error path only, and only when writes already happened: applied / failed / not-run, so the model neither resends
// applied writes nor forgets the ones after the throw. Kept to 3 short blocks.
const errText = (err) => {
  if (!writeOps.size) return "";
  const rows = [...writeOps.values()].map((e) => e.op + " " + e.path + (e.lines && e.lines.length ? " 行 " + e.lines.slice(0, 15).join(",") : ""));
  const fi = failInfo(err);
  const failed = "failed：" + (fi.call ? fi.call + " " : "") + (fi.path ? fi.path + " " : "") + (fi.code ? "[" + fi.code + "] " : "") + fi.msg;
  return "applied（已生效，不要重发）：\n" + rows.slice(0, 10).join("\n") + (rows.length > 10 ? "\n…另 " + (rows.length - 10) + " 条" : "") +
    NL + failed.slice(0, 200) + NL + "not-run：抛错点之后的代码没有执行；后面若还有写入，需要重新发";
};
const closeLog = () => {
  try { if (logFd !== null) fs.closeSync(logFd); } catch {}
  try { if (opsFd !== null) fs.closeSync(opsFd); } catch {}
  logFd = opsFd = null;
  try { if (logFile) fs.unlinkSync(logFile); } catch {}
  try { if (opsFile) fs.unlinkSync(opsFile); } catch {}
};
const logf = (...a) => { const s = a.map(fmt).join(" "); lines.push(s); if (logFd !== null) { try { fs.writeSync(logFd, s + NL); } catch {} } };
const cons = { log: logf, error: logf, warn: logf, info: logf };
const readState = {};
// Content revision: first 16 hex chars of sha256(file bytes). Unlike readState it is stable across run_code processes.
const revOf = (f) => crypto.createHash("sha256").update(fs.readFileSync(f)).digest("hex").slice(0, 16);
const revKey = (p) => { const r = abs(p); return WIN ? r.toLowerCase() : r; };
const checkRevision = (expected, f, label) => {
  if (expected === undefined || expected === null) return;
  if (typeof expected !== "string" || expected === "") throw E("INVALID_ARGUMENT", "expectedRevision must be a non-empty string", "Pass the value returned by tools.revision.");
  let cur; try { cur = revOf(f); } catch (e) { if (e.code === "ENOENT") throw E("STALE", "file no longer exists: " + label + " (nothing was written)", "Re-read the file with tools.read and get the current revision with tools.revision."); throw e; }
  if (cur !== expected) throw E("STALE", "revision mismatch for " + label + ": expected " + expected + ", current " + cur + " (nothing was written)", "Re-read the file with tools.read and get the current revision with tools.revision.");
};

// ---------- read dedup, at the output layer ----------
// tools.read always returns the real file text: the program may parse it, filter it, count lines or pass it to edit.
// Dedup touches only what finally comes back to the model - the text console.log printed plus the serialised return
// value. A read result that the program prints back unchanged (anchored at its first line, contiguous) and whose
// lines this session/agent already emitted, with the file unchanged, is replaced in that output by one line; if the
// file changed it becomes a diff. Anything the program transformed (filtered, sliced, JSON-escaped, joined per line)
// does not match and stays as it is: fewer hits, never a wrong one. The record lives in the scope dir, one file per
// session and agent (input.dedupTag), so it survives the fresh runner process of every run_code call; the hook
// decides whether the earlier results are still in the model's context (compaction, /clear, a ctx-mod window switch)
// and sends dedupReset:true when they are not. PTC_RUN_READ_DEDUP=0 -> input.dedup:false -> no dedup at all.
const DEDUP_ON = input.dedup !== false;
const DEDUP_MIN = 300;        // a printed run shorter than this is never replaced
const DEDUP_DIFF_MAX = 0.5;   // a diff at least this long (share of the run) is not worth it: keep the text
const DD_CONTEXT = 3, DD_WINDOW = 400, DD_MAX_CELLS = 8000000;
const DD_FILES_MAX = 60, DD_LINES_MAX = 20000, DD_BYTES_MAX = 8 << 20;
const DEDUP_TAG = (String(input.dedupTag || "main").replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 48)) || "main";
const dedupFile = path.join(dir, "read-dedup-" + DEDUP_TAG + ".json");
const ddStats = { runs: 0, hits: 0, savedChars: 0, reads: 0 };
const ddBase = { hits: 0, savedChars: 0 };
const ddFiles = new Map(); // key -> { total, hash, used, runs: {tag: ts}, lines: Map<n, {t, s}> }
const ddReads = [];        // this run: every read, a candidate segment for the output scan
const ddKept = [];         // this run: segments that went into the output (for the truncation prune)
let ddRun = null, ddSeq = 0, ddDirty = false, ddFresh = false;
const ddKey = (f) => (WIN ? f.toLowerCase() : f);
// Content hash of the file text already in hand: "changed" is decided on content, never on mtime.
const ddHash = (t) => crypto.createHash("sha256").update(t).digest("hex").slice(0, 16);
const ddStrip = (s) => (s.endsWith("\r") ? s.slice(0, -1) : s);
if (DEDUP_ON) {
  try {
    if (input.dedupReset === true) fs.unlinkSync(dedupFile);
  } catch {}
  if (input.dedupReset !== true) {
    try {
      const raw = JSON.parse(fs.readFileSync(dedupFile, "utf8"));
      if (raw && raw.v === 1) {
        for (const k of Object.keys(ddStats)) if (typeof (raw.stats || {})[k] === "number") ddStats[k] = raw.stats[k];
        for (const k of Object.keys(raw.files || {})) {
          const f = raw.files[k];
          if (!f || typeof f !== "object") continue;
          const m = new Map();
          for (const n of Object.keys(f.lines || {})) {
            const x = f.lines[n];
            if (Array.isArray(x) && typeof x[0] === "string") m.set(Number(n), { t: x[0], s: String(x[1] || "") });
          }
          ddFiles.set(k, { total: Number(f.total) || m.size, hash: String(f.hash || ""), used: Number(f.used) || 0, runs: f.runs && typeof f.runs === "object" ? f.runs : {}, lines: m });
        }
      }
    } catch {}
  }
}
ddBase.hits = ddStats.hits;
ddBase.savedChars = ddStats.savedChars;
// Aligns the freshly read lines (numbered from a) with the cached ones. Undefined when too large to align.
const ddAlign = (old, a, nt, total) => {
  const n = nt.length, b = a + n - 1, ops = [];
  let p = 0;
  while (p < n) { const l = old.get(a + p); if (!l || l.t !== nt[p]) break; p++; }
  for (let i = 0; i < p; i++) ops.push({ k: "eq", o: a + i, n: a + i });
  const reachesEnd = b >= total;
  if (p < n || reachesEnd) {
    const from = p === 0 ? Math.max(1, a - DD_WINDOW) : a + p;
    let to = b + DD_WINDOW;
    if (reachesEnd) for (const k of old.keys()) if (k > to) to = k;
    const oNums = [], oTxt = [];
    for (let k = from; k <= to; k++) { const l = old.get(k); if (l !== undefined) { oNums.push(k); oTxt.push(l.t); } }
    const nn = n - p, m = oNums.length;
    if ((nn + 1) * (m + 1) > DD_MAX_CELLS) return undefined;
    const ids = new Map();
    const intern = (s) => { let v = ids.get(s); if (v === undefined) { v = ids.size; ids.set(s, v); } return v; };
    const X = new Int32Array(nn), Y = new Int32Array(m);
    for (let i = 0; i < nn; i++) X[i] = intern(nt[p + i]);
    for (let j = 0; j < m; j++) Y[j] = intern(oTxt[j]);
    const W = m + 1, L = new Int32Array((nn + 1) * W);
    for (let i = nn - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i * W + j] = X[i] === Y[j] ? L[(i + 1) * W + j + 1] + 1 : Math.max(L[(i + 1) * W + j], L[i * W + j + 1]);
    const mid = [];
    let i = 0, j = 0;
    while (i < nn && j < m) {
      if (X[i] === Y[j]) { mid.push({ k: "eq", o: oNums[j], n: a + p + i }); i++; j++; }
      else if (L[i * W + j + 1] >= L[(i + 1) * W + j]) { mid.push({ k: "del", o: oNums[j] }); j++; }
      else { mid.push({ k: "add", n: a + p + i }); i++; }
    }
    while (i < nn) mid.push({ k: "add", n: a + p + i++ });
    while (j < m) mid.push({ k: "del", o: oNums[j++] });
    for (const op of mid) ops.push(op);
  }
  // Drop deletions that only reflect the alignment window reaching beyond the requested range.
  let fe = -1, le = -1;
  for (let i = 0; i < ops.length; i++) if (ops[i].k === "eq") { if (fe < 0) fe = i; le = i; }
  const out = [];
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op.k !== "del") { out.push(op); continue; }
    const o = op.o;
    if (fe < 0) { if (o >= a && (o <= b || reachesEnd)) out.push(op); }
    else if (i < fe) { if (a === 1 || o - (ops[fe].o - ops[fe].n) >= a) out.push(op); }
    else if (i > le) { if (reachesEnd || o - (ops[le].o - ops[le].n) <= b) out.push(op); }
    else out.push(op);
  }
  return out;
};
const ddRange = (a, b) => (a === b ? String(a) : a + "–" + b);
const ddFreshHint = (label) => "要强制拿全文：在那次读取上写 fresh:true（tools.read({path:" + JSON.stringify(label) + ", fresh:true})，带 fresh 的程序的输出不做去重）。";
// The one-line message (same/shifted) or the diff text; kind "full" means: keep the text.
const ddPlan = (old, a, nt, total, label, fullLen) => {
  const n = nt.length, b = a + n - 1;
  const ops = ddAlign(old, a, nt, total);
  if (!ops) return { kind: "full", reason: "too-large" };
  let fe = -1, le = -1;
  for (let i = 0; i < ops.length; i++) if (ops[i].k === "eq") { if (fe < 0) fe = i; le = i; }
  if (fe < 0) return { kind: "full", reason: "no-overlap", ops };
  const srcs = [];
  const unseen = new Array(ops.length).fill(false);
  for (let i = fe - 1; i >= 0; i--) { const op = ops[i]; if (op.k === "del") continue; if (old.has(op.n + (ops[fe].o - ops[fe].n))) break; unseen[i] = true; }
  for (let i = le + 1; i < ops.length; i++) { const op = ops[i]; if (op.k === "del") continue; if (old.has(op.n + (ops[le].o - ops[le].n))) break; unseen[i] = true; }
  // A run of added lines between two matched lines is a gap between two earlier reads, not a change, when the old lines
  // are not adjacent and none between them was ever cached (a deletion there means a cached line, and lines inserted
  // between two adjacent old lines are a real insertion, so both still show as changes).
  for (let i = fe + 1, prev = fe; i <= le; i++) {
    if (ops[i].k !== "eq") continue;
    if (i > prev + 1 && ops[i].o - ops[prev].o > 1) {
      let cached = false;
      for (let k = ops[prev].o + 1; k < ops[i].o && !cached; k++) if (old.has(k)) cached = true;
      if (!cached) for (let t = prev + 1; t < i; t++) unseen[t] = true;
    }
    prev = i;
  }
  let adds = 0, dels = 0, unseenCount = 0;
  const deltas = new Set();
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (unseen[i]) unseenCount++;
    else if (op.k === "add") adds++;
    else if (op.k === "del") dels++;
    else { deltas.add(op.n - op.o); srcs.push(old.get(op.o).s); }
  }
  const changes = adds + dels, seenN = n - unseenCount;
  if (changes === 0 && unseenCount === 0) {
    const shifted = [...deltas].some((d) => d !== 0);
    const head = shifted
      ? "[read-dedup] " + label + " 第 " + ddRange(a, b) + " 行的文本{{where}}已输出过，文件别处有增删（行号偏移 " + ([...deltas].length === 1 ? ((deltas.values().next().value >= 0 ? "+" : "-") + Math.abs(deltas.values().next().value)) : "不一") + "），这段输出已省略。"
      : "[read-dedup] " + label + " 第 " + ddRange(a, b) + " 行的内容{{where}}已在本上下文中输出过，文件未改动，这段输出已省略。";
    return { kind: shifted ? "shifted" : "same", ops, text: head + ddFreshHint(label), srcs };
  }
  if (changes > 0.3 * seenN) return { kind: "full", reason: "changed " + changes + "/" + seenN + " > 30%", ops };
  const keep = new Array(ops.length).fill(false);
  for (let c = 0; c < ops.length; c++) {
    if (ops[c].k === "eq" || unseen[c]) continue;
    keep[c] = true;
    for (const dir of [-1, 1]) {
      let cnt = 0;
      for (let t = c + dir; t >= 0 && t < ops.length && !unseen[t] && cnt < DD_CONTEXT; t += dir) { keep[t] = true; if (ops[t].k === "eq") cnt++; }
    }
  }
  const displayed = new Set(), body = [];
  let i = 0;
  while (i < ops.length) {
    if (unseen[i]) {
      const block = [];
      let first = 0, last = 0;
      for (; i < ops.length && unseen[i]; i++) {
        const op = ops[i];
        if (op.k === "del") continue;
        const num = op.n;
        if (block.length === 0) first = num;
        last = num; displayed.add(num);
        block.push(num + "\t" + nt[num - a]);
      }
      body.push("@@ 此前未见 第 " + ddRange(first, last) + " 行（原文） @@", ...block);
      continue;
    }
    if (!keep[i]) { i++; continue; }
    const hunk = [];
    let first, last;
    for (; i < ops.length && keep[i]; i++) {
      const op = ops[i];
      if (op.k === "del") { hunk.push("-" + op.o + "\t" + old.get(op.o).t); continue; }
      const num = op.n;
      if (first === undefined) first = num;
      last = num; displayed.add(num);
      hunk.push((op.k === "add" ? "+" : " ") + num + "\t" + nt[num - a]);
    }
    body.push(first === undefined ? "@@ @@" : "@@ 新第 " + ddRange(first, last) + " 行 @@", ...hunk);
  }
  const head = "[read-dedup] " + label + " 第 " + ddRange(a, b) + " 行的内容{{where}}已输出过，这里只显示变动和此前未见的行（\" \"上下文，\"-\"已删除（旧行号），\"+\"新增/改动（新行号）；\"此前未见\"块为原文；未列出的行与之前相同，行号以新行号为准）。" + ddFreshHint(label);
  const text = [head, ...body].join(NL);
  if (text.length >= fullLen * DEDUP_DIFF_MAX) return { kind: "full", reason: "diff-not-smaller", ops };
  return { kind: "diff", ops, text, displayed, srcs };
};
// Folds a printed run into the cached lines. displayed = new line numbers the output shows ("all" for the whole run).
const ddCommit = (old, a, nt, tag, ops, displayed) => {
  const n = nt.length, b = a + n - 1;
  const oldOf = new Map();
  let shifted = ops === undefined;
  for (const op of ops || []) if (op.k === "eq") { oldOf.set(op.n, op.o); if (op.n !== op.o) shifted = true; }
  const fresh = [];
  for (let i = 0; i < n; i++) {
    const num = a + i, o = oldOf.get(num);
    const keepOld = displayed !== "all" && !displayed.has(num) && o !== undefined && old.has(o);
    fresh.push([num, { t: nt[i], s: keepOld ? old.get(o).s : tag }]);
  }
  for (const op of ops || []) if (op.k === "del") old.delete(op.o);
  if (shifted) for (const k of [...old.keys()]) if (k < a || k > b) old.delete(k);
  for (let k = a; k <= b; k++) old.delete(k);
  for (const [k, l] of fresh) old.set(k, l);
};
const ddEnsureRun = () => (ddRun === null ? (ddRun = "r" + (++ddStats.runs)) : ddRun);
// Remembers one read so the output scan can recognise its text later. Nothing is stored here: only what the program
// actually prints (or returns) becomes part of the record, so the model is never told it saw something it did not.
// numbered:true records the "N: text" form the DSH read's .text getter produces (the raw form is recorded too).
const ddNoteRead = (f, a, lines, total, hash, fresh, numbered) => {
  if (!DEDUP_ON) return;
  if (fresh === true) { ddFresh = true; return; }
  if (lines.length === 0) return;
  ddReads.push({ key: ddKey(f), label: rel(f), a: a, total: total, lines: lines, hash: hash, numbered: numbered === true });
};
// Decides one printed run: undefined = keep the text, a string = the replacement (hint or diff).
const ddCandidate = (r, nt, segLen, tag) => {
  const label = r.label;
  let entry = ddFiles.get(r.key);
  const keepAll = (e) => {
    ddCommit(e.lines, r.a, nt, tag, ddAlign(e.lines, r.a, nt, r.total), "all");
    e.hash = r.hash; e.used = Date.now(); e.runs[ddRun] = e.runs[ddRun] || Date.now();
    ddFiles.set(r.key, e); ddDirty = true; ddStats.reads++;
    return undefined;
  };
  if (!entry) return keepAll({ total: r.total, hash: r.hash, used: 0, runs: {}, lines: new Map() });
  const plan = ddPlan(entry.lines, r.a, nt, r.total, label, segLen);
  if (plan.kind === "full") return keepAll(entry);
  if (plan.kind === "diff" && plan.text.length >= segLen * DEDUP_DIFF_MAX) return keepAll(entry);
  const srcs = [...new Set(plan.srcs || [])].filter((s) => typeof s === "string" && s);
  let where = "此前";
  if (srcs.length > 0) {
    const run = srcs[0].split(".")[0];
    const ts = Number(entry.runs[run]);
    where = ts ? "在第 " + String(run).slice(1) + " 次 run_code 读取（" + new Date(ts).toTimeString().slice(0, 5) + "）时" : "此前";
  }
  const text = plan.text.split("{{where}}").join(where);
  ddCommit(entry.lines, r.a, nt, tag, plan.ops, plan.displayed || new Set());
  entry.hash = r.hash; entry.used = Date.now(); entry.runs[ddRun] = entry.runs[ddRun] || Date.now();
  ddFiles.set(r.key, entry); ddDirty = true;
  ddStats.hits++; ddStats.savedChars += Math.max(0, segLen - text.length);
  return text;
};
// Replaces, in the program's own output, every read result the program printed back unchanged (and contiguous).
const ddApply = (text) => {
  if (!DEDUP_ON || ddFresh || ddReads.length === 0 || !text) return text;
  const cands = [], seen = new Set();
  for (const r of ddReads) {
    // The text as the program would have printed it (DSH .text adds the line numbers).
    const cmp = r.numbered ? r.lines.map((l, i) => (r.a + i) + ": " + l) : r.lines;
    const l0 = cmp[0];
    if (!l0 || l0.trim() === "") continue;
    let pos = text.indexOf(l0), guard = 0;
    while (pos >= 0 && guard++ < 20) {
      let end = pos + l0.length, i = 1;
      while (i < cmp.length) {
        let p = end;
        while (p < text.length && text.charCodeAt(p) === 13) p++;
        if (text.charCodeAt(p) !== 10) break;
        p++;
        const ln = cmp[i];
        if (!text.startsWith(ln, p)) break;
        end = p + ln.length; i++;
      }
      // Only the whole read counts: a prefix, a slice or a filtered version is a transformation - keep it as it is.
      if (i === cmp.length && !seen.has(pos)) { seen.add(pos); cands.push({ r: r, pos: pos, end: end, n: i }); }
      pos = text.indexOf(l0, pos + 1);
    }
  }
  if (cands.length === 0) return text;
  cands.sort((x, y) => x.pos - y.pos || y.end - x.end);
  let out = "", cur = 0, changed = false;
  for (const c of cands) {
    if (c.pos < cur) continue;
    const seg = text.slice(c.pos, c.end);
    if (seg.length < DEDUP_MIN) continue;
    const tag = ddEnsureRun() + "." + (++ddSeq);
    const rep = ddCandidate(c.r, c.r.lines.slice(0, c.n), seg.length, tag);
    if (rep === undefined) {
      const start = out.length + (c.pos - cur);
      ddKept.push({ tag: tag, start: start, end: start + seg.length, key: c.r.key, a: c.r.a, seg: seg });
      continue;
    }
    out += text.slice(cur, c.pos) + rep;
    cur = c.end; changed = true;
  }
  if (!changed) return text;
  return out + text.slice(cur);
};
// When the output gets truncated, the lines that fell into the dropped middle never reached the model: forget them.
// from/to are offsets in ddApply's output. A kept segment that only partly falls into the cut (one big print usually
// straddles both ends) loses exactly the lines that overlap it; a line cut in half counts as not shown.
const ddPrune = (from, to) => {
  if (ddKept.length === 0 || to <= from) return;
  for (const k of ddKept) {
    if (k.end <= from || k.start >= to) continue;
    const e = ddFiles.get(k.key);
    if (!e) continue;
    let ls = 0;
    for (let i = 0; ls <= k.seg.length; i++) {
      let le = k.seg.indexOf(NL, ls);
      if (le < 0) le = k.seg.length;
      if (k.start + le > from && k.start + ls < to) {
        const l = e.lines.get(k.a + i);
        if (l && l.s === k.tag) { e.lines.delete(k.a + i); ddDirty = true; }
      }
      ls = le + 1;
    }
  }
};
// Persists the record: everything in ddFiles is text the model has actually been shown.
const ddSave = () => {
  if (!DEDUP_ON || !ddDirty) return;
  const rows = [];
  for (const [k, e] of ddFiles) {
    if (e.lines.size === 0 || e.lines.size > DD_LINES_MAX) continue;
    const lines = {};
    for (const [num, l] of e.lines) lines[num] = [l.t, l.s];
    rows.push([k, { total: e.total, hash: e.hash, used: e.used, runs: e.runs, lines: lines }]);
  }
  rows.sort((x, y) => (y[1].used || 0) - (x[1].used || 0));
  const files = {};
  let bytes = 0, kept = 0;
  for (const [k, v] of rows) {
    const s = JSON.stringify(v);
    if (kept >= DD_FILES_MAX || bytes + s.length > DD_BYTES_MAX) continue;
    files[k] = v; bytes += s.length; kept++;
  }
  try {
    const t = tmpName(dedupFile);
    fs.writeFileSync(t, JSON.stringify({ v: 1, stats: ddStats, files: files }));
    renameRetry(t, dedupFile);
  } catch {}
};

// ---------- atomic write ----------
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const renameRetry = (a, b) => {
  for (let i = 0; ; i++) {
    try { fs.renameSync(a, b); return; } catch (e) {
      if (i >= 5 || !(e.code === "EPERM" || e.code === "EACCES" || e.code === "EBUSY")) throw e;
      sleepMs(20 * (i + 1));
    }
  }
};
const tmpName = (f) => path.join(path.dirname(f), "." + path.basename(f) + "." + process.pid + "." + crypto.randomBytes(4).toString("hex") + ".tmp");
const atomicWrite = (f, data) => {
  let target = f, mode;
  let l = null;
  try { l = fs.lstatSync(f); } catch (e) { if (e.code !== "ENOENT") throw e; }
  if (l) {
    if (l.isSymbolicLink()) target = fs.realpathSync(f);
    const st = fs.statSync(target);
    if (st.isDirectory()) throw E("INVALID_ARGUMENT", "path is a directory: " + rel(f), "Pass a file path.");
    mode = st.mode & 0o777;
  }
  const t = tmpName(target);
  try {
    fs.writeFileSync(t, data, { flag: "wx" });
    if (mode !== undefined && !WIN) fs.chmodSync(t, mode);
    renameRetry(t, target);
  } catch (e) { try { fs.unlinkSync(t); } catch {} throw e; }
};

// ---------- cross-process write lock (only for writes that carry expectedRevision) ----------
// One lock file per canonical target path in the system temp dir. open(..., "wx") is atomic on every platform, so
// exactly one process can hold it. A crashed process leaves its lock behind, so a lock older than 30 s is taken over.
const LOCK_DIR = path.join(os.tmpdir(), "cc-ptc-locks");
const LOCK_WAIT_MS = 2000, LOCK_STALE_MS = 30000;
const lockKeyOf = (f) => {
  let r = f;
  try { r = fs.realpathSync.native(f); } catch { try { r = path.join(fs.realpathSync.native(path.dirname(f)), path.basename(f)); } catch {} }
  r = path.resolve(r).split(path.sep).join("/");
  return WIN ? r.toLowerCase() : r; // Windows: same file through any case / slash spelling -> same key
};
const lockPathOf = (f) => path.join(LOCK_DIR, crypto.createHash("sha256").update(lockKeyOf(f)).digest("hex").slice(0, 32) + ".lock");
const releaseLock = (lp) => { try { fs.unlinkSync(lp); } catch {} };
const acquireLock = (lp, f) => {
  fs.mkdirSync(LOCK_DIR, { recursive: true });
  const start = Date.now();
  for (;;) {
    let fd = null;
    try { fd = fs.openSync(lp, "wx"); }
    catch (e) { if (e.code !== "EEXIST") throw sysErr(e); }
    if (fd !== null) {
      try { fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), file: rel(f) })); } catch {}
      try { fs.closeSync(fd); } catch {}
      return lp;
    }
    let st = null;
    try { st = fs.statSync(lp); } catch (e) { if (e.code === "ENOENT") continue; throw sysErr(e); }
    if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
      // Rename the stale lock aside first: only one process can win the rename, so only one takes it over.
      const aside = lp + "." + process.pid + "." + crypto.randomBytes(4).toString("hex") + ".stale";
      try { fs.renameSync(lp, aside); try { fs.unlinkSync(aside); } catch {} } catch {}
      continue;
    }
    if (Date.now() - start >= LOCK_WAIT_MS) throw E("LOCKED", "could not acquire the write lock for " + rel(f) + " within " + LOCK_WAIT_MS + " ms (nothing was written)", "Another run_code process is writing the same file; retry after it finishes. A lock left by a crashed process is taken over after 30 s.");
    sleepMs(10 + Math.floor(Math.random() * 20));
  }
};
// Locks are taken in sorted lock-path order so two multi-file callers cannot deadlock; every acquired lock is released.
const withFileLocks = (files, fn) => {
  const seen = new Map();
  for (const f of files) { const lp = lockPathOf(f); if (!seen.has(lp)) seen.set(lp, f); }
  const pairs = [...seen].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const held = [];
  try {
    for (const [lp, f] of pairs) held.push(acquireLock(lp, f));
    return fn();
  } finally {
    for (let i = held.length - 1; i >= 0; i--) releaseLock(held[i]);
  }
};
// The legacy (no expectedRevision) write paths never lock; only revision-guarded writes do.
const withRevisionLock = (f, expected, fn) => (expected === undefined || expected === null ? fn() : withFileLocks([f], fn));

// ---------- credential guard: OFF by default, enabled with env PTC_DENY_CREDENTIALS=1 (tools.bash is never restricted) ----------
const CRED_ON = process.env.PTC_DENY_CREDENTIALS === "1";
const CRED_PRE = /\.(env|pem|key|ssh|aws|gnupg|docker|npmrc|netrc|git-credentials|config|claude)|id_rsa|id_ed25519/;
const CRED_DIRS = [".ssh", ".aws", ".gnupg"];
const CRED_FILES = [".docker/config.json", ".npmrc", ".netrc", ".git-credentials", ".config/gh/hosts.yml", ".claude/.credentials.json"];
const ENV_OK = [".env.example", ".env.sample", ".env.template"];
const normSegs = (a) => String(a).replace(/^\\\\\?\\/, "").split(/[\\/]+/).filter(Boolean).map((s, i) => {
  s = s.toLowerCase();
  if (i === 0 && /^[a-z]:$/.test(s)) return s;
  s = s.replace(/:.*$/, ""); // NTFS alternate data stream suffix
  if (!/^\.+$/.test(s)) s = s.replace(/[. ]+$/, ""); // Windows ignores trailing dots / spaces
  return s;
});
const HOMES = (() => {
  const out = [];
  for (let h of [os.homedir(), process.env.USERPROFILE, process.env.HOME]) {
    if (!h) continue;
    const m = /^\/([a-zA-Z])\/(.*)$/.exec(h); if (m && WIN) h = m[1] + ":/" + m[2]; // git-bash style /c/Users/x
    const s = normSegs(h); if (s.length && !out.some((o) => o.join("/") === s.join("/"))) out.push(s);
  }
  return out;
})();
const credStr = (a) => {
  if (!CRED_ON) return false;
  const raw = String(a).toLowerCase();
  if (!CRED_PRE.test(raw)) return false;
  const segs = normSegs(a), b = segs[segs.length - 1] || "";
  if (b === ".env" || (b.startsWith(".env.") && !ENV_OK.includes(b))) return true;
  if (b.endsWith(".pem") || b.endsWith(".key") || b.startsWith("id_rsa") || b.startsWith("id_ed25519")) return true;
  for (const h of HOMES) {
    if (segs.length <= h.length || !h.every((x, i) => segs[i] === x)) continue;
    const rest = segs.slice(h.length);
    if (CRED_DIRS.includes(rest[0])) return true;
    if (CRED_FILES.includes(rest.join("/"))) return true;
  }
  return false;
};
// fast filter for paths returned by rg (no symlink resolution; rg does not follow links)
const credFast = (p) => credStr(path.resolve(cwd, p));
// full check for a caller-supplied path: lexical (.., slashes, case) and real path (symlinks, 8.3 short names)
const credBlocked = (p) => {
  if (!CRED_ON) return null;
  const a = path.resolve(cwd, p);
  if (credStr(a)) return a;
  try { const r = fs.realpathSync.native(a); if (credStr(r)) return r; } catch {
    try { const r = path.join(fs.realpathSync.native(path.dirname(a)), path.basename(a)); if (credStr(r)) return r; } catch {}
  }
  return null;
};
const credGuard = (p) => {
  if (typeof p !== "string" || p === "") return;
  const hit = credBlocked(p);
  if (hit) throw E("POLICY_DENIED", "credential path refused: " + rel(hit), "Credential files (.ssh, .aws, .env, *.pem, *.key, ...) are not readable through these tools; ask the user for the specific non-secret value instead.");
};

// ---------- child environment defaults (UTF-8 for Python; an explicit caller env wins) ----------
const childEnv = (extra) => {
  const e = Object.assign({}, process.env, { PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" });
  if (extra !== undefined && extra !== null) {
    if (typeof extra !== "object" || Array.isArray(extra)) throw E("INVALID_ARGUMENT", "env must be an object", "Pass env as {KEY: 'value'}.");
    for (const k of Object.keys(extra)) { if (extra[k] === undefined || extra[k] === null) delete e[k]; else e[k] = String(extra[k]); }
  }
  return e;
};
// Background jobs: one detached node wrapper per command, state in files, 2h lifetime cap.
const BG_MAX_MS = 2 * 60 * 60 * 1000;
// One write path (write/edit/replace) may not produce more than 32 MiB for a single file. Checked before anything is
// written, so an over-limit call changes no file at all.
const MAX_WRITE_BYTES = 32 * 1024 * 1024;
const capWrite = (bytes, what) => {
  if (bytes > MAX_WRITE_BYTES) throw E("OUTPUT_LIMIT", what + " would be " + bytes + " bytes, over the " + (MAX_WRITE_BYTES / 1048576) + " MiB write limit (" + MAX_WRITE_BYTES + " bytes); nothing was written", "Split it: write the first part, then append or edit the rest (tools.edit / tools.bash), or narrow the replacement.");
};
const BG_WRAP2 = 'const fs=require("fs"),cp=require("child_process");const [id,d,cmd,cwd,bash]=process.argv.slice(1);' +
  'const stf=d+"/"+id+".st";const done=(code,sig,timedOut)=>{try{const j=JSON.stringify({code:code,sig:sig,timedOut:!!timedOut,t:Date.now()}),tmp=stf+".tmp";try{fs.writeFileSync(tmp,j);fs.renameSync(tmp,stf)}catch{try{fs.unlinkSync(tmp)}catch{};fs.writeFileSync(stf,j)}}catch{};process.exit(0)};' +
  'let c;try{c=cp.spawn(bash,["-c",cmd],{cwd:cwd,stdio:["ignore","pipe","pipe"],windowsHide:true})}catch(e){try{fs.appendFileSync(d+"/"+id+".err",String(e))}catch{};done(null,"error")}' +
  'const w=(f,b)=>{try{fs.appendFileSync(d+"/"+id+f,b)}catch{}};c.stdout.on("data",b=>w(".out",b));c.stderr.on("data",b=>w(".err",b));' +
  'c.on("close",(code,sig)=>done(code,sig,false));c.on("error",e=>{w(".err",String(e));done(null,"error")});' +
  'const t=setTimeout(()=>{try{if(process.platform==="win32")cp.spawnSync("taskkill",["/pid",String(c.pid),"/T","/F"],{windowsHide:true});else c.kill("SIGKILL")}catch{};done(null,"timeout",true)},' + BG_MAX_MS + ');if(t.unref)t.unref();';

// ---------- tools: read / write / edit / bash ----------
const tools = {};
tools.read = ({ path: p, offset = 0, limit, numbered = false, fresh = false } = {}) => {
  reqStr(p, "path"); credGuard(p);
  const f = abs(p), t = fs.readFileSync(f, "utf8");
  // Always the real text: the program may parse it, filter it or pass it to edit. Dedup only happens to what the
  // program then prints (see ddApply); the mtime below keeps edit's STALE check working either way.
  readState[f] = fs.statSync(f).mtimeMs;
  const ls = t.split(NL);
  if (ls.length > 1 && ls[ls.length - 1] === "") ls.pop(); // a trailing newline terminates the last line, it does not start another
  if (!offset && limit === undefined && !numbered) {
    ddNoteRead(f, 1, ls.map(ddStrip), ls.length, ddHash(t), fresh);
    return t;
  }
  const part = ls.slice(offset, limit === undefined ? undefined : offset + limit);
  // numbered: "N: text" with the file's real 1-based line numbers (CR stripped); the numbers stop it from matching
  if (!numbered && part.length > 0) ddNoteRead(f, offset + 1, part.map(ddStrip), ls.length, ddHash(t), fresh);
  return numbered ? part.map((x, i) => (offset + i + 1) + ": " + x.replace(/\r$/, "")).join(NL) : part.join(NL);
};
tools.revision = (a) => {
  const p = typeof a === "string" ? a : (A(a, "revision"), a.path);
  reqStr(p, "path"); credGuard(p);
  const f = abs(p);
  try { return revOf(f); } catch (e) { if (e.code === "ENOENT") throw E("NOT_FOUND", "file not found: " + p, "Check the path with tools.glob."); throw e; }
};
tools.write = (a) => {
  markCall("write", a); A(a, "write"); reqStr(a.path, "path");
  if (typeof a.content !== "string") throw E("INVALID_ARGUMENT", "content must be a string", "Pass content as a string.");
  capWrite(Buffer.byteLength(a.content), "write of " + a.path);
  const f = abs(a.path);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  atomicWrite(f, a.content);
  try { readState[f] = fs.statSync(f).mtimeMs; } catch {}
  noteWrite("write", rel(f));
  return { bytes: Buffer.byteLength(a.content) };
};
tools.edit = (a) => {
  markCall("edit", a); A(a, "edit"); reqStr(a.path, "path");
  const { path: p, old, new: nw, all = false } = a;
  if (typeof old !== "string" || old === "") throw E("INVALID_ARGUMENT", "old must be a non-empty string", "Pass the exact text to replace.");
  if (typeof nw !== "string") throw E("INVALID_ARGUMENT", "new must be a string", "Pass the replacement text.");
  const f = abs(p);
  // With expectedRevision the check and the write are one critical section: a second process that passed the same
  // revision must wait, then re-check and see STALE instead of silently overwriting this write.
  return withRevisionLock(f, a.expectedRevision, () => {
    let st;
    try { st = fs.statSync(f); } catch (e) { if (e.code === "ENOENT") throw E("NOT_FOUND", "file not found: " + p, "Check the path with tools.glob."); throw e; }
    if (readState[f] !== undefined && st.mtimeMs !== readState[f]) throw E("STALE", "file changed since it was read: " + p, "Re-read the file with tools.read and redo the edit.");
    checkRevision(a.expectedRevision, f, p);
    const t = fs.readFileSync(f, "utf8");
    const m = crlfMatch(t, old, nw), o = m.old, nn = m.nw;
    const n = t.split(o).length - 1;
    if (n === 0) throw E("NOT_FOUND", "old string not found in " + p, "Re-read the file and copy the exact text (whitespace and line endings matter).");
    countCheck(a.expect, n, "expect", p);
    if (n > 1 && !all) throw E("NOT_UNIQUE", "old string matches " + n + " places in " + p, "Add surrounding context to make it unique, or pass all:true (with expect:<count>).");
    const lines = all ? lineNosOf(t, o) : lineNosOf(t, o).slice(0, 1);
    const after = all ? t.split(o).join(nn) : t.replace(o, () => nn);
    capWrite(Buffer.byteLength(after), "edit of " + p);
    atomicWrite(f, after);
    readState[f] = fs.statSync(f).mtimeMs;
    noteWrite("edit", rel(f), lines.length, lines);
    return { replaced: lines.length, lines };
  });
};
// Foreground bash runs through the same detached wrapper as background:true, so reaching timeoutMs can PROMOTE the
// command to a job instead of killing it: the job keeps the same 2h cap and state files, and tools.job({id}) reads it
// like any other job. waitJob polls the state file with Atomics.wait (sleeping, no busy loop).
const BG_SYNC_MAX = 256 << 20; // the old spawnSync maxBuffer, kept as the foreground output cap
const startBgJob = (command, cd, env) => {
  const id = newId("b");
  const meta = { id, kind: "bash", label: String(command).slice(0, 200), startedAt: Date.now(), deadlineAt: Date.now() + BG_MAX_MS };
  fs.writeFileSync(path.join(bgDir, id + ".json"), JSON.stringify(meta));
  fs.writeFileSync(path.join(bgDir, id + ".out"), "");
  fs.writeFileSync(path.join(bgDir, id + ".err"), "");
  let ch;
  try { ch = cp.spawn(process.execPath, ["-e", BG_WRAP2, id, bgDir, command, cd, BASH], { detached: true, stdio: "ignore", windowsHide: true, env: childEnv(env) }); }
  catch (e) { try { fs.writeFileSync(path.join(bgDir, id + ".st"), JSON.stringify({ code: null, sig: "error", t: Date.now() })); } catch {} throw sysErr(e); }
  try { meta.pid = ch.pid; fs.writeFileSync(path.join(bgDir, id + ".json"), JSON.stringify(meta)); } catch {}
  ch.unref();
  return id;
};
const bgFile = (id, ext) => path.join(bgDir, id + ext);
const bgText = (id, ext) => { try { return fs.readFileSync(bgFile(id, ext), "utf8"); } catch { return ""; } };
const bgStat = (id) => { try { return JSON.parse(fs.readFileSync(bgFile(id, ".st"), "utf8")); } catch { return null; } };
// The wrappers publish .st by rename, but a state file that exists and does not parse yet (being written in place)
// means the command HAS finished: re-read it for up to ~0.5 s instead of treating it as missing. null = no state.
const bgStatWait = (id) => {
  let st = bgStat(id);
  for (let i = 0; !st && i < 50 && fs.existsSync(bgFile(id, ".st")); i++) { sleepMs(10); st = bgStat(id); }
  return st;
};
// "done" | "timeout" | "overflow"; sleeps between polls, so waiting costs no CPU.
const waitJob = (id, timeoutMs, capBytes) => {
  const t0 = Date.now(), end = t0 + (timeoutMs > 0 ? timeoutMs : 0);
  for (;;) {
    if (fs.existsSync(bgFile(id, ".st"))) return "done";
    if (capBytes) {
      let n = 0;
      for (const ext of [".out", ".err"]) { try { n += fs.statSync(bgFile(id, ext)).size; } catch {} }
      if (n > capBytes) return "overflow";
    }
    const now = Date.now();
    if (now >= end) return "timeout";
    sleepMs(Math.min(40, Math.max(2, Math.round((now - t0) / 16))));
  }
};
const dropJob = (id) => { // a foreground command that finished normally leaves nothing behind (its id was never returned)
  for (const ext of [".json", ".out", ".err", ".st", ".st.tmp", ".mix"]) { try { fs.unlinkSync(bgFile(id, ext)); } catch {} }
};
const killJobTree = (id) => { // by the recorded wrapper pid only, never by a command-line search
  try {
    const m = JSON.parse(fs.readFileSync(bgFile(id, ".json"), "utf8"));
    if (!m.pid) return;
    if (WIN) cp.spawnSync("taskkill", ["/pid", String(m.pid), "/T", "/F"], { windowsHide: true });
    else { try { process.kill(-m.pid, "SIGKILL"); } catch { try { process.kill(m.pid, "SIGKILL"); } catch {} } }
  } catch {}
};
// The pre-promotion behaviour (promote:false, and the fallback when the wrapper cannot start bash at all).
const syncBash = (command, cd, timeoutMs, env) => {
  const o = { cwd: cd, encoding: "utf8", timeout: timeoutMs, maxBuffer: BG_SYNC_MAX, env: childEnv(env) };
  let r = cp.spawnSync(BASH, ["-c", command], o);
  if (r.error && r.error.code === "ENOENT") r = cp.spawnSync(command, Object.assign({ shell: true }, o));
  if (r.error && r.error.code === "ENOBUFS") throw E("OUTPUT_LIMIT", "command output exceeded 256MB", "Redirect output to a file or filter it in the command.");
  if (r.error && r.error.code === "ETIMEDOUT") return { code: null, stdout: r.stdout || "", stderr: r.stderr || "", timedOut: true };
  const res = { code: r.status, stdout: r.stdout, stderr: r.stderr };
  if (r.error) res.error = String(r.error.message || r.error);
  return res;
};
tools.bash = (a) => {
  A(a, "bash"); reqStr(a.command, "command");
  const { command, cwd: c, timeoutMs = 120000, env, background = false } = a;
  if (a.promote !== undefined && typeof a.promote !== "boolean") throw E("INVALID_ARGUMENT", "promote must be a boolean", "Pass promote:false to kill the command on timeout (the old behaviour); the default promotes it to a background job.");
  const promote = a.promote !== false;
  const cd = c ? abs(c) : cwd;
  if (background === true) {
    let st; try { st = fs.statSync(cd); } catch (e) { if (e.code === "ENOENT") throw E("NOT_FOUND", "cwd not found: " + (c || cd), "Check the cwd."); throw e; }
    if (!st.isDirectory()) throw E("INVALID_ARGUMENT", "cwd is not a directory: " + (c || cd), "Pass a directory.");
    return { id: startBgJob(command, cd, env) };
  }
  if (!promote) return syncBash(command, cd, timeoutMs, env);
  const id = startBgJob(command, cd, env);
  const how = waitJob(id, timeoutMs, BG_SYNC_MAX);
  if (how === "overflow") { killJobTree(id); throw E("OUTPUT_LIMIT", "command output exceeded 256MB", "Redirect output to a file or filter it in the command."); }
  const stdout = bgText(id, ".out"), stderr = bgText(id, ".err");
  if (how === "timeout") return { code: null, stdout, stderr, timedOut: true, promoted: true, jobId: id };
  const st = bgStatWait(id);
  // The state file exists (waitJob saw it), so the command finished: an unreadable one must never run it again.
  if (!st) throw E("RESULT_UNKNOWN", "the command finished but its state file could not be read (job " + id + ")", "Do not rerun it blindly: read the result with tools.job({id:\"" + id + "\"}), or check its effects first.");
  // sig "error" with no code means the wrapper could not spawn bash: the command never started, so the old
  // spawnSync path (which retries through a shell) reproduces the previous result exactly.
  if (st.sig === "error" && st.code === null) return syncBash(command, cd, timeoutMs, env);
  if (st.timedOut) return { code: null, stdout, stderr, timedOut: true, promoted: true, jobId: id }; // the job's own 2h cap
  dropJob(id);
  return { code: st.code, stdout, stderr };
};

// ---------- tools.sh / tools.peek: the short forms ----------
// tools.sh: one command, the last `tail` lines of stdout+stderr. A cut head is not lost silently: the first line says
// how many lines were dropped. Read-only mode refuses it exactly like tools.bash.
tools.sh = (command, opts) => {
  reqStr(command, "command");
  const o = opts === undefined || opts === null ? {} : A(opts, "sh options");
  const tail = optInt(o.tail, "tail", 60, 1, 100000);
  const timeoutMs = optInt(o.timeoutMs, "timeoutMs", 120000, 1, 3600000);
  let cd = cwd;
  if (o.cwd !== undefined && o.cwd !== null) cd = abs(reqStr(o.cwd, "cwd"));
  // the legacy bash itself: in DSH mode tools.bash is replaced by the async dsh.bash, which needs a description
  const r = legacyBash({ command, cwd: cd, timeoutMs, promote: false });
  const out = typeof r.stdout === "string" ? r.stdout : "", err = typeof r.stderr === "string" ? r.stderr : "";
  const merged = out + (err ? (out && !out.endsWith(NL) ? NL : "") + err : "");
  const ls = merged.replace(/\r\n/g, NL).split(NL);
  while (ls.length > 1 && ls[ls.length - 1] === "") ls.pop();
  const text = ls.length > tail ? "…[省略前 " + (ls.length - tail) + " 行]…" + NL + ls.slice(-tail).join(NL) : ls.join(NL);
  return { code: r.code === undefined ? null : r.code, text };
};
// tools.peek: the matching lines with context, numbered with the file's real 1-based line numbers; "--" separates
// groups that are not adjacent. Pattern is a JS regular-expression string.
tools.peek = (p, pattern, opts) => {
  reqStr(p, "path"); reqStr(pattern, "pattern"); credGuard(p);
  const o = opts === undefined || opts === null ? {} : A(opts, "peek options");
  const ctx = optInt(o.context, "context", 2, 0, 50);
  const limit = optInt(o.limit, "limit", 20, 1, 500);
  let re;
  try { re = new RegExp(pattern); } catch (e) { throw E("INVALID_ARGUMENT", "pattern is not a valid JS regular expression: " + String((e && e.message) || e), "Fix the pattern string; it is passed to new RegExp(pattern)."); }
  const t = fs.readFileSync(abs(p), "utf8");
  const ls = t.split(NL);
  if (ls.length > 1 && ls[ls.length - 1] === "") ls.pop();
  const hits = [];
  for (let i = 0; i < ls.length && hits.length < limit; i++) if (re.test(ddStrip(ls[i]))) hits.push(i);
  if (hits.length === 0) return "";
  const want = new Set();
  for (const i of hits) for (let j = Math.max(0, i - ctx); j <= Math.min(ls.length - 1, i + ctx); j++) want.add(j);
  const out = [];
  let prev = -1;
  for (const j of [...want].sort((a, b) => a - b)) { if (prev >= 0 && j > prev + 1) out.push("--"); out.push((j + 1) + ": " + ddStrip(ls[j])); prev = j; }
  return out.join(NL);
};

// tools.job: query a background bash started by tools.bash({background:true}); jobs live in the scope dir and
// survive across run_code calls.
tools.job = (a) => {
  A(a, "job"); const id = checkId(reqStr(a.id, "id"));
  const waitMs = optInt(a.wait, "wait", 0, 0, 600000);
  const tailChars = optInt(a.tailChars, "tailChars", 4000, 1, 1 << 20);
  const mf = path.join(bgDir, id + ".json");
  if (!fs.existsSync(mf)) throw E("NOT_FOUND", "job not found: " + id, "Use the id returned by tools.bash({background:true}) or the jobId of a promoted foreground command.");
  const stf = path.join(bgDir, id + ".st");
  const end = Date.now() + waitMs;
  while (!fs.existsSync(stf) && Date.now() < end) sleepMs(100);
  let out = "", err = "";
  try { out = fs.readFileSync(path.join(bgDir, id + ".out"), "utf8"); } catch {}
  try { err = fs.readFileSync(path.join(bgDir, id + ".err"), "utf8"); } catch {}
  const st = bgStatWait(id); // still unreadable: reported as not done yet, never a SyntaxError
  const tail = (s) => s.length <= tailChars ? s : "…[省略 " + (s.length - tailChars) + " 字]…\n" + s.slice(-tailChars);
  const r = { id, done: !!st, code: st ? st.code : null, stdout: tail(out), stderr: tail(err) };
  if (st && st.timedOut) r.timedOut = true;
  return r;
};

// ---------- tools.parallel: concurrent bash (async spawn) ----------
const WD = "(" + (function () { // watchdog: when the runner dies (pipe EOF) kill every still-registered child tree
  const cp = require("child_process"), pids = new Set(); let b = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => { b += d; let i; while ((i = b.indexOf("\n")) >= 0) { const l = b.slice(0, i); b = b.slice(i + 1); const [c, p] = l.split(" "); if (c === "add") pids.add(p); else if (c === "del") pids.delete(p); } });
  process.stdin.on("end", () => {
    for (const p of pids) { try { if (process.platform === "win32") cp.spawnSync("taskkill", ["/pid", p, "/T", "/F"], { windowsHide: true }); else process.kill(-Number(p), "SIGKILL"); } catch {} }
    process.exit(0);
  });
}).toString() + ")()";
let wd = null;
const wdSend = (line) => {
  try {
    if (!wd) { wd = cp.spawn(process.execPath, ["-e", WD], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true, detached: true }); wd.unref(); wd.stdin.on("error", () => {}); }
    wd.stdin.write(line + "\n");
  } catch {}
};
const killTree = (child) => {
  try { if (WIN) cp.spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }); else process.kill(-child.pid, "SIGKILL"); }
  catch { try { child.kill("SIGKILL"); } catch {} }
};
const PAR_MAX_BUF = 256 << 20;
const runOne = (s) => new Promise((resolve) => {
  const outB = [], errB = []; let nOut = 0, nErr = 0, timedOut = false, over = false, settled = false, child = null, fallback = false, force = null;
  const finish = (code) => {
    if (settled) return; settled = true; clearTimeout(timer); clearTimeout(force);
    if (child && child.pid) wdSend("del " + child.pid);
    const r = { code: timedOut || over ? null : code, stdout: Buffer.concat(outB).toString("utf8"), stderr: Buffer.concat(errB).toString("utf8") };
    if (timedOut) r.timedOut = true;
    if (over) r.error = "[OUTPUT_LIMIT] command output exceeded 256MB and was killed";
    resolve(r);
  };
  const start = (useShell) => {
    child = useShell ? cp.spawn(s.command, { shell: true, cwd: s.cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: s.env })
      : cp.spawn(BASH, ["-c", s.command], { cwd: s.cwd, windowsHide: true, detached: !WIN, stdio: ["ignore", "pipe", "pipe"], env: s.env });
    if (child.pid) wdSend("add " + child.pid);
    child.stdout.on("data", (d) => { if (over) return; nOut += d.length; if (nOut > PAR_MAX_BUF) { over = true; killTree(child); } else outB.push(d); });
    child.stderr.on("data", (d) => { if (over) return; nErr += d.length; if (nErr > PAR_MAX_BUF) { over = true; killTree(child); } else errB.push(d); });
    child.on("error", (e) => {
      if (e && e.code === "ENOENT" && !useShell && !fallback) { fallback = true; start(true); return; }
      errB.push(Buffer.from(String((e && e.message) || e))); finish(null);
    });
    child.on("close", (code) => finish(code));
  };
  const timer = setTimeout(() => { timedOut = true; if (child) { killTree(child); force = setTimeout(() => finish(null), 2000); } else finish(null); }, s.timeoutMs);
  start(false);
});
tools.parallel = (calls, opts) => {
  if (!Array.isArray(calls) || !calls.length) throw E("INVALID_ARGUMENT", "calls must be a non-empty array of {command,cwd?,timeoutMs?}", "Pass tools.parallel([{command:'...'}, ...]).");
  if (calls.length > 64) throw E("INVALID_ARGUMENT", "at most 64 calls per parallel (got " + calls.length + ")", "Split into several parallel calls.");
  const o = opts === undefined || opts === null ? {} : A(opts, "parallel options");
  const conc = optInt(o.concurrency, "concurrency", 4, 1, 16);
  const specs = calls.map((c, i) => {
    A(c, "parallel call " + i); reqStr(c.command, "command");
    const timeoutMs = optInt(c.timeoutMs, "timeoutMs", 120000, 1, 3600000);
    let cd = cwd;
    if (c.cwd !== undefined && c.cwd !== null) {
      cd = abs(reqStr(c.cwd, "cwd"));
      let st; try { st = fs.statSync(cd); } catch { throw E("NOT_FOUND", "cwd not found for call " + i + ": " + c.cwd, "Check the cwd of that call."); }
      if (!st.isDirectory()) throw E("INVALID_ARGUMENT", "cwd of call " + i + " is not a directory", "Check the cwd of that call.");
    }
    return { command: c.command, cwd: cd, timeoutMs, env: childEnv(c.env) };
  });
  return new Promise((resolve) => {
    const results = new Array(specs.length); let next = 0, active = 0, done = 0;
    const pump = () => {
      while (active < conc && next < specs.length) {
        const i = next++; active++;
        runOne(specs[i]).then((r) => { results[i] = r; active--; done++; if (done === specs.length) resolve(results); else pump(); });
      }
    };
    pump();
  });
};

// ---------- ripgrep ----------
const SKIP = ["!node_modules", "!target", "!.venv", "!.git", "!.dsh-ops"];
let rgCache;
// The mod's own directory is not exposed to a mod module or to this runner, so the generated hook cannot embed the
// bundle's absolute path (that would bake one machine's layout into the repo). Resolve at runtime instead:
// PTC_RUN_RG, then the path the hook passed explicitly, then the installed bundle (~/.claude/skills/<mod>/bin/rg.exe),
// then PATH. Both the normal and the read-only path (src/broker.js resolves its own, same order) work this way.
const rgCandidates = () => {
  const names = WIN ? ["rg.exe"] : ["rg"];
  const out = [];
  const env = String(process.env.PTC_RUN_RG || "").trim();
  if (env) out.push(env);
  if (input.rg) out.push(input.rg);
  try { out.push(path.join(os.homedir(), ".claude", "skills", "ptc-run", "bin", names[0])); } catch {}
  return out;
};
const rgPath = () => {
  if (rgCache) return rgCache;
  const names = WIN ? ["rg.exe"] : ["rg"];
  for (const p of rgCandidates()) { try { if (p && fs.statSync(p).isFile()) return (rgCache = p); } catch {} }
  for (const d of String(process.env.PATH || process.env.Path || "").split(path.delimiter)) {
    if (!d) continue;
    for (const n of names) { const p = path.join(d, n); try { if (fs.statSync(p).isFile()) return (rgCache = p); } catch {} }
  }
  throw E("RG_UNAVAILABLE", "ripgrep (rg) was not found (PTC_RUN_RG, the bundled bin/rg.exe, or PATH)", "Install ripgrep and put it on PATH, or set PTC_RUN_RG, or use tools.bash with another search command.");
};
const globArgs = (g) => [].concat(g || []).flatMap((x) => ["-g", x]).concat(SKIP.flatMap((x) => ["-g", x]));
// read-only mode: hand the argv to the broker (reqDir/<id>.req) and wait for resDir/<id>.res; exit if the broker is gone
const brokerGone = () => { try { process.kill(input.brokerPid, 0); return false; } catch (e) { return e.code !== "EPERM"; } };
if (RO) setInterval(() => { if (brokerGone()) process.exit(3); }, 500).unref();
let rgSeq = 0;
const brokerRg = (args) => {
  const id = "q" + process.pid + "_" + (++rgSeq) + "_" + crypto.randomBytes(3).toString("hex");
  const reqF = path.join(input.reqDir, id + ".req"), tmp = path.join(input.reqDir, "." + id + ".tmp");
  fs.writeFileSync(tmp, JSON.stringify({ argv: args, cwd })); fs.renameSync(tmp, reqF);
  const resF = path.join(input.resDir, id + ".res"), outF = path.join(input.resDir, id + ".out");
  let wait = 1, last = Date.now();
  while (!fs.existsSync(resF)) {
    sleepMs(wait); if (wait < 4) wait *= 2;
    if (Date.now() - last > 250) { last = Date.now(); if (brokerGone()) process.exit(3); }
  }
  let res;
  try { res = JSON.parse(fs.readFileSync(resF, "utf8")); } finally { try { fs.unlinkSync(reqF); } catch {} }
  if (res.error) throw E(res.error, String(res.message || "rg request failed"), "Read-only mode: rg runs through the broker with a fixed option whitelist.");
  return { status: res.status, stdout: fs.existsSync(outF) ? fs.readFileSync(outF, "utf8") : "", stderr: res.stderr || "", error: res.errorCode ? { code: res.errorCode } : undefined };
};
const execRg = (args) => RO ? brokerRg(args) : cp.spawnSync(rgPath(), args, { cwd, encoding: "utf8", maxBuffer: 1024 << 20, timeout: 300000 });
const runRg = (args, rootAbs, soft) => { // soft: return null instead of throwing when rg rejects the pattern
  if (soft) {
    if (rootAbs !== undefined && !fs.existsSync(rootAbs)) throw E("NOT_FOUND", "search path not found: " + rel(rootAbs), "Check the 'path' argument.");
    const s = execRg(args);
    if (s.error) { if (s.error.code === "ENOENT") throw E("RG_UNAVAILABLE", "cannot execute rg", "Install ripgrep and put it on PATH."); throw E("OUTPUT_LIMIT", "rg failed: " + s.error.code, "Narrow 'path' or 'glob'."); }
    return s.status === 2 && !s.stdout ? null : (s.stdout || "");
  }
  if (rootAbs !== undefined && !fs.existsSync(rootAbs)) throw E("NOT_FOUND", "search path not found: " + rel(rootAbs), "Check the 'path' argument.");
  const r = execRg(args);
  if (r.error) {
    if (r.error.code === "ENOENT") throw E("RG_UNAVAILABLE", "cannot execute rg", "Install ripgrep and put it on PATH.");
    throw E("OUTPUT_LIMIT", "rg failed: " + r.error.code, "Narrow 'path' or 'glob'.");
  }
  if (r.status === 2 && /regex|parse error|error parsing|unclosed|unrecognized|unopened/i.test(r.stderr || "")) {
    throw E("INVALID_ARGUMENT", "invalid pattern: " + String(r.stderr).split(NL).filter(Boolean).slice(0, 3).join(" | ").slice(0, 400), "Fix the regex (Rust regex syntax: no lookaround/backreferences).");
  }
  return r.stdout || "";
};
const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const paginate = (all, offset, limit) => {
  const items = all.slice(offset, offset + limit);
  const next = offset + items.length;
  const more = next < all.length;
  return { items, total: all.length, complete: !more, nextOffset: more ? next : null };
};
const pathOf = (o) => o.text !== undefined ? o.text : Buffer.from(o.bytes, "base64").toString("utf8");
const CRLF_END = /\r?\n$/;

tools.glob = guard((a = {}) => {
  A(a, "glob");
  const { pattern, path: root, sort = "path", details = false } = a;
  if (sort !== "path" && sort !== "modified") throw E("INVALID_ARGUMENT", "sort must be 'path' or 'modified'", "Use sort:'path' or sort:'modified'.");
  const offset = optInt(a.offset, "offset", 0, 0, 1e9), limit = optInt(a.limit, "limit", 5000, 1, 1e6);
  credGuard(root || ".");
  const rootAbs = abs(root || ".");
  const out = runRg(["--files", "--null", ...globArgs(pattern), rootAbs], rootAbs);
  let files = out.split("\0").map((s) => s.replace(/^\r?\n/, "")).filter(Boolean).filter((f) => !credFast(f)).map((f) => rel(f));
  const st = (f) => { try { return fs.statSync(abs(f)); } catch { return null; } };
  let stats = null;
  if (sort === "modified") {
    stats = new Map(files.map((f) => [f, st(f)]));
    files.sort((x, y) => ((stats.get(y) ? stats.get(y).mtimeMs : 0) - (stats.get(x) ? stats.get(x).mtimeMs : 0)) || cmp(x, y));
  } else files.sort(cmp);
  const pg = paginate(files, offset, limit);
  if (details) pg.items = pg.items.map((f) => { const s = stats ? stats.get(f) : st(f); return { path: f, size: s ? s.size : null, mtime: s ? s.mtime.toISOString() : null }; });
  return pg;
});

tools.grep = guard((a) => {
  A(a, "grep");
  const { pattern, path: root, glob, ignoreCase = false, outputMode = "content", multiline = false } = a;
  reqStr(pattern, "pattern");
  if (!["content", "files_with_matches", "count"].includes(outputMode)) throw E("INVALID_ARGUMENT", "outputMode must be content|files_with_matches|count", "Fix outputMode.");
  const before = optInt(a.before, "before", 0, 0, 100), after = optInt(a.after, "after", 0, 0, 100);
  const offset = optInt(a.offset, "offset", 0, 0, 1e9), limit = optInt(a.limit !== undefined ? a.limit : a.max, "limit", 500, 1, 1e6);
  credGuard(root || ".");
  const rootAbs = abs(root || ".");
  const base = ["--max-filesize", "2M", ...globArgs(glob)];
  if (ignoreCase) base.push("-i");
  if (multiline) base.push("-U");
  if (outputMode === "files_with_matches") {
    const out = runRg(["-l", "--null", ...base, "-e", pattern, rootAbs], rootAbs);
    return paginate(out.split("\0").map((s) => s.replace(/^\r?\n/, "")).filter(Boolean).filter((f) => !credFast(f)).map(rel).sort(cmp), offset, limit);
  }
  if (outputMode === "count") {
    const out = runRg(["-c", "-H", "--null", ...base, "-e", pattern, rootAbs], rootAbs);
    const rows = [];
    for (const l of out.split(NL)) { const i = l.lastIndexOf("\0"); if (i < 0) continue; if (credFast(l.slice(0, i))) continue; rows.push({ file: rel(l.slice(0, i)), count: Number(l.slice(i + 1)) }); }
    rows.sort((x, y) => cmp(x.file, y.file));
    const pg = paginate(rows, offset, limit);
    pg.matchingLines = rows.reduce((s, r) => s + r.count, 0);
    return pg;
  }
  // content: consume everything, group per file, sort by file for stable paging
  const args = ["--json", ...base];
  if (before) args.push("-B", String(before));
  if (after) args.push("-A", String(after));
  args.push("-e", pattern, rootAbs);
  const out = runRg(args, rootAbs);
  const blocks = []; let cur = null, total = 0;
  for (const l of out.split(NL)) {
    if (l.startsWith('{"type":"match"')) { if (cur) { cur.rows.push(l); cur.m++; total++; } }
    else if (l.startsWith('{"type":"context"')) { if (cur) cur.rows.push(l); }
    else if (l.startsWith('{"type":"begin"')) { const pf = pathOf(JSON.parse(l).data.path); if (credFast(pf)) cur = null; else { cur = { file: rel(pf), rows: [], m: 0 }; blocks.push(cur); } }
  }
  blocks.sort((x, y) => cmp(x.file, y.file));
  const items = [];
  let idx = 0;
  const end = offset + limit;
  for (const b of blocks) {
    const lo = idx, hi = idx + b.m;
    idx = hi;
    if (hi <= offset || lo >= end) continue;
    const ent = []; const picked = []; let mi = lo;
    for (const raw of b.rows) {
      const d = JSON.parse(raw).data;
      const isMatch = raw.startsWith('{"type":"match"');
      const e = { file: b.file, line: d.line_number, text: pathOf(d.lines).replace(CRLF_END, "").slice(0, 300) };
      if (isMatch) {
        const inWin = mi >= offset && mi < end; mi++;
        if (inWin) { e.end = e.line + (pathOf(d.lines).replace(CRLF_END, "").split(NL).length - 1); picked.push(e); ent.push(e); }
      } else { e.context = true; ent.push(e); }
    }
    for (const e of ent) {
      if (e.context) {
        if (!picked.some((m) => (e.line >= m.line - before && e.line < m.line) || (e.line > m.end && e.line <= m.end + after))) continue;
      }
      items.push(e);
    }
    for (const m of picked) delete m.end;
  }
  const more = offset + limit < total;
  return { items, total, complete: !more, nextOffset: more ? offset + limit : null };
});

// loosen a JS pattern into a superset-safe pattern for the file finder
const looseForFinder = (pattern) => {
  let pat = "", inClass = false, needsPcre = false, needsScan = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\") {
      const n = pattern[i + 1]; i++;
      if (n === undefined) { pat += c; break; }
      if ("WDS".includes(n)) needsScan = true;
      if (n === "k") needsPcre = true;
      if (!inClass && (n === "b" || n === "B")) continue;
      if (!inClass && n >= "1" && n <= "9") needsPcre = true;
      pat += c + n; continue;
    }
    if (inClass) { if (c === "]") inClass = false; pat += c; continue; }
    if (c === "[") { inClass = true; pat += c; continue; }
    if (c === "(" && pattern[i + 1] === "?") {
      const t = pattern.slice(i + 2, i + 4);
      if (/^[=!]/.test(t) || /^<[=!]/.test(t)) { needsPcre = true; if (t[0] === "!" || t === "<!") needsScan = true; }
    }
    if (c === "^" || c === "$") continue;
    pat += c;
  }
  return { pat, needsPcre, needsScan };
};
tools.replace = guard((a) => {
  markCall("replace", a);
  A(a, "replace");
  const { pattern, replacement, path: root, glob, flags = "", dryRun = false } = a;
  let expRev = null;
  if (a.expectedRevision !== undefined && a.expectedRevision !== null) {
    const m = a.expectedRevision;
    if (typeof m !== "object" || Array.isArray(m)) throw E("INVALID_ARGUMENT", "expectedRevision must be an object mapping path -> revision", "Pass {path: revision} using values from tools.revision.");
    expRev = new Map();
    for (const k of Object.keys(m)) {
      if (typeof m[k] !== "string" || m[k] === "") throw E("INVALID_ARGUMENT", "expectedRevision[" + k + "] must be a non-empty string", "Pass the value returned by tools.revision.");
      expRev.set(revKey(k), m[k]);
    }
  }
  reqStr(pattern, "pattern");
  if (typeof replacement !== "string") throw E("INVALID_ARGUMENT", "replacement must be a string", "Use JS replacement syntax ($1, $&).");
  if (typeof flags !== "string" || !/^[dgimsuvy]*$/.test(flags)) throw E("INVALID_ARGUMENT", "flags must be JS RegExp flags", "Use a subset of dgimsuvy.");
  const maxRep = optInt(a.maxReplacements, "maxReplacements", 100000, 1, 1e9);
  let re;
  try { re = new RegExp(pattern, flags.includes("g") ? flags : flags + "g"); } catch (e) { throw E("INVALID_ARGUMENT", "invalid regex: " + e.message, "Fix the JS regular expression."); }
  // The finder must never miss a file the JS regex would hit (superset), because replacement semantics are JS's.
  // Zero-width assertions (^ $ \b \B) are dropped for the finder (a looser pattern only adds candidates); \W \D \S and
  // negative lookaround cannot be loosened safely and go to a full scan; lookaround / backrefs use PCRE2 (rg -P).
  const ls = looseForFinder(pattern);
  const inline = ["i", "m", "s"].filter((f) => flags.includes(f)).join("");
  const rgPattern = (inline ? "(?" + inline + ")" : "") + ls.pat;
  credGuard(root || ".");
  const rootAbs = abs(root || ".");
  const parse = (o) => o.split("\0").map((s) => s.replace(/^\r?\n/, "")).filter(Boolean).sort(cmp);
  let finder = "scan", files = null;
  if (!ls.needsScan) {
    const o = runRg(["-l", "--null", "-U", ...(ls.needsPcre ? ["-P"] : []), "--max-filesize", "2M", ...globArgs(glob), "-e", rgPattern, rootAbs], rootAbs, true);
    if (o !== null) { files = parse(o); finder = ls.needsPcre ? "pcre2" : "rg"; }
  }
  if (files === null) files = parse(runRg(["--files", "--null", "--max-filesize", "2M", ...globArgs(glob), rootAbs], rootAbs));
  files = files.filter((f) => !credFast(f));
  // phase 1: compute every new content in memory
  const found = []; const skipped = []; let matches = 0, changed = 0;
  for (const f of files) {
    let buf; try { buf = fs.readFileSync(f); } catch (e) { if (finder === "scan") continue; throw e; }
    if (finder === "scan" && buf.subarray(0, 8000).includes(0)) continue;
    const text = buf.toString("utf8");
    let n = 0; const offs = []; text.replace(re, (...m) => { n++; const o = m.find((v, k) => k > 0 && typeof v === "number"); offs.push(o); return m[0]; });
    if (!n) continue;
    if (!Buffer.from(text, "utf8").equals(buf)) { skipped.push(rel(f)); continue; }
    matches += n;
    if (matches > maxRep) throw E("OUTPUT_LIMIT", "more than maxReplacements (" + maxRep + ") matches; nothing was written", "Narrow the pattern/path/glob or raise maxReplacements.");
    const nt = text.replace(re, replacement), diff = nt !== text;
    if (diff) capWrite(Buffer.byteLength(nt), "replace of " + rel(f));
    if (diff) changed++;
    found.push({ f, n, lines: lineNosAt(text, offs), mtime: fs.statSync(f).mtimeMs, nt: diff ? nt : null, buf: diff ? buf : null });
  }
  countCheck(a.expect, matches, "expect", "the searched files");
  const items = found.map((x) => ({ file: rel(x.f), count: x.n, lines: x.lines.slice(0, 50) }));
  // phase 2: STALE-check every file to be written, then write; on any failure restore the already written files
  if (!dryRun) {
    const todo = found.filter((x) => x.nt !== null);
    const writeAll = () => {
      for (const x of todo) {
        let m; try { m = fs.statSync(x.f).mtimeMs; } catch { m = -1; }
        if (m !== x.mtime) throw E("STALE", "file changed during replace: " + rel(x.f) + " (nothing was written)", "Re-run tools.replace.", { rolledBack: false, written: [] });
        const want = expRev ? expRev.get(revKey(x.f)) : undefined;
        if (want !== undefined && revOf(x.f) !== want) throw E("STALE", "revision mismatch for " + rel(x.f) + ": expected " + want + ", current " + revOf(x.f) + " (nothing was written)", "Re-read the file with tools.read and get the current revision with tools.revision.", { rolledBack: false, written: [] });
      }
      const written = []; let cur = null;
      try {
        for (const x of todo) { cur = x; atomicWrite(x.f, x.nt); written.push(x); }
      } catch (e) {
        const pe = sysErr(e), restored = [], restoreFailed = [];
        for (const w of written.slice().reverse()) { try { atomicWrite(w.f, w.buf); restored.push(rel(w.f)); } catch { restoreFailed.push(rel(w.f)); } }
        const rolledBack = restoreFailed.length === 0;
        throw E(rolledBack ? (pe.code || "RESULT_UNKNOWN") : "RESULT_UNKNOWN",
          "write failed at " + rel(cur.f) + " (" + String(pe.message).replace(/^\[\w+\]\s*/, "") + "); " + (rolledBack ? "rolledBack=true, restored " + restored.length + " file(s)" : "rolledBack=false, could not restore: " + restoreFailed.join(", ")),
          rolledBack ? "No files were changed; fix the cause (locked/read-only file?) and re-run." : "Inspect the files listed in restoreFailed; they hold the new content.",
          { rolledBack, restored, restoreFailed, failedFile: rel(cur.f) });
      }
      for (const x of todo) { try { readState[x.f] = fs.statSync(x.f).mtimeMs; } catch {} }
      for (const x of todo) noteWrite("replace", rel(x.f), x.n, x.lines);
    };
    // With expectedRevision this is one guarded multi-file write: every lock is taken (in sorted order, so two
    // callers cannot deadlock) before the revision checks, and released however the write ends.
    if (expRev) withFileLocks(todo.map((x) => x.f), writeAll); else writeAll();
  }
  const res = { files: found.length, matches, changed, items, dryRun: !!dryRun, finder };
  if (skipped.length) res.skipped = skipped;
  return res;
});

// ---------- ref store ----------
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const checkId = (id) => { if (typeof id !== "string" || !ID_RE.test(id)) throw E("INVALID_ARGUMENT", "invalid ref id", "Pass the id returned by ref.put / detailsRef."); return id; };
const refFile = (id) => path.join(dir, id + ".json");
const jobFile = (id) => path.join(jobsDir, id + ".json");
const newId = (p) => p + Date.now().toString(36) + crypto.randomBytes(3).toString("hex");
// Named JSON values (ref.store / ref.load): one file per key in the same scope dir as refs, prefixed "kv-" so it
// never looks like a generated ref id (those start with "r"/"j"). The startup sweep matches *.json, so a stored value
// lives 24h like a ref.
const KV_KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const KV_MAX_BYTES = 8 * 1024 * 1024;
const kvFile = (key) => path.join(dir, "kv-" + key + ".json");
const checkKey = (key) => { if (typeof key !== "string" || !KV_KEY_RE.test(key)) throw E("INVALID_ARGUMENT", "invalid ref.store/ref.load key", "Use 1-64 characters from A-Za-z0-9_.- as the key."); return key; };
const ENVELOPE = 96;
const pageRows = (rows, offset, limit, maxBytes, extra) => {
  const total = rows.length, items = [];
  let used = ENVELOPE;
  const end = Math.min(total, offset + limit);
  for (let i = offset; i < end; i++) {
    const b = Buffer.byteLength(JSON.stringify(rows[i] === undefined ? null : rows[i])) + 1;
    if (used + b > maxBytes) {
      if (!items.length) throw E("OUTPUT_LIMIT", "row " + i + " needs " + b + " bytes, over maxBytes " + maxBytes, "Raise maxBytes or select fewer fields: ref.page(id,{offset:" + i + ",limit:1,fields:[...]}).", { row: i, bytes: b });
      break;
    }
    items.push(rows[i]); used += b;
  }
  const next = offset + items.length;
  const nextOffset = next < total ? next : null;
  return Object.assign({ total, offset, items, nextOffset, complete: nextOffset === null, omitted: Math.max(0, end - offset - items.length) }, extra || {});
};
const ref = {
  put: guard((value) => {
    const s = JSON.stringify(value);
    if (s === undefined) throw E("INVALID_ARGUMENT", "value is not JSON-serializable", "Pass JSON data.");
    const id = newId("r");
    const f = refFile(id), t = tmpName(f);
    fs.writeFileSync(t, s); renameRetry(t, f);
    return id;
  }),
  page: guard((id, o = {}) => {
    checkId(id); A(o, "ref.page");
    const { fields, equals } = o;
    const offset = optInt(o.offset, "offset", 0, 0, 1e12), limit = optInt(o.limit, "limit", 50, 1, 1e6), maxBytes = optInt(o.maxBytes, "maxBytes", 16384, 128, 64 << 20);
    let isJob = false, f = refFile(id);
    if (!fs.existsSync(f)) { f = jobFile(id); isJob = true; }
    let raw;
    try { raw = fs.readFileSync(f, "utf8"); } catch (e) { if (e.code === "ENOENT") throw E("NOT_FOUND", "ref not found or expired: " + id, "Refs live 24h per session; re-create the data."); throw e; }
    let v = JSON.parse(raw);
    if (typeof v === "string") {
      let n = Math.min(limit * 100, v.length - offset);
      if (n < 0) n = 0;
      let text = v.slice(offset, offset + n);
      while (text.length > 1 && Buffer.byteLength(JSON.stringify(text)) + ENVELOPE > maxBytes) text = text.slice(0, Math.floor(text.length / 2));
      const next = offset + text.length;
      return { total: v.length, offset, text, nextOffset: next < v.length ? next : null, complete: next >= v.length, omitted: 0 };
    }
    let extra;
    if (isJob || (v && !Array.isArray(v) && Array.isArray(v.items) && v.kind === "job")) { extra = { job: { id: v.id, status: v.status, root: v.root } }; v = v.items; }
    if (!Array.isArray(v)) return v;
    if (equals) v = v.filter((r) => Object.keys(equals).every((k) => r && r[k] === equals[k]));
    if (fields) v = v.map((r) => r && typeof r === "object" ? Object.fromEntries(fields.map((k) => [k, r[k]])) : r);
    return pageRows(v, offset, limit, maxBytes, extra);
  }),
  text: guard((id, o = {}) => {
    checkId(id); A(o, "ref.text");
    const from = optInt(o.from, "from", 0, 0, 1e12);
    const to = o.to === undefined || o.to === null ? undefined : optInt(o.to, "to", 0, 0, 1e12);
    let f = refFile(id);
    if (!fs.existsSync(f)) f = jobFile(id);
    let raw;
    try { raw = fs.readFileSync(f, "utf8"); } catch (e) { if (e.code === "ENOENT") throw E("NOT_FOUND", "ref not found or expired: " + id, "Refs live 24h per session; re-create the data."); throw e; }
    let s;
    try { const v = JSON.parse(raw); s = typeof v === "string" ? v : JSON.stringify(v); } catch { s = raw; }
    return to === undefined ? s.slice(from) : s.slice(from, to);
  }),
  release: guard((id) => {
    checkId(id);
    if (!fs.existsSync(refFile(id)) && fs.existsSync(jobFile(id))) throw E("POLICY_DENIED", "job logs are read-only", "Job logs are kept for recovery; just stop using the id.");
    try { fs.unlinkSync(refFile(id)); return true; } catch { return false; }
  }),
  // Named values a later run_code needs again. Same dir and lifetime as refs; atomic overwrite, so a concurrent reader
  // never sees a half-written value. Read-only mode keeps ref.load and refuses ref.store (store writes a file).
  store: guard((key, value) => {
    if (RO) throw E("POLICY_DENIED", "ref.store is disabled in read-only mode", "This run_code is read-only: use read, glob, grep and ref.*; report the change or command instead of making it.");
    checkKey(key);
    let s;
    try { s = JSON.stringify(value); } catch (e) { throw E("INVALID_ARGUMENT", "value is not JSON-serializable: " + String((e && e.message) || e), "Pass plain JSON data (no cycles, BigInt or functions)."); }
    if (s === undefined) throw E("INVALID_ARGUMENT", "value is not JSON-serializable", "Pass JSON data.");
    const bytes = Buffer.byteLength(s);
    if (bytes > KV_MAX_BYTES) throw E("OUTPUT_LIMIT", "value is " + bytes + " bytes, over the " + (KV_MAX_BYTES / 1048576) + " MiB ref.store limit (" + KV_MAX_BYTES + " bytes); nothing was written", "Store a ref id instead (ref.put) and keep that, or store less data.");
    atomicWrite(kvFile(key), s);
    return { key, bytes };
  }),
  // Missing or expired (24h sweep) -> undefined, never an error: a later run_code just stores it again.
  load: guard((key) => {
    checkKey(key);
    let raw;
    try { raw = fs.readFileSync(kvFile(key), "utf8"); } catch (e) { if (e.code === "ENOENT") return undefined; throw e; }
    try { return JSON.parse(raw); } catch { return undefined; }
  }),
};
ref.del = ref.release;

// ---------- batch (copy / move / remove) ----------
const MAX_OPS = 512;
const WINDEV = /^(con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$)(\..*)?$/i;
const normRel = (p, what) => {
  if (typeof p !== "string" || p === "") throw E("INVALID_ARGUMENT", what + " must be a non-empty string", "Use a root-relative forward-slash path.");
  if (/[\u0000-\u001f]/.test(p)) throw E("INVALID_ARGUMENT", what + " contains control characters", "Remove control characters.");
  if (p.includes("\\")) throw E("INVALID_ARGUMENT", what + " contains a backslash", "Use forward slashes.");
  if (p.startsWith("/") || /^[A-Za-z]:/.test(p)) throw E("POLICY_DENIED", what + " must be relative to root, not absolute: " + p, "Use a root-relative path.");
  if (p.includes(":")) throw E("INVALID_ARGUMENT", what + " contains ':' (device/stream names are rejected): " + p, "Remove the ':' part.");
  if (/[<>"|?*]/.test(p)) throw E("INVALID_ARGUMENT", what + " contains a reserved character", "Remove < > \" | ? *.");
  const segs = p.split("/");
  for (const s of segs) {
    if (s === "") throw E("INVALID_ARGUMENT", what + " has an empty segment or trailing slash: " + p, "Use a/b/c without trailing or doubled slashes.");
    if (s === ".") throw E("INVALID_ARGUMENT", what + " contains '.': " + p, "Remove '.' segments.");
    if (s === "..") throw E("POLICY_DENIED", what + " escapes the root with '..': " + p, "Stay inside root.");
    if (/[. ]$/.test(s)) throw E("INVALID_ARGUMENT", what + " segment ends with '.' or space: " + p, "Rename the segment.");
    if (WINDEV.test(s)) throw E("INVALID_ARGUMENT", what + " contains a Windows device name: " + p, "Avoid CON/PRN/AUX/NUL/COMn/LPTn.");
  }
  return segs;
};
const keyOf = (segs) => { const k = segs.join("/"); return WIN || process.platform === "darwin" ? k.toLowerCase() : k; };
const under = (a, b) => a === b || a.startsWith(b + "/");
const overlap = (a, b) => under(a, b) || under(b, a);
const akey = (root, segs) => keyOf([root.split(path.sep).join("/").replace(/[\/]+$/, ""), ...segs]); // absolute comparison key (works across roots)
const lst = (p) => { try { return fs.lstatSync(p); } catch (e) { if (e.code === "ENOENT" || e.code === "ENOTDIR") return null; throw e; } };
const sha256File = (p) => {
  const h = crypto.createHash("sha256"), fd = fs.openSync(p, "r"), buf = Buffer.allocUnsafe(1 << 20);
  try { let n; while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n)); } finally { fs.closeSync(fd); }
  return h.digest("hex");
};
// snapshot: metadata digest (content=false) or sha256 content/tree digest (content=true); rejects links and special files
const snapshot = (p, content) => {
  if (credFast(p)) throw E("POLICY_DENIED", "credential path refused: " + rel(p), "Credential files are not copied or moved through these tools.");
  const st = fs.lstatSync(p);
  if (st.isSymbolicLink()) throw E("POLICY_DENIED", "contains a symbolic link or junction: " + rel(p), "Links are not copied or moved; remove them from the tree or operate on real files.");
  if (st.isFile()) return content ? "f:" + sha256File(p) : "f:" + st.size + ":" + Math.floor(st.mtimeMs);
  if (st.isDirectory()) {
    const h = crypto.createHash("sha256");
    for (const n of fs.readdirSync(p).sort()) h.update(n + "\0" + snapshot(path.join(p, n), content) + NL);
    return "d:" + h.digest("hex");
  }
  throw E("POLICY_DENIED", "special file (not a regular file or directory): " + rel(p), "Only regular files and directories are supported.");
};
const copyTree = (src, dst) => {
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink() || !(st.isFile() || st.isDirectory())) throw E("POLICY_DENIED", "unsupported entry: " + rel(src), "Only regular files and directories are supported.");
  if (st.isDirectory()) { fs.mkdirSync(dst); for (const n of fs.readdirSync(src)) copyTree(path.join(src, n), path.join(dst, n)); }
  else copyFileSynced(src, dst, st);
};
// copy one file: exclusive create, data flushed to disk (fsync) before returning; mode and times are carried over
const copyFileSynced = (src, dst, st) => {
  const buf = Buffer.allocUnsafe(1 << 20);
  const i = fs.openSync(src, "r");
  let o;
  try {
    o = fs.openSync(dst, "wx");
    let n; while ((n = fs.readSync(i, buf, 0, buf.length, null)) > 0) { let w = 0; while (w < n) w += fs.writeSync(o, buf, w, n - w); }
    fs.fsyncSync(o);
  } finally { if (o !== undefined) fs.closeSync(o); fs.closeSync(i); }
  try { fs.chmodSync(dst, st.mode & 0o777); } catch {}
  try { fs.utimesSync(dst, st.atime, st.mtime); } catch {}
};
// Windows read-only files are never deleted implicitly (libuv would silently clear the attribute and delete them)
const unlinkFile = (p, st, force) => { // force: our own staging files only
  if (force && st && (st.mode & 0o200) === 0) { try { fs.chmodSync(p, 0o666); } catch {} }
  else if (WIN && st && (st.mode & 0o200) === 0) throw E("POLICY_DENIED", "file has the read-only attribute: " + rel(p), "Clear it first (attrib -R) if deletion is intended.");
  withRetry(() => fs.unlinkSync(p));
};
const removeTree = (p, prog, force) => { // prog.n counts removed entries, so callers can tell "failed, nothing removed" from "partially removed"
  const st = fs.lstatSync(p);
  if (st.isSymbolicLink()) { try { withRetry(() => fs.unlinkSync(p)); } catch (e) { try { fs.rmdirSync(p); } catch { throw e; } } if (prog) prog.n++; return; }
  if (st.isDirectory()) { for (const n of fs.readdirSync(p)) removeTree(path.join(p, n), prog, force); withRetry(() => fs.rmdirSync(p)); }
  else unlinkFile(p, st, force);
  if (prog) prog.n++;
};
const tagged = (e, effect) => { const x = sysErr(e); try { x.effect = effect; } catch {} return x; };

const resolveRoot = (root) => {
  credGuard(root || ".");
  const r = path.resolve(cwd, root || ".");
  let st; try { st = fs.statSync(r); } catch { throw E("NOT_FOUND", "root not found: " + r, "Check root."); }
  if (!st.isDirectory()) throw E("INVALID_ARGUMENT", "root is not a directory", "Check root.");
  return fs.realpathSync(r);
};
const checkParents = (root, segs, what) => {
  for (let i = 1; i < segs.length; i++) {
    const p = path.join(root, ...segs.slice(0, i)), st = lst(p);
    if (!st) throw E("NOT_FOUND", what + " parent directory does not exist: " + segs.slice(0, i).join("/"), what === "destination" ? "Destination parents must already exist; create them first (tools.bash mkdir)." : "Check the source path.");
    if (st.isSymbolicLink()) throw E("POLICY_DENIED", what + " path passes through a symbolic link or junction: " + segs.slice(0, i).join("/"), "Linked ancestors are never traversed.");
    if (!st.isDirectory()) throw E("INVALID_ARGUMENT", what + " ancestor is not a directory: " + segs.slice(0, i).join("/"), "Fix the path.");
  }
};
// validates one operation against the filesystem; returns {sk, dk, observed}
const preflightOne = (it, roots, protect) => { // roots = {s: source root, d: destination root}; protect = absolute keys
  if (it === null || typeof it !== "object") throw E("INVALID_ARGUMENT", "operation must be an object", "Use {op,path,to?}.");
  const op = it.op;
  if (!["copy", "move", "remove"].includes(op)) throw E("INVALID_ARGUMENT", "op must be copy|move|remove", "Fix op.");
  const s = normRel(it.path, "path");
  let d = null;
  if (op === "remove") { if (it.to !== undefined && it.to !== null) throw E("INVALID_ARGUMENT", "remove does not take 'to'", "Drop 'to'."); }
  else { if (it.to === undefined || it.to === null) throw E("INVALID_ARGUMENT", op + " requires 'to'", "Add 'to'."); d = normRel(it.to, "to"); }
  const sk = akey(roots.s, s), dk = d ? akey(roots.d, d) : null;
  for (const pk of protect) if (overlap(sk, pk) || (dk && overlap(dk, pk))) throw E("POLICY_DENIED", "touches protected path '" + pk + "'", "Remove the operation or change protect.");
  checkParents(roots.s, s, "source");
  credGuard(path.join(roots.s, ...s));
  if (d) credGuard(path.join(roots.d, ...d));
  const sp = path.join(roots.s, ...s), sst = lst(sp);
  if (!sst) throw E("NOT_FOUND", "source does not exist: " + it.path, "Check the path.");
  let observed;
  if (sst.isSymbolicLink()) {
    if (op !== "remove") throw E("POLICY_DENIED", "source is a symbolic link or junction: " + it.path, "Links are not copied or moved; remove can unlink the link itself.");
    observed = "link";
  } else observed = op === "remove" ? (sst.isDirectory() ? "d" : "f") : snapshot(sp, false);
  if (d) {
    checkParents(roots.d, d, "destination");
    if (dk !== sk && under(dk, sk)) throw E("INVALID_ARGUMENT", "destination is inside the source (cyclic): " + it.to, "Choose a destination outside the source.");
    if (lst(path.join(roots.d, ...d))) throw E("EXISTS", "destination already exists: " + it.to, "Batch never overwrites; pick another destination or remove it first.");
  }
  return { sk, dk, op, observed };
};
const crossCheck = (list) => { // list: [{i, op, sk, dk}] ; returns Map index -> message
  const bad = new Map();
  for (let x = 0; x < list.length; x++) for (let y = x + 1; y < list.length; y++) {
    const a = list[x], b = list[y];
    let why = null;
    if (a.dk && b.dk && overlap(a.dk, b.dk)) why = "destination overlaps destination of operation " + a.i;
    else if (a.dk && overlap(a.dk, b.sk)) why = "source overlaps destination of operation " + a.i;
    else if (b.dk && overlap(b.dk, a.sk)) why = "destination overlaps source of operation " + a.i;
    else if (overlap(a.sk, b.sk) && (a.op !== "copy" || b.op !== "copy")) why = "source overlaps source of operation " + a.i;
    if (why && !bad.has(b.i)) bad.set(b.i, why);
  }
  return bad;
};

const saveJob = (job) => {
  job.updatedAt = new Date().toISOString();
  const c = { done: 0, failed: 0, unknown: 0, pending: 0 };
  for (const it of job.items) c[it.state === "completed" ? "done" : it.state]++;
  job.status = c.done === job.items.length ? "completed" : c.done === 0 && !c.failed && !c.unknown ? "planned" : c.done > 0 ? "partial" : "failed";
  atomicWrite(jobFile(job.id), JSON.stringify(job));
};
const loadJob = (id) => {
  checkId(id);
  let raw; try { raw = fs.readFileSync(jobFile(id), "utf8"); } catch (e) { if (e.code === "ENOENT") throw E("NOT_FOUND", "job not found: " + id, "Use tools.batch({action:'list'}) to see jobs in this session."); throw e; }
  return JSON.parse(raw);
};
const summary = (job) => {
  const c = { done: 0, failed: 0, unknown: 0, pending: 0 };
  for (const it of job.items) c[it.state === "completed" ? "done" : it.state]++;
  const r = { id: job.id, status: job.status, done: c.done, failed: c.failed, unknown: c.unknown, pending: c.pending, total: job.items.length, detailsRef: job.id };
  const bad = job.items.filter((it) => it.state === "failed" || it.state === "unknown").slice(0, 5);
  if (bad.length) r.errors = bad.map((it) => ({ index: it.index, op: it.op, path: it.path, state: it.state, error: it.error }));
  return r;
};
const lockFile = (id) => path.join(jobsDir, id + ".lock");
const acquire = (id) => {
  const f = lockFile(id);
  for (let k = 0; k < 2; k++) {
    try { fs.writeFileSync(f, String(process.pid), { flag: "wx" }); return; } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let pid = 0; try { pid = Number(fs.readFileSync(f, "utf8")); } catch {}
      let alive = false; if (pid && pid !== process.pid) { try { process.kill(pid, 0); alive = true; } catch (er) { alive = er.code === "EPERM"; } }
      if (alive) throw E("POLICY_DENIED", "job " + id + " is being executed by another process (pid " + pid + ")", "Wait for it to finish, then resume.");
      try { fs.unlinkSync(f); } catch {}
    }
  }
  throw E("POLICY_DENIED", "cannot lock job " + id, "Retry.");
};
const release = (id) => { try { fs.unlinkSync(lockFile(id)); } catch {} };

const segsOf = (it) => [normRel(it.path, "path"), it.to ? normRel(it.to, "to") : null];
const postcondition = (roots, it) => {
  try {
    const [s, d] = segsOf(it), sp = path.join(roots.s, ...s), dp = d && path.join(roots.d, ...d);
    if (it.op === "remove") return !lst(sp);
    if (it.op === "copy") return !!lst(sp) && !!lst(dp) && snapshot(sp, true) === snapshot(dp, true);
    const dst = lst(dp);
    if (lst(sp) || !dst) return false;
    return it.observed ? (it.observed[0] === (dst.isDirectory() ? "d" : "f")) : true;
  } catch { return false; }
};
const tmpRelOf = (job, it) => { const segs = normRel(it.to, "to"); return segs.slice(0, -1).concat(".ptc-tmp-" + job.id + "-" + it.index).join("/"); };
const tmpPathOf = (roots, it) => path.join(roots.d, ...normRel(it.tmp, "tmp"));
// Copies and cross-device moves never write the final name directly: data goes to a journaled staging name next to the
// destination (fsync + sha256/tree verification), then a same-volume rename publishes it, then the source is removed.
const execItem = (roots, it, job) => {
  const [s, d] = segsOf(it), sp = path.join(roots.s, ...s), dp = d && path.join(roots.d, ...d);
  if (it.op === "remove") { const prog = { n: 0 }; try { removeTree(sp, prog); } catch (e) { const pe = sysErr(e); if (prog.n) pe.message += " (partially removed: " + prog.n + " entries already deleted; remove is idempotent, resume continues it)"; throw tagged(pe, "none"); } if (lst(sp)) throw tagged(E("RESULT_UNKNOWN", "source still present after remove", "Inspect the path."), "maybe"); return; }
  if (lst(dp)) throw tagged(E("EXISTS", "destination already exists: " + it.to, "Pick another destination."), "none");
  const tp = tmpPathOf(roots, it);
  const dropTmp = () => { try { if (lst(tp)) removeTree(tp, undefined, true); } catch {} return !lst(tp); };
  const stagedCopy = () => {
    if (!dropTmp()) throw tagged(E("RESULT_UNKNOWN", "cannot clear leftover staging path " + it.tmp, "Remove it manually, then resume."), "none");
    it.stage = "copying"; if (job) saveJob(job);
    try { copyTree(sp, tp); } catch (e) { throw tagged(e, dropTmp() ? "none" : "maybe"); }
    let ok = false; try { ok = snapshot(sp, true) === snapshot(tp, true); } catch {}
    if (!ok) throw tagged(E("STALE", "copy verification failed (source changed or copy differs)", "Retry with a new batch."), dropTmp() ? "none" : "maybe");
    if (lst(dp)) { dropTmp(); throw tagged(E("EXISTS", "destination appeared during copy: " + it.to, "Pick another destination."), "none"); }
    try { withRetry(() => fs.renameSync(tp, dp)); } catch (e) { throw tagged(e, dropTmp() ? "none" : "maybe"); }
    it.stage = "placed"; if (job) saveJob(job);
  };
  if (it.op === "copy") return stagedCopy();
  try { withRetry(() => fs.renameSync(sp, dp)); } catch (e) {
    if (e.code !== "EXDEV") throw tagged(e, "none");
    stagedCopy();
    try { removeTree(sp, undefined, true); } catch (er) { throw tagged(er, "maybe"); }
    return;
  }
  if (lst(sp) || !lst(dp)) throw tagged(E("RESULT_UNKNOWN", "move postcondition not met", "Inspect source and destination."), "maybe");
};
// resume of an "unknown" item: verify post-conditions; only a journaled staging copy that never reached its final name is redone
const resumeUnknown = (roots, it) => {
  const dropTmp = () => { try { const tp = tmpPathOf(roots, it); if (lst(tp)) removeTree(tp, undefined, true); } catch {} };
  const fail = (m) => { it.code = "RESULT_UNKNOWN"; it.error = "[RESULT_UNKNOWN] " + m; return "unknown"; };
  if (postcondition(roots, it)) { if (it.tmp) dropTmp(); return "completed"; }
  if (it.op !== "remove" && it.tmp) {
    const [s, d] = segsOf(it), sp = path.join(roots.s, ...s), dp = path.join(roots.d, ...d), tp = tmpPathOf(roots, it);
    const hasSp = !!lst(sp), hasDp = !!lst(dp), hasTp = !!lst(tp);
    if (it.op === "move" && hasSp && hasDp && !hasTp) { // copy was published, source not yet removed: finish without copying again
      let same = false; try { same = snapshot(sp, true) === snapshot(dp, true); } catch {}
      if (!same) return fail("destination and source differ after an interrupted move; not retried. Inspect both paths.");
      try { removeTree(sp, undefined, true); } catch (e) { return fail("verified copy exists at the destination but the source could not be removed: " + String(sysErr(e).message)); }
      return lst(sp) ? fail("source still present after remove") : "completed";
    }
    if (hasSp && !hasDp && (hasTp || it.stage === "copying")) { // interrupted before publishing: nothing visible happened, redo it
      try { if (hasTp) removeTree(tp, undefined, true); } catch (e) { return fail("cannot clear leftover staging path " + it.tmp + ": " + String(sysErr(e).message)); }
      return lst(tp) ? fail("cannot clear leftover staging path " + it.tmp) : "pending";
    }
  }
  return fail("postcondition not met; not retried. Inspect the paths and plan a new batch if needed.");
};
const runItems = (job, roots, idxs) => {
  for (const i of idxs) {
    const it = job.items[i];
    it.state = "unknown"; delete it.error; delete it.code; delete it.stage; it.startedAt = new Date().toISOString();
    if (it.op !== "remove") it.tmp = tmpRelOf(job, it); // journaled before anything is written
    saveJob(job);
    try { execItem(roots, it, job); it.state = "completed"; delete it.startedAt; delete it.stage; delete it.tmp; saveJob(job);
      try { const segs = segsOf(it); if (it.op === "remove") noteWrite("batch", rel(path.join(roots.s, ...segs[0]))); else { noteWrite("batch", rel(path.join(roots.d, ...segs[1]))); if (it.op === "move") noteWrite("batch", rel(path.join(roots.s, ...segs[0]))); } } catch {}
    }
    catch (e) {
      const pe = sysErr(e);
      it.state = pe.effect === "none" ? "failed" : "unknown";
      it.code = pe.effect === "none" ? (pe.code || "RESULT_UNKNOWN") : "RESULT_UNKNOWN";
      it.error = pe.effect === "none" ? String(pe.message) : "[RESULT_UNKNOWN] " + String(pe.message) + " (partial effects possible; inspect before retrying)";
      if (pe.effect === "none") delete it.stage;
      saveJob(job);
      return;
    }
  }
};
const preflightJob = (job, roots, idxs) => { // returns true if all ok; marks failed items
  const protect = []; // protect paths are root-relative; applied under both roots
  for (const p of job.protect) for (const r of new Set([roots.s, roots.d])) protect.push(akey(r, normRel(p, "protect")));
  const ok = []; let all = true;
  for (const i of idxs) {
    const it = job.items[i];
    try {
      const r = preflightOne(it, roots, protect);
      if (it.observed && it.observed !== r.observed && it.op !== "remove") throw E("STALE", "source changed since it was planned: " + it.path, "Create a new plan.");
      it.observed = r.observed; ok.push({ i, op: r.op, sk: r.sk, dk: r.dk });
      if (it.state === "failed") { it.state = "pending"; delete it.error; delete it.code; }
    } catch (e) { const pe = sysErr(e); all = false; it.state = "failed"; it.code = pe.code || "INVALID_ARGUMENT"; it.error = String(pe.message); }
  }
  for (const [i, why] of crossCheck(ok)) { all = false; const it = job.items[i]; it.state = "failed"; it.code = "INVALID_ARGUMENT"; it.error = "[INVALID_ARGUMENT] " + why; }
  return all;
};

tools.batch = guard((a) => {
  markCall("batch", a);
  A(a, "batch");
  const { action, operations, protect = [], root, toRoot, id } = a;
  if (action === "list") {
    const rows = fs.readdirSync(jobsDir).filter((n) => n.endsWith(".json")).map((n) => { const p = path.join(jobsDir, n); try { const j = JSON.parse(fs.readFileSync(p, "utf8")); return { id: j.id, status: j.status, total: j.items.length, updatedAt: j.updatedAt }; } catch { return null; } }).filter(Boolean).sort((x, y) => cmp(y.updatedAt, x.updatedAt));
    const offset = optInt(a.offset, "offset", 0, 0, 1e9), limit = optInt(a.limit, "limit", 20, 1, 1000);
    const pg = paginate(rows, offset, limit);
    return { items: pg.items, total: pg.total, complete: pg.complete, nextOffset: pg.nextOffset, jobs: pg.items };
  }
  if (!["plan", "run", "resume"].includes(action)) throw E("INVALID_ARGUMENT", "action must be plan|run|resume", "Fix action.");
  if (action === "resume") {
    if (operations !== undefined || a.protect !== undefined || root !== undefined || toRoot !== undefined) throw E("INVALID_ARGUMENT", "resume accepts only id", "Use tools.batch({action:'resume', id}); root/toRoot/protect/operations come from the stored plan.");
    reqStr(id, "id");
    const job = loadJob(id);
    acquire(id);
    try {
      const roots = { s: resolveRoot(job.root), d: job.toRoot ? resolveRoot(job.toRoot) : null }; roots.d = roots.d || roots.s;
      for (const it of job.items) if (it.state === "unknown") {
        const r = resumeUnknown(roots, it);
        if (r === "completed") { it.state = "completed"; delete it.error; delete it.code; delete it.startedAt; delete it.stage; delete it.tmp; }
        else if (r === "pending") { it.state = "pending"; delete it.error; delete it.code; delete it.startedAt; delete it.stage; }
      }
      const todo = job.items.map((it, i) => i).filter((i) => job.items[i].state === "pending" || job.items[i].state === "failed");
      if (todo.length && preflightJob(job, roots, todo)) runItems(job, roots, todo);
      saveJob(job);
    } finally { release(id); }
    return summary(job);
  }
  if (id !== undefined) throw E("INVALID_ARGUMENT", action + " does not take id", action === "run" ? "run needs operations; use resume with an id to execute a plan." : "plan needs operations.");
  if (!Array.isArray(operations) || !operations.length) throw E("INVALID_ARGUMENT", "operations must be a non-empty array", "Pass operations:[{op,path,to?}].");
  if (operations.length > MAX_OPS) throw E("INVALID_ARGUMENT", "at most " + MAX_OPS + " operations per batch (got " + operations.length + ")", "Split into several batches.");
  if (!Array.isArray(protect) || protect.some((p) => typeof p !== "string")) throw E("INVALID_ARGUMENT", "protect must be a string array", "Pass root-relative paths.");
  if (toRoot !== undefined && toRoot !== null && (typeof toRoot !== "string" || toRoot === "")) throw E("INVALID_ARGUMENT", "toRoot must be a non-empty string", "Pass a directory path (absolute or relative to cwd).");
  const rootAbs = resolveRoot(root);
  const hasTo = typeof toRoot === "string";
  const roots = { s: rootAbs, d: hasTo ? resolveRoot(toRoot) : rootAbs };
  protect.forEach((p) => normRel(p, "protect"));
  const job = { version: 1, kind: "job", id: newId("j"), scope, root: rootAbs, toRoot: hasTo ? roots.d : undefined, protect: protect.slice(), createdAt: new Date().toISOString(), items: operations.map((o, i) => ({ index: i, op: o && o.op, path: o && o.path, to: o && o.to != null ? o.to : undefined, state: "pending" })) };
  const all = job.items.map((x, i) => i);
  const okAll = preflightJob(job, roots, all);
  saveJob(job);
  if (okAll && action === "run") { acquire(job.id); try { runItems(job, roots, all); } finally { release(job.id); } }
  return summary(job);
});

// ---------- DSH-compatible bindings (read/write/edit/glob/grep/bash/job_output, plus test) ----------
// Same names, parameters and return shapes as DeepSeek's DSH tools. They live in tools.dsh always; when the
// caller sets input.dsh (delegate ptc-only: PTC_RUN_SDK_IN_PROMPT=1) they also take over the top-level
// names read/write/edit/glob/grep/bash, because the system prompt there declares those names with DSH shapes.
// The legacy shapes keep their names otherwise (main session).
class ToolCallError extends Error {
  constructor(toolName, message) { super(message); this.name = "ToolCallError"; this.toolName = toolName; }
}
const DSH_READ_LIMIT = 2000, DSH_LINE_CAP = 2000, DSH_GLOB_MAX = 1000, DSH_GREP_MAX = 200, DSH_OUT_TAIL = 30000;
// PTC_RUN_DSH_READ_LIMIT (passed as input.dshReadLimit): a positive integer that becomes the default read limit for
// calls that pass no limit. Unset => exactly the old behaviour (2000). An explicit limit keeps its own 2000-line cap.
const DSH_READ_DEFAULT = Number.isInteger(input.dshReadLimit) && input.dshReadLimit > 0 ? input.dshReadLimit : DSH_READ_LIMIT;
const DSH_READ_LIMITED = Number.isInteger(input.dshReadLimit) && input.dshReadLimit > 0;
const dshArgs = (name, a) => { if (a === null || typeof a !== "object" || Array.isArray(a)) throw E("INVALID_ARGUMENT", name + " expects one object argument", "Pass an object, e.g. tools." + name + "({...})."); return a; };
const dshStr = (v, n) => { if (typeof v !== "string" || v === "") throw E("INVALID_ARGUMENT", n + " must be a non-empty string", "Fix '" + n + "'."); return v; };
const dshOptInt = (v, n, min) => { if (v === undefined || v === null) return undefined; if (typeof v !== "number" || !Number.isFinite(v) || v < min) throw E("INVALID_ARGUMENT", n + " must be a number >= " + min, "Fix '" + n + "'."); return Math.floor(v); };
const dshWrap = (name, fn) => async (a) => {
  try { return fn(dshArgs(name, a === undefined ? {} : a)); }
  catch (e) {
    const pe = sysErr(e);
    throw new ToolCallError(name, String((pe && pe.message) || pe) + (pe && pe.nextAction ? " (" + pe.nextAction + ")" : ""));
  }
};
const dsh = {};
dsh.read = dshWrap("read", (a) => {
  const p = dshStr(a.file_path, "file_path"); credGuard(p);
  const explicit = dshOptInt(a.limit, "limit", 1);
  const off = dshOptInt(a.offset, "offset", 1) || 1, lim = explicit === undefined ? DSH_READ_DEFAULT : explicit;
  const f = abs(p), st = fs.statSync(f);
  if (st.isDirectory()) throw E("INVALID_ARGUMENT", "path is a directory: " + p, "Use glob to list files.");
  const t = fs.readFileSync(f, "utf8");
  readState[f] = st.mtimeMs;
  const all = t.split(/\r?\n/);
  if (all.length > 1 && all[all.length - 1] === "") all.pop();
  const lines = all.slice(off - 1, off - 1 + lim).map((s, i) => ({ number: off + i, text: s.length > DSH_LINE_CAP ? s.slice(0, DSH_LINE_CAP) + "...[line truncated]" : s }));
  const r = { path: rel(f), offset: off, lines, totalLines: all.length };
  const range = all.slice(off - 1, off - 1 + lim).map(ddStrip);
  const end = off - 1 + lines.length;
  if (explicit === undefined && DSH_READ_LIMITED && end < all.length) {
    r.more = "lines " + off + "-" + end + " of " + all.length + " shown; read with offset=" + (end + 1) + " for more";
    // Also as a last pseudo-line, so code that only prints lines still shows the cut. kind:"notice" and number:null
    // mark it as not being part of the file; real lines never carry kind.
    lines.push({ number: null, kind: "notice", text: "... [" + (all.length - end) + " more lines not shown; file has " + all.length + " lines; read with offset=" + (end + 1) + "]" });
  }
  // text: the same lines as "N: text" (a notice line has no number). Non-enumerable so JSON.stringify / console.log
  // output is unchanged (no doubled payload).
  Object.defineProperty(r, "text", { get() { return lines.map((l) => (l.kind ? l.text : l.number + ": " + l.text)).join(NL); }, enumerable: false });
  // content: only the file's real lines, joined with \n (no notice, no line numbers), so it can be parsed or edited.
  Object.defineProperty(r, "content", { get() { return lines.filter((l) => !l.kind).map((l) => l.text).join(NL); }, enumerable: false });
  // The result is always the real one; if the program prints r.text back unchanged, the output scan may elide it.
  if (range.length > 0) {
    const h = ddHash(t);
    ddNoteRead(f, off, range, all.length, h, a.fresh === true, false);
    ddNoteRead(f, off, range, all.length, h, a.fresh === true, true); // r.text prints "N: text"
  }
  return r;
});
dsh.write = dshWrap("write", (a) => {
  markCall("write", a); const p = dshStr(a.file_path, "file_path");
  if (typeof a.content !== "string") throw E("INVALID_ARGUMENT", "content must be a string", "Pass content as a string.");
  capWrite(Buffer.byteLength(a.content), "write of " + p);
  credGuard(p);
  const f = abs(p); let before = null;
  try { before = fs.readFileSync(f, "utf8"); } catch (e) { if (e.code !== "ENOENT") throw e; }
  fs.mkdirSync(path.dirname(f), { recursive: true });
  atomicWrite(f, a.content);
  try { readState[f] = fs.statSync(f).mtimeMs; } catch {}
  noteWrite("write", rel(f));
  return { path: rel(f), operation: before === null ? "create" : "update", before, after: a.content };
});
dsh.edit = dshWrap("edit", (a) => {
  markCall("edit", a); const p = dshStr(a.file_path, "file_path"); credGuard(p);
  if (typeof a.old_string !== "string" || a.old_string === "") throw E("INVALID_ARGUMENT", "old_string must be a non-empty string", "Pass the exact text to replace.");
  if (typeof a.new_string !== "string") throw E("INVALID_ARGUMENT", "new_string must be a string", "Pass the replacement text (empty string deletes).");
  const f = abs(p), before = fs.readFileSync(f, "utf8");
  const m = crlfMatch(before, a.old_string, a.new_string), o = m.old, nn = m.nw;
  const n = before.split(o).length - 1;
  if (n === 0) throw E("NOT_FOUND", "old_string not found in " + p, "Re-read the file and copy the exact text.");
  countCheck(a.expected_count, n, "expected_count", p);
  if (n > 1 && a.replace_all !== true) throw E("NOT_UNIQUE", "old_string matches " + n + " places in " + p, "Add context to make it unique, or set replace_all to true (with expected_count).");
  const lines = a.replace_all === true ? lineNosOf(before, o) : lineNosOf(before, o).slice(0, 1);
  const after = a.replace_all === true ? before.split(o).join(nn) : before.replace(o, () => nn);
  capWrite(Buffer.byteLength(after), "edit of " + p);
  atomicWrite(f, after);
  try { readState[f] = fs.statSync(f).mtimeMs; } catch {}
  noteWrite("edit", rel(f), lines.length, lines);
  return { path: rel(f), replaced: lines.length, lines, before, after };
});
const VCS = ["!.git", "!.hg", "!.svn"].flatMap((x) => ["-g", x]);
dsh.glob = dshWrap("glob", (a) => {
  const pattern = dshStr(a.pattern, "pattern"), root = a.path === undefined ? "." : dshStr(a.path, "path");
  credGuard(root);
  const rootAbs = abs(root);
  const out = runRg(["--files", "--null", "--hidden", "--no-ignore", "-g", pattern, ...VCS, rootAbs], rootAbs);
  const files = out.split("\0").map((s) => s.replace(/^\r?\n/, "")).filter(Boolean).filter((f) => !credFast(f));
  const withT = files.map((f) => { let m = 0; try { m = fs.statSync(f).mtimeMs; } catch {} return [f, m]; });
  withT.sort((x, y) => (y[1] - x[1]) || cmp(x[0], y[0]));
  const r = { root: rel(rootAbs) === "" ? "." : rel(rootAbs), paths: withT.slice(0, DSH_GLOB_MAX).map((x) => rel(x[0])) };
  if (withT.length > DSH_GLOB_MAX) { r.truncated = true; r.total = withT.length; }
  return r;
});
dsh.grep = dshWrap("grep", (a) => {
  const pattern = dshStr(a.pattern, "pattern"), root = a.path === undefined ? "." : dshStr(a.path, "path");
  credGuard(root);
  const rootAbs = abs(root);
  const args = ["--json", "--max-filesize", "2M", ...VCS];
  if (a.include !== undefined) args.push("-g", dshStr(a.include, "include"));
  args.push("-e", pattern, rootAbs);
  const out = runRg(args, rootAbs);
  const matches = []; let total = 0;
  for (const l of out.split(NL)) {
    if (!l.startsWith('{"type":"match"')) continue;
    const d = JSON.parse(l).data, pf = pathOf(d.path);
    if (credFast(pf)) continue;
    total++;
    matches.push({ path: rel(pf), lineNumber: d.line_number, line: pathOf(d.lines).replace(CRLF_END, "").slice(0, 500) });
  }
  matches.sort((x, y) => cmp(x.path, y.path) || x.lineNumber - y.lineNumber);
  const r = { matches: matches.slice(0, DSH_GREP_MAX) };
  if (total > DSH_GREP_MAX) { r.truncated = true; r.total = total; }
  return r;
});
// background jobs: one detached node wrapper per command; state lives in files so later run_code calls can read it
const BG_WRAP = 'const fs=require("fs"),cp=require("child_process");const [id,d,cmd,cwd,bash]=process.argv.slice(1);' +
  'const f=d+"/"+id+".out",stf=d+"/"+id+".st";const done=(code,sig,timedOut)=>{try{if(!fs.existsSync(stf)){const j=JSON.stringify({code:code,sig:sig,timedOut:!!timedOut,t:Date.now()}),tmp=stf+".tmp";try{fs.writeFileSync(tmp,j);fs.renameSync(tmp,stf)}catch{try{fs.unlinkSync(tmp)}catch{};fs.writeFileSync(stf,j)}}}catch{};process.exit(0)};' +
  'const c=cp.spawn(bash,["-c",cmd],{cwd:cwd,stdio:["ignore","pipe","pipe"],windowsHide:true});const w=b=>fs.appendFileSync(f,b);c.stdout.on("data",w);c.stderr.on("data",w);' +
  'c.on("close",(code,sig)=>done(code,sig,false));c.on("error",e=>{fs.appendFileSync(f,String(e));done(null,"error")});' +
  'const t=setTimeout(()=>{try{if(process.platform==="win32")cp.spawnSync("taskkill",["/pid",String(c.pid),"/T","/F"],{windowsHide:true});else c.kill("SIGKILL")}catch{};done(null,"timeout",true)},' + BG_MAX_MS + ');if(t.unref)t.unref();';
const spillTail = (s) => {
  if (s.length <= DSH_OUT_TAIL) return { text: s, truncated: false };
  const f = path.join(os.tmpdir(), "ptc-bash-" + crypto.randomBytes(4).toString("hex") + ".txt");
  fs.writeFileSync(f, s);
  return { text: s.slice(-DSH_OUT_TAIL), truncated: true, spillPath: f };
};
// Foreground wrapper for the dsh dialect: .out/.err stay separate (the foreground result needs both) and .mix holds
// stdout+stderr interleaved, which is what job_output reads for a promoted job (the same merged view as BG_WRAP).
const BG_WRAP_D = 'const fs=require("fs"),cp=require("child_process");const [id,d,cmd,cwd,bash]=process.argv.slice(1);' +
  'const stf=d+"/"+id+".st";const done=(code,sig,timedOut)=>{try{if(!fs.existsSync(stf)){const j=JSON.stringify({code:code,sig:sig,timedOut:!!timedOut,t:Date.now()}),tmp=stf+".tmp";try{fs.writeFileSync(tmp,j);fs.renameSync(tmp,stf)}catch{try{fs.unlinkSync(tmp)}catch{};fs.writeFileSync(stf,j)}}}catch{};process.exit(0)};' +
  'const c=cp.spawn(bash,["-c",cmd],{cwd:cwd,stdio:["ignore","pipe","pipe"],windowsHide:true});const w=(e,b)=>{try{fs.appendFileSync(d+"/"+id+e,b)}catch{}};' +
  'c.stdout.on("data",b=>{w(".out",b);w(".mix",b)});c.stderr.on("data",b=>{w(".err",b);w(".mix",b)});' +
  'c.on("close",(code,sig)=>done(code,sig,false));c.on("error",e=>{w(".err",String(e));w(".mix",String(e));done(null,"error")});' +
  'const t=setTimeout(()=>{try{if(process.platform==="win32")cp.spawnSync("taskkill",["/pid",String(c.pid),"/T","/F"],{windowsHide:true});else c.kill("SIGKILL")}catch{};done(null,"timeout",true)},' + BG_MAX_MS + ');if(t.unref)t.unref();';
const startDshJob = (a, c, wrap, split) => {
  fs.mkdirSync(bgDir, { recursive: true });
  const id = newId("d");
  const meta = { id, kind: "bash", label: a.description, startedAt: Date.now(), deadlineAt: Date.now() + BG_MAX_MS, read: 0 };
  if (split) meta.mixed = true;
  fs.writeFileSync(path.join(bgDir, id + ".json"), JSON.stringify(meta));
  fs.writeFileSync(path.join(bgDir, id + ".out"), "");
  if (split) { fs.writeFileSync(path.join(bgDir, id + ".err"), ""); fs.writeFileSync(path.join(bgDir, id + ".mix"), ""); }
  const ch = cp.spawn(process.execPath, ["-e", wrap, id, bgDir, a.command, c, BASH], { detached: true, stdio: "ignore", windowsHide: true, env: childEnv(a.env) });
  ch.unref();
  return id;
};
dsh.bash = dshWrap("bash", (a) => {
  dshStr(a.command, "command"); dshStr(a.description, "description");
  if (a.promote !== undefined && typeof a.promote !== "boolean") throw E("INVALID_ARGUMENT", "promote must be a boolean", "Pass promote:false to kill the command on timeout; the default promotes it to a background task.");
  const c = a.workdir === undefined ? cwd : abs(dshStr(a.workdir, "workdir"));
  if (a.run_in_background === true) return { kind: "background", taskId: startDshJob(a, c, BG_WRAP, false) };
  const timeoutMs = dshOptInt(a.timeoutMs, "timeoutMs", 1) || 120000;
  if (a.promote === false) {
    const r = legacyBash({ command: a.command, cwd: c, timeoutMs, env: a.env, promote: false });
    return { kind: "foreground", exitCode: r.code === undefined ? null : r.code, signal: null, timedOut: !!r.timedOut, aborted: false, timeoutMs, stdout: spillTail(String(r.stdout || "")), stderr: spillTail(String(r.stderr || "")) };
  }
  const id = startDshJob(a, c, BG_WRAP_D, true);
  const how = waitJob(id, timeoutMs, BG_SYNC_MAX);
  if (how === "overflow") { killJobTree(id); throw E("OUTPUT_LIMIT", "command output exceeded 256MB", "Redirect output to a file or filter it in the command."); }
  const st = how === "done" ? bgStatWait(id) : null;
  const res = { kind: "foreground", exitCode: st ? st.code : null, signal: null, timedOut: !st || !!st.timedOut, aborted: false, timeoutMs, stdout: spillTail(bgText(id, ".out")), stderr: spillTail(bgText(id, ".err")) };
  if (!st || st.timedOut) { res.promoted = true; res.taskId = id; } // still running (or hit the 2h cap): read it with job_output
  else dropJob(id);
  return res;
});
// tools.test: run a test command through the bash path and return a compact summary instead of the raw stream.
// Parsing is conservative: status comes from the exit code first, counts only from explicit summary lines, and an
// unrecognised framework stays "unknown" with a tail (never an error).
const TEST_TAIL_LINES = 40, TEST_DETAIL_LINES = 15, TEST_DEFAULT_MS = 300000;
const lastLines = (s, n) => { const a = String(s).replace(/\r/g, "").split(NL); while (a.length && a[a.length - 1] === "") a.pop(); return a.slice(-n).join(NL); };
const detailAfter = (ls, i) => {
  const out = [];
  for (let j = i + 1; j < ls.length && out.length < TEST_DETAIL_LINES; j++) {
    const l = ls[j];
    if (/^\s*(not ok \d|ok \d|# |FAIL\s|× |● |PASS\s|✖ |ℹ )/.test(l)) break;
    if (!l.trim()) { if (out.length) break; continue; }
    if (/^\s*(---|\.\.\.)\s*$/.test(l) || /^\s*(duration_ms|type|location|failureType|code|stack|\.\.\.)\s*:/.test(l)) continue;
    out.push(l.trim());
  }
  return out.join(NL);
};
const dedupeFailures = (fs) => {
  const m = new Map();
  for (const f of fs) { const e = m.get(f.name); if (!e) m.set(f.name, f); else if (!e.detail && f.detail) e.detail = f.detail; }
  return [...m.values()];
};
const countsFrom = (s) => {
  const c = {}, re = /(\d+)\s+(passed|failed|errors?|skipped|todo)\b/g; let m;
  while ((m = re.exec(s))) { if (m[2] === "todo") continue; const k = m[2].startsWith("error") ? "errors" : m[2]; c[k] = (c[k] || 0) + Number(m[1]); }
  return c;
};
const parsePytest = (out) => {
  const ls = out.split(/\r?\n/); let counts = null;
  for (const l of ls) {
    if (/\d+ (?:passed|failed|errors?|skipped)\b/.test(l) && (/\bin \d+(?:\.\d+)?s/.test(l) || /^\s*=+.*=+\s*$/.test(l))) {
      const c = countsFrom(l); if (Object.keys(c).length) counts = c;
    }
  }
  const sec = new Map(); let cur = null;
  for (const l of ls) {
    const h = l.match(/^_+\s+(.+?)\s+_+$/);
    if (h) { cur = h[1].trim(); sec.set(cur, []); continue; }
    if (!cur) continue;
    const e = l.match(/^E\s+(.*)$/);
    if (e) { if (sec.get(cur).length < TEST_DETAIL_LINES) sec.get(cur).push(e[1]); }
    else if (/^=+\s.*=+\s*$/.test(l) || /^FAILED\s/.test(l)) cur = null;
  }
  const failures = [];
  for (const l of ls) {
    const m = l.match(/^FAILED\s+(\S+)(?:\s+-\s+(.*))?$/);
    if (!m) continue;
    const d = sec.get(m[1].split("::").pop());
    failures.push({ name: m[1], detail: d && d.length ? d.join(NL) : (m[2] || "").trim() });
  }
  if (!failures.length) for (const [n, d] of sec) if (d.length) failures.push({ name: n, detail: d.join(NL) });
  return counts || failures.length ? { counts: counts || undefined, failures } : null;
};
const parseNodeTest = (out) => {
  const ls = out.split(/\r?\n/), counts = {}; let found = false;
  for (const l of ls) {
    // TAP ("# pass 1") and the spec reporter ("ℹ pass 1", the default when stdout is a pipe on recent Node).
    const m = l.match(/^[#ℹ]\s*(pass|fail|skipped)\s+(\d+)\s*$/);
    if (m) { found = true; counts[m[1] === "pass" ? "passed" : m[1] === "fail" ? "failed" : "skipped"] = Number(m[2]); }
  }
  const failures = [];
  for (let i = 0; i < ls.length; i++) {
    const m = ls[i].match(/^\s*not ok \d+ - (.+)$/);
    if (m) failures.push({ name: m[1].trim(), detail: detailAfter(ls, i) });
  }
  let spec = false;
  for (let i = 0; i < ls.length; i++) {
    if (/failing tests:/.test(ls[i])) { spec = true; continue; }
    if (!spec) continue;
    const m = ls[i].match(/^\s*✖\s+(.+?)(?:\s+\([\d.]+m?s\))?\s*$/);
    if (m) failures.push({ name: m[1].trim(), detail: detailAfter(ls, i) });
  }
  return found || failures.length ? { counts: Object.keys(counts).length ? counts : undefined, failures } : null;
};
const parseJsTest = (out) => {
  const ls = out.split(/\r?\n/); let counts = null;
  for (const l of ls) {
    const m = l.match(/^\s*Tests:\s+(.+)$/) || l.match(/^\s*Tests\s{2,}(.+)$/);
    if (!m) continue;
    const c = countsFrom(m[1]); if (Object.keys(c).length) counts = c;
  }
  const fail = [], cases = [];
  for (let i = 0; i < ls.length; i++) {
    let m = ls[i].match(/^\s*FAIL\s+(.+)$/);
    if (m) { fail.push({ name: m[1].trim(), detail: detailAfter(ls, i) }); continue; }
    m = ls[i].match(/^\s*[×●]\s+(.+)$/);
    if (m) cases.push({ name: m[1].trim().replace(/\s+\d+(?:\.\d+)?m?s$/, ""), detail: detailAfter(ls, i) });
  }
  const failures = fail.length ? fail : cases; // vitest repeats each failure as "× name"; prefer the "FAIL path > name" line
  return counts || failures.length ? { counts: counts || undefined, failures } : null;
};
// msys-style workdirs ("/c/x", "/tmp/..."): convert before spawning. /tmp is resolved with cygpath when available;
// otherwise the caller gets an explicit error instead of a confusing ENOENT.
const msysWorkdir = (w) => {
  if (!WIN || typeof w !== "string" || w.charAt(0) !== "/") return w;
  const m = /^\/([A-Za-z])(?:\/(.*))?$/.exec(w);
  if (m) return m[1].toUpperCase() + ":/" + (m[2] || "");
  if (/^\/tmp(?:\/|$)/.test(w)) {
    let out = "";
    try { const r = cp.spawnSync(BASH, ["-c", 'cygpath -w -- "$1"', "x", w], { encoding: "utf8", timeout: 5000, windowsHide: true }); if (!r.error && r.status === 0) out = String(r.stdout || "").trim(); } catch {}
    if (out) return out;
    throw E("INVALID_ARGUMENT", "workdir is an MSYS path that cannot be converted: " + w, "Pass a Windows path (e.g. C:/...) or a path relative to the working directory.");
  }
  return w;
};
dsh.test = dshWrap("test", (a) => {
  const command = dshStr(a.command, "command");
  const timeoutMs = dshOptInt(a.timeoutMs, "timeoutMs", 1) || TEST_DEFAULT_MS;
  const maxFailures = a.maxFailures === undefined ? 10 : dshOptInt(a.maxFailures, "maxFailures", 0);
  const outputPath = path.join(os.tmpdir(), "ptc-test-" + crypto.randomBytes(4).toString("hex") + ".txt");
  const finish = (res) => {
    res.outputPath = outputPath;
    // Compatibility alias: readable as fullOutput, but non-enumerable so JSON.stringify only shows outputPath.
    Object.defineProperty(res, "fullOutput", { get() { return res.outputPath; }, enumerable: false, configurable: true });
    return res;
  };
  const startError = (msg) => { try { fs.writeFileSync(outputPath, ""); } catch {} return finish({ status: "error", exitCode: null, failures: [], error: msg, tail: "(no output)" }); };
  let c = cwd;
  try {
    if (a.workdir !== undefined) c = abs(msysWorkdir(dshStr(a.workdir, "workdir")));
    if (!fs.statSync(c).isDirectory()) return startError("workdir is not a directory: " + c);
  } catch (e) {
    return startError(String((e && e.message) || e));
  }
  const r = legacyBash({ command, cwd: c, timeoutMs, promote: false });
  const out = String(r.stdout || "") + (r.stderr ? NL + String(r.stderr) : "");
  try { fs.writeFileSync(outputPath, out); } catch {}
  const p = parsePytest(out) || parseNodeTest(out) || parseJsTest(out) || { counts: undefined, failures: [] };
  const counts = p.counts, failures = dedupeFailures(p.failures);
  const exitCode = r.code === undefined ? null : r.code;
  let status, error;
  if (r.timedOut) status = "timeout";
  else if (r.error) { status = "error"; error = "command failed to start: " + r.error; }
  else if (exitCode === 0) status = "passed";
  else if (failures.length || (counts && (counts.failed > 0 || counts.errors > 0))) status = counts && counts.errors > 0 && !counts.failed && !failures.length ? "error" : "failed";
  else status = "unknown";
  // No output means the command never produced a parseable result: report an error, never a bare unknown.
  if (status === "unknown" && !out.trim()) { status = "error"; error = "command produced no output (exit code " + exitCode + ")"; }
  if (status === "error" && !error) error = "test command reported errors";
  const res = { status, exitCode };
  if (error) res.error = error;
  if (counts && Object.keys(counts).length) res.counts = counts;
  res.failures = failures.slice(0, maxFailures);
  if (status === "unknown" || status === "error" || (status === "failed" && !res.failures.length)) res.tail = lastLines(out, TEST_TAIL_LINES) || "(no output)";
  return finish(res);
});
dsh.job_output = dshWrap("job_output", (a) => {
  const id = checkId(dshStr(a.job_id, "job_id"));
  const mf = path.join(bgDir, id + ".json");
  if (!fs.existsSync(mf)) throw E("NOT_FOUND", "job not found: " + id, "Use the job id returned by bash with run_in_background.");
  const meta = JSON.parse(fs.readFileSync(mf, "utf8"));
  const stf = path.join(bgDir, id + ".st");
  const t = dshOptInt(a.timeout_ms, "timeout_ms", 0);
  const waitMs = Math.min(t === undefined ? 30000 : t, 100000);
  if (a.wait === true) { const end = Date.now() + waitMs; while (!fs.existsSync(stf) && Date.now() < end) sleepMs(100); }
  const buf = fs.readFileSync(path.join(bgDir, id + (meta.mixed ? ".mix" : ".out")));
  const text = buf.subarray(meta.read).toString("utf8");
  meta.read = buf.length; fs.writeFileSync(mf, JSON.stringify(meta));
  const job = { id, kind: meta.kind, label: meta.label, status: "running", startedAt: meta.startedAt };
  const s = bgStatWait(id);
  if (s) {
    job.status = s.code === 0 ? "completed" : s.sig ? "killed" : "failed";
    job.detail = "exit code " + s.code; job.finishedAt = s.t;
  }
  return { text, job };
});
// tools.fetch: async (the only async legacy tool) web fetch for batch reading of pages and raw source files.
// Works in read-only mode too: the Node permission model restricts the filesystem, not the network.
// {url} -> one result object; {urls:[...]} -> results in order, fetched concurrently. Network errors never throw:
// they come back as {ok:false, error}. HTML is reduced to text unless raw:true; github.com blob links are rewritten
// to raw.githubusercontent.com. Text over maxChars is cut and the full text is saved in ref (field ref).
const FETCH_MAX_BYTES = 20 << 20;
const htmlText = (h) => h
  .replace(/<(script|style|noscript|svg|head)\b[\s\S]*?<\/\1>/gi, "")
  .replace(/<!--[\s\S]*?-->/g, "")
  .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/pre|\/section|\/article)\b[^>]*>/gi, NL)
  .replace(/<li\b[^>]*>/gi, "- ")
  .replace(/<[^>]+>/g, "")
  .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(+d)).replace(/&#x([0-9a-f]+);/gi, (m, x) => String.fromCodePoint(parseInt(x, 16)))
  .replace(/&amp;/g, "&")
  .replace(/[ \t]+\n/g, NL).replace(/\n{3,}/g, NL + NL).trim();
const rawGithub = (u) => {
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/(.+)$/.exec(u);
  return m ? "https://raw.githubusercontent.com/" + m[1] + "/" + m[2] + "/" + m[3] : u;
};
tools.fetch = async (a) => {
  A(a, "fetch");
  const many = a.urls !== undefined;
  if (many && a.url !== undefined) throw E("INVALID_ARGUMENT", "pass url or urls, not both", "Use urls:[...] for a batch.");
  const list = many ? a.urls : [a.url];
  if (!Array.isArray(list) || list.length === 0 || list.length > 50) throw E("INVALID_ARGUMENT", "urls must be a non-empty array of at most 50 URLs", "Split larger batches.");
  for (const u of list) if (typeof u !== "string" || !/^https?:\/\//i.test(u)) throw E("INVALID_ARGUMENT", "not an http(s) URL: " + String(u), "Pass absolute http:// or https:// URLs.");
  const maxChars = optInt(a.maxChars, "maxChars", 20000, 100, 200000);
  const timeoutMs = optInt(a.timeoutMs, "timeoutMs", 30000, 1000, 120000);
  const conc = optInt(a.concurrency, "concurrency", 6, 1, 16);
  const raw = a.raw === true;
  const one = async (u0) => {
    const u = rawGithub(u0);
    const ac = new AbortController(), t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await fetch(u, { signal: ac.signal, redirect: "follow", headers: { "user-agent": "ptc-run-fetch/1", accept: "text/*,application/json,*/*;q=0.5" } });
      const type = r.headers.get("content-type") || "";
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > FETCH_MAX_BYTES) return { url: u0, ok: false, status: r.status, error: "body over 20MB" };
      if (/^(image|audio|video)\/|application\/(octet-stream|zip|pdf|gzip)/i.test(type)) return { url: u0, ok: false, status: r.status, contentType: type, error: "binary content (" + type + ")" };
      let text = buf.toString("utf8");
      if (!raw && /html/i.test(type)) text = htmlText(text);
      const res = { url: u0, ok: r.ok, status: r.status, contentType: type, chars: text.length };
      if (u !== u0) res.fetched = u;
      if (r.url && r.url !== u) res.finalUrl = r.url;
      if (text.length > maxChars) { res.ref = ref.put(text); res.truncated = true; text = text.slice(0, maxChars); }
      res.text = text;
      return res;
    } catch (e) {
      return { url: u0, ok: false, error: e && e.name === "AbortError" ? "timeout after " + timeoutMs + "ms" : String((e && e.cause && e.cause.message) || (e && e.message) || e) };
    } finally { clearTimeout(t); }
  };
  const out = new Array(list.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(conc, list.length) }, async () => { while (next < list.length) { const i = next++; out[i] = await one(list[i]); } }));
  return many ? out : out[0];
};
const legacyBash = tools.bash;
tools.dsh = dsh;
tools.test = dsh.test; // normal mode gets the same summary shape (same fields, same parsing)
if (RO) { // read-only mode: everything that writes or runs a command is refused (legacy and DSH shapes alike)
  const roMsg = (k) => "[POLICY_DENIED] tools." + k + " is disabled in read-only mode";
  const roNext = "This run_code is read-only: use read, glob, grep and ref.*; report the change or command instead of making it.";
  for (const k of ["write", "edit", "replace", "batch", "bash", "sh", "parallel", "job", "job_output", "test"]) tools[k] = () => { throw new PtcError("POLICY_DENIED", "tools." + k + " is disabled in read-only mode", roNext); };
  for (const k of ["write", "edit", "bash", "job_output", "test"]) dsh[k] = async () => { const e = new ToolCallError(k, roMsg(k) + " (" + roNext + ")"); e.code = "POLICY_DENIED"; throw e; };
}
if (input.dsh) for (const k of ["read", "write", "edit", "glob", "grep", "bash", "job_output", "test"]) tools[k] = dsh[k];

// ---------- tools.help: the full text behind the compressed tool description ----------
// The host shows only about the first 4000 characters of a description, so the parts were shortened (see DESC_PARTS in
// the hook). The original wording of every part is kept here verbatim: tools.help() lists the topics, tools.help("bash")
// returns one in full, so nothing that was cut is lost.
const HELP = {
  paths: "Paths: relative to cwd (or root). On big trees give glob/grep a path or specific pattern. Errors carry .code/.nextAction and \"[CODE]\" prefix: INVALID_ARGUMENT NOT_FOUND NOT_UNIQUE COUNT_MISMATCH STALE LOCKED EXISTS POLICY_DENIED BUSY OUTPUT_LIMIT RG_UNAVAILABLE RESULT_UNKNOWN.",
  read: "tools.read({path,offset?,limit?,numbered?,fresh?}) (numbered:true -> \"N: text\" lines with real line numbers; it always returns the file text itself, dedup never changes what the program sees). Dedup happens on the program output: a read result printed back unchanged (at least 300 chars) whose content this conversation already showed comes back as a one-line [read-dedup] note, and a changed file as a diff; filtered/partial/transformed prints are never touched, and fresh:true on a read turns dedup off for that program output (PTC_RUN_READ_DEDUP=0 turns it off everywhere).",
  edit: "tools.revision({path}) -> 16-hex sha256 prefix of the file content; pass it as expectedRevision to tools.edit (or as {path: revision} to tools.replace) to get STALE and write nothing if the content changed since (works across run_code calls). tools.write({path,content}) (write/edit/replace results are capped at 32 MiB per file: over it nothing is written and OUTPUT_LIMIT is thrown); tools.edit({path,old,new,all?,expect?,expectedRevision?}) -> {replaced,lines} (atomic; the mtime STALE check still applies only if this same program read the file first; expectedRevision adds a cross-call content check; revision-guarded writes also take a cross-process lock (one writer at a time; LOCKED after ~2 s, a lock left by a crash is taken over after 30 s); with all:true pass expect:<count you mean to change>, a different count writes nothing and throws COUNT_MISMATCH).",
  grep: "tools.glob({pattern?:string|string[],path?,sort?:\"path\"|\"modified\",details?,offset?,limit?=5000}) and tools.grep({pattern,path?,glob?,ignoreCase?,outputMode?:\"content\"|\"files_with_matches\"|\"count\",before?,after?,multiline?,offset?=0,limit?=500}) -> {items,total,complete,nextOffset} (ripgrep: .gitignore honoured; skips hidden, node_modules, target, .venv, files>2MB). glob items: path, or {path,size,mtime} with details. grep items: {file,line,text<=300} (+uncounted context:true rows), {file,count}, or paths.",
  replace: "tools.replace({pattern(JS regex; lookaround, \\1, named groups ok),replacement($1 ok),path?,glob?,flags?,dryRun?,maxReplacements?,expect?,expectedRevision?}) -> {files,matches,changed,items:[{file,count,lines}],dryRun} (expect: total matches you mean to change; a different count writes nothing and throws COUNT_MISMATCH). Any write that changed several places is listed at the top of the output with its line numbers: check each one was intended.",
  batch: "tools.batch({action:\"plan\"|\"run\"|\"resume\"|\"list\",operations:[{op:\"copy\"|\"move\"|\"remove\",path,to?}],protect?:string[],root?,toRoot?,id?}): root-relative \"/\" paths (to is relative to toRoot if given: another dir/drive), <=512 ops, no overwrite, destination parent must exist, no links, protect untouched; preflighted first. plan only journals; run needs operations; resume takes only id (unknown items: checked, not redone); list shows jobs. -> {id,status:\"completed\"|\"partial\"|\"failed\"|\"planned\",done,failed,unknown,total,detailsRef}.",
  bash: "tools.bash({command,cwd?,timeoutMs?,env?,background?,promote?})->{code,stdout,stderr}; a foreground command that reaches timeoutMs is not killed but promoted to a background job: the call returns {code:null,timedOut:true,promoted:true,jobId,stdout,stderr} (output so far) and tools.job({id:jobId,wait?}) returns the final result; promote:false kills it on timeout instead. background:true returns {id} immediately, then tools.job({id,wait?,tailChars?=4000})->{done,code,stdout,stderr} (jobs survive run_code calls; 2h cap). await tools.parallel([{command,cwd?,timeoutMs?,env?}],{concurrency?=4,<=16}) runs <=64 bash calls -> [{code,stdout,stderr,timedOut?}] in order. Child processes default to PYTHONUTF8=1 and PYTHONIOENCODING=utf-8; an explicit env wins. tools.test({command,workdir?,timeoutMs?=300000,maxFailures?=10}) runs a test command through the same bash path -> {status:\"passed\"|\"failed\"|\"error\"|\"timeout\"|\"unknown\",exitCode,counts?,failures,tail?,error?,outputPath} (pytest/vitest/jest/node --test parsed conservatively): print that summary instead of piping test output; when status is \"error\", read error and tail, and outputPath is the path to the full output (read it with tools.read).",
  ref: "ref.put(v)->id; ref.page(id,{offset,limit,fields,equals,maxBytes=16384})->{total,offset,items,nextOffset,complete,omitted} (OUTPUT_LIMIT if one row exceeds maxBytes; also reads detailsRef); ref.text(id,{from,to}) returns a slice of the saved text; ref.release(id). ref.store(key,value)->{key,bytes} / ref.load(key)->value|undefined: named JSON values kept per session for 24h, for results a later run_code needs (avoids reprinting or rerunning); key is 1-64 chars of [A-Za-z0-9_.-], value is JSON and at most 8 MB. Refs: per session, 24h. Output over ~8000 chars (or maxChars, <=50000) keeps about the first 70% and last 30% (cut on line boundaries); the marker names the omitted output lines and the exact ref.text(id,{from,to}) call that returns them",
};
tools.help = (topic) => {
  const names = Object.keys(HELP);
  if (topic === undefined || topic === null || topic === "") return "topics: " + names.join(", ") + "  (tools.help(\"bash\") 取该主题的完整说明)";
  const t = HELP[String(topic).trim().toLowerCase()];
  if (t === undefined) throw E("INVALID_ARGUMENT", "unknown help topic: " + topic, "Topics: " + names.join(", "));
  return t;
};
// ---------- the personal library: a global file and a session one ----------
// Format (JSON, both files alike): {"version":1,"functions":{"<name>":{"source":"(tools, ...args) => { ... }","doc":"one line"}}}
// The source is a function expression whose FIRST parameter is this program's tools object, so a library function has
// exactly the tools the program has (read-only mode's refusals included). Loaded at every run: the global file first
// (LIB_HOME/lib.js, LIB_HOME = ~/.claude/ptc-run, or the directory of PTC_RUN_LIB), then this session's own
// LIB_HOME/sessions/<session id>/lib.js, which wins on a name both define. A session never sees another session's
// library: the directory is named after the session the run_code call came from. A broken file, or one broken
// function, only adds one warning line at the top of the output; the program still runs. lib.def writes one function
// back into a file (atomic: temp file, then rename), which is why the format is JSON.
const LIB_PATH = (() => { const v = String(process.env.PTC_RUN_LIB || "").trim(); return v || path.join(os.homedir(), ".claude", "ptc-run", "lib.js"); })();
const LIB_HOME = path.dirname(LIB_PATH);
const SESSIONS_DIR = path.join(LIB_HOME, "sessions");
const SESSION_KEY = String(input.sessionId || "").replace(/[^A-Za-z0-9_.-]/g, "_").replace(/^\.+/, "_").slice(0, 80);
const SESSION_DIR = SESSION_KEY ? path.join(SESSIONS_DIR, SESSION_KEY) : null;
const LIB_SESSION = SESSION_DIR ? path.join(SESSION_DIR, "lib.js") : null;
const SESSION_INDEX = SESSION_DIR ? path.join(SESSION_DIR, "index.json") : null;
const LIB_FORMAT = '{"version":1,"functions":{"<name>":{"source":"(tools, ...args) => { ... }","doc":"one line"}}}';
const libNotes = [];
const libFuncs = new Map(); // name -> {fn, doc, scope, file}
// Read-only mode: the broker grants read access to a library only when it exists, so ERR_ACCESS_DENIED there means
// "no such file" too (an empty layer, not a warning on every run).
const libRead = (file) => { try { return fs.readFileSync(file, "utf8"); } catch (e) { if (e.code === "ENOENT" || e.code === "ENOTDIR" || (RO && e.code === "ERR_ACCESS_DENIED")) return null; throw e; } };
const libCompile = (source) => { const fn = new Function("return (" + source + ")")(); return typeof fn === "function" ? fn : null; };
const libWarn = (text) => { libNotes.push("[lib] " + text + "（程序照常运行）"); };
// Session libraries of conversations nobody touched for 30 days go; at most one sweep a day, never a failure. Read-only
// mode cannot delete anything, so it does not try.
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_SWEEP_MS = 24 * 60 * 60 * 1000;
const SESSION_SWEEP_STAMP = path.join(SESSIONS_DIR, ".last-sweep");
const sweepSessions = () => {
  if (RO) return;
  try { const t = Number(String(fs.readFileSync(SESSION_SWEEP_STAMP, "utf8")).trim()); if (Number.isFinite(t) && Date.now() - t < SESSION_SWEEP_MS) return; } catch {}
  try {
    const now = Date.now();
    let names = [];
    try { names = fs.readdirSync(SESSIONS_DIR); } catch {}
    for (const n of names) {
      const p = path.join(SESSIONS_DIR, n);
      try { const st = fs.statSync(p); if (st.isDirectory() && now - st.mtimeMs >= SESSION_TTL_MS) fs.rmSync(p, { recursive: true, force: true }); } catch {}
    }
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
    fs.writeFileSync(SESSION_SWEEP_STAMP, String(now));
  } catch {}
};
const libLoad = (file, scope) => {
  const label = scope === "global" ? "全局库" : "会话库";
  let raw;
  try { raw = libRead(file); } catch (e) { libWarn(label + " " + file + " 读取失败：" + String((e && e.message) || e).split(NL)[0].slice(0, 160)); return; }
  if (raw === null) return; // no such file: that layer is simply empty
  let data;
  try { data = JSON.parse(raw); } catch { libWarn(label + " " + file + " 不是约定的 JSON 格式 " + LIB_FORMAT + "，已忽略"); return; }
  const fns = data && typeof data === "object" && data.functions && typeof data.functions === "object" ? data.functions : null;
  if (!fns) { libWarn(label + " " + file + " 缺少 functions 对象，已忽略"); return; }
  for (const name of Object.keys(fns)) {
    if (name === "help" || name === "def") continue;
    const v = fns[name];
    if (!v || typeof v !== "object" || typeof v.source !== "string") continue;
    let fn;
    try { fn = libCompile(v.source); } catch (e) { libWarn(label + "的函数 " + name + " 有语法错误，已跳过：" + String((e && e.message) || e).split(NL)[0].slice(0, 160)); continue; }
    if (fn === null) { libWarn(label + "的函数 " + name + " 不是函数表达式，已跳过"); continue; }
    libFuncs.set(name, { fn, doc: typeof v.doc === "string" ? v.doc : "", scope, file });
  }
};
sweepSessions();
libLoad(LIB_PATH, "global");
if (LIB_SESSION) libLoad(LIB_SESSION, "session");
const lib = {};
const libAttach = (name) => {
  const e = libFuncs.get(name);
  const f = (...args) => e.fn(tools, ...args);
  try { f.doc = e.doc; f.scope = e.scope; } catch {}
  lib[name] = f;
};
for (const name of libFuncs.keys()) libAttach(name);
lib.help = () => {
  const names = [...libFuncs.keys()].sort();
  if (names.length === 0) return "(lib 为空：没有全局库 " + LIB_PATH + (LIB_SESSION ? "，本会话也没有 " + LIB_SESSION : "，本次运行没有会话库") + ")";
  return names.map((n) => { const e = libFuncs.get(n); return n + "（" + (e.scope === "global" ? "全局" : "本会话") + "）" + (e.doc ? " — " + e.doc : ""); }).join(NL);
};
// The session's function list as a file, for other mods to read: [{name, doc}], refreshed after every lib.def.
const writeSessionIndex = () => {
  if (!SESSION_INDEX || !SESSION_DIR) return;
  try {
    const rows = [];
    for (const [n, e] of libFuncs) if (e.scope === "session") rows.push({ name: n, doc: e.doc });
    rows.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    fs.mkdirSync(SESSION_DIR, { recursive: true });
    atomicWrite(SESSION_INDEX, JSON.stringify(rows) + NL);
  } catch {}
};
// lib.def(name, source, doc, {scope:'session'|'global'}): register a shortcut from inside a program. The source is
// compiled with new Function first (a syntax error writes nothing), an existing name is replaced, and the file is
// written atomically. Read-only mode refuses it like every other write.
lib.def = (name, source, doc, opts) => {
  if (RO) throw E("POLICY_DENIED", "lib.def is disabled in read-only mode", "This run_code is read-only: report the function instead of saving it.");
  if (typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw E("INVALID_ARGUMENT", "name must be letters, digits and underscores (not starting with a digit)", "Pass a plain identifier, e.g. lib.def('mycheck', ...).");
  if (name === "help" || name === "def") throw E("INVALID_ARGUMENT", "'" + name + "' is reserved by lib", "Pick another name.");
  reqStr(source, "source");
  if (doc !== undefined && doc !== null && typeof doc !== "string") throw E("INVALID_ARGUMENT", "doc must be a string", "Pass a one-line description, or leave it out.");
  const o = opts === undefined || opts === null ? {} : A(opts, "def options");
  const scope = o.scope === undefined || o.scope === null ? "session" : o.scope;
  if (scope !== "session" && scope !== "global") throw E("INVALID_ARGUMENT", "scope must be 'session' or 'global'", "Pass {scope:'global'} to write the global library.");
  let fn;
  try { fn = libCompile(source); } catch (e) { throw E("INVALID_ARGUMENT", "source is not a valid function expression: " + String((e && e.message) || e).split(NL)[0].slice(0, 200) + " (nothing was written)", "Write it as \"(tools, ...args) => { ... }\" — the first parameter is tools."); }
  if (fn === null) throw E("INVALID_ARGUMENT", "source must evaluate to a function (nothing was written)", "Write it as \"(tools, ...args) => { ... }\" — the first parameter is tools.");
  const file = scope === "global" ? LIB_PATH : LIB_SESSION;
  if (!file) throw E("INVALID_ARGUMENT", "this run has no session id, so there is no session library to write (nothing was written)", "Pass {scope:'global'} to save it to the global library instead.");
  const nextDoc = typeof doc === "string" ? doc : "";
  let data = { version: 1, functions: {} };
  let raw;
  try { raw = libRead(file); } catch (e) { throw sysErr(e); }
  if (raw !== null && raw.trim() !== "") {
    try { data = JSON.parse(raw); } catch { throw E("INVALID_ARGUMENT", "the " + scope + " library " + file + " is not in the agreed JSON format, nothing was written", "Fix the file by hand first: " + LIB_FORMAT); }
    if (!data || typeof data !== "object") data = { version: 1, functions: {} };
    if (!data.functions || typeof data.functions !== "object") data.functions = {};
  }
  data.functions[name] = { source, doc: nextDoc };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWrite(file, JSON.stringify(data, null, 2) + NL);
  libFuncs.set(name, { fn, doc: nextDoc, scope, file });
  libAttach(name);
  if (scope === "session") writeSessionIndex();
  return "已登记 " + name + "（" + (scope === "global" ? "全局" : "本会话") + "）";
};

// ---------- run user code ----------
for (const k of Object.keys(tools)) if (k !== "dsh" && !(input.dsh && k in dsh)) tools[k] = guard(tools[k]);
tools.root = cwd; // the base directory for relative paths, grep/glob and bash; set via the run_code root parameter
const AF = Object.getPrototypeOf(async function () {}).constructor;
(async () => {
  let out, err;
  if (rootErr) err = rootErr;
  else {
    try { out = await new AF("tools", "ref", "console", "ToolCallError", "lib", input.code)(tools, ref, cons, ToolCallError, lib); } catch (e) { err = e; }
  }
  let body = lines.join(NL);
  if (out !== undefined) body += (body ? NL : "") + fmt(out);
  // Output-layer dedup: only the program's own output (console.log + returned value) is touched, never a tool result.
  body = ddApply(body);
  // ddAt: where ddApply's output starts inside body, bodyAt: where body starts inside text (for the truncation prune).
  let ddAt = 0, bodyAt = 0;
  // A library that only partly loaded still runs: one warning line first, then the program's own output.
  if (libNotes.length) { const pre = libNotes.join(NL) + (body ? NL + NL : ""); ddAt = pre.length; body = pre + body; }
  let text = body;
  if (!err) { const w = multiText(); if (w) { text = w + (body ? NL + NL + body : ""); bodyAt = w.length + 2; } }
  // Every write that took effect closes a successful result too: ctx-mod reads this list to know which files the
  // session changed, since a path held in a variable or matched by a glob is not visible in the program text.
  // The multi-place warning above already names its files, so only the rest are listed here.
  if (!err && writeOps.size) { const rest = [...writeOps.values()].filter((e) => !(e.places > 1)); if (rest.length) text += (text ? NL + NL : "") + "本程序已生效的写操作：" + NL + rest.slice(0, 50).map((e) => "- " + e.op + " " + e.path + (e.count > 1 ? " ×" + e.count : "")).join(NL) + (rest.length > 50 ? NL + "- …等 " + rest.length + " 项" : ""); }
  if (err) {
    let m;
    if (err && err.name === "ToolCallError") m = "ToolCallError (" + err.toolName + "): " + err.message;
    else if (err && err.name === "PtcError") m = "Error: " + err.message + (err.nextAction ? NL + "nextAction: " + err.nextAction : "");
    else {
      m = "Error: " + (err && err.stack ? String(err.stack).split(NL).slice(0, 4).join(NL) : String(err));
      if (err && typeof err.code === "string") m += NL + "[code: " + err.code + "]";
    }
    if (/\.(catch|then) is not a function/.test(String(err && err.message))) m += NL + "hint: tools.* 是同步的，用 try/catch，不要链 .then/.catch";
    const et = errText(err);
    text = et ? et + NL + NL + m + (body ? NL + NL + body : "") : opsText() + NL + NL + m + (body ? NL + NL + body : "");
    bodyAt = text.length - body.length; // body closes the error text (the stats line below comes after it)
  }
  const ddHits = ddStats.hits - ddBase.hits, ddSaved = ddStats.savedChars - ddBase.savedChars;
  if (DEDUP_ON && ddHits > 0) text += (text ? NL + NL : "") + "[read-dedup] 本次 " + ddHits + " 段输出以提示/差异代替，省 " + ddSaved + " 字符；会话累计 " + ddStats.hits + " 次 / " + ddStats.savedChars + " 字符（记录：cc-ptc/" + scope + "/read-dedup-" + DEDUP_TAG + ".json；关闭：PTC_RUN_READ_DEDUP=0）";
  if (text.length > MAX) {
    const id = ref.put(text);
    // Cut on line boundaries and say which output lines / chars were dropped, so the model re-reads only that part.
    const tailLen = Math.max(1, Math.floor(MAX * 0.3));
    let headEnd = text.lastIndexOf(NL, Math.max(0, MAX - tailLen));
    if (headEnd <= 0) headEnd = Math.max(0, MAX - tailLen);
    let tailStart = text.indexOf(NL, text.length - tailLen);
    if (tailStart < 0 || tailStart <= headEnd) tailStart = text.length - tailLen;
    // Lines that fall into the dropped middle never reach the model: forget them instead of claiming they did.
    ddPrune(headEnd - bodyAt - ddAt, tailStart - bodyAt - ddAt);
    const lineAt = (i) => text.slice(0, i).split(NL).length;
    const totalLines = text.split(NL).length;
    const fromLine = lineAt(headEnd) + 1, toLine = lineAt(tailStart);
    text = text.slice(0, headEnd) + NL + "…[省略输出第 " + fromLine + "–" + toLine + " 行（共 " + totalLines + " 行，" + (tailStart - headEnd) + " 字），完整内容 ref " + id + "]…" + text.slice(tailStart) + NL +
      "输出被截断（上限 " + MAX + " 字）：只补读缺的部分，ref.text(\"" + id + "\", {from: " + headEnd + ", to: " + tailStart + "}) 取回被省略的中段；或缩小打印范围；确需一次看全再传 maxChars:N（最大 50000）";
  }
  ddSave();
  process.stdout.write(text || "(run_code completed with no output)", () => { closeLog(); process.exit(err ? 2 : 0); });
})();