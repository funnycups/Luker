# Luker 奶人版预设包导入 / 导出规范（v1 · 强制标准）

> **权威代码实现**：`public/scripts/lib/preset-pack.js`、`public/scripts/lib/feature-preset-bundle.js`  
> **适用范围**：工作台奶人版首页（总体整包）及记忆图、编排增强、联网搜索、画图画室（单模块独立包）。凡面向社区分享、第三方预设库或外部编辑器生成的 `.json` 预设文件，须严格遵循本规范。

---

## 1. 统一信封结构（必填字段写死）

```json
{
  "format": "luker-preset-pack",
  "schemaVersion": 1,
  "kind": "bundle | memory | orchestrator | search | image",
  "meta": {
    "id": "memory-mystery-1733040000abc",
    "name": "悬疑长篇记忆图方案",
    "author": "作者署名（可选）",
    "description": "每轮紧跟细节，适合推理伏笔类长篇故事。",
    "tags": ["悬疑", "长篇"],
    "createdAt": "2026-12-01T10:00:00.000Z"
  },
  "payload": {},
  "featurePresets": {
    "可选自定义功能预设名": {}
  }
}
```

| 字段 | 类型 | 强制约束 |
| --- | --- | --- |
| `format` | `string` | **必须精确等于** `"luker-preset-pack"` |
| `schemaVersion` | `number` | **必须精确等于** `1` |
| `kind` | `string` | 仅允许 `"bundle"` / `"memory"` / `"orchestrator"` / `"search"` / `"image"` |
| `meta.name` | `string` | **必填**，去首尾空格后 `1 ~ 40` 字 |
| `meta.author` | `string` | 可选，最长 `24` 字 |
| `meta.description` | `string` | 可选，最长 `160` 字 |
| `meta.tags` | `string[]` | 可选，最多 `6` 个标签，每个最长 `16` 字 |
| `meta.id` | `string` | 可选，仅允许 `[a-zA-Z0-9_-]`，缺失时导入端自动生成 |
| `meta.createdAt` | `string` | ISO-8601 时间字符串，缺失或无效时自动补当前时间 |
| `featurePresets` | `Record<string, object>` | 可选，随包附带的后台功能自定义 OpenAI 预设映射（最多 `12` 个，单个 ≤ `512 KB`，均已剥离连接与密钥字段） |

---

## 2. 安全与防呆硬红线（全入口强制执行）

1. **零隐私与零 API 密钥**：导出与导入两道均执行**白名单提取 + 递归黑名单剥离**，自动剔除一切 `apiKey`、`secret`、`secret-id`、`password`、`proxy-password`、`token`、`apiUrl`、`*ApiPresetName`、`embeddingProfileId`、`rerankProfileId`、`connection`、`chatOverrides`、`chat_metadata`。导入任何社区预设**绝不会改动用户的 API 连接、密钥或主聊天预设**。
2. **随包功能预设原则（仅附带后台功能所需预设）**：
   - 导出时仅自动收集并按需水合各后台功能实际引用的自定义 OpenAI 预设，物理剥离全部连接/端点/密钥字段；**绝不打包当前主聊天预设**，官方内置预设（`luker:builtin:*`）只保留引用名不重复打包本体；
   - 导入应用时对 `featurePresets` 严格执行 `{ select: false }` **仅入库不激活**，绝不切换用户当前主聊天预设；若本地已有同名预设且内容相同则直接复用，内容不同则自动改名避让（`原名 (imported)`）并同步重映射各模块预设绑定，绝不静默覆盖。
3. **文件与安全限制**：单文件体积上限 **`2 MB`**（每条附带功能预设 ≤ `512 KB`，最多 `12` 条）；递归拒绝 `__proto__`、`constructor`、`prototype` 原型链污染键；社区自定义预设列表上限 `40` 条，永不覆盖内置官方预设。
4. **跨入口智能防呆**：
   - 将 **`bundle`（总体整包）** 拖入单模块（如记忆图或编排）导入入口时，只要整包内含该模块配置，自动安全提取该模块部分及该模块实际引用的 `featurePresets` 并提示用户；
   - 将 **单模块独立包** 拖入奶人版首页总导入时，自动识别实际类型并归档/应用；
   - 类型完全不匹配（例如将纯编排包拖入记忆图入口）时明确报错拒绝，绝不静默错写。

---

## 3. 五类 `payload` 字段白名单

### 3.1 `kind: "memory"`（记忆图独立包）
- `enabled` / `autoExtractionEnabled` / `autoCompressionEnabled` / `recallEnabled`：`boolean`
- `cadence`：`{ updateEvery (1~50), extractBatchTurns (1~50), extractContextTurns (0~32), extractExcludeRecentTurns (0~50), llmVisibleRecentMessages (0~200) }`（若可见楼层小于提取周期将给出防失忆提醒）
- `extractMode`：`"oneshot" | "crawl"`，`extractConcurrent` / `extractIncludeWorldInfo`：`boolean`
- `recallMethod`：`"llm" | "rag" | "hybrid"`，附 `recallIncludeWorldInfo`、`recallMaxIterations (2~6)`、`recallQueryMessages (0~64)`、`recallInjectPosition`、`recallInjectDepth`、`recallInjectRole`、`ragUseRerank`、`ragUseQueryRewrite`、`vectorTopK`、`hybridMaxResults`、`persistentInjectionMaxSeqDistance`
- `schema`：节点类型数组（最多 `24` 类，每类最多 `24` 列，`id` 仅限 `[a-zA-Z0-9_-]`）
- `tagFilter`：`{ enabled, mirrorPrompt, black, white, profileName }`
- `prompts`（可选白名单）：`extractTemplate`（必含 `{{nodes}}` 和 `{{edges}}`）、`extractEdgeRules`、`extractCrawlSystemPrompt`、`recallRouteSystemPrompt`、`recallFinalizeSystemPrompt`、`ragRewriteSystemPrompt`、`graphIterSystemPrompt`、`configIterSystemPrompt`（每段 ≤ 32,000 字）
- `presetBindings`（可选）：`{ extract?, recall?, ragRewrite?, request? }`（指向内置引用或随包 `featurePresets`）

### 3.2 `kind: "orchestrator"`（编排独立包）
- `enabled` / `singleAgentModeEnabled` / `pauseMemoryAutoTasks`：`boolean`
- `executionMode`：**必填**，仅允许 `"loop" | "director" | "agenda" | "plan_execute" | "pipeline"`
- `activePresetId`：可选标识字符串
- `presetEntry`：对应模式的完整方案主体（≤ 320KB，已脱敏剥离所有节点/子代理 API 连接名；保留合法 `promptPresetName` 提示词预设绑定；导入时自动写入独立 `pack-*` 槽位，不覆盖官方 `default` / `default-full`）
- `runtime`（可选白名单）：`includeWorldInfoWithPreset`、`maxRecentMessages`、`capsuleInjectPosition`、`capsuleInjectDepth`、`capsuleInjectRole`、`capsuleCustomInstruction`、`reviewRerunMaxRounds`、`nodeIterationMaxRounds`、`toolCallRetryMax`
- `presetBindings`（可选）：`{ llmNode? }`

### 3.3 `kind: "search"`（联网搜索独立包）
- `enabled` / `preRequestEnabled` / `functionCalling`：`boolean`
- `provider`：`"ddg" | "tavily" | "serper" | "brave" | "searxng" | "jina" | "custom"`
- `maxResults (1~20)`、`snippetLength (100~4000)`
- `presetBindings`（可选）：`{ agent? }`

### 3.4 `kind: "image"`（画图画室独立包）
- `enabled` / `autoGenerate` / `interactiveMode` / `functionTool` / `wandVisible` / `commandVisible`：`boolean`
- `stylePreset`、`promptPrefix`、`negativePrompt`

### 3.5 `kind: "bundle"`（工作台总体整包）
- `features`：`{ memory?: boolean, orchestrator?: boolean, search?: boolean, image?: boolean }`（记录各功能总开关状态）
- `modules`：`{ memory?: <MemoryPayload>, orchestrator?: <OrchestratorPayload>, search?: <SearchPayload>, image?: <ImagePayload> }`（至少包含 1 个模块配置或开关）
- `auxiliaryPreset`（可选）：全局后台功能预设引用名（指向内置引用或随包 `featurePresets`）
- `workbenchPreset`（可选）：工作台问问与 AI 帮改默认功能预设引用名

---

## 4. 导出文件命名规范
- 总体整包：`luker-整包-<预设名>.json`
- 记忆图独立包：`luker-记忆图-<预设名>.json`
- 编排独立包：`luker-编排-<预设名>.json`
- 联网搜索：`luker-搜索-<预设名>.json`
- 画图画室：`luker-画室-<预设名>.json`
