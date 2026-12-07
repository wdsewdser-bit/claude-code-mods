// Use length plus the cache-keeper digest pair. This is a version check, not a security boundary.
const fingerprintOf = (input: string): string => {
  let a = 0x811c9dc5
  let b = 5381
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index)
    a = Math.imul(a ^ code, 0x01000193)
    b = Math.imul(b, 33) ^ code
  }
  return input.length.toString(16) + '-' + (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0')
}

type KnownDescription = {
  fingerprint: string
  concise: string
}

// Fingerprints of the rendered descriptions in the Claude Desktop 2.1.326 skill listing.
// Unlisted skills and upstream/local description edits pass through.
const DESCRIPTIONS = new Map<string, KnownDescription>([
  ['dataviz', {
    fingerprint: '59c-df05ee877066e6e1',
    concise: 'Load before designing or coding any chart, graph, plot, stat tile/KPI, sparkline, dashboard or data viz in any medium (artifact, SVG/image, plotting library or shared chart). Use its form, palette, mark and interaction rules. For a host-designated first-party document connector with live charts, pass the data rows or cited data file, not a chart image.',
  }],
  ['code-review', {
    fingerprint: '4a7-1f38595a3ac519a0',
    concise: 'Review the diff, PR, branch or path for bugs and covered code-quality issues. Put low|medium|high|xhigh|max|ultra first or reuse prior effort. Use max/ultra only when explicitly requested by user/instructions. --comment posts inline findings; --fix applies fixes after review. --max-findings n|all persists until default. For ultra on a GitHub.com PR, --post publishes one comment as the user (interactive confirmation; non-interactive posts on the flag), and --no-post hides that option.',
  }],
  ['claude-api', {
    fingerprint: '485-a17dcfa03d7acbb6',
    concise: 'Claude API/Anthropic SDK reference for models, pricing, params, streaming, tools, MCP, agents, caching, counting and migration. Load before answering or acting for any Claude/Anthropic/Fable/Opus/Sonnet/Haiku/SDK mention, LLM question, or provider-unstated LLM work (agents, RAG, judging, NL tasks, refusals, tokens or tool bugs). Never answer LLM questions from memory. Skip when another provider is named; if none is named first run grep -rE \'openai|langchain_openai|google.generativeai|genai|mistralai|cohere|ollama\' over the project without reading files. Skip if it hits, otherwise load.',
  }],
  ['anthropic-skills:docs', {
    fingerprint: '3ec-8ace10be89950f7c',
    concise: 'Default for editable, shareable documents (reports, letters, resumes, contracts, policies, worksheets, guides, SOPs or other durable writing). Export/share/print alone does not choose Word. Chat-only plans, summaries, comparisons or notes stay in chat. Check pasted claude.ai artifact links with docs tools. Explicit formats, tracked changes or .docx templates go to their skill. If connector instructions are absent, call its guide (topic.instructions), then create headings only before search, file reads or planning.',
  }],
  ['anthropic-skills:pptx', {
    fingerprint: '3c0-988ede95af710c9f',
    concise: 'Trigger on any PowerPoint, .pptx or .potx reference/input/output: create, read/extract (even for another output), edit, parse, merge/split decks, templates, notes, layouts or comments. For a deck, slides or presentation with no named format prefer the dedicated slide-deck artifact or connector skill if available.',
  }],
  ['anthropic-skills:xlsx', {
    fingerprint: '3b4-0ead24adf96032e3',
    concise: 'Use when a spreadsheet file is the primary input/output, including a casually named .xlsx/.xlsm/.xls/.csv/.tsv the user wants handled: read, edit, fix, format, make formulas/charts, create, convert, clean or restructure tabular files. Skip when the primary deliverable is Word, an HTML report, standalone Python, a database pipeline, or a Google Sheets API integration.',
  }],
  ['anthropic-skills:computer-use', {
    fingerprint: '3a6-5eb8c38eb5948a12',
    concise: 'Read before the first action in an app on the user’s computer, viewing their screen or any desktop computer use (screenshots, clicks, typing, scrolling). Covers access and safety for apps, links and financial actions. Desktop mcp__computer-use__*; linked cloud mcp__remote-devices__computer_* or enable__mcp__remote-devices__computer. Websites use their Chrome or built-in browser skill.',
  }],
  ['anthropic-skills:docx', {
    fingerprint: '3a6-2db0567277df8e9e',
    concise: 'Use on any named Microsoft Word, .docx or .dotx input/output: create/read/edit/convert, extract/reorganize, replace text or images, handle comments/tracked changes, or make templates. For format-unspecified docs use dedicated docs/pages when available. PDFs, spreadsheets, Google Docs and unrelated coding use their own workflows.',
  }],
  ['anthropic-skills:built-in-browser', {
    fingerprint: '331-3a643a0e3288b6f6',
    concise: 'Read before first use of Claude’s built-in/in-app browser pane (including preview). Desktop mcp__Claude_Browser__*; linked cloud mcp__remote-devices__Claude_Browser__* or enable__mcp__remote-devices__Claude_Browser. Covers tabs, sign-ins, reading, approvals and unavailable sites. Claude in Chrome has its own skill; this does not choose a browser.',
  }],
  ['anthropic-skills:chrome-browser', {
    fingerprint: '2ef-cba9814e8bf38dd6',
    concise: 'Read before first use of Claude in Chrome, the extension in the user’s real Chrome with their sign-ins (mcp__claude-in-chrome__* or enable__mcp__claude-in-chrome). Covers ToolSearch, new tabs, approvals, recording/logs, dialogs and when to ask. The built-in pane has its own skill; this does not choose a browser.',
  }],
])

// Match full descriptions, including continuation lines, without consuming the next row or wrapper.
const SKILL_ROW = /^(- ([\w./:-]+): )([\s\S]*?)(?=^- [\w./:-]+: |^<\/system-reminder>\r?$|^In addition to what the system prompt lists:\r?$|^These are no longer available in this session; ignore them:\r?$|(?![\s\S]))/gm

export const compactSkillListing = (text: string): string => text.replace(SKILL_ROW, (row, prefix: string, name: string, body: string) => {
  const known = DESCRIPTIONS.get(name)
  if (!known) return row
  const description = body.replace(/(?:\r?\n)+$/, '')
  if (fingerprintOf(description.replace(/\r\n/g, '\n')) !== known.fingerprint) return row
  return prefix + known.concise + body.slice(description.length)
})

