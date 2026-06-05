# Reasonix

[esengine/DeepSeek-Reasonix](https://github.com/esengine/DeepSeek-Reasonix) — DeepSeek's native terminal coding agent, default model `deepseek-v4-pro`, default currency ¥.

- **Source:** `src/providers/reasonix.ts`
- **Loading:** eager (`src/providers/index.ts`) — JSONL streaming, no native dependency.
- **Test:** `tests/providers/reasonix.test.ts`
- **Type:** **real tokens** — the event log records actual per-turn usage and cost, so this is *not* an estimated provider.

> The vendored submodule (`vendor/DeepSeek-Reasonix`, branch `main-v2`) is the
> Go rewrite, whose on-disk layout differs from the format the currently shipping
> release actually writes. This parser targets the **real on-disk format** found
> under `~/.reasonix/sessions` (verified against live data), per CONTRIBUTING's
> "real data wins" rule.

## Where it reads from

`~/.reasonix/sessions/` (all platforms). Each project gets a set of sibling
files keyed by `code-<project>`:

| File | Role |
|---|---|
| `code-<project>.events.jsonl` | **authoritative** typed event stream (read here) |
| `code-<project>.jsonl` | provider-message transcript (user/assistant text) — used for user messages |
| `code-<project>.meta.json` | `{ workspace, totalCostUsd, … }` — used for project path |
| `code-<project>__archive_<ts>.events.jsonl` | compaction archives of older turns |

Each file is its own session (the filename stem is the session id), so a
project's live file and each of its archives count independently. Archives are
disjoint from the live file — older turns are *moved* out on compaction — so
there is no double-counting.

## Storage format

JSONL, one event per line. Relevant event types:

- `model.turn.started` → `{ turn, model, ts }` — the model for the turn.
- `tool.call` → `{ turn, name, args }` — a tool invocation; `run_command` / `run_background` put the shell command in `args.command`.
- `model.final` → `{ turn, ts, content, usage, costUsd }` — **end of an assistant turn, with real token usage**:
  `usage = { prompt_tokens, completion_tokens, total_tokens, prompt_cache_hit_tokens, prompt_cache_miss_tokens }`.

There are no user-message events in this stream; user text lives in the sibling
`.jsonl` transcript.

## Parser

Streams the events file (`readSessionLines`). One `ParsedProviderCall` per
`model.final`:

- `model` = the most recent `model.turn.started`'s model (fallback `deepseek-v4-pro`).
- `inputTokens` = `prompt_cache_miss_tokens`, `cacheReadInputTokens` = `prompt_cache_hit_tokens` (DeepSeek counts cache-hit *inside* `prompt_tokens`), `outputTokens` = `completion_tokens`.
- `tools` / `bashCommands` = the `tool.call` events accumulated for that turn.
- `timestamp` = the event `ts`; `userMessage` = the matching user line from the sibling transcript (best-effort, in order); `projectPath` from `.meta.json`'s `workspace`.

## Pricing

Real tokens through `calculateCost()` — **not** estimated. Models report as
`deepseek-v4-pro` / `deepseek-v4-flash`, which are priced keys in the LiteLLM
snapshot, so the result matches Reasonix's own `costUsd` to within rounding
(verified on live data: a turn Reasonix billed at `$0.005635425` prices at
`$0.005635`). The provider-entry-name forms `deepseek-flash` / `deepseek-pro`,
if they ever appear, are aliased to the v4 ids in `src/models.ts`. Reasonix's
own ¥ pricing is ignored; CodeBurn always prices in USD.

## Caching

None at the provider level. The daily aggregation cache (`src/daily-cache.ts`)
reuses prior computed days.

## Deduplication key

`reasonix:<sessionId>:<model.final ts>`, where `sessionId` is the full events
filename stem (e.g. `code-app` or `code-app__archive_2026…`). Each file is an
independent session, so the key de-dupes within a file / across re-reads of the
same file, not across a project's separate files (their turn timestamps are
disjoint, so nothing is double-counted).

## Quirks

- **Two files per session.** The `.events.jsonl` (authoritative usage/cost) and the `.jsonl` transcript (user/assistant text) are separate; user messages are matched from the transcript in order (best-effort — slash commands / repeated prompts can shift the pairing).
- **No reasoning split.** `completion_tokens` already includes reasoning; there's no separate reasoning count, so `reasoningTokens` is 0.
- **DeepSeek cache semantics.** `prompt_tokens = cache_hit + cache_miss` (hit is a subset of input), so input is the *miss* count — don't add cache-hit on top.
- **Each file is an independent session.** The session id is the full events filename, so a project's live file and each compaction archive count as separate sessions. Archives hold turns *moved* out of the live file, so they are disjoint and don't double-count.
- **Currency is ¥ — ignored.** `meta.json` carries `totalCostUsd` and a `balanceCurrency` (CNY); CodeBurn re-prices in USD via LiteLLM rather than trusting either.

## When fixing a bug here

1. Decide whether it's **discovery** (sessions not found) or **parsing** (found but wrong numbers).
2. Discovery: confirm the layout under `~/.reasonix/sessions` — it's `code-<project>.events.jsonl` plus `.jsonl` / `.meta.json` siblings, not a single file.
3. Parsing: the event types are `model.turn.started` / `tool.call` / `model.final` (real `usage`). Add a fixture and a test in `tests/providers/reasonix.test.ts`; do not mock the filesystem.
4. If a future Go release changes the layout (see the `main-v2` submodule), add a second discovery/parse path rather than replacing this one.
