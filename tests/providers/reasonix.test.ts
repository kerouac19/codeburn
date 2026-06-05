import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, writeFile, rm } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

import { reasonix, createReasonixProvider } from '../../src/providers/reasonix.js'
import type { ParsedProviderCall } from '../../src/providers/types.js'

let tmpDir: string

// reasonix writes a typed event stream to code-<project>.events.jsonl, with
// real token usage on each model.final event (see ~/.reasonix/sessions).
type Event = Record<string, unknown>

function turnStarted(turn: number, model = 'deepseek-v4-pro'): Event {
  return { id: turn * 10, ts: `2026-06-05T12:0${turn}:00.000Z`, turn, type: 'model.turn.started', model }
}
function toolCall(turn: number, name: string, args: Record<string, unknown> = {}): Event {
  return { id: turn * 10 + 1, ts: `2026-06-05T12:0${turn}:01.000Z`, turn, type: 'tool.call', name, args }
}
function modelFinal(turn: number, usage: Record<string, number>, content = 'done'): Event {
  return {
    id: turn * 10 + 5,
    ts: `2026-06-05T12:0${turn}:05.000Z`,
    turn,
    type: 'model.final',
    content,
    toolCalls: [],
    usage,
    costUsd: 0.001,
  }
}

async function writeSession(dir: string, base: string, events: Event[], opts: {
  userMessages?: string[]
  workspace?: string
} = {}): Promise<string> {
  const path = join(dir, `${base}.events.jsonl`)
  await writeFile(path, events.map(e => JSON.stringify(e)).join('\n') + '\n')
  if (opts.userMessages) {
    const lines = opts.userMessages.map(c => JSON.stringify({ role: 'user', content: c }))
    await writeFile(join(dir, `${base}.jsonl`), lines.join('\n') + '\n')
  }
  if (opts.workspace) {
    await writeFile(join(dir, `${base}.meta.json`), JSON.stringify({ workspace: opts.workspace }))
  }
  return path
}

async function collect(path: string, project = 'app', seen = new Set<string>()): Promise<ParsedProviderCall[]> {
  const source = { path, project, provider: 'reasonix' }
  const calls: ParsedProviderCall[] = []
  for await (const call of reasonix.createSessionParser(source, seen).parse()) calls.push(call)
  return calls
}

describe('reasonix provider - parsing', () => {
  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'reasonix-test-'))
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('parses model.final events with real token usage', async () => {
    const path = await writeSession(tmpDir, 'code-app', [
      turnStarted(1, 'deepseek-v4-pro'),
      modelFinal(1, { prompt_tokens: 12745, completion_tokens: 105, total_tokens: 12850, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 12745 }),
    ], { userMessages: ['hi'], workspace: '/home/user/app' })

    const calls = await collect(path)
    expect(calls).toHaveLength(1)
    const c = calls[0]!
    expect(c.provider).toBe('reasonix')
    expect(c.model).toBe('deepseek-v4-pro')
    expect(c.inputTokens).toBe(12745)
    expect(c.outputTokens).toBe(105)
    expect(c.cacheReadInputTokens).toBe(0)
    expect(c.costIsEstimated).toBeUndefined() // real tokens, not estimated
    expect(c.costUSD).toBeGreaterThan(0)
    expect(c.userMessage).toBe('hi')
    expect(c.projectPath).toBe('/home/user/app')
    expect(c.timestamp).toBe('2026-06-05T12:01:05.000Z')
  })

  it('treats cache_hit as a subset of prompt_tokens (input = miss)', async () => {
    const path = await writeSession(tmpDir, 'code-app', [
      turnStarted(2),
      modelFinal(2, { prompt_tokens: 12820, completion_tokens: 51, total_tokens: 12871, prompt_cache_hit_tokens: 12672, prompt_cache_miss_tokens: 148 }),
    ])

    const calls = await collect(path)
    expect(calls[0]!.inputTokens).toBe(148)
    expect(calls[0]!.cacheReadInputTokens).toBe(12672)
    expect(calls[0]!.cachedInputTokens).toBe(12672)
  })

  it('maps tools and extracts run_command bash commands per turn', async () => {
    const path = await writeSession(tmpDir, 'code-app', [
      turnStarted(1),
      toolCall(1, 'run_command', { command: 'git status --short' }),
      toolCall(1, 'read_file', { path: 'a.txt' }),
      modelFinal(1, { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100 }),
    ])

    const calls = await collect(path)
    expect(calls[0]!.tools).toEqual(['Bash', 'Read'])
    expect(calls[0]!.bashCommands).toContain('git')
  })

  it('produces one call per model.final and isolates tools per turn', async () => {
    const path = await writeSession(tmpDir, 'code-app', [
      turnStarted(1),
      toolCall(1, 'read_file', { path: 'a' }),
      modelFinal(1, { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100 }),
      turnStarted(2),
      toolCall(2, 'run_command', { command: 'ls' }),
      modelFinal(2, { prompt_tokens: 120, completion_tokens: 8, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 120 }),
    ], { userMessages: ['first', 'second'] })

    const calls = await collect(path)
    expect(calls).toHaveLength(2)
    expect(calls[0]!.tools).toEqual(['Read'])
    expect(calls[1]!.tools).toEqual(['Bash'])
    expect(calls[0]!.userMessage).toBe('first')
    expect(calls[1]!.userMessage).toBe('second')
  })

  it('switches model when model.turn.started changes', async () => {
    const path = await writeSession(tmpDir, 'code-app', [
      turnStarted(1, 'deepseek-v4-pro'),
      modelFinal(1, { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100 }),
      turnStarted(2, 'deepseek-v4-flash'),
      modelFinal(2, { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100 }),
    ])

    const calls = await collect(path)
    expect(calls[0]!.model).toBe('deepseek-v4-pro')
    expect(calls[1]!.model).toBe('deepseek-v4-flash')
  })

  it('deduplicates model.final events by ts across runs', async () => {
    const path = await writeSession(tmpDir, 'code-app', [
      turnStarted(1),
      modelFinal(1, { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100 }),
    ])
    const seen = new Set<string>()
    expect(await collect(path, 'app', seen)).toHaveLength(1)
    expect(await collect(path, 'app', seen)).toHaveLength(0)
  })

  it('counts a project archive as an independent session (filename = session id)', async () => {
    const seen = new Set<string>()
    const live = await writeSession(tmpDir, 'code-app', [
      turnStarted(1),
      modelFinal(1, { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100 }),
    ])
    const archive = await writeSession(tmpDir, 'code-app__archive_202606010349', [
      // even with the SAME model.final ts, a different filename = different
      // session id, so it is not de-duplicated against the live file
      turnStarted(1),
      modelFinal(1, { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100 }),
    ])

    const liveCalls = await collect(live, 'app', seen)
    const archiveCalls = await collect(archive, 'app', seen)
    expect(liveCalls).toHaveLength(1)
    expect(liveCalls[0]!.sessionId).toBe('code-app')
    expect(archiveCalls).toHaveLength(1)
    expect(archiveCalls[0]!.sessionId).toBe('code-app__archive_202606010349')
  })

  it('returns empty for a missing file', async () => {
    const calls = await collect(join(tmpDir, 'code-missing.events.jsonl'))
    expect(calls).toHaveLength(0)
  })

  it('skips invalid event lines', async () => {
    const path = join(tmpDir, 'code-app.events.jsonl')
    await writeFile(path, [
      JSON.stringify(turnStarted(1)),
      'not json',
      JSON.stringify(modelFinal(1, { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100 })),
    ].join('\n') + '\n')

    const calls = await collect(path)
    expect(calls).toHaveLength(1)
  })
})

describe('reasonix provider - discoverSessions', () => {
  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'reasonix-disc-'))
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('discovers *.events.jsonl and reads project from the meta sidecar', async () => {
    await writeSession(tmpDir, 'code-widgets', [turnStarted(1), modelFinal(1, { prompt_tokens: 1, completion_tokens: 1 })], { workspace: '/home/user/code/widgets' })
    await writeSession(tmpDir, 'code-nometa', [turnStarted(1), modelFinal(1, { prompt_tokens: 1, completion_tokens: 1 })])

    const provider = createReasonixProvider(tmpDir)
    const sessions = await provider.discoverSessions()

    expect(sessions).toHaveLength(2)
    expect(sessions.every(s => s.provider === 'reasonix')).toBe(true)
    expect(sessions.find(s => s.path.endsWith('code-widgets.events.jsonl'))!.project).toBe('widgets')
    expect(sessions.find(s => s.path.endsWith('code-nometa.events.jsonl'))!.project).toBe('unknown')
  })

  it('ignores transcript .jsonl and .meta.json siblings', async () => {
    await writeSession(tmpDir, 'code-app', [turnStarted(1), modelFinal(1, { prompt_tokens: 1, completion_tokens: 1 })], { userMessages: ['hi'], workspace: '/w/app' })

    const provider = createReasonixProvider(tmpDir)
    const sessions = await provider.discoverSessions()
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.path.endsWith('.events.jsonl')).toBe(true)
  })

  it('returns empty when the session dir does not exist', async () => {
    const provider = createReasonixProvider(join(tmpDir, 'nope'))
    expect(await provider.discoverSessions()).toHaveLength(0)
  })
})

describe('reasonix provider - metadata', () => {
  it('has correct name and displayName', () => {
    expect(reasonix.name).toBe('reasonix')
    expect(reasonix.displayName).toBe('Reasonix')
  })

  it('maps model display names with longest-prefix match', () => {
    expect(reasonix.modelDisplayName('deepseek-v4-pro')).toBe('DeepSeek v4 Pro')
    expect(reasonix.modelDisplayName('deepseek-v4-flash')).toBe('DeepSeek v4 Flash')
    expect(reasonix.modelDisplayName('unknown-model')).toBe('unknown-model')
  })

  it('maps tool display names', () => {
    expect(reasonix.toolDisplayName('run_command')).toBe('Bash')
    expect(reasonix.toolDisplayName('read_file')).toBe('Read')
    expect(reasonix.toolDisplayName('todo_write')).toBe('TodoWrite')
    expect(reasonix.toolDisplayName('unknown_tool')).toBe('unknown_tool')
  })
})
