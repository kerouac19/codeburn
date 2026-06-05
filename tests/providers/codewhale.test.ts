import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

import { codewhale, createCodeWhaleProvider } from '../../src/providers/codewhale.js'
import type { ParsedProviderCall } from '../../src/providers/types.js'

let tmpDir: string

type Block = Record<string, unknown>

function text(s: string): Block { return { type: 'text', text: s } }
function thinking(s: string): Block { return { type: 'thinking', thinking: s } }
function toolUse(name: string, input: Record<string, unknown> = {}): Block {
  return { type: 'tool_use', id: 't1', name, input }
}

// Mirrors vendor/CodeWhale SavedSession (session_manager.rs:188-207).
function makeSession(opts: {
  id?: string
  model?: string
  workspace?: string
  createdAt?: string
  updatedAt?: string
  messages?: Array<{ role: string; content: Block[] }>
}): string {
  return JSON.stringify({
    schema_version: 1,
    metadata: {
      id: opts.id ?? 'session-uuid-1',
      title: 'a session',
      created_at: opts.createdAt ?? '2026-06-05T10:00:00Z',
      updated_at: opts.updatedAt ?? '2026-06-05T12:00:00Z',
      message_count: opts.messages?.length ?? 0,
      total_tokens: 1234,
      model: opts.model ?? 'deepseek-v4-pro',
      workspace: opts.workspace ?? '/home/user/projects/myapp',
      cost: { session_cost_usd: 0.5, session_cost_cny: 3.5 },
    },
    messages: opts.messages ?? [
      { role: 'user', content: [text('hello')] },
      { role: 'assistant', content: [text('hi there')] },
    ],
  })
}

async function collect(path: string, project = 'myapp', seen = new Set<string>()): Promise<ParsedProviderCall[]> {
  const source = { path, project, provider: 'codewhale' }
  const calls: ParsedProviderCall[] = []
  for await (const call of codewhale.createSessionParser(source, seen).parse()) calls.push(call)
  return calls
}

describe('codewhale provider - parsing', () => {
  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'codewhale-test-'))
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('parses a basic user/assistant turn with estimated tokens', async () => {
    const path = join(tmpDir, 'session-uuid-1.json')
    await writeFile(path, makeSession({
      messages: [
        { role: 'user', content: [text('explain this code')] },
        { role: 'assistant', content: [text('Here is an explanation of the structure.')] },
      ],
    }))

    const calls = await collect(path)
    expect(calls).toHaveLength(1)
    const call = calls[0]!
    expect(call.provider).toBe('codewhale')
    expect(call.model).toBe('deepseek-v4-pro')
    expect(call.outputTokens).toBeGreaterThan(0)
    expect(call.userMessage).toBe('explain this code')
    expect(call.costIsEstimated).toBe(true)
    expect(call.costUSD).toBeGreaterThan(0)
    expect(call.projectPath).toBe('/home/user/projects/myapp')
    expect(call.timestamp).toBe('2026-06-05T12:00:00.000Z')
  })

  it('estimates output tokens from text length', async () => {
    const path = join(tmpDir, 'session-uuid-1.json')
    await writeFile(path, makeSession({
      messages: [
        { role: 'user', content: [text('hi')] },
        { role: 'assistant', content: [text('x'.repeat(400))] },
      ],
    }))

    const calls = await collect(path)
    expect(calls[0]!.outputTokens).toBe(100)
  })

  it('counts thinking blocks as reasoning tokens', async () => {
    const path = join(tmpDir, 'session-uuid-1.json')
    await writeFile(path, makeSession({
      messages: [
        { role: 'user', content: [text('solve')] },
        { role: 'assistant', content: [thinking('y'.repeat(200)), text('done')] },
      ],
    }))

    const calls = await collect(path)
    expect(calls[0]!.reasoningTokens).toBe(50)
  })

  it('maps tool_use blocks and extracts bash commands', async () => {
    const path = join(tmpDir, 'session-uuid-1.json')
    await writeFile(path, makeSession({
      messages: [
        { role: 'user', content: [text('list and read')] },
        {
          role: 'assistant',
          content: [
            text('running'),
            toolUse('exec_shell', { command: 'ls -la' }),
            toolUse('read_file', { path: 'a.txt' }),
          ],
        },
      ],
    }))

    const calls = await collect(path)
    expect(calls[0]!.tools).toEqual(['Bash', 'Read'])
    expect(calls[0]!.bashCommands).toContain('ls')
  })

  it('produces one call per turn for multi-turn sessions', async () => {
    const path = join(tmpDir, 'session-uuid-1.json')
    await writeFile(path, makeSession({
      messages: [
        { role: 'user', content: [text('first')] },
        { role: 'assistant', content: [text('answer one')] },
        { role: 'user', content: [text('second')] },
        { role: 'assistant', content: [text('answer two')] },
      ],
    }))

    const calls = await collect(path)
    expect(calls).toHaveLength(2)
    expect(calls[0]!.userMessage).toBe('first')
    expect(calls[1]!.userMessage).toBe('second')
  })

  it('falls back to the filename stem when metadata.id is missing', async () => {
    const path = join(tmpDir, 'fallback-id.json')
    await writeFile(path, JSON.stringify({
      metadata: { model: 'deepseek-v4-flash', updated_at: '2026-06-05T12:00:00Z', workspace: '/w/app' },
      messages: [
        { role: 'user', content: [text('q')] },
        { role: 'assistant', content: [text('a')] },
      ],
    }))

    const calls = await collect(path)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.sessionId).toBe('fallback-id')
    expect(calls[0]!.deduplicationKey).toBe('codewhale:fallback-id:0')
  })

  it('deduplicates across parser runs', async () => {
    const path = join(tmpDir, 'session-uuid-1.json')
    await writeFile(path, makeSession({}))

    const seen = new Set<string>()
    const first = await collect(path, 'p', seen)
    const second = await collect(path, 'p', seen)
    expect(first).toHaveLength(1)
    expect(second).toHaveLength(0)
  })

  it('returns empty for missing file', async () => {
    const calls = await collect(join(tmpDir, 'nope.json'))
    expect(calls).toHaveLength(0)
  })

  it('returns empty for invalid JSON', async () => {
    const path = join(tmpDir, 'bad.json')
    await writeFile(path, 'not json')
    const calls = await collect(path)
    expect(calls).toHaveLength(0)
  })
})

describe('codewhale provider - discoverSessions', () => {
  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'codewhale-disc-'))
  })

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('discovers top-level json sessions and reads project from workspace', async () => {
    const sessions = join(tmpDir, 'sessions')
    await mkdir(sessions, { recursive: true })
    await writeFile(join(sessions, 'a.json'), makeSession({ id: 'a', workspace: '/home/user/code/widgets' }))
    await writeFile(join(sessions, 'b.json'), makeSession({ id: 'b', workspace: '/home/user/code/gadgets' }))
    // Should be ignored: checkpoints subdir, tmp sibling, artifact subdir.
    await mkdir(join(sessions, 'checkpoints'), { recursive: true })
    await writeFile(join(sessions, 'checkpoints', 'latest.json'), makeSession({ id: 'cp' }))
    await writeFile(join(sessions, 'a.json.tmp'), 'partial')
    await mkdir(join(sessions, 'a'), { recursive: true })

    const provider = createCodeWhaleProvider(tmpDir)
    const found = await provider.discoverSessions()

    expect(found).toHaveLength(2)
    expect(found.every(s => s.provider === 'codewhale')).toBe(true)
    expect(found.find(s => s.path.endsWith('a.json'))!.project).toBe('widgets')
    expect(found.find(s => s.path.endsWith('b.json'))!.project).toBe('gadgets')
  })

  it('returns empty when the session dir does not exist', async () => {
    const provider = createCodeWhaleProvider(join(tmpDir, 'nope'))
    expect(await provider.discoverSessions()).toHaveLength(0)
  })
})

describe('codewhale provider - metadata', () => {
  it('has correct name and displayName', () => {
    expect(codewhale.name).toBe('codewhale')
    expect(codewhale.displayName).toBe('CodeWhale')
  })

  it('maps model display names with longest-prefix match', () => {
    expect(codewhale.modelDisplayName('deepseek-v4-pro')).toBe('DeepSeek v4 Pro')
    expect(codewhale.modelDisplayName('deepseek-v4-flash')).toBe('DeepSeek v4 Flash')
    expect(codewhale.modelDisplayName('deepseek-v4-pro-20260423')).toBe('DeepSeek v4 Pro')
    expect(codewhale.modelDisplayName('unknown-model')).toBe('unknown-model')
  })

  it('maps tool display names', () => {
    expect(codewhale.toolDisplayName('exec_shell')).toBe('Bash')
    expect(codewhale.toolDisplayName('read_file')).toBe('Read')
    expect(codewhale.toolDisplayName('apply_patch')).toBe('Edit')
    expect(codewhale.toolDisplayName('unknown_tool')).toBe('unknown_tool')
  })
})
