import { readdir, readFile } from 'fs/promises'
import { basename, join } from 'path'
import { homedir } from 'os'

import { readSessionFile, readSessionLines } from '../fs-utils.js'
import { calculateCost } from '../models.js'
import { extractBashCommands } from '../bash-utils.js'
import type { ToolCall } from '../types.js'
import type { Provider, SessionSource, SessionParser, ParsedProviderCall } from './types.js'

// reasonix (esengine/DeepSeek-Reasonix) writes one session per project under
// ~/.reasonix/sessions as a set of sibling files:
//   code-<project>.events.jsonl   <- the authoritative typed event stream
//   code-<project>.jsonl          <- provider.Message transcript (user/assistant)
//   code-<project>.meta.json      <- { workspace, totalCostUsd, ... }
//   code-<project>__archive_<ts>.* <- compaction archives (older turns)
// Crucially, the events log carries REAL per-turn token usage and cost in
// `model.final` events, so this is a real-token provider (not estimated).
// Each `model.final` = one assistant turn = one ParsedProviderCall.
const MIN_REASONABLE_TIMESTAMP_MS = 1_000_000_000_000

// reasonix builtin tool names -> CodeBurn standard names.
const toolNameMap: Record<string, string> = {
  read_file: 'Read',
  run_command: 'Bash',
  run_background: 'Bash',
  edit_file: 'Edit',
  multi_edit: 'Edit',
  write_file: 'Write',
  glob: 'Glob',
  search_files: 'Grep',
  list_directory: 'LS',
  directory_tree: 'LS',
  todo_write: 'TodoWrite',
}

const modelDisplayNames: Record<string, string> = {
  'deepseek-v4-pro': 'DeepSeek v4 Pro',
  'deepseek-v4-flash': 'DeepSeek v4 Flash',
  'deepseek-pro': 'DeepSeek Pro',
  'deepseek-flash': 'DeepSeek Flash',
  'deepseek-reasoner': 'DeepSeek Reasoner',
}

const modelDisplayEntries = Object.entries(modelDisplayNames).sort((a, b) => b[0].length - a[0].length)

type ReasonixUsage = {
  prompt_tokens?: number
  completion_tokens?: number
  prompt_cache_hit_tokens?: number
  prompt_cache_miss_tokens?: number
}

type ReasonixEvent = {
  type?: string
  turn?: number
  ts?: string
  model?: string
  name?: string
  args?: unknown
  usage?: ReasonixUsage
}

type ReasonixMeta = {
  workspace?: string
}

function mapTool(raw: string): string {
  return toolNameMap[raw] ?? raw
}

// Each events file is its own session: the filename stem (minus the
// .events.jsonl extension) is the session id, so a project's live file and each
// of its compaction archives count independently. Their model.final timestamps
// are disjoint (older turns are moved into archives), so independent dedup is
// safe. `code-aimeter.events.jsonl` -> `code-aimeter`;
// `code-aimeter__archive_2026….events.jsonl` -> `code-aimeter__archive_2026…`.
function sessionIdFor(eventsPath: string): string {
  return basename(eventsPath).replace(/\.events\.jsonl$/, '')
}

function commandFromArgs(args: unknown): string | null {
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    const cmd = (args as Record<string, unknown>)['command']
    if (typeof cmd === 'string') return cmd
  }
  return null
}

// Best-effort: the events log has no user-message events; pull them from the
// sibling transcript and match them to model.final events in order.
async function readUserMessages(eventsPath: string): Promise<string[]> {
  const transcriptPath = eventsPath.replace(/\.events\.jsonl$/, '.jsonl')
  const raw = await readSessionFile(transcriptPath)
  if (raw === null) return []
  const msgs: string[] = []
  for (const line of raw.split('\n')) {
    const t = line.trim()
    if (!t) continue
    try {
      const m = JSON.parse(t) as { role?: string; content?: unknown }
      if (m.role === 'user' && typeof m.content === 'string') msgs.push(m.content.slice(0, 500))
    } catch { /* skip */ }
  }
  return msgs
}

function createParser(source: SessionSource, seenKeys: Set<string>): SessionParser {
  return {
    async *parse(): AsyncGenerator<ParsedProviderCall> {
      const sessionId = sessionIdFor(source.path)
      const userMessages = await readUserMessages(source.path)
      const meta = await loadMeta(source.path)
      const projectPath = typeof meta?.workspace === 'string' ? meta.workspace : undefined

      let currentModel = ''
      let currentTurn = -1
      let tools: string[] = []
      let bashCommands: string[] = []
      let finalIdx = 0

      for await (const rawLine of readSessionLines(source.path)) {
        const t = rawLine.trim()
        if (!t) continue

        let ev: ReasonixEvent
        try {
          ev = JSON.parse(t) as ReasonixEvent
        } catch {
          continue
        }

        switch (ev.type) {
          case 'model.turn.started': {
            if (typeof ev.model === 'string') currentModel = ev.model
            if (ev.turn !== currentTurn) { tools = []; bashCommands = []; currentTurn = ev.turn ?? currentTurn }
            break
          }
          case 'tool.call': {
            if (typeof ev.name === 'string') {
              tools.push(mapTool(ev.name))
              if ((ev.name === 'run_command' || ev.name === 'run_background')) {
                const cmd = commandFromArgs(ev.args)
                if (cmd) bashCommands.push(...extractBashCommands(cmd))
              }
            }
            break
          }
          case 'model.final': {
            const usage = ev.usage
            const ts = ev.ts
            const userMessage = userMessages[finalIdx] ?? ''
            finalIdx++
            if (!usage || typeof ts !== 'string') break

            const tsDate = new Date(ts)
            if (Number.isNaN(tsDate.getTime()) || tsDate.getTime() < MIN_REASONABLE_TIMESTAMP_MS) break

            const dedupKey = `reasonix:${sessionId}:${ts}`
            if (seenKeys.has(dedupKey)) break

            const promptTokens = usage.prompt_tokens ?? 0
            const cacheRead = usage.prompt_cache_hit_tokens ?? 0
            // DeepSeek: prompt_tokens = cache_hit + cache_miss (hit is a subset),
            // so the non-cached input is the miss count.
            const inputTokens = usage.prompt_cache_miss_tokens ?? Math.max(0, promptTokens - cacheRead)
            const outputTokens = usage.completion_tokens ?? 0
            const model = currentModel || 'deepseek-v4-pro'

            const turnTools = [...new Set(tools)]
            const turnBash = [...new Set(bashCommands)]
            tools = []
            bashCommands = []

            // Real token counts -> LiteLLM pricing gives results that match
            // reasonix's own costUsd within rounding, so this is NOT estimated.
            const costUSD = calculateCost(model, inputTokens, outputTokens, 0, cacheRead, 0)
            seenKeys.add(dedupKey)

            yield {
              provider: 'reasonix',
              model,
              inputTokens,
              outputTokens,
              cacheCreationInputTokens: 0,
              cacheReadInputTokens: cacheRead,
              cachedInputTokens: cacheRead,
              reasoningTokens: 0,
              webSearchRequests: 0,
              costUSD,
              tools: turnTools,
              bashCommands: turnBash,
              toolSequence: turnTools.length > 0 ? [turnTools.map(tool => ({ tool }))] : undefined,
              timestamp: tsDate.toISOString(),
              speed: 'standard',
              deduplicationKey: dedupKey,
              turnId: `${sessionId}:turn-${ev.turn ?? finalIdx}`,
              userMessage,
              sessionId,
              project: source.project,
              projectPath,
            } satisfies ParsedProviderCall
            break
          }
          default:
            break
        }
      }
    },
  }
}

// --- Discovery ---

function sanitizeProject(workspace: string): string {
  const base = workspace.replace(/[/\\]+$/, '').split(/[/\\]/).filter(Boolean).pop()
  return base || 'unknown'
}

async function loadMeta(eventsPath: string): Promise<ReasonixMeta | null> {
  const metaPath = eventsPath.replace(/\.events\.jsonl$/, '.meta.json')
  try {
    const raw = await readFile(metaPath, 'utf-8')
    const data = JSON.parse(raw) as ReasonixMeta
    return data && typeof data === 'object' ? data : null
  } catch {
    return null
  }
}

// reasonix stores its sessions under ~/.reasonix/sessions on every platform.
function getSessionDir(override?: string): string {
  if (override) return override
  return join(homedir(), '.reasonix', 'sessions')
}

async function discoverSessions(sessionDir: string): Promise<SessionSource[]> {
  let entries
  try {
    entries = await readdir(sessionDir, { withFileTypes: true })
  } catch {
    return []
  }

  const sources: SessionSource[] = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.events.jsonl')) continue
    const path = join(sessionDir, entry.name)

    const meta = await loadMeta(path)
    const project = meta?.workspace ? sanitizeProject(meta.workspace) : 'unknown'
    sources.push({ path, project, provider: 'reasonix' })
  }

  return sources
}

export function createReasonixProvider(sessionDirOverride?: string): Provider {
  const sessionDir = getSessionDir(sessionDirOverride)

  return {
    name: 'reasonix',
    displayName: 'Reasonix',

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
      return discoverSessions(sessionDir)
    },

    createSessionParser(source: SessionSource, seenKeys: Set<string>): SessionParser {
      return createParser(source, seenKeys)
    },
  }
}

export const reasonix = createReasonixProvider()
