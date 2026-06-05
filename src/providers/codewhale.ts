import { readdir } from 'fs/promises'
import { basename, join } from 'path'
import { homedir } from 'os'

import { readSessionFile } from '../fs-utils.js'
import { calculateCost } from '../models.js'
import { extractBashCommands } from '../bash-utils.js'
import type { ToolCall } from '../types.js'
import type { Provider, SessionSource, SessionParser, ParsedProviderCall } from './types.js'

// CodeWhale (Hmbown/CodeWhale) is a Rust terminal agent for DeepSeek V4. Its
// interactive TUI store writes one pretty-printed JSON `SavedSession` per
// session file. That file carries the model, workspace and an aggregate
// `total_tokens` + dollar cost, but NO per-message token breakdown — granular
// usage lives only in memory / the separate runtime thread store. So CodeBurn
// treats it as an estimated-token provider (like Kiro): estimate tokens from
// message text, price via the LiteLLM snapshot, mark costIsEstimated.
// Source: vendor/CodeWhale/crates/tui/src/session_manager.rs:99-207,
// crates/tui/src/models.rs:75-128.
const CHARS_PER_TOKEN = 4
const MIN_REASONABLE_TIMESTAMP_MS = 1_000_000_000_000

// CodeWhale builtin tool names -> CodeBurn standard names. Source:
// vendor/CodeWhale/crates/tui/src/tools/*.rs.
const toolNameMap: Record<string, string> = {
  exec_shell: 'Bash',
  read_file: 'Read',
  write_file: 'Write',
  edit_file: 'Edit',
  apply_patch: 'Edit',
  fim_edit: 'Edit',
  list_dir: 'LS',
  grep_files: 'Grep',
  file_search: 'Glob',
  fetch_url: 'WebFetch',
  task_create: 'Agent',
}

// DeepSeek V4 ids that CodeWhale stores in metadata.model. Longest-prefix
// matched; pricing is handled by the LiteLLM snapshot (deepseek-v4-* are
// first-class keys) plus the deepseek-flash/pro aliases in src/models.ts.
const modelDisplayNames: Record<string, string> = {
  'deepseek-v4-pro': 'DeepSeek v4 Pro',
  'deepseek-v4-flash': 'DeepSeek v4 Flash',
  'deepseek-pro': 'DeepSeek Pro',
  'deepseek-flash': 'DeepSeek Flash',
  'deepseek-reasoner': 'DeepSeek Reasoner',
}

const modelDisplayEntries = Object.entries(modelDisplayNames).sort((a, b) => b[0].length - a[0].length)

type ContentBlock = {
  type?: string
  text?: string
  thinking?: string
  name?: string
  input?: Record<string, unknown>
}

type CodeWhaleMessage = {
  role?: string
  content?: ContentBlock[]
}

type SessionCostSnapshot = {
  session_cost_usd?: number
}

type SessionMetadata = {
  id?: string
  title?: string
  created_at?: string
  updated_at?: string
  total_tokens?: number
  model?: string
  workspace?: string
  cost?: SessionCostSnapshot
}

type SavedSession = {
  metadata?: SessionMetadata
  messages?: CodeWhaleMessage[]
}

function mapTool(raw: string): string {
  return toolNameMap[raw] ?? raw
}

function blocksText(blocks: ContentBlock[] | undefined, field: 'text' | 'thinking'): number {
  if (!Array.isArray(blocks)) return 0
  let chars = 0
  for (const b of blocks) {
    const v = b?.[field]
    if (typeof v === 'string') chars += v.length
  }
  return chars
}

function firstText(blocks: ContentBlock[] | undefined): string {
  if (!Array.isArray(blocks)) return ''
  const parts: string[] = []
  for (const b of blocks) {
    if (b?.type === 'text' && typeof b.text === 'string') parts.push(b.text)
  }
  return parts.join(' ')
}

type PendingTurn = {
  userMessage: string
  outputChars: number
  reasoningChars: number
  tools: string[]
  bashCommands: string[]
  toolSequence: ToolCall[][]
  hasAssistant: boolean
}

function newTurn(userMessage: string): PendingTurn {
  return { userMessage, outputChars: 0, reasoningChars: 0, tools: [], bashCommands: [], toolSequence: [], hasAssistant: false }
}

function parseSession(
  session: SavedSession,
  sessionId: string,
  project: string,
  projectPath: string | undefined,
  timestamp: Date,
  seenKeys: Set<string>,
): ParsedProviderCall[] {
  const results: ParsedProviderCall[] = []
  const model = session.metadata?.model || 'deepseek-v4-pro'
  const iso = timestamp.toISOString()
  const messages = session.messages
  if (!Array.isArray(messages)) return results

  let turn: PendingTurn | null = null
  let turnIndex = 0

  const flush = () => {
    if (!turn || !turn.hasAssistant) { turn = null; return }
    const t = turn
    const dedupKey = `codewhale:${sessionId}:${turnIndex}`
    turnIndex++
    if (seenKeys.has(dedupKey)) { turn = null; return }

    const outputTokens = Math.ceil(t.outputChars / CHARS_PER_TOKEN)
    const reasoningTokens = Math.ceil(t.reasoningChars / CHARS_PER_TOKEN)
    const inputTokens = Math.ceil(t.userMessage.length / CHARS_PER_TOKEN)
    if (outputTokens === 0 && reasoningTokens === 0) { turn = null; return }

    // DeepSeek bills reasoning at the output rate; calculateCost has no
    // reasoning parameter, so fold reasoning into output for pricing while
    // reporting reasoningTokens separately.
    const costUSD = calculateCost(model, inputTokens, outputTokens + reasoningTokens, 0, 0, 0)
    seenKeys.add(dedupKey)

    results.push({
      provider: 'codewhale',
      model,
      inputTokens,
      outputTokens,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      cachedInputTokens: 0,
      reasoningTokens,
      webSearchRequests: 0,
      costUSD,
      costIsEstimated: true,
      tools: [...new Set(t.tools)],
      bashCommands: [...new Set(t.bashCommands)],
      toolSequence: t.toolSequence.length > 1 ? t.toolSequence : undefined,
      timestamp: iso,
      speed: 'standard',
      deduplicationKey: dedupKey,
      userMessage: t.userMessage,
      sessionId,
      project,
      projectPath,
    })
    turn = null
  }

  for (const msg of messages) {
    const role = msg.role
    if (role === 'user') {
      flush()
      turn = newTurn(firstText(msg.content).slice(0, 500))
      continue
    }
    if (role === 'assistant') {
      if (!turn) turn = newTurn('')
      turn.hasAssistant = true
      turn.outputChars += blocksText(msg.content, 'text')
      turn.reasoningChars += blocksText(msg.content, 'thinking')
      if (Array.isArray(msg.content)) {
        const seq: ToolCall[] = []
        for (const b of msg.content) {
          if (b?.type !== 'tool_use' || typeof b.name !== 'string') continue
          const mapped = mapTool(b.name)
          turn.tools.push(mapped)
          seq.push({ tool: mapped })
          if (b.name === 'exec_shell' && b.input && typeof b.input.command === 'string') {
            turn.bashCommands.push(...extractBashCommands(b.input.command))
          }
        }
        if (seq.length > 0) turn.toolSequence.push(seq)
      }
      continue
    }
    // 'tool' / 'system' roles carry no billable assistant output; ignore.
  }
  flush()

  return results
}

function createParser(source: SessionSource, seenKeys: Set<string>): SessionParser {
  return {
    async *parse(): AsyncGenerator<ParsedProviderCall> {
      const raw = await readSessionFile(source.path)
      if (raw === null) return

      let session: SavedSession
      try {
        session = JSON.parse(raw) as SavedSession
      } catch {
        return
      }
      if (!session || typeof session !== 'object' || !Array.isArray(session.messages)) return

      const meta = session.metadata ?? {}
      const sessionId = (typeof meta.id === 'string' && meta.id) || basename(source.path, '.json')
      const projectPath = typeof meta.workspace === 'string' ? meta.workspace : undefined

      const timestamp = parseTimestamp(meta.updated_at) ?? parseTimestamp(meta.created_at)
      if (!timestamp) return

      const calls = parseSession(session, sessionId, source.project, projectPath, timestamp, seenKeys)
      for (const call of calls) yield call
    },
  }
}

function parseTimestamp(value: string | undefined): Date | null {
  if (typeof value !== 'string' || !value) return null
  const d = new Date(value)
  if (Number.isNaN(d.getTime()) || d.getTime() < MIN_REASONABLE_TIMESTAMP_MS) return null
  return d
}

// --- Discovery ---

function sanitizeProject(workspace: string): string {
  const base = workspace.replace(/[/\\]+$/, '').split(/[/\\]/).filter(Boolean).pop()
  return base || 'unknown'
}

// Replicates CodeWhale's resolve_state_dir: prefer $CODEWHALE_HOME, else probe
// both ~/.codewhale/sessions and the legacy ~/.deepseek/sessions. Source:
// vendor/CodeWhale/crates/config/src/lib.rs:2135-2196.
function getSessionDirs(override?: string): string[] {
  if (override) return [join(override, 'sessions')]
  const home = process.env['CODEWHALE_HOME']
  if (home && home.trim()) return [join(home, 'sessions')]
  return [
    join(homedir(), '.codewhale', 'sessions'),
    join(homedir(), '.deepseek', 'sessions'),
  ]
}

// Read just the workspace from a session file's metadata so discovery can
// group by project. Session files are small enough to read whole.
async function readProject(path: string): Promise<{ project: string; sessionId: string } | null> {
  const raw = await readSessionFile(path)
  if (raw === null) return null
  try {
    const session = JSON.parse(raw) as SavedSession
    const meta = session.metadata ?? {}
    if (!Array.isArray(session.messages)) return null
    const sessionId = (typeof meta.id === 'string' && meta.id) || basename(path, '.json')
    const project = typeof meta.workspace === 'string' ? sanitizeProject(meta.workspace) : 'unknown'
    return { project, sessionId }
  } catch {
    return null
  }
}

async function discoverSessions(sessionDirs: string[]): Promise<SessionSource[]> {
  const sources: SessionSource[] = []
  const seenIds = new Set<string>()

  for (const dir of sessionDirs) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }

    for (const entry of entries) {
      // Top-level *.json sessions only — skip the checkpoints/ subdir, per-session
      // artifact dirs, and atomic-write *.tmp siblings.
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue

      const path = join(dir, entry.name)
      const info = await readProject(path)
      if (!info) continue
      // A user mid-migration may have the same session id under both
      // ~/.codewhale and ~/.deepseek; count it once (codewhale dir wins).
      if (seenIds.has(info.sessionId)) continue
      seenIds.add(info.sessionId)

      sources.push({ path, project: info.project, provider: 'codewhale' })
    }
  }

  return sources
}

export function createCodeWhaleProvider(sessionDirOverride?: string): Provider {
  const sessionDirs = getSessionDirs(sessionDirOverride)

  return {
    name: 'codewhale',
    displayName: 'CodeWhale',

    modelDisplayName(model: string): string {
      for (const [key, name] of modelDisplayEntries) {
        if (model === key || model.startsWith(key + '-')) return name
      }
      return model
    },

    toolDisplayName(rawTool: string): string {
      return mapTool(rawTool)
    },

    async discoverSessions(): Promise<SessionSource[]> {
      return discoverSessions(sessionDirs)
    },

    createSessionParser(source: SessionSource, seenKeys: Set<string>): SessionParser {
      return createParser(source, seenKeys)
    },
  }
}

export const codewhale = createCodeWhaleProvider()
