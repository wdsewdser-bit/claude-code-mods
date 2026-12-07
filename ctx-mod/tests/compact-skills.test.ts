import { expect, test } from 'claude-code/testing'

import { compactSkillListing } from '../hooks/lib/compact-skills.ts'

const PPTX = [
  '- anthropic-skills:pptx: Use this skill any time a .pptx or .potx file is involved in any way — as input, output, or both.',
  'This includes: creating slide decks, pitch decks, or presentations as PowerPoint (.pptx) files; reading, parsing, or extracting text from any .pptx or .potx file (even if the extracted content will be used elsewhere, like in an email, summary, or creating a different type of slide deck); editing, modifying, or updating existing presentations; combining or splitting slide files; working with templates (.potx), layouts, speaker notes, or comments.',
  'Trigger whenever the user asks for a PowerPoint or .pptx file, or references a .pptx or .potx filename, regardless of what they plan to do with the content afterward.',
  'However, when the user asks for a deck, slides, a slide deck, or a presentation without naming a file format, default to using a dedicated slide-deck artifact type or a separate slides skill if this session offers one; otherwise, use this skill.',
].join(' ')

const CLAUDE_API = [
  '- claude-api: Reference for the Claude API / Anthropic SDK — model ids, pricing, params, streaming, tool use, MCP, agents, caching, token counting, model migration.',
  'TRIGGER — read FIRST, before you answer, run a command or open a file (already started? read it now); don\'t skip because it "looks like a one-liner" — whenever: the prompt names Claude/Anthropic in any form (Claude, Anthropic, Fable, Opus, Sonnet, Haiku, `anthropic`, `@anthropic-ai`, `claude-*`, `us.anthropic.*`, `[1m]`); the user asks about an LLM (pricing/model choice/limits/caching) — never answer from memory; OR the task is LLM-shaped with provider unstated (agent/MCP/tool-definition/multi-agent/RAG/LLM-judge/computer-use; generate/summarize/extract/classify/rewrite/converse over NL; debugging refusals/cutoffs/streaming/tool-calls/tokens).',
  'SKIP only when another provider is being worked on (overrides all triggers): OpenAI/GPT/Gemini/Llama/Mistral/Cohere/Ollama named in the query; OR `grep -rE \'openai|langchain_openai|google.generativeai|genai|mistralai|cohere|ollama\'` over the project hits (run this grep FIRST if no provider named — don\'t Read the file; if nothing hits, load this skill).',
].join('\n')

test('compacts a known skill without changing its name, catalog framing, or other rows', () => {
  const header = '<system-reminder>\nThe following skills are available for use with the Skill tool:\n\n'
  const others = '- dispatch: Keep exact automation cues.\n- anode-desktop: Windows background desktop.\n- ptc-run: Preserve this tool workflow.\n'
  const input = header + others + PPTX + '\n</system-reminder>'
  const result = compactSkillListing(input)

  expect(result).toBe(header + others + '- anthropic-skills:pptx: Trigger on any PowerPoint, .pptx or .potx reference/input/output: create, read/extract (even for another output), edit, parse, merge/split decks, templates, notes, layouts or comments. For a deck, slides or presentation with no named format prefer the dedicated slide-deck artifact or connector skill if available.\n</system-reminder>')
  expect(compactSkillListing(result)).toBe(result)
})

test('compacts a multiline known description in partial listings and preserves CRLF framing', () => {
  const beginning = 'In addition to what the system prompt lists:\r\n'
  const ending = '\r\n\r\nThese are no longer available in this session; ignore them:\r\n- custom: Old description.'
  const result = compactSkillListing(beginning + CLAUDE_API.replaceAll('\n', '\r\n') + ending)

  expect(result.startsWith(beginning + '- claude-api:')).toBe(true)
  expect(result.endsWith(ending)).toBe(true)
  expect(result).toContain('Load before answering or acting')
  expect(result).toContain('Never answer LLM questions from memory.')
  expect(result).toContain('Skip when another provider is named')
  expect(result).toContain("grep -rE 'openai|langchain_openai|google.generativeai|genai|mistralai|cohere|ollama'")
  expect(result.includes('TRIGGER — read FIRST')).toBe(false)
  expect(compactSkillListing(result)).toBe(result)
})

test('leaves changed, truncated, out-of-scope and custom named descriptions untouched', () => {
  const changed = PPTX.replace('speaker notes', 'speaker notes and approved macros')
  const continued = PPTX + '\nCustom local workflow: ask which template to use.'
  const unknownNames = PPTX.replace('anthropic-skills:pptx', 'team:pptx')
  const changedContinuation = CLAUDE_API.replace('when another provider', 'when testing another provider')
  const truncated = CLAUDE_API.slice(0, CLAUDE_API.indexOf('\n'))
  const unrelated = ['- custom: PPTX output.', 'plain text', ''].join('\n')

  for (const text of [changed, continued, unknownNames, changedContinuation, truncated, unrelated]) {
    expect(compactSkillListing(text)).toBe(text)
  }
})

