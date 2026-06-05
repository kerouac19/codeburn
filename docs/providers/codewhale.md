# CodeWhale

[Hmbown/CodeWhale](https://github.com/Hmbown/CodeWhale) — a Rust terminal coding agent for DeepSeek V4 (the `codewhale` / `codewhale-tui` binaries, formerly `deepseek-tui`).

- **Source:** `src/providers/codewhale.ts`
- **Loading:** eager (`src/providers/index.ts`) — pure JSON, no native dependency.
- **Test:** `tests/providers/codewhale.test.ts`
- **Type:** **estimated** — tokens are estimated from message text (see Pricing).

## Where it reads from

The interactive TUI session store, one pretty-printed JSON file per session.
Discovery replicates CodeWhale's `resolve_state_dir` (read-with-fallback):

| Condition | Directory |
|---|---|
| `$CODEWHALE_HOME` set | `$CODEWHALE_HOME/sessions/` |
| default (current) | `~/.codewhale/sessions/` |
| default (legacy) | `~/.deepseek/sessions/` |

When `$CODEWHALE_HOME` is unset we probe **both** `~/.codewhale` and the legacy
`~/.deepseek` dir and de-duplicate by session id (a user mid-migration may have
sessions split across both; the `~/.codewhale` copy wins). Only top-level
`*.json` files are sessions — the `checkpoints/` subdir (`latest.json`,
`offline_queue.json`), per-session artifact subdirs, and atomic-write `*.tmp`
siblings are skipped.

> CodeWhale also has a **separate** runtime thread store
> (`~/.codewhale/tasks/runtime/{threads,turns,items}/`) used by the HTTP /
> background path. Its `turns/<id>.json` files *do* carry real per-turn
> `usage` (input/output/`prompt_cache_hit`/reasoning), but that is not the
> interactive TUI's data and is not read here. See Quirks.

## Storage format

JSON. Each file is a single `SavedSession` object
(`vendor/CodeWhale/crates/tui/src/session_manager.rs:188-207`), rewritten
atomically on every save:

- `metadata`: `{ id, title, created_at, updated_at, message_count, total_tokens, model, workspace, cost{ session_cost_usd/cny, … } }` — RFC3339 timestamps; `model` and `workspace` live here (not in the filename, not per-message).
- `messages`: `Message[]`, each `{ role, content: ContentBlock[] }`. `ContentBlock` is a `#[serde(tag="type")]` enum: `text{text}`, `thinking{thinking}` (reasoning), `tool_use{id,name,input}`, `tool_result{…}`, etc. (`crates/tui/src/models.rs:75-128`).

## Parser

One `ParsedProviderCall` per user→assistant turn (split on `role === 'user'`).
Per turn we estimate `outputTokens` from assistant `text` block length and
`reasoningTokens` from `thinking` block length (`CHARS_PER_TOKEN = 4`);
`inputTokens` from the user message length. Tools come from `tool_use` blocks
(mapped to canonical names); `exec_shell` commands are pulled from
`input.command` and fed to `extractBashCommands`. `model` is taken from
`metadata.model`, `timestamp` from `metadata.updated_at` (fallback
`created_at`), and `project`/`projectPath` from `metadata.workspace`.

## Pricing

Estimated. The interactive session JSON persists only an **aggregate**
`metadata.total_tokens` (input+output sum, no cache/reasoning split) and a
dollar `cost` snapshot — there is no per-call token breakdown to report, so
every call is priced via `calculateCost()` on estimated tokens with
`costIsEstimated = true`. DeepSeek V4 model ids (`deepseek-v4-pro` default,
`deepseek-v4-flash`) are first-class keys in the LiteLLM snapshot; the
`deepseek-flash` / `deepseek-pro` entry-name aliases are mapped to them in
`src/models.ts` (`BUILTIN_ALIASES`). DeepSeek bills reasoning at the output
rate, so reasoning tokens are folded into output for pricing while still
reported separately.

## Caching

None at the provider level. The daily aggregation cache (`src/daily-cache.ts`)
reuses prior computed days.

## Deduplication key

`codewhale:<sessionId>:<turnIndex>` where `sessionId` is `metadata.id` (== the
filename stem, a validated UUID v4). Discovery additionally de-dupes the same
session id across `~/.codewhale` and `~/.deepseek`.

## Quirks

- **Two unrelated stores.** The TUI `sessions/<uuid>.json` (read here) and the runtime `tasks/runtime/…` store are not mirrored. Real per-turn token usage lives only in the runtime turns; the TUI session has just an aggregate `total_tokens` + cost. We deliberately read the user-facing TUI store and estimate, matching CodeBurn's other estimated providers (Kiro/Warp).
- **No per-message tokens or timestamps.** Token/usage breakdown is in-memory only at runtime (`MessageResponse.usage`), never serialized into `SavedSession`. Per-message records carry only `role` + `content`.
- **Cost is on disk but high-water-marked.** `SessionCostSnapshot` holds real USD/CNY cost, but as a monotonic accumulator (not recoverable per-turn line items), so it is not used for per-call costs.
- **Legacy dir + env overrides.** Always probe both `~/.codewhale` and `~/.deepseek`; honor `$CODEWHALE_HOME`. (The runtime store, if ever added, also honors `$DEEPSEEK_RUNTIME_DIR` / `$DEEPSEEK_TASKS_DIR`.)
- **Model is per-session, last-write-wins.** A session that switched models mid-run only records the final `metadata.model`.

## When fixing a bug here

1. Decide whether it's **discovery** (sessions not found) or **parsing** (found but wrong numbers).
2. Discovery: confirm the on-disk dir against `resolve_state_dir` in `vendor/CodeWhale/crates/config/src/lib.rs:2135-2196`; remember the `~/.codewhale` ↔ `~/.deepseek` fallback and `$CODEWHALE_HOME`.
3. Parsing: the `SavedSession` / `ContentBlock` shapes are in `vendor/CodeWhale/crates/tui/src/session_manager.rs` and `crates/tui/src/models.rs`. Add a fixture and a test in `tests/providers/codewhale.test.ts`; do not mock the filesystem.
4. If you need real (non-estimated) token splits, they only exist in the runtime `turns/<id>.json` store — that would be a separate discovery path, not a change to this parser.
