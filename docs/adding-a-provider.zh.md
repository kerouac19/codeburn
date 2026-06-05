# 接入新工具(Provider)原理说明

> 本文讲清 CodeBurn 是如何「读懂」一个 AI 编码工具的会话数据的,以及要新增对某个工具的支持需要做哪些事。读完应能独立写出一个可用的 provider。
>
> 配套阅读:`architecture.md`(全局地图)、`providers/README.md`(逐 provider 索引)、`providers/codex.md`(最完整的单 provider 范例)。

---

## 1. 核心思想

CodeBurn 不接管、不代理、不需要 API key。它只做一件事:**把各家工具写在本地磁盘上的会话记录,读出来、统一成同一种结构、再算钱**。

所以「支持一个新工具」本质上就是回答四个问题:

1. **数据在哪?** —— 这个工具把会话写到磁盘的哪个目录/数据库。
2. **什么格式?** —— JSONL、单个 JSON、还是 SQLite。
3. **怎么对应到统一结构?** —— 把它的字段翻译成 `ParsedProviderCall`。
4. **怎么算钱?** —— 用统一的 `calculateCost()` 给 token 定价。

每个 provider 就是 `src/providers/` 下的一个文件,实现同一个 `Provider` 接口。**新增一个工具 = 新增一个文件 + 在注册表里登记一行。** 上层(聚合、缓存、TUI、菜单栏、optimize)完全不用改。

---

## 2. 数据流:一次 `codeburn` 运行发生了什么

```
provider.discoverSessions()          每个 provider 自己去磁盘上找会话文件
        │  → SessionSource[]          { path, project, provider }
        ▼
provider.createSessionParser(source, seenKeys)
        │  → SessionParser
        ▼
parser.parse()  (async generator)    逐条 yield ParsedProviderCall
        │
        ▼
src/parser.ts  parseAllSessions()    汇总成 ProjectSummary[],分类、算重试率
        │
        ▼
src/daily-cache.ts                   按天聚合并持久化
        │
        ▼
输出层(Ink TUI / JSON / menubar-json)
```

关键点:**上层只认 `ParsedProviderCall` 这一种数据**。你的 provider 把任意格式的原始数据,翻译成一串 `ParsedProviderCall`,剩下的事都不用管。

---

## 3. Provider 接口

定义在 `src/providers/types.ts`:

```ts
type Provider = {
  name: string                              // 唯一 id,如 'codex';--provider 过滤、dedup key 都用它
  displayName: string                       // 展示名,如 'Codex'
  modelDisplayName(model: string): string   // 原始模型名 → 展示名,如 'gpt-5.4' → 'GPT-5.4'
  toolDisplayName(rawTool: string): string  // 原始工具名 → 统一工具名,如 'exec_command' → 'Bash'
  discoverSessions(): Promise<SessionSource[]>
  createSessionParser(source: SessionSource, seenKeys: Set<string>): SessionParser
}
```

`SessionParser` 只有一个方法:

```ts
type SessionParser = {
  parse(): AsyncGenerator<ParsedProviderCall>
}
```

### 你要产出的统一结构:`ParsedProviderCall`

一条 = 一次 API 调用(通常对应模型的一个「回合」)。字段:

```ts
type ParsedProviderCall = {
  provider: string                    // 同 Provider.name
  model: string                       // 原始模型名(用于定价,别提前转成展示名)
  inputTokens: number                 // 非缓存输入 token(见 §5「缓存语义」)
  outputTokens: number
  cacheCreationInputTokens: number    // 缓存写
  cacheReadInputTokens: number        // 缓存读
  cachedInputTokens: number
  reasoningTokens: number             // 思考/推理 token,没有就填 0
  webSearchRequests: number
  costUSD: number                     // 用 calculateCost() 算出来
  costIsEstimated?: boolean           // token 数是估的(按字符数)就置 true
  tools: string[]                     // 这一回合用到的工具(已映射成统一名)
  bashCommands: string[]              // 执行过的 shell 命令(用 extractBashCommands 解析)
  timestamp: string                   // ISO 字符串
  speed: 'standard' | 'fast'          // Claude 有 fast 模式倍率,其余填 'standard'
  deduplicationKey: string            // 见 §4
  turnId?: string                     // 同一用户回合内多次调用共享一个 id
  toolSequence?: ToolCall[][]         // 工具调用顺序,用于「一次过率」重试检测
  userMessage: string                 // 该回合的首条用户消息(截断到 ~500 字)
  sessionId: string
  project?: string
  projectPath?: string
}
```

不确定的数值字段一律填 `0`,不要填 `undefined`。

---

## 4. 去重:`seenKeys` 是全局的

`createSessionParser(source, seenKeys)` 里那个 `seenKeys: Set<string>` **由 `src/parser.ts` 在整轮运行里共享给所有 provider**。它存在的原因:同一个回合可能在两个地方都有记录(比如 Claude 自己的日志 + 某个镜像、或 fork 出来的会话重放父会话历史),不去重就会重复计费。

约定:**每 yield 一条之前,先查 `seenKeys.has(key)`,命中就跳过;否则 `seenKeys.add(key)` 再 yield。**

```ts
if (seenKeys.has(dedupKey)) continue
seenKeys.add(dedupKey)
yield call
```

`deduplicationKey` 的设计目标是「同一次真实调用,无论从哪条记录解析出来,都得到同一个 key」。命名惯例:`<provider>:<sessionId>:<某个稳定的唯一量>`。例如 Codex 用累计 token 总量做唯一量:`codex:<sessionId>:<cumulativeTotal>`;Gemini 用消息 id:`gemini:<sessionId>:<messageId>`。**不要用数组下标或时间戳单独做 key**(重放/fork 会撞或会漏),除非没有更稳定的量(估算路径才退而用 `:est<n>` 自增)。

---

## 5. 定价:统一走 `calculateCost()`

来自 `src/models.ts`:

```ts
calculateCost(
  model,                      // 原始模型名
  inputTokens,                // 非缓存输入
  outputTokens,              // 普通输出 +(若有)推理 token
  cacheCreationTokens,        // 缓存写
  cacheReadTokens,            // 缓存读
  webSearchRequests,
  speed = 'standard',
  oneHourCacheCreationTokens = 0,
): number
```

价格表来自打包进仓库的 LiteLLM 快照(`src/data/litellm-snapshot.json`),Claude / GPT-5 等有硬编码兜底防止模糊匹配定价错误。模型名查不到价时返回 `$0` 并打印一条提示(引导用户用 `codeburn model-alias` 手动映射)。

**两个最容易踩的坑:**

- **缓存语义按 Anthropic 对齐。** Anthropic 把缓存 token 单列;但 OpenAI / Gemini 把 cached 算在 `input_tokens` *里面*。所以这类 provider 必须先把 cached 从 input 里减掉,再填进 `inputTokens`,否则同一批 token 会被按两种价各算一次。Codex 的写法:
  ```ts
  const uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens)
  ```
- **`model` 字段要传原始名**给 `calculateCost`,展示名只在 `modelDisplayName()` 里用。

---

## 6. 三类存储格式,三种读法

### A. 单个 JSON 文件(最简单)—— 参考 `gemini.ts`

整文件读进来 `JSON.parse`,遍历消息数组,逐条产出。用 `readSessionFile()`(`src/fs-utils.ts`,带 128MB 上限保护)。

```ts
import { readSessionFile } from '../fs-utils.js'
const raw = await readSessionFile(source.path)
if (!raw) return
const data = JSON.parse(raw) as MySession
for (const msg of data.messages) { /* ... yield ... */ }
```

### B. JSONL,可能很大(GB 级)—— 参考 `codex.ts`

**不要**整文件读进字符串再 `split('\n')`(会撞 V8 字符串上限)。用 `readSessionLines()` 流式逐行读:

```ts
import { readSessionLines } from '../fs-utils.js'
for await (const rawLine of readSessionLines(source.path, undefined, { largeLineAsBuffer: true })) {
  const entry = parseLine(rawLine)   // rawLine 可能是 string 也可能是 Buffer(超长行)
  // ... 累积一个回合的 token/工具,遇到「结算」事件时产出一条 ...
}
```

通常需要维护「当前回合」的累积状态(待结算的 tools、userMessage、output 字符数),直到读到带 token 用量的事件才结算成一条 `ParsedProviderCall`。

### C. SQLite —— 参考 `crush.ts` / `forge.ts` / `cursor.ts`(必须 lazy 加载)

SQLite 依赖 `better-sqlite3`(可选原生依赖)。用 `src/sqlite.ts` 的封装,**且 provider 必须走 §7 的 lazy 注册**,这样没装该工具的用户不会被原生依赖拖慢、也不会因为缺依赖而报错。

```ts
import { isSqliteAvailable, openDatabase } from '../sqlite.js'
if (!isSqliteAvailable()) return []   // 优雅降级
const db = openDatabase(dbPath)
const rows = db.query<SessionRow>('SELECT ... FROM sessions')
```

SQLite 类 provider 通常配一层结果缓存(见 `cursor-cache.ts`),首次扫描大库慢、之后命中缓存秒出。缓存键用 `mtimeMs + sizeBytes` 做失效。

---

## 7. 注册:eager vs lazy

在 `src/providers/index.ts` 登记。两档:

- **Eager(纯 JS,无重依赖)**:直接 `import`,加进 `coreProviders` 数组即可。绝大多数 JSON/JSONL provider 走这档。
- **Lazy(拉起 SQLite / protobuf 等重依赖)**:用动态 `import()` 包一层 `loadXxx()`,加进 `getAllProviders()` 的 `Promise.all`,并在 `getProvider(name)` 里加一个分支。**lazy import 失败是静默的**——该 provider 这一轮直接缺席,不影响其他 provider。

判断标准:**你的文件 import 了原生模块(sqlite)或会显著拖慢启动吗?** 是 → lazy;否 → eager。

---

## 8. 工具名 / 模型名映射

各家工具的原始名千奇百怪,要统一成 CodeBurn 的标准名(`Read`/`Edit`/`Write`/`Bash`/`Grep`/`Glob`/`Agent`/`WebSearch`…),分类器和面板才认得。用一张表:

```ts
const toolNameMap: Record<string, string> = {
  exec_command: 'Bash',
  read_file: 'Read',
  apply_patch: 'Edit',
  spawn_agent: 'Agent',
  // ...
}
```

`toolDisplayName()` 和 parse 里的工具映射都查这张表。模型名同理,`modelDisplayName()` 把 `gpt-5.4` 显示成 `GPT-5.4`;注意做**最长前缀匹配**,这样未来出现没列出的小版本(`gpt-5.6`)会落回原始 id,而不是错误地塌进 `GPT-5`。

> ⚠️ 热路径红线:在 `src/providers/` 和 `src/parser.ts` 里,**不要对来自解析数据的 key 做 `obj[key] = value` 赋值**(原型污染),CI 的 Semgrep 规则 `no-bracket-assign-hot-paths.yml` 会拦。用 `Map` 或显式白名单。上面这种「字面量定义、字符串字面量取值」的查表是安全的。

---

## 9. 落地步骤清单

新增一个工具 `foo`:

1. **先用真实工具产数据。** 真的用 foo 写几段代码,生成真实会话。**别靠在线文档或 AI 猜测路径和 schema**——工具版本间格式会变,只有看磁盘上的真实文件才作数(这是 CONTRIBUTING 里对新 provider 的硬性要求)。
2. **新建 `src/providers/foo.ts`**,实现 `Provider` 接口。`discoverSessions` 找文件、`createSessionParser` 解析并产出 `ParsedProviderCall`。
3. **保证确定性。** 同样输入必须得到同样输出。除了文档约定的会话路径,不要读时钟/读其它文件;若必须,补一个基于 fixture 的测试。
4. **在 `src/providers/index.ts` 注册**(eager 或 lazy,见 §7)。
5. **写 fixture 测试** `tests/providers/foo.test.ts`:从 `tests/fixtures/` 放一份脱敏真实会话,断言 token、成本、模型名、会话数都对。(claude/gemini/goose/qwen/antigravity 目前缺测试,是已知欠债——别再往这名单里加。)
6. **写文档** `docs/providers/foo.md`:照 `providers/README.md` 说的结构(数据位置 / 格式 / 缓存 / dedup key / quirks / 修 bug 清单),并在 `providers/README.md` 索引表加一行。
7. **本地自测:** `npm run dev -- today --provider foo` 和 `npm run dev -- models --provider foo`,确认成本非零、模型名解析正确、会话数和你在工具里看到的对得上。
8. **PR 附证据:** 截图或终端输出证明确实跑通了真实数据。无证据的新 provider PR 不予审查。

> 流程提醒(CONTRIBUTING):动手写代码前**先在对应 issue 留言**说明方案、等维护者确认;**一次只开一个 PR**;commit **不能带** `Co-authored-by: ... claude/anthropic ...` trailer(有 CI 拦)。

---

## 10. 自检清单

- [ ] `discoverSessions` 找不到目录时返回 `[]` 而不是抛异常(工具没装也得静默)。
- [ ] 每条产出前查/写了 `seenKeys`。
- [ ] `deduplicationKey` 对同一次真实调用稳定唯一。
- [ ] cached token 是否算在 input 里?算了就先减掉再填 `inputTokens`。
- [ ] `model` 传给 `calculateCost` 的是原始名。
- [ ] 大 JSONL 用 `readSessionLines` 流式读,没整文件塞进字符串。
- [ ] SQLite/重依赖 provider 走了 lazy 注册。
- [ ] 工具名映射到了标准名;`modelDisplayName` 用最长前缀匹配。
- [ ] 没有在热路径对解析数据做 `obj[key] =` 赋值。
- [ ] 有 fixture 测试 + provider 文档 + 索引登记。
```
