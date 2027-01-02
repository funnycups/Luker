# 后端插件开发

Luker 的插件系统支持运行在浏览器中的前端扩展与运行在 Node.js 进程中的后端插件。后端插件拥有完整的 Node.js 运行时能力，可以访问文件系统、调用原生模块、代理外部 API 请求，并通过宿主上下文 API 安全读写 Luker 用户数据。

本文面向后端插件开发者，说明启用方式、模块接口、路由挂载、`init(router, context)` 宿主契约、安全约束与示例实现。

## 什么是后端插件

后端插件是加载到 Luker 服务器进程内的 Node.js 模块。前端扩展运行在浏览器端并通过 `manifest.json` 与 `index.js` 注入界面，而后端插件具备以下特性：

- 运行在服务端，拥有完整的 Node.js 运行时能力
- 通过 Express Router 注册 API 端点，路由自动挂载在 `/api/plugins/{插件ID}/` 路径下
- 通过 `context` 领域服务或 Node.js 内置模块安全读写服务器数据
- 支持安装并引用 npm 依赖包
- 与 Luker 服务器共享同一进程，没有沙箱隔离

常见配合方式为前端扩展通过 `fetch` 请求 `/api/plugins/{插件ID}/...` 端点，后端插件完成服务端处理后返回 JSON 结果。

## 何时使用后端插件

| 场景 | 前端扩展 | 后端插件 |
|------|---------|---------|
| 修改 UI 与添加设置面板 | ✅ | ❌ |
| 监听浏览器聊天事件与拦截生成流程 | ✅ | ❌ |
| 读写服务器文件系统 | ❌ | ✅ |
| 代理外部 API 请求并隐藏 API Key | ❌ | ✅ |
| 使用 Node.js 原生模块 | ❌ | ✅ |
| 在服务端管理用户级密钥凭证 | ❌ | ✅ |
| 启动 WebSocket 服务 | ❌ | ✅ |
| 运行与服务器生命周期绑定的后台任务 | ❌ | ✅ |

仅需操作浏览器端界面与状态时，采用前端扩展；需要服务端能力或凭证隔离时，编写后端插件。

## 启用后端插件

后端插件默认处于禁用状态。可在**用户设置 → 管理员面板 → 后端 → 配置 → 扩展与插件 → 服务端插件**中开启**启用服务端插件**，详见[管理员面板](/zh-CN/getting-started/deployment/admin-panel#visual-config-center)，或在 `config.yaml` 中启用：

```yaml
enableServerPlugins: true
```

修改配置后重启 Luker 生效。启动加载插件时，控制台输出初始化信息与当前已加载插件总数：

```text
Initializing plugin from /path/to/luker/plugins/my-plugin/index.mjs
1 server plugin(s) are currently loaded. Make sure you know exactly what they do, and only install plugins from trusted sources!
```

## 插件文件结构

后端插件存放在 Luker 根目录的 `plugins/` 文件夹下，支持单文件与目录形式。

### 单文件形式

```text
plugins/
├── my-plugin.js      # CommonJS 格式
└── my-plugin.mjs     # ESM 格式
```

### 目录形式

```text
plugins/
└── my-plugin/
    ├── package.json   # 包含 "main" 入口字段
    ├── index.js       # CommonJS 默认入口，优先级次于 package.json 的 main
    ├── index.cjs      # 显式 CommonJS 入口
    └── index.mjs      # ESM 入口
```

目录形式入口解析优先级按顺序为：

1. `package.json` 的 `main` 字段
2. `index.js`
3. `index.cjs`
4. `index.mjs`

### CommonJS 与 ESM

CommonJS 与 ESM 格式均受支持：

**CommonJS**，通过 `module.exports` 导出：

```js
// plugins/my-plugin/index.js
async function init(router, context) {
  // 注册路由并初始化资源
}

async function exit() {
  // 可选的关闭清理逻辑
}

const info = {
  id: 'my-plugin',
  name: 'My Plugin',
  description: 'A sample server plugin',
};

module.exports = { init, exit, info };
```

> [!TIP]
> 由于 Luker 根 `package.json` 指定了 `"type": "module"`，采用 `.js` 扩展名的 CommonJS 目录插件需在自身插件目录中放置包含 `"type": "commonjs"` 的 `package.json`，或者直接使用 `.cjs` 扩展名。

**ESM**，通过 `export` 导出：

```js
// plugins/my-plugin/index.mjs
export const info = {
  id: 'my-plugin',
  name: 'My Plugin',
  description: 'A sample server plugin',
};

export async function init(router, context) {
  // 注册路由并初始化资源
}

export async function exit() {
  // 可选的关闭清理逻辑
}
```

## 模块接口

后端插件导出 `info`、`init` 以及可选的 `exit`：

```typescript
import type { Router } from 'express';
import type { ServerPluginContext, ServerPluginInfo } from '@funnycups/luker';

export interface ServerPluginModule {
  info: ServerPluginInfo;
  init: (router: Router, context: ServerPluginContext) => void | Promise<void>;
  exit?: () => void | Promise<void>;
}
```

### `info` 对象

插件加载时必检的元数据对象：

```js
export const info = {
  id: 'my-plugin',
  name: 'My Plugin',
  description: 'A sample server plugin',
};
```

- `id`：插件唯一标识符，用于路由挂载路径与重复检测
- `name`：显示名称
- `description`：插件用途简要说明

### `init(router, context)` 函数

必需的初始化函数，接收以下参数：

- `router`：Express `Router` 实例；当插件注册路由或中间件时，自动挂载到 `/api/plugins/{id}`
- `context`：冻结的 `ServerPluginContext` 对象，提供 `apiVersion: 1` 的宿主信息、生命周期钩子、用户解析、领域服务、短期回收站、同步写锁存储、密钥与技能仓储

`context` 为可选参数，仅声明单参数 `init(router)` 的插件可直接运行。

```js
export async function init(router, context) {
  router.get('/hello', (req, res) => {
    res.json({
      plugin: context.plugin.id,
      hostVersion: context.host.version,
    });
  });
}
```

### `exit()` 与 `context.onExit(fn)`

插件可通过导出 `exit()` 或在 `init` 中调用 `context.onExit(fn)` 注册退出清理逻辑：

```js
export async function init(router, context) {
  const timer = setInterval(() => {
    // 周期性后台任务
  }, 60_000);

  context.onExit(async () => {
    clearInterval(timer);
  });
}

export async function exit() {
  console.log('[my-plugin] Cleaning up resources...');
}
```

- 服务器关闭时，Luker 通过 `Promise.allSettled` 独立执行所有插件的 `exit()` 与 `context.onExit(fn)` 钩子，单个插件清理失败不会阻塞其他插件或服务器退出。
- 若 `init(router, context)` 抛出异常或返回 rejected Promise，加载器按逆序执行该次 `init` 中已登记的 `context.onExit(fn)` 回调以回滚部分初始化资源，不挂载任何路由且不占用该插件 ID。

## 路由注册与中间件

### 路由路径映射

注册到 `router` 上的路径自动附加 `/api/plugins/{插件ID}/` 前缀：

```js
router.get('/status', handler);
router.post('/config', handler);
router.put('/data/:id', handler);
```

| 插件中的路由 | 完整 URL |
|-------------|---------|
| `GET /status` | `GET /api/plugins/my-plugin/status` |
| `POST /config` | `POST /api/plugins/my-plugin/config` |
| `PUT /data/:id` | `PUT /api/plugins/my-plugin/data/:id` |

### 异步初始化与无路由后台插件

`loadPlugins` 会先 `await init(router, context)` 执行完成，再检查 `router.stack.length > 0` 并决定是否挂载 `/api/plugins/{id}`：

```js
export async function init(router, context) {
  // 在注册路由前执行异步准备工作可正常挂载
  const enabled = context.config.get('myPlugin.enabled', true, 'boolean');
  const data = await loadInitialState(context.plugin.dir);

  if (enabled) {
    router.get('/status', (_req, res) => {
      res.json({ loaded: Boolean(data) });
    });
  }
}
```

若插件未向 `router` 添加任何路由或中间件，则 `router.stack.length` 为 `0`，Luker 不为其挂载 HTTP 路由，插件作为纯后台模块订阅 `context.events` 或执行后台任务。

### 全局中间件与存储错误映射

在插件路由执行前，Luker 的 HTTP 链路已完成认证校验与全局请求体解析：

- **请求体解析**：全局已在 `/api/plugins/*` 之前挂载 `bodyParser.json({ limit: '500mb' })` 与 `bodyParser.urlencoded({ extended: true, limit: '500mb' })`。`req.body` 已完成解析，插件路由无需再次挂载 `express.json()`。
- **鉴权与会话保护**：插件路由自动继承 Luker 的 `requireLoginMiddleware`、Basic Auth、会话 Cookie 与 CSRF 保护。通过 `context.users.fromRequest(req)` 获得已认证用户信息，通过 `context.users.requireAdmin` 限制管理员专用端点。
- **存储错误转换**：`storageErrorHandler` 挂载在 `loadPlugins` 之后、404 处理中间件之前。插件路由通过 `next(err)` 转发存储层异常时，框架自动映射 HTTP 状态码：
  - `StorageReadOnlyError` → `503` `{ error: 'storage_read_only', message }`
  - `ConflictError` → `409` `{ error: err.code, details }`
  - `NotFoundError` → `404`

```js
export async function init(router, context) {
  router.use((req, _res, next) => {
    console.log(`[${context.plugin.id}] ${req.method} ${req.path}`);
    next();
  });

  router.post('/data', (req, res) => {
    // req.body 已由全局 bodyParser 中间件解析
    res.json({ received: req.body });
  });
}
```

## 宿主上下文 API：`apiVersion: 1`

`context` 是由 `Object.freeze` 深度冻结的只读对象，通过以下命名空间提供宿主元数据与服务端能力：

| 命名空间 | 用途 |
|---------|------|
| `context.host` | 权威宿主身份、版本、路径、存储模式与运行时能力标识 |
| `context.plugin` | 当前插件的 `id`、`name`、`description`、`mountPath` 与物理目录 `dir` |
| `context.onExit(fn)` | 动态登记退出清理钩子，并在 `init` 失败时按逆序回滚 |
| `context.config` | 只读访问 `config.yaml` 与环境变量覆盖配置 |
| `context.events` | 订阅服务器生命周期事件，暴露 `on`、`once`、`off` 与 `EVENT_NAMES` |
| `context.users` | 脱敏用户查询 `fromRequest`、`byHandle`、`listHandles` 与 `requireAdmin` |
| `context.chats` | 聊天领域服务与错误类，内置同步写锁、备份调度与最近索引更新 |
| `context.characters` | 角色卡与状态领域服务及错误类 |
| `context.trash` | 短期可恢复回收站与撤销服务，包含 `stageTrashEntry`、`restoreTrashEntry`、`commitTrashEntry`、`purgeUserTrash` 与 `errors` |
| `context.worldInfo` | 世界书领域服务与 `errors`，支持引用锁、原子重命名、批量删除撤销与设置引用清理 |
| `context.presets` | 预设领域服务与 `errors`，支持默认模板查询与原地恢复、状态管理、技能作用域联动与原子重命名或批量删除 |
| `context.themes` | 主题领域服务与 `errors`，支持内置主题只读保护、原子重命名、设置装配与批量删除撤销 |
| `context.fonts` | 跨设备同步自定义字体库领域服务与 `errors`，支持本地字体上传、白名单 `@font-face` 在线导入、重命名与损坏条目清理 |
| `context.settings` | 筛选后的设置领域服务与 `errors`，涵盖读取、初始化、保存、补丁、重置、响应装配与快照管理 |
| `context.groups` | 群组领域服务与 `errors`，支持群聊原子注册、导入、转换与可撤销删除 |
| `context.storage` | 延迟解析、带同步写锁的仓储接口，包含 `worldInfo`、`groups`、`presets`、`settings`、`namedDocs`、`pluginState`、`listGlobalStateNamespaces` 与 `errors` |
| `context.secrets` | 异步且带同步写锁的用户级密钥管理、严格密钥解析辅助方法与 `SECRET_KEYS` |
| `context.skills` | 按用户返回的技能仓储工厂 `forOwner(owner)`（支持 `global`、`workbench`、`preset`、`orch-preset`、`character` 作用域）与拒绝错误码常量 `SKILL_REFUSAL_CODES` |
| `context.sync` | 直接调用 `runGatedWrite(owner, fn, options?)` |
| `context.ai` | 冻结的服务端 AI 虚拟文件系统、轮次变更账本、三路无损撤销与浏览器页面桥接接口 |

### `context.host`、`context.plugin`、`context.config` 与 `context.events`

- `context.host`：
  - `apiVersion`：固定为 `1`
  - `name`：固定小写宿主标识 `'luker'`
  - `version`：Luker 版本号字符串
  - `compatVersion`：上游兼容版本号字符串
  - `packageName`：`package.json` 中的包名，例如 `'@funnycups/luker'`，缺失时为 `null`
  - `gitRevision`、`gitBranch`、`isDocker`、`isNpmPackage`、`serverDirectory`
  - `dataRoot`：动态 getter，返回当前 `DATA_ROOT` 或 `null`
  - `storageMode`：动态 getter，返回 `'fs' | 'sqlite' | 'mysql' | 'postgres' | null`
  - `isReadOnly()`：返回当前存储引擎是否处于只读锁定状态
  - `capabilities`：`{ hasWasm, isMobileRuntime, accountsEnabled }`
- `context.plugin`：
  - `id`、`name`、`description`、`mountPath`，其中 `mountPath` 形如 `/api/plugins/${id}`
  - `dir`：插件对应的持久化物理目录路径，不受移动端加载别名软链接影响；单文件插件返回所在根目录，缺失时为 `null`
- `context.config.get(key, defaultValue = null, typeConverter = null)`：
  - 读取 `config.yaml` 及 `LUKER_*` / `SILLYTAVERN_*` 环境变量覆盖值，`typeConverter` 支持 `'number'`、`'boolean'` 或 `null`。
- `context.events`：
  - 暴露 `EVENT_NAMES`，含 `SERVER_STARTED: 'server-started'`，以及 `on`、`once`、`off` 方法，不暴露 `emit` 与 `removeAllListeners`。

### `context.users`

提供剥离 `password` 与 `salt` 字段的安全用户查询能力：

- `accountsEnabled`：对应 `enableUserAccounts` 开关的布尔值
- `fromRequest(req)`：返回 `{ handle, directories, profile }`，其中 `profile` 为脱敏的 `{ handle, name, created, enabled, admin }`；请求未关联用户时返回 `null`
- `byHandle(handle)`：异步查询指定用户，用户存在且 `enabled !== false` 时返回 `{ handle, directories, profile }`，否则返回 `null`；当未设置 `DATA_ROOT` 时 `directories` 为 `null`
- `listHandles()`：异步返回已启用用户的 handle 列表，单用户模式下返回 `['default-user']`
- `requireAdmin`：校验管理员权限的 Express 中间件，非管理员请求返回 `403`

### `context.chats` 与 `context.characters`

两者均封装了无 Express 依赖的领域服务，首参统一接收 `PluginUserOwner` 对象 `{ handle, directories? }`。省略 `directories` 时会依据 `handle` 自动解析用户目录与根目录，确保 `syncGate: true` 始终进入 `runGatedWrite` 并触发脏数据通知，同时自动协调文件锁、世界书引用检查、备份调度、用户存储配额校验与缓存更新。

- `context.chats`：包含 `resolveChatTarget`、`getChat`、`getChatSummary`、`searchChats`、`getRecentChats`、`exportChat`、`getChatState`、`getChatStateBatch`、`listChatStateNamespaces`、`saveChat`、`appendMessages`、`patchMessages`、`updateMetadata`、`patchMetadata`、`mergeChats`、`splitChat`、`renameChat`、`renameChatAtomic`、`renameCharacterChats`、`deleteChat`、`deleteChatAtomic`、`deleteGroupAtomic`、`listGroupChats`、`branchChatAtomic`、`convertSoloChatToGroup`、`importCharacterChats`、`importGroupChat`、`patchChatState`、`setChatState`、`deleteChatState`，以及 `errors` 下的 `ChatIntegrityConflictError`、`ChatPatchValidationError`、`ChatPatchConflictError`、`ChatValidationError`、`classifyChatPatchError`。
- `context.characters`：包含 `resolveUniqueCharacterName`、`writeCharacterCard`、`getCharactersSnapshot`、`getCharacter`、`getCharacterResourceView`、`getCharacterRuntimeMeta`、`getCharacterSnapshot`、`listCharacterChats`、`getCharacterState`、`getCharacterStateBatch`、`listCharacterStateNamespaces`、`exportCharacter`、`createCharacter`、`renameCharacter`、`renameCharacterAtomic`、`patchCharacter`、`editCharacter`、`editCharacterAvatar`、`editCharacterAttribute`、`mergeCharacterAttributes`、`bulkMergeCharacterAttributes`、`deleteCharacter`、`deleteCharactersBatch`、`duplicateCharacter`、`batchDuplicateCharacters`、`importCharacter`、`setCharacterState`、`patchCharacterState`、`deleteCharacterState`，以及 `errors` 下的 `CharacterDomainError`、`CharacterValidationError`、`CharacterNotFoundError`、`CharacterInvalidResourceError`、`CharacterForbiddenError`。其中 `exportCharacter` 支持通过 `cardSpec` 指定导出规范，可选 `'v3'`、`'v3-compat'` 与 `'v2'`，默认为 `'v3'`，`'v3-compat'` 仅适用于 PNG 格式。

### `context.trash`

提供短期可恢复回收站暂存、恢复与彻底清理能力，所有方法均在存储处于只读锁定时报错 `StorageReadOnlyError`：

- `stageTrashEntry(owner, spec, options?)`：将用户根目录内的文件移入用户回收站暂存目录，并写入包含仓库记录与设置回滚规则的清单；默认启用 `syncGate: true`，仅在 `spec.fsMoves` 非空时向同步写锁发送脏数据通知。
- `restoreTrashEntry(owner, tokenId, options?)`：在冲突预检通过后按依赖顺序恢复暂存的文件、仓库记录、聊天状态、群组成员与设置项，并清空已恢复的回收站条目；默认启用 `syncGate: true`。
- `commitTrashEntry(owner, tokenId)`：彻底删除指定的回收站暂存目录，对重复调用或已清理的凭据保持幂等。
- `purgeUserTrash(ownerOrRoot, handle?)`：清理目标用户的所有已暂存回收站条目。
- `errors`：暴露 `TrashError`、`TrashNotFoundError`、`TrashValidationError` 与 `TrashConflictError`。

### `context.worldInfo`、`context.presets`、`context.themes`、`context.settings` 与 `context.groups`

上述命名空间均暴露不依赖 Express 的领域服务，首参统一接收 `PluginUserOwner` 对象 `{ handle, directories? }`。写操作默认启用 `syncGate: true`，省略 `directories` 时依据 `handle` 自动解析用户根目录，在存储处于只读锁定时报错 `StorageReadOnlyError`，并与 HTTP 接口保持行为一致：

- `context.worldInfo`：
  - 方法：`normalizeWorldInfoFile`、`sanitizeImportedWorldInfoFilename`、`findMatchingWorldInfoFilename`、`listWorldInfo`、`listWorldInfoWithMetadata`、`getWorldInfoListWithMetadata`、`getWorldInfo`、`getWorldInfoBatch`、`saveWorldInfo`、`patchWorldInfo`、`importWorldInfo`、`renameWorldInfo`、`deleteWorldInfo`、`deleteWorldInfoBatch`。
  - 行为：读取时自动规范化旧版结构，仅在实际回写修复结果时获取同步写锁；`renameWorldInfo` 协调角色绑定、设置引用、当前聊天元数据与失败回滚，`deleteWorldInfo` 与 `deleteWorldInfoBatch` 均在复合世界书锁内同步清理匹配的设置引用，`deleteWorldInfoBatch` 同时支持暂存回收站撤销记录与失败回滚；`getWorldInfoListWithMetadata` 为 `listWorldInfoWithMetadata` 的别名。
  - `errors`：`WorldInfoDomainError`、`WorldInfoValidationError`、`WorldInfoNotFoundError`、`WorldInfoConflictError`、`WorldInfoBoundError`。
- `context.presets`：
  - 方法：`listPresets`、`getPreset`、`getPresetEnvelope`、`getPresetExtension`、`savePreset`、`patchPreset`、`renamePreset`、`deletePreset`、`deletePresetsBatch`、`getDefaultPreset`、`restoreDefaultPreset`、`getPresetState`、`getPresetStatesBatch`、`setPresetState`、`patchPresetState`、`deletePresetState`、`deleteAllPresetStates`、`renamePresetStates`、`listPresetStateNamespaces`。
  - 行为：`deletePreset`、`renamePreset` 与 `deletePresetsBatch` 会联动处理独占技能作用域并更新设置引用；`patchPresetState` 在单次仓储事务内完成；`restoreDefaultPreset` 原地覆盖默认预设文档，保留预设状态、技能作用域与分组归属。
  - `errors`：`PresetDomainError`、`PresetValidationError`、`PresetNotFoundError`、`PresetConflictError`。
- `context.themes`：
  - 方法：`getThemeDirectory`、`listThemes`、`getTheme`、`loadThemesForSettings`、`saveTheme`、`patchTheme`、`renameTheme`、`deleteTheme`、`deleteThemesBatch`。
  - 行为：使用 `ThemeReadOnlyError` 保护内置主题，在写入用户主题前剔除服务端内部管理字段并自动执行旧版主题迁移；`renameTheme` 原子重命名用户主题并级联更新 `power_user.theme`、`power_user.theme_overrides` 以及界面与角色主题绑定，遇到目标名称冲突时报错 `ThemeConflictError` 并在中途失败时回滚；`deleteThemesBatch` 在批量删除时清理对应的 `power_user.theme_overrides` 项。
  - `errors`：`ThemeDomainError`、`ThemeValidationError`、`ThemeNotFoundError`、`ThemeReadOnlyError`、`ThemeConflictError`。
- `context.fonts`：
  - 方法：`listFonts`、`uploadFont`、`importRemoteFont`、`renameFont`、`deleteFont`。
  - 行为：将字体清单与本地二进制存放在 `user/fonts/` 并通过 `fonts` 同步分类跨设备同步；`uploadFont` 校验 `.woff2`、`.woff`、`.ttf` 与 `.otf` 扩展名与文件魔数；`importRemoteFont` 经 `getUntrustedRequestAgent()` 探测直链字体或拉取在线样式表，仅白名单提取 `@font-face` 描述符并剔除普通选择器与内网地址；`listFonts` 将损坏清单或缺失二进制标记为 `valid: false` 并附带明确错误信息，`deleteFont` 按安全 ID 直接清理且不依赖清单解析。
  - `errors`：`FontDomainError`、`FontValidationError`、`FontNotFoundError`、`FontImportError`。
- `context.settings`：
  - 方法：`getSettings`、`loadOrInitializeSettings`、`saveSettings`、`patchSettings`、`resetSettings`、`buildSettingsResponse`、`listSettingsSnapshots`、`makeSettingsSnapshot`、`loadSettingsSnapshot`、`restoreSettingsSnapshot`。
  - 行为：`loadOrInitializeSettings` 与 `patchSettings` 在同步写锁内为缺失设置的账户自动初始化文档，保存与补丁会调度防抖备份，`resetSettings` 在所有存储引擎上统一重置为默认设置，并提供磁盘快照管理。进程生命周期与内部 HTTP 辅助函数 `initSettingsBackups`、`flushSettingsBackups`、`getSettingsBackupFilePrefix`、`getRequestCompressionConfig` 与 `loadOrInitializeSettingsReadEntry` 不暴露于插件上下文。
  - `errors`：`SettingsDomainError`、`SettingsValidationError`、`SettingsNotFoundError`。
- `context.groups`：
  - 方法：`listGroups`、`getGroupsSnapshot`、`getGroup`、`createGroup`、`editGroup`、`deleteGroup`、`saveGroupChatAndRegister`、`convertSoloChatToGroup`、`deleteGroupAtomic`、`importGroupChat`、`listGroupChats`。
  - 行为：`deleteGroup` 在级联删除成员聊天后自动刷新最近聊天索引；`saveGroupChatAndRegister` 与传入 `groupId` 的 `importGroupChat` 在同一次同步写锁内完成群聊保存与 `group.chats` 注册，并在失败时回滚新创建的聊天记录。
  - `errors`：`GroupDomainError`、`GroupValidationError`、`GroupNotFoundError`。

### `context.storage`、`context.secrets`、`context.skills`、`context.sync` 与 `context.ai`

- `context.storage`：
  - 状态辅助方法：`isInitialized()`、`isReadOnly()`、`getMode()`。
  - 全局状态命名空间枚举：`listGlobalStateNamespaces(ownerOrHandle)` 按字典序异步返回该用户已存在的全局状态命名空间列表 `Promise<string[]>`。
  - 各仓储方法均在调用时延迟解析底层仓储，首参支持传入 `PluginUserOwner` 对象或 `handle` 字符串，所有写方法在存在用户根目录时自动经 `runGatedWrite` 保护：
    - `worldInfo`：读方法 `get`、`read`、`getVersion`、`exists`、`captureIdentity`、`list`、`listNames`、`resolveName`；写方法 `save`、`delete`、`patch`
    - `groups`：读方法 `get`、`list`、`listWithChatStats`；写方法 `save`、`delete`
    - `presets`：读方法 `get`、`read`、`exists`、`getState`、`getStatesBatch`、`list`、`listWithDocs`、`listStateNamespaces`、`listStateRecords`；写方法 `save`、`delete`、`patch`、`setState`、`patchState`、`deleteState`、`deleteAllStates`、`renameStates`；常量 `PRESET_FOLDER_BY_API_ID`
    - `settings`：读方法 `get`、`read`、`getField`、`getFieldType`；写方法 `save`、`patch`
    - `namedDocs`：读方法 `get`、`read`、`list`、`listWithDocs`；写方法 `save`、`delete`、`patch`；常量 `BUCKET_TO_DIR`
    - `pluginState`：基于 `namedDocs` 的 `'globalStates'` 桶封装的插件状态接口，命名空间锁定为 `plugin.${id}` 与 `plugin.${id}.${subKey}`，提供 `get(ownerOrHandle, subKey?)`、`save(ownerOrHandle, doc, subKey?)`、`patch(ownerOrHandle, ops, subKey?)`、`delete(ownerOrHandle, subKey?)`、`listKeys(ownerOrHandle)`
    - `errors`：`ConflictError`、`NotFoundError`、`PatchTestFailedError`、`PatchMissingParentError`、`UnsupportedPatchOpError`、`UnsafePatchPathError`、`StorageReadOnlyError`、`InvalidArgumentError`、`RestoreDumpInvalidError`、`UnreadableResourceError`
- `context.secrets`：
  - 暴露 `SECRET_KEYS`、`HOST_SECRET_PREFIX`、`getHostSecretKey(host)`、`SecretResolutionError`、严格密钥解析辅助方法 `parseRequestedSecretId(request)`、`resolveSecretValue({ directories, key, secretId?, fallbackKeys?, required?, strictSecretId? })`、`resolveRequestSecret(request, key, options?)` 与 Express 中间件 `requireRequestSecret(key, options?)`，以及异步存储方法 `read(owner, key, id?)`、`write(owner, key, value, label?, options?)`、`delete(owner, key, id?)`、`deleteMany(owner, items)`、`rotate(owner, key, id)`、`rename(owner, key, id, label)`、`getState(owner)`。异步存储方法均要求 `owner.directories.root` 为非空字符串，写操作受 `runGatedWrite` 保护。`getState` 通过 `fs.promises.access` 异步探测 `secrets.json` 是否存在，文件缺失时直接返回全 `null` 脱敏映射且不在磁盘创建空文件。
- `context.skills`：
  - 暴露拒绝错误码常量 `SKILL_REFUSAL_CODES` 与 `forOwner(owner)`。`forOwner(owner)` 校验 `owner.directories.root` 后返回冻结的技能仓储对象，支持全部五类 `SkillScope`（`{ kind: 'global' }`、`{ kind: 'workbench' }`、`{ kind: 'preset', name }`、`{ kind: 'orch-preset', mode, name }`、`{ kind: 'character', characterFile }`），包含读方法 `list`、`inspect`、`get`、`previewInstall`、`readFile`、`listFiles`、`listFileStats`、`search` 与带同步写锁的写方法 `install`、`delete`、`rename`、`moveScope`、`writeFile`、`editFile`、`deleteFile`、`renameFile`、`deleteScope`、`renameScope`、`copyScope`；写操作成功后自动刷新对应用户的技能内存索引。
- `context.sync`：
  - `runGatedWrite(owner, fn, options?)` 校验 `owner.directories.root` 后在用户级读写同步锁下执行自定义写入回调，并在成功时触发脏数据通知，传入 `{ dirty: false }` 可跳过脏数据通知。
- `context.ai`：
  - 冻结的服务端 AI 虚拟文件系统（`LukerVfs`）、轮次变更账本、三路 `diff3` 无损撤销与 WebSocket 浏览器页面桥接门面。所有方法首参均接收 `PluginUserOwner` 并遵守 `syncGate` 与 `isReadOnly()` 护栏：
    - 轮次生命周期与撤销：`beginTurn(owner, { sessionId?, turnId?, tabId?, source? })`、`listTurns(owner)`（返回轮次元数据、来源、撤销状态与轻量变更摘要）、`getTurnSummary(owner, { turnId })`、`finalizeTurn(owner, { sessionId?, turnId })`（合并本轮净变更、服务端持久化快照并返回行级差异）以及 `revertTurn(owner, { turnId, resourceIds?, tabId? })`（执行三路合并无损撤销、更新撤销状态并向浏览器广播实时刷新）。未传 `turnId` 的持久化虚拟文件系统写入会自动创建并提交单步轮次记录。
    - 沙箱 VFS 命令与文件操作：`execBash(owner, { sessionId?, turnId?, tabId?, callId?, command, cwd?, spill?, signal? })` 在隔离的 `just-bash` 沙箱中面向挂载的 Luker 虚拟路径执行命令（在支持 WebAssembly 的运行环境中启用沙箱 CPython `python3`），`readFile`、`editFile`、`writeFile`、`statFile`、`listDir`、`moveFile`、`mkdir`、`removeFile`、`readBinary` 与 `writeBinary` 覆盖文本/二进制读写及目录原语，`deleteSession(owner, { sessionId })` 释放指定会话的临时 `/scratch` 工作区。
    - 浏览器实时页面桥接：`requestPageAction(owner, { sessionId?, tabId?, action, params?, signal? })` 将页面 RPC 动作（`app_snapshot`、`app_interact`、`app_capture`、`app_evaluate`、`prompt_simulate`、`regex_test` 等）转发至在线浏览器标签页；`getActivePageContext(owner, { tabId? }?)` 返回标签页当前激活的角色、群组、聊天与预设指针，无在线标签页时返回 `null`。

### TypeScript 与 JSDoc 类型声明

`@funnycups/luker` 通过根 `index.d.ts` 导出了完整的 `src/types/server-plugin.d.ts` 声明。

在 TypeScript 插件中直接导入类型：

```ts
import type { Router } from 'express';
import type { ServerPluginContext, ServerPluginInfo } from '@funnycups/luker';

export const info: ServerPluginInfo = {
  id: 'typed-plugin',
  name: 'Typed Plugin',
  description: 'Server plugin with full TypeScript support',
};

export async function init(router: Router, context: ServerPluginContext): Promise<void> {
  // 完整类型提示与校验
}
```

在 JavaScript 插件中通过 JSDoc 引用类型：

```js
/** @type {import('@funnycups/luker').ServerPluginInfo} */
export const info = {
  id: 'jsdoc-plugin',
  name: 'JSDoc Plugin',
  description: 'Server plugin with JSDoc typing',
};

/**
 * @param {import('express').Router} router
 * @param {import('@funnycups/luker').ServerPluginContext} context
 */
export async function init(router, context) {
  // 通过 JSDoc 获得完整的类型补全与检查
}
```

## 插件 ID 规则

插件 ID 必须满足以下约束：

- 仅允许小写字母 `a-z`、数字 `0-9`、横杠 `-` 与下划线 `_`
- 匹配正则表达式 `/^[a-z0-9_-]+$/`
- 全局唯一，重复声明同一 ID 时后加载的插件将被跳过并输出错误日志

```js
// 合法 ID
id: 'my-plugin'
id: 'llm_proxy'
id: 'image-cache-v2'

// 非法 ID
id: 'MyPlugin'      // 包含大写字母
id: 'my.plugin'     // 包含点号
id: 'my plugin'     // 包含空格
```

## 安全注意事项

### 没有沙箱

后端插件与 Luker 服务器运行在同一进程中，没有沙箱隔离。插件可访问整个文件系统、调用 `child_process` 执行外部命令并读写运行时状态。仅安装受信任来源的插件。

### 路径穿越防护

Luker 的插件加载器会校验插件路径，防止通过 `../../` 逃逸 `plugins/` 目录。插件路由若接受用户输入作为文件参数，必须自行校验解析路径是否位于安全目录内：

```js
import path from 'node:path';
import fs from 'node:fs';

export async function init(router, context) {
  const safeDir = path.resolve(context.plugin.dir || '.', 'data');

  router.get('/file/:name', (req, res) => {
    const resolved = path.resolve(safeDir, req.params.name);
    if (!resolved.startsWith(safeDir + path.sep)) {
      return res.status(403).json({ error: 'Path not allowed' });
    }

    const content = fs.readFileSync(resolved, 'utf-8');
    res.send(content);
  });
}
```

### 凭证存储

API Key 等敏感凭证应保存在服务端的 `context.secrets` 或仅服务端读取的配置文件中，避免返回给浏览器前端：

```js
// 通过 context.secrets 读取当前用户密钥
const apiKey = await context.secrets.read(owner, context.secrets.SECRET_KEYS.OPENAI);

// 禁止向前端接口直接返回明文凭证
router.get('/key', (_req, res) => {
  res.status(403).json({ error: 'Forbidden' });
});
```

使用本地配置文件时，将实际配置存放在 `context.plugin.dir` 下并加入 `.gitignore`，仅向仓库提交 `.example` 示例文件：

```text
plugins/my-plugin/
├── config.json.example   # 提交到 Git 的示例配置
├── config.json           # 实际配置，由 .gitignore 排除
└── index.js
```

## 前后端通信

### 前端调用后端

```js
// 前端扩展中的代码
async function callBackend() {
  const response = await fetch('/api/plugins/my-plugin/process', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'some input' }),
  });

  if (!response.ok) {
    console.error('Backend request failed:', response.status);
    return;
  }

  const result = await response.json();
  console.log('Result:', result);
}
```

### 后端返回结果

`req.body` 已由全局 `bodyParser.json` 中间件解析：

```js
// 后端插件中的代码
router.post('/process', (req, res) => {
  const { text } = req.body;
  if (!text) {
    return res.status(400).json({ error: 'Missing text field' });
  }

  const processed = doSomething(text);
  res.json({ result: processed });
});
```

### 错误处理约定

业务校验错误建议返回统一结构的 JSON 响应，存储异常通过 `next(err)` 交给全局 `storageErrorHandler` 转换为 `503`、`409` 或 `404`：

```js
router.post('/save', async (req, res, next) => {
  try {
    const owner = context.users.fromRequest(req);
    if (!owner) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    await context.storage.pluginState.save(owner, req.body);
    return res.json({ ok: true });
  } catch (err) {
    return next(err);
  }
});
```

## 插件安装与更新

### 从管理员面板安装

管理员可在**用户设置 → 管理员面板 → 后端 → 服务端插件**中从 Git 地址安装插件。Luker 将仓库克隆到插件目录，并在安装或更新后提示安装插件声明的 npm 依赖。

### 手动安装

将插件文件或目录放置到 `plugins/` 文件夹后重启 Luker。

### Git 自动更新

当插件目录为 Git 仓库，且 `config.yaml` 中同时开启 `enableServerPlugins` 与 `enableServerPluginsAutoUpdate` 时，Luker 启动时通过 `simple-git` 自动拉取更新，在系统 Git 不可用时回退至 `isomorphic-git`。

### npm 依赖

Luker 支持在桌面端与 Android 端按需安装后端插件声明的 npm 依赖，无需操作终端。当插件声明了尚未安装的依赖时，服务端插件标签页对应插件行显示**安装依赖**按钮；依赖安装就绪后展示已安装状态并隐藏该按钮。

插件可直接引用 Luker 根目录 `node_modules` 中已有的包，在自身 `package.json` 中仅声明额外需要的依赖即可。

## 实战示例

### Hello World

提供单一健康检查端点的最小后端插件：

```text
plugins/hello-world/
└── index.mjs
```

```js
// plugins/hello-world/index.mjs
export const info = {
  id: 'hello-world',
  name: 'Hello World',
  description: 'A minimal server plugin example',
};

export async function init(router) {
  router.get('/hello', (_req, res) => {
    res.json({ message: 'Hello from server plugin!', time: new Date().toISOString() });
  });

  console.log(`[${info.id}] Plugin loaded.`);
}
```

启动 Luker 后，访问 `/api/plugins/hello-world/hello` 获得 JSON 响应。

### 宿主上下文集成示例

完整 ESM 示例，覆盖宿主探测、物理插件目录 `context.plugin.dir`、事件监听与 `context.onExit`、用户解析与管理员鉴权、角色与聊天服务、同步写锁状态存储 `pluginState`、密钥与技能查询以及 `runGatedWrite`：

```js
// plugins/workspace-tools/index.mjs
import fs from 'node:fs/promises';
import path from 'node:path';

/** @type {import('@funnycups/luker').ServerPluginInfo} */
export const info = {
  id: 'workspace-tools',
  name: 'Workspace Tools',
  description: 'Demonstrates Luker server plugin host context APIs',
};

/**
 * @param {import('express').Router} router
 * @param {import('@funnycups/luker').ServerPluginContext} context
 */
export async function init(router, context) {
  const localConfigPath = context.plugin.dir
    ? path.join(context.plugin.dir, 'plugin-config.json')
    : null;
  const maxRecent = context.config.get('workspaceTools.maxRecent', 10, 'number');

  const onStarted = ({ url }) => {
    console.log(`[${context.plugin.id}] Host ${context.host.name} ${context.host.version} listening on ${url.href}`);
  };
  context.events.on(context.events.EVENT_NAMES.SERVER_STARTED, onStarted);

  context.onExit(async () => {
    context.events.off(context.events.EVENT_NAMES.SERVER_STARTED, onStarted);
  });

  if (localConfigPath) {
    await fs.mkdir(path.dirname(localConfigPath), { recursive: true });
  }

  router.get('/summary', async (req, res, next) => {
    try {
      const owner = context.users.fromRequest(req);
      if (!owner) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      const [state, characters, recentChats, secretState, skills] = await Promise.all([
        context.storage.pluginState.get(owner),
        context.characters.getCharactersSnapshot(owner, { shallow: true }),
        context.chats.getRecentChats(owner, { max: maxRecent }),
        context.secrets.getState(owner),
        context.skills.forOwner(owner).list({ scope: 'all' }),
      ]);

      return res.json({
        host: {
          apiVersion: context.host.apiVersion,
          name: context.host.name,
          storageMode: context.host.storageMode,
        },
        pluginDir: context.plugin.dir,
        state,
        characterCount: characters.length,
        recentChatsCount: recentChats.length,
        hasOpenAiSecret: Boolean(secretState[context.secrets.SECRET_KEYS.OPENAI]),
        skillCount: skills.length,
      });
    } catch (err) {
      return next(err);
    }
  });

  router.post('/note', async (req, res, next) => {
    try {
      const owner = context.users.fromRequest(req);
      if (!owner) {
        return res.status(401).json({ error: 'Authentication required' });
      }

      await context.storage.pluginState.save(owner, {
        note: String(req.body?.note || ''),
        updatedAt: Date.now(),
      });

      const syncedValue = await context.sync.runGatedWrite(owner, async () => {
        return { savedAt: new Date().toISOString() };
      });

      return res.json({ ok: true, ...syncedValue });
    } catch (err) {
      return next(err);
    }
  });

  router.get('/admin/handles', context.users.requireAdmin, async (_req, res, next) => {
    try {
      const handles = await context.users.listHandles();
      return res.json({ handles });
    } catch (err) {
      return next(err);
    }
  });
}
```

### API 代理插件

在服务端保存外部 API Key 并代理请求的 CommonJS 示例：

```text
plugins/llm-proxy/
├── index.js
├── config.json.example
└── package.json
```

**package.json**：

```json
{
  "name": "llm-proxy",
  "version": "1.0.0",
  "type": "commonjs",
  "main": "index.js"
}
```

**config.json.example**：

```json
{
  "apiUrl": "https://api.example.com/v1/chat/completions",
  "apiKey": "your-api-key-here",
  "model": "gpt-4"
}
```

**index.js**：

```js
const fs = require('node:fs');
const path = require('node:path');

const info = {
  id: 'llm-proxy',
  name: 'LLM API Proxy',
  description: 'Proxies LLM API requests with server-side credential storage',
};

let config = null;

function loadConfig(configPath) {
  try {
    if (fs.existsSync(configPath)) {
      config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    }
  } catch (err) {
    console.error(`[${info.id}] Failed to load config:`, err.message);
  }
}

async function init(router, context) {
  const configPath = path.join(context.plugin.dir || __dirname, 'config.json');
  loadConfig(configPath);

  router.get('/status', (_req, res) => {
    res.json({
      configured: !!config?.apiKey,
      model: config?.model || 'not set',
    });
  });

  router.post('/config', context.users.requireAdmin, (req, res) => {
    const { apiUrl, apiKey, model } = req.body;
    if (!apiUrl || !apiKey || !model) {
      return res.status(400).json({ error: 'Missing required fields: apiUrl, apiKey, model' });
    }

    config = { apiUrl, apiKey, model };
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
    res.json({ ok: true });
  });

  router.post('/chat', async (req, res) => {
    if (!config?.apiKey) {
      return res.status(503).json({ error: 'Plugin not configured. Set config via POST /config first.' });
    }

    const { messages, temperature } = req.body;
    if (!messages || !Array.isArray(messages)) {
      return res.status(400).json({ error: 'Missing or invalid messages field' });
    }

    try {
      const response = await fetch(config.apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          model: config.model,
          messages,
          temperature: temperature ?? 0.7,
        }),
      });

      if (!response.ok) {
        const body = await response.text();
        return res.status(502).json({ error: `Upstream API error (${response.status}): ${body.slice(0, 200)}` });
      }

      const data = await response.json();
      const text = data?.choices?.[0]?.message?.content;
      if (!text) {
        return res.status(502).json({ error: 'Upstream API returned empty response' });
      }

      res.json({ text });
    } catch (err) {
      console.error(`[${info.id}] Chat request failed:`, err.message);
      res.status(500).json({ error: 'Internal error' });
    }
  });

  console.log(`[${info.id}] Plugin loaded. Configured: ${!!config?.apiKey}`);
}

async function exit() {
  console.log(`[${info.id}] Plugin unloaded.`);
}

module.exports = { init, exit, info };
```

前端扩展调用示例：

```js
// 前端扩展代码
async function queryLLM(messages) {
  const res = await fetch('/api/plugins/llm-proxy/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages, temperature: 0.8 }),
  });

  if (!res.ok) {
    const err = await res.json();
    throw new Error(err.error || `Request failed: ${res.status}`);
  }

  const data = await res.json();
  return data.text;
}
```

## 相关页面

- [前端插件开发](/zh-CN/development/frontend-plugin) —— 前端扩展开发指南
- [Extension API 参考](/zh-CN/development/extension-api/) —— 前端 API 完整列表
- [贡献指南](/zh-CN/development/contributing) —— 如何向 Luker 提交代码
