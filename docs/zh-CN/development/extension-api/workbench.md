# 工作台 API

工作台是内置扩展（`public/scripts/extensions/workbench/`，`loading_order: 0`），通过 `registerExtensionApi('workbench', api)` 发布公开且冻结的接口（`apiVersion: 1`）。其他扩展借助它注册设置界面、嵌入式工作区、AI 迭代目标、问答数据源和本地建议规则，无需导入工作台内部文件，也不必互相依赖。Luker 核心不内置工作台命名空间，扩展一律通过扩展 API 注册表访问工作台。

仓库内参考实现：

- `public/scripts/extensions/memory-graph/settings-def.js`、`orchestrator/settings-def.js` — 完整的 `registerSettings` 声明，含 `store`、`status`、`describe`
- `public/scripts/extensions/memory-graph/quick-tiers.js`、`orchestrator/quick-tiers.js`、`search-tools/quick-tiers.js`、`stable-diffusion/illustration/quick-tiers.js` — `quickTiers` 与 `hooks.wasConfiguredAtStartup` 声明
- `public/scripts/extensions/memory-graph/lens/index.js` — 工作区（`'memory'`）、问答数据源、建议规则与迭代目标
- `public/scripts/extensions/orchestrator/lens/index.js` — 工作区（`'orch'`）、问答数据源、建议规则与迭代目标
- `public/scripts/extensions/stable-diffusion/lens/index.js` — 工作区（`'sd'`）、问答数据源、建议规则与迭代目标
- `public/scripts/extensions/workbench/targets/{preset,card,world}.js` — 内置 `'preset'`、`'card'`、`'world'` 迭代目标

## 获取接口

访问工作台的唯一方式是扩展 API 注册表，不要导入工作台目录里的文件。

```js
const wb = Luker.getContext().getExtensionApi?.('workbench') ?? null;
if (wb) {
    wb.registerWorkspace({ id: 'my-ext', title: 'My Workspace', mount() { /* ... */ } });
}
```

- 工作台未安装或被禁用时，`getExtensionApi('workbench')` 返回 `undefined` / `null`。务必使用可选链并保留回退（见[回退约定](#回退约定)）。
- 返回对象已冻结。`wb.apiVersion` 为 `1`；`wb.settingsApiVersion` 是它能理解的设置声明的最高版本。后续版本只会新增成员，已有成员行为不变。
- 工作台最先激活（`loading_order: 0`），其他扩展执行 `activate` 时它的 API 已就绪。
- Luker 自带扩展可使用 `public/scripts/lens-shared/workbench-api.js` 中的 `getWorkbenchApi(ctx, minApiVersion = 1)`；接口缺失或版本低于 `minApiVersion` 时返回 `null`。

- 所有 `register*` 方法与调用顺序无关，并按 `id` 幂等，用同一 `id` 重新注册会替换旧定义并保留原排序位置；`registerSettings` 例外，会拒绝重复的 `id`。工作区、迭代目标、问答数据源、建议规则的注册均返回 `unregister()` 清理函数，且支持声明 `advancedOnly?: boolean`：未提供 `isEnabled(ctx)` 函数而设为 `advancedOnly: true` 的条目在 `'simple'` 模式下保持隐藏。

## 打开与导航

```ts
wb.open(opts?: {
    page?: 'simple' | 'home' | 'ask' | 'ai' | 'hist' | 'api' | 'plugins' | 'settings' | `ws:${string}`;
    ws?: string;       // 工作区 id（导航到 ws:<id>），或在 page === 'ai' 时指定迭代目标 id
    settings?: string; // 打开 page: 'plugins' 时自动展开并滚动定位的扩展设置声明 id
    chrome?: 'full' | 'focused'; // 窗口外观模式（'focused' 在单个工作区或 AI 视图下隐藏左侧栏）
    returnTo?: { label?: string; page?: string; ws?: string; chrome?: 'full' | 'focused'; keepOpen?: boolean; onReturn?: () => void };
    subview?: string;  // 工作区子视图，例如 'run'、'graph'、'schema'
    runKey?: string;   // 例如 'orchestrator:<runId>'，跳转到特定运行记录
    scope?: string;    // 例如 'global' | 'character' | 'preset' | 'chat'
    scopeOwner?: { scope: 'character'; avatar: string };
    waitForClose?: boolean;
    onCancelWithoutApply?: () => void | Promise<void>;
    draft?: string;    // 打开 page: 'ai' 时预填的输入框文本
}): Promise<WorkbenchHandle | null>

wb.collapse(): boolean
```

在工作台 UI 挂载完成前发起的 `open()` 会自动排队，待启动时 `setOpenHandler` 就绪后依次执行。`wb.collapse()` 在工作台窗口已打开时将其收起并返回 `true`（若已收起或尚未挂载则返回 `false`）。

`scopeOwner` 用于绑定 AI 迭代的角色身份。角色身份变化时，工作台停止自动请求，提示目标变化，并执行取消清理。

在 AI 页面使用 `waitForClose` 等待工作台折叠与取消清理完成。尚未保存评审更改时，执行 `onCancelWithoutApply`。

## 注册嵌入式工作区

`registerWorkspace(def)` 在工作台左侧栏核心页面下方新增一个工作区标签页。

```js
const unregister = wb.registerWorkspace({
    id: 'my-ext',
    title: 'My Workspace',
    icon: 'mark',        // 工作台内置图标名或 DOM 节点
    order: 30,           // 侧栏升序排列权重
    tone: 'other',       // 强调色令牌
    flush: true,         // 占满主内容区高度（取消外层内边距）
    isEnabled: () => true,
    mount(container, { app, opts }) {
        const root = document.createElement('div');
        root.textContent = 'Workspace content';
        container.appendChild(root);
        return {
            show(showOpts) {},
            hide() {},
            update(nextOpts) {},
            onEscape() { return false; },
            onSnapshot() {},
            destroy() { root.remove(); },
        };
    },
});
```

`mount()` 在用户首次切换到该工作区时按需执行，`destroy()` 在取消注册或工作台卸载时调用。

## 注册 AI 迭代目标

`registerIterateTarget(def)` 向 **AI 迭代**页面（`page: 'ai'`）注册一个可对话编辑的目标。

`targetDef` 核心字段：

| 字段 | 用途 |
| --- | --- |
| `id` | 唯一目标 id（`'memory'`、`'orch'`、`'preset'`、`'card'`、`'world'` 等） |
| `label` | 顶部目标切换器显示的名称（字符串或 `() => string`） |
| `order` / `tone` | 排序权重与徽标色调 |
| `chips` | 可选，空会话时显示的快捷示例数组或 `() => string[]` |
| `scopes?(ctx)` | 异步返回 `{ global?, character?, preset?, chat? }` 可用性 |
| `scopeNotes` | 函数 `(scope, ctx) => string` 或映射 `{ [scope]: string \| (() => string) }`，显示在作用域选择器下方 |
| `isEnabled?(ctx)` | 可选的启用条件检查 |
| `getNativeAi?(ctx)` | 当工作台 AI 设置设为**跟随插件设置**时返回 `{ connection, preset }` |
| `promptInfo?(ctx)` | 异步返回 `{ from, custom, text }`，供**设置 → 提示词**展示 |
| `load(scope, ctx)` | 读取实时目标数据，返回 `{ live, target, title }` |
| `tools(live, scope, ctx, { target })` | 返回 OpenAI 风格的函数工具定义数组（或 Promise） |
| `systemPrompt?(scope, live, { wrapper, ctx, target })` / `prompt?(live, scope, ctx, { wrapper, target })` | 目标专属提示词（`systemPrompt` 返回完整系统提示词；未提供时工作台会为 `prompt` 自动前置 `wrapper`） |
| `isRead(name)` | 返回 `true` 表示只读工具，`false` 表示修改工具 |
| `runRead(call, live, helpers)` | 执行只读工具（`call` 为 `{ id, name, args }`） |
| `runEdit(call, live, helpers)` | 执行修改工具；返回更新后的 `live` 或 `{ live, proposals }`，或通过 `helpers.propose(...)` 暂存提案 |
| `proposalKinds` | 可选 `ProposalBus` 适配器或内置类型名（`'profile-edit'`、`'lorebook-write'`、`'skill-author'`、`'preset-clone'`、`'custom-tool-author'`） |
| `units(data, targetRef)` | 单元投影，用于生成**改动清单**的差异项 |
| `rebuild(base, ai, fieldKeys, targetRef)` | 基于 `base` 与用户勾选的 `ai` 中 `fieldKeys` 重建待提交的 `next` |
| `commit(targetRef, base, next, fieldKeys)` | 将批准的修改写回 Luker，返回 `{ applied?, skipped?, failure?, undo() }` |
| `renderControls?({ live, scope, settings, onReload })` | 可选，对话区上方工具栏控件 DOM 节点 |
| `renderPreview?({ base, ai, target })` | 可选，右侧实时预览栏 DOM 节点 |

`runEdit` 作用于克隆后的工作副本（`live`）或通过 `helpers.propose(...)` 将非字段类提案暂存到 `ProposalBus`。当模型某一轮返回零次工具调用时，迭代循环自动结束并将控制权交还用户。

## 注册问答数据源

`registerAskProvider(def)` 向**总览**与**问问**提供插件的状态快照、概览卡片与只读工具：

```js
const unregister = wb.registerAskProvider({
    id: 'my-ext',
    label: 'My Extension',
    tone: 'other',
    icon: 'mark',
    overviewKey: 'myExtension',
    order: 30,
    async getSnapshot(ctx) {
        return { installed: true, items: 12 };
    },
    async getOverview(ctx) {
        return { enabled: true, items: 12 };
    },
    getSideInfo(pSnap, snap) {
        return {
            label: 'My Extension',
            countText: pSnap ? `${pSnap.items} items` : 'Not present',
            status: pSnap ? 'ok' : 'warn',
        };
    },
    renderHomeCard(pSnap, { snap, warn, status, askBtn, wsBtn, workspace }) {
        return {
            tone: 'other',
            iconName: 'mark',
            name: 'My Extension',
            by: pSnap ? 'Enabled' : 'Not installed',
            pill: status('my-ext', Boolean(pSnap)),
            stats: pSnap ? [['Items', String(pSnap.items)]] : [],
            acts: [
                pSnap ? askBtn('my-ext') : null,
                workspace ? wsBtn(workspace) : null,
            ],
        };
    },
    tools: [{
        type: 'function',
        function: {
            name: 'wb_read_my_ext',
            description: 'Read read-only status from My Extension.',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
    }],
    readers: {
        wb_read_my_ext: async (args, ctx) => ({ items: 12 }),
    },
});
```

`tools` 与 `readers` 中注册到**问问**的工具必须严格只读，不产生任何状态变更。

## 注册本地建议规则

`registerSuggestRuleProvider(def)` 注册在**总览**展示、且可在**设置 → 小建议**中开关的零 AI 本地规则检查：

```js
const unregister = wb.registerSuggestRuleProvider({
    id: 'my-ext',
    tone: 'other',
    rules: [
        {
            id: 'my-ext.high-count',
            name: 'High item count',
            when: 'Item count exceeds 100',
            defaultOn: true,
            check(snap) {
                const count = snap?.providers?.['my-ext']?.items || 0;
                if (count <= 100) return null;
                return {
                    text: `${count} items in My Extension`,
                    why: 'Large lists slow down processing.',
                    source: 'Based on My Extension state',
                    sig: String(count),
                    actions: [
                        { kind: 'ai', ws: 'my-ext', label: 'Have the AI look', prompt: 'Review My Extension items.' },
                    ],
                };
            },
        },
    ],
});
```

`actions` 支持的动作形态：

- `{ kind: 'ai', label, ws, prompt, primary? }` —— 打开对应目标 `ws` 的 **AI 迭代**并预填 `prompt`
- `{ kind: 'ask', label, question, primary? }` —— 打开**问问**并预填 `question`
- `{ kind: 'session', label, sessionId, primary? }` —— 打开已有的 **AI 迭代**会话
- `{ kind: 'setHorizon', label, value, primary? }` —— 调整记忆图常驻注入最大回溯楼层数
- `{ label, run: async (app) => { ... }, primary? }` —— 执行接收工作台 `app` 句柄的自定义异步回调

## 注册设置界面

`registerSettings(def)` 把扩展的一份设置声明放进工作台的**扩展设置**页（`page: 'plugins'`）。一份声明、两套渲染器：工作台用自己的组件渲染，`lens-shared/settings-schema/native.js` 在 Luker 原生扩展抽屉里渲染同一份声明。两边共用同一套校验、状态和显隐逻辑。

```js
const handle = wb.registerSettings({
    apiVersion: 1,
    id: 'my_ext',
    title: 'My Extension',
    store: { get, set, subscribe },
    groups: [{ id: 'basic', title: 'Basics', fields: [{ key: 'enabled', type: 'toggle', label: 'Enable' }] }],
});
// handle: { id, unregister(), refresh(), open(opts?) }  or  null
```

`registerSettings` 不会抛异常，出现以下情况返回 `null`：

- 声明不是对象，`apiVersion` 缺失、不是正整数，或高于 `wb.settingsApiVersion`；
- `id`、`title`、`store.get`、`store.set`、`groups` 缺失或格式错误，分组或字段 id 重复，字段类型未知，或 `hooks` 不合法（原因会用 `console.warn` 输出）；
- 该 `id` 已被另一个声明对象注册。

句柄为 `{ id, unregister(), refresh(), open(opts?) }`；`open()` 会打开工作台插件页并定位到该声明。

### 声明结构（schema）

```js
export const SETTINGS_DEF = {
    apiVersion: 1,
    id: 'my_ext',                 // /^[a-z0-9][a-z0-9_.-]{0,63}$/i, unique
    extension: 'my-ext',          // optional: extension folder name
    title: 'My Extension',        // string (i18n key) or () => string
    description: 'One plain sentence.',
    icon: 'mark',
    order: 30,                    // ascending order in the Workbench list (default 100)
    workspace: 'my-ext',          // optional: id of your registerWorkspace() workspace
    store,                        // see "The store adapter"
    master: { key: 'enabled', label: 'Enable My Extension' },
    status: (state) => `Every ${state.interval} turns`,   // one-line live status
    groups: [
        {
            id: 'basic',
            title: 'Basics',
            fields: [
                { key: 'interval', type: 'number', label: 'Run every N turns', min: 1, max: 20,
                  help: 'Shown in the ? popup.',
                  describe: (state) => `Currently every ${state.interval} turn(s)` },
                { key: 'mode', type: 'segment', label: 'Mode', simple: true,
                  options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] },
            ],
        },
        {
            id: 'advanced',
            title: 'Advanced',
            collapsed: true,
            fields: [
                { key: 'presetRef', type: 'preset-ref', label: 'Background preset' },
                { key: 'embeddingProfile', type: 'connection-profile', profileKind: 'embedding', label: 'Embedding model' },
                { key: 'rerank', type: 'toggle', label: 'Rerank', visibleWhen: (s) => Boolean(s.embeddingProfile) },
            ],
        },
    ],
    links: [{ label: 'Open my workspace', workspace: 'my-ext' }],
};
```

字段类型：`toggle`、`segment`、`select`、`number`、`slider`、`text`、`textarea`、`preset-ref`、`connection-profile`、`button`、`custom`。`button` 使用 `run({ store, state })`；`custom` 使用 `mount(host, { store, state, renderer })`，可返回卸载函数或 `{ update(state), destroy() }`。

通用字段属性：

| 属性 | 作用 |
| --- | --- |
| `key` | 点分路径的存取键（`button` / `custom` 不需要） |
| `label` | 文本：字符串（会经过 `translate`，可直接写 i18n key）或 `() => string` |
| `help` | 放进 `?` 弹窗的说明，不会在控件下方堆小字 |
| `describe(state)` | 随设置变化的动态说明（如“当前每 2 轮提取一次”）。两套渲染器都会显示在标签行和 `?` 弹窗里；分组也支持 `describe` |
| `visibleWhen(state)` / `disabledWhen(state)` | 条件显示 / 条件禁用 |
| `options` | `segment` / `select` 的 `{ value, label }` 数组，或 `(state) => 数组` |
| `min`、`max`、`step`、`placeholder`、`rows` | 控件参数 |
| `profileKind` | `connection-profile` 的类型：`'chat'`（默认）、`'embedding'`、`'rerank'` |
| `builtin`、`inheritLabel`、`allowEmpty`、`emptyLabel` | 插件预设槽用的 `preset-ref` 选项 |
| `parse(value)` | 写入 `store.set` 之前对控件值做规范化 |

`state` 是扁平快照：每个已声明的字段 key（以及总开关 key）对应当前值，`state.get(path)` 可读取其他 store 路径。

顶层 `status(state)` 是一句话实时状态，显示在原生抽屉的扩展行和工作台卡片上，例如“每 2 轮提取 · 均衡”。`master` 是总开关：`{ key, label }` 或 `{ label, get(store), set(store, value) }`。

`links` 项为 `{ label, icon?, workspace?, open?, run? }`：工作台里打开通过 `registerWorkspace` 注册的工作区；原生界面显示按钮并调用 `run`（有工作台时则打开对应工作区）。

`hooks` 是可选的深度集成对象：`wasConfiguredAtStartup()`、`runPanelProducer()`、`askSnapshot()`、`isActive(store)`（功能实际是否在运行，当它不止取决于总开关时声明）以及 `aiSlots`（AI 连接 / 预设槽）。未知的顶层属性会被忽略。

`hooks.aiSlots` 用于声明在 `page: 'api'` 对应的 **API 与预设**页面「**按功能分别指定**」区展示的分功能 AI 连接与预设槽位：

```ts
hooks: {
    aiSlots?: Array<{
        id: string;                             // /^[a-z][a-zA-Z0-9_-]{0,47}$/，在当前声明内唯一
        label: string | (() => string);
        note?: string | (() => string);
        connection?: {
            key: string;                        // 对话类传配置名称，嵌入或重排类传配置 ID 的 store 路径
            kind?: 'chat' | 'embedding' | 'rerank'; // 默认：'chat'
        };
        preset?: {
            key: string;                        // 预设名称或内置引用的 store 路径
            builtinDefault?: 'plugin-only' | 'agent-director'; // 默认：'plugin-only'
        };
    }>;
}
```

每个槽位均须提供 `id`、`label`，以及 `connection` 或 `preset` 至少其一。工作台通过声明自带的 `store` 读写各槽位，并在工作台删除所引用的连接配置时自动清空对应的 `connection` 值。

`hooks.wasConfiguredAtStartup?(): boolean` 用于向首次启动引导提示说明该扩展在启动前已有配置；任意支持快捷配置的扩展返回 `true` 时隐藏首次启动弹窗。

### `quickTiers` 声明结构

扩展在 `registerSettings(def)` 中声明 `quickTiers` 后即可接入简易版**快速向导**卡片与场景方案：

```ts
quickTiers?: {
    label?: Text;                   // 默认使用 def.title
    offTier?: string;               // 表示关闭的档位 id，声明了 'off' 时默认为 'off'
    help?: Text;                    // 显示在卡片 ? 弹窗中的说明
    openLabel?: Text;               // 打开 def.workspace 的按钮标签
    tiers: Array<{                  // 至少包含两个档位
        id: string;                 // /^[a-z0-9][a-z0-9_.-]{0,63}$/i
        label: Text;
        status?: Text;
        hidden?: boolean;           // 不渲染为快捷按钮，例如 'managed'
        requires?: string[];        // 依赖的其他设置声明 id
        apply(store): void | Promise<void>;
    }>;
    detect(store): string;          // 返回当前档位 id，自定义状态返回 ''，不抛出异常
    describe?(store): Text;         // 显示在卡片状态标签上的实时摘要
    facets?: Array<{
        id: string;
        label?: Text;
        options: Array<{ id: string; label?: Text; hidden?: boolean }>;
        detect(store): string;
        apply(store, optionId): void | Promise<void>;
    }>;
    actions?: Array<{
        id: string;
        label: Text;
        run(store, value): void | Promise<void>;
        validate?(value): boolean;
        describe?(value): Text;
    }>;
    capture?(store, opts: { owner: 'global' | 'card'; previous?: object | null }): object;
    restore?(store, patch): void | Promise<void>; // 必须与 capture 成对声明
    check?(store): { ok: boolean; missing: string[] };
    alerts?(store): Array<{
        id: string;
        text: Text;
        tone?: 'warn' | 'bad';
        action?: { label: Text; run: () => any };
    }>;
    needsFunctionCalling?(store): boolean;
};
```

`capture` 与 `restore` 必须成对声明，用于开箱方案、功能快捷开关与问问待确认修改的事务性回滚及跨刷新持久撤销。`actions` 用于向问问修改提议暴露带参数的操作，如追加忽略标签。

### store 适配器

数据始终归扩展所有。工作台不会按路径直接写 `extension_settings`，所有读写都经过 `store`：

```ts
store: {
    get(path: string): any;
    set(path: string, value: any): void | Promise<void>;   // 在这里持久化并执行副作用
    subscribe?(listener: () => void): () => void;           // 任何变化后调用 listener；返回取消订阅函数
}
```

`createObjectStore({ root, save?, write?, read? })`（从 `lens-shared/settings-schema/core.js` 和 `index.js` 导出）可以基于你自己的设置对象生成这样的 store。`write(path, value, root)` 可拦截某个路径来执行自己的副作用（处理完返回 `true`）；`read(path, root)` 可回答计算出来的路径（返回 `undefined` 表示交给默认读取）。返回的 store 还带有 `emit()`。

## 回退约定

工作台可能不存在（没装、被禁用、接口版本太旧，或拒绝了声明）。这时扩展必须仍然完整可用：

1. 只通过 `getExtensionApi('workbench')?.…` 访问工作台，把 `null` / `undefined` / 返回 `null` 的句柄都当作“没有工作台”。
2. 设置声明留在自己的扩展里，注册失败时用原生界面渲染：`renderNativeSettings(def, host)`，或直接用 `mountExtensionSettings(def, { host })`，它会替你完成整个判断。
3. 注册成功后，原生抽屉只保留一行“在工作台中打开”，不重复显示设置。
4. 不要导入工作台扩展目录里的任何文件；一律通过 `getExtensionApi('workbench')` 访问工作台。
5. 扩展卸载时调用 `unregister()` / `destroy()`。如果需要在运行时响应工作台的出现或消失，请重新执行你的挂载逻辑。

## 查询、订阅与偏好

- `wb.getWorkspaces({ enabledOnly? })`、`wb.getIterateTargets()`、`wb.getAskProviders()`、`wb.getSuggestRuleProviders()`
- `wb.getSettingsDefs({ withHook? })` — 按 `order` 排序的已注册设置声明；`wb.getSettingsDef(id)` — 单个声明，不存在返回 `null`
- `wb.collapse()` — 窗口已打开时将其收起（返回布尔值）
- `wb.subscribe(listener)` — 注册或设置变化时触发，返回 `unsubscribe()`；`wb.notify()` 让工作台重新读取全部内容
- `wb.getUiMode()` — 返回当前界面模式 `'simple'` 或 `'advanced'`
- `wb.setUiMode(mode)` — 异步切换 `'simple'` 与 `'advanced'`，通过 `saveSettings()` 持久化 `workbench.uiMode`、触发 `onUiModeChange` 与 `subscribe` 监听并在保存失败时自动回滚，返回最终 `'simple' | 'advanced'` 值，且不改动任何扩展、预设、角色卡或聊天配置
- `wb.onUiModeChange(listener)` — 订阅界面模式切换事件 `(next, prev) => void` 并返回取消订阅函数
- `wb.getEntryMode()` / `wb.setEntryMode(mode)` — `'topbar'`、`'pill'` 或 `'menu'`
- `wb.getAiAssignment(role)` — 用户给工作台角色（`'memory'`、`'orch'`、`'sd'` 等）指定的 `{ connection, preset, defaultConnection, defaultPreset }`

## 连接管理器接口

连接管理器扩展通过 `registerExtensionApi('connection-manager', api)` 发布公开接口，供工作台与其他扩展在不导入内部文件的前提下读取与管理连接配置：

```ts
const cm = Luker.getContext().getExtensionApi?.('connection-manager') ?? null;

cm.getState(): {
    selectedProfileId: string;
    auxiliaryProfile: string;
    auxiliaryPreset: string;
    profiles: PublicProfile[];
    embedProfiles: PublicProfile[];
    rerankProfiles: PublicProfile[];
}
// PublicProfile: { id, name, mode, api, source, apiUrl, model, hasSecret, isMain, isAuxiliary }

cm.openPlugDrawer(mode?: 'chat' | 'embed' | 'rerank'): boolean
cm.getQuickProviderCatalog(mode: 'chat' | 'embed' | 'rerank'): QuickProviderSpec[]
cm.selectMainProfile(profileId: string): Promise<{ ok: boolean; error?: string }>
cm.setAuxiliaryConfig(config: { profileName?: string; presetName?: string }): Promise<{ ok: boolean; error?: string }>
cm.createQuickProfile(spec: {
    mode: 'chat' | 'embed' | 'rerank';
    name: string;
    source: string;
    apiUrl?: string;
    apiKey?: string;
    model?: string;
    assignAs?: 'none' | 'main' | 'auxiliary';
}): Promise<{ ok: boolean; profile?: object; error?: string }>
cm.deleteProfile(args: { mode: 'chat' | 'embed' | 'rerank'; id: string }): Promise<{ ok: boolean; deletedId?: string; deletedName?: string; error?: string }>
cm.listModelsForDraft(
    spec: { mode: 'chat' | 'embed' | 'rerank'; source: string; apiUrl?: string; apiKey?: string },
    options?: { signal?: AbortSignal },
): Promise<{ ok: true; models: Array<{ id: string; name?: string }> } | { ok: false; code: string; status?: number; message: string }>
```

- `getState()` 返回脱敏后的连接配置摘要，省略明文 API 密钥与密钥标识符。
- `openPlugDrawer(mode)` 打开顶栏连接管理器抽屉并切换到 `'chat'`、`'embed'` 或 `'rerank'` 页签，抽屉元素不可用时返回 `false`。
- `getQuickProviderCatalog(mode)` 返回支持快速新建的提供商能力描述数组，包含 `id`、`label`、`secretKey`、`supportsUrlOverride`、`requiresUrl`、`defaultUrl`、`requiresKey`、`supportsModelList`、`defaultModel` 与 `needsModel`。
- `selectMainProfile(profileId)`、`setAuxiliaryConfig(config)` 与 `createQuickProfile(spec)` 均通过 `saveSettings()` 持久化，并在保存失败时回滚内存变更。`createQuickProfile` 写入密钥存储时除 `assignAs === 'main'` 外均写入非激活密钥；使用自定义地址的嵌入与重排配置直接将凭据保存在配置项内而不改动激活密钥。
- `deleteProfile({ mode, id })` 直接删除已保存的配置且不弹出确认框，并触发配置与设置更新事件。
- `listModelsForDraft(spec, { signal })` 为未保存草稿探测可用模型列表并支持通过 `AbortSignal` 中止，全过程不写入密钥且不修改当前生效配置。

## 核心启动引导接口

Luker 核心在 `Luker.getContext()` 上提供启动引导协调接口，同时在 `public/scripts/lib/settings-onboarding-state.js` 导出 `SETTINGS_ONBOARDING_IDS`：

```ts
const ctx = Luker.getContext();

ctx.wasFirstRunAtBoot(): boolean

ctx.registerStartupOnboardingPrompt(promptDef: {
    id: string;
    shouldPrompt: () => boolean;
    run: () => Promise<void>;
}): () => void

ctx.completeOnboardingPrompt(id: string): Promise<{ ok: boolean; persisted: boolean }>
```

- `wasFirstRunAtBoot()` 返回本次启动加载设置时是否处于全新首次运行状态，在内置启动引导把 `firstRun` 改写为 `false` 之前捕获。
- `registerStartupOnboardingPrompt(promptDef)` 将扩展引导弹窗按注册顺序排在核心内置引导，即完成通知、通知权限授权与移动端后台保活之后依次执行；重复或内置 ID 返回空清理函数；若主流程已结束则异步补跑。返回值为取消注册函数 `unregister()`。
- `completeOnboardingPrompt(id)` 将 `id` 写入 `power_user.luker_onboarding_completed` 并等待 `saveSettings()` 落盘，保存失败时回滚完成标记。工作台使用的常量为 `SETTINGS_ONBOARDING_IDS.WORKBENCH_QUICK_SETUP`，对应值为 `'workbench_quick_setup'`。

## 记忆图编排托管接口

编排器与工作台快速向导通过 `Luker.getContext().getExtensionApi('memory-graph')` 协调后台记忆任务所有权：

```ts
const mg = Luker.getContext().getExtensionApi?.('memory-graph') ?? null;

mg.isEnabled(): boolean
mg.isManagedByOrchestration(): boolean
mg.getAutoTaskState(): {
    enabled: boolean;
    autoExtraction: boolean;
    autoCompression: boolean;
    recall: boolean;
}
mg.setManagedByOrchestration(
    managed: boolean,
    options?: { silent?: boolean; ensureEnabled?: boolean },
): Promise<{ ok: boolean; managed: boolean }>
```

- `isManagedByOrchestration()` 返回当前记忆图后台提取、压缩与召回是否正由编排接管。
- `setManagedByOrchestration(true, { ensureEnabled })` 记录 `{ enabled, autoExtractionEnabled, autoCompressionEnabled, recallEnabled }` 快照并关闭独立自动提取、压缩与召回任务；当 `ensureEnabled` 为 `true` 时同时开启记忆图总开关，清除召回快照、发送设置变更事件并等待 `saveSettings()` 保存，保存失败时回滚内存变更。传入 `false` 时无损恢复先前快照。

## 预设包与配置快照备份钩子

通过 `registerSettings(def)` 注册设置的扩展可声明 `hooks.backup` 与 `hooks.presetPack`，从而接入工作台**预设包**与服务端**配置快照备份**，并通过 `workbench.openPresetPackModal({ kind, mode })` 唤起限定到当前模块的预设包管理器：

```ts
hooks: {
    backup: {
        sections: string[];
        export: (store, opts) => Record<string, object>;
        normalize: (raw, opts) => Record<string, object> | null;
        import: (store, normalized, opts) => void | Promise<void>;
        presetRefs?: (section) => string[];
        remapPresetRefs?: (section, remap) => object;
        summary?: (section) => string;
    };
    presetPack: {
        kind: string; // 例如 'memory' | 'orchestrator' | 'search' | 'image'，禁止使用 'bundle'
        label?: string | (() => string);
        validate: (raw, opts) => object | null;
        extract: (store, opts) => object;
        apply: (store, payload, opts) => void | Promise<void>;
        describe: (payload) => string;
        presetRefs?: (payload) => string[];
        remapPresetRefs?: (payload, remap) => object;
        readFeature?: (store) => boolean;
        writeFeature?: (store, enabled) => void | Promise<void>;
    };
}
```

- 在扩展设置链接中调用 `Luker.getContext().getExtensionApi('workbench')?.openPresetPackModal?.({ kind: 'memory', mode: 'library' })`，即使工作台主窗口处于收起状态也能直接打开预设包弹窗。
- 完整的封包格式、脱敏安全规则与定向 `featurePresets` 打包契约参见[预设包协议规范](/zh-CN/development/extension-api/preset-pack-spec)。

## 完整示例

```js
// public/scripts/extensions/my-ext/settings-def.js
import { createObjectStore } from '../../lens-shared/settings-schema/index.js';

const ctx = () => Luker.getContext();

export const store = createObjectStore({
    root: () => (ctx().extensionSettings.my_ext ??= { enabled: false, interval: 2 }),
    save: () => ctx().saveSettingsDebounced(),
});

export const SETTINGS_DEF = {
    apiVersion: 1,
    id: 'my_ext',
    extension: 'my-ext',
    title: 'My Extension',
    order: 30,
    store,
    master: { key: 'enabled', label: 'Enable My Extension' },
    status: (s) => (s.enabled ? `Every ${s.interval} turn(s)` : 'Off'),
    groups: [{
        id: 'basic',
        title: 'Basics',
        fields: [
            { key: 'interval', type: 'number', label: 'Run every N turns', min: 1, max: 20,
              describe: (s) => `Currently every ${s.interval} turn(s)` },
        ],
    }],
};
```

```js
// public/scripts/extensions/my-ext/index.js
import { mountExtensionSettings } from '../../lens-shared/settings-schema/index.js';
import { SETTINGS_DEF } from './settings-def.js';

let mounted = null;

function mount() {
    mounted?.destroy();
    // Workbench present  -> registered there; the drawer keeps one "Open in Workbench" line.
    // Workbench missing / disabled / rejected -> the full native settings UI is rendered here.
    mounted = mountExtensionSettings(SETTINGS_DEF, { host: '#extensions_settings2', id: 'my_ext_settings' });
}

jQuery(mount);   // run once the settings container exists
```

不使用该辅助函数时，同一份声明同样适用：

```js
import { renderNativeSettings } from '../../lens-shared/settings-schema/native.js';

const handle = Luker.getContext().getExtensionApi?.('workbench')?.registerSettings?.(SETTINGS_DEF) ?? null;
if (!handle) renderNativeSettings(SETTINGS_DEF, '#extensions_settings2');
```
