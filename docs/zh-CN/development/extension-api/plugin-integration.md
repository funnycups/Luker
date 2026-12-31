# 插件集成

把插件接入 Luker 流水线、以及插件之间互通的 API：正则处理、搜索工具、跨插件 API 注册表、事件系统与后台活动保护。

## 正则运行时 API

插件统一通过 `Luker.getContext().regex` 注册内存态正则规则、执行正则改写以及读写各作用域脚本，无需直接导入正则扩展内部文件。运行时规则与用户规则一同参与每次正则处理，不会写入用户的持久化正则列表。

### `context.regex` 接口与枚举

| 属性 | 类型 | 说明 |
|------|------|------|
| `applyRegex(rawString, placement, params?)` | 函数 | 按指定作用范围与通道参数执行全部匹配的正则规则 |
| `runRegexScript(regexScript, rawString, options?)` | 函数 | 对输入字符串单独执行一条正则脚本对象 |
| `placement` | 枚举 | 作用范围常量：`USER_INPUT`、`AI_OUTPUT`、`SLASH_COMMAND`、`WORLD_INFO`、`REASONING` |
| `substituteFindRegex` | 枚举 | `findRegex` 宏替换模式：`NONE`、`RAW`、`ESCAPED` |
| `SCRIPT_TYPES` | 枚举 | 持久化脚本作用域：`GLOBAL`、`PRESET`、`SCOPED` |
| `registerRegexProvider(owner, provider, options?)` | 函数 | 注册按需计算的运行时规则回调，返回 `{ refresh, unregister }` |
| `registerManagedRegexProvider(owner, options?)` | 函数 | 注册由引擎托管存储的运行时脚本集，返回 `{ upsertScript, setScripts, removeScript, clearScripts, unregister }` |
| `unregisterRegexProvider(owner)` | 函数 | 按 owner 标识注销运行时或托管正则提供者 |
| `getScripts(options?)` | 函数 | 列出当前生效的持久化与运行时正则脚本 |
| `getScriptsByType(scriptType, options?)` | 函数 | 按 `SCRIPT_TYPES` 作用域读取持久化脚本列表，不触发运行时回调 |
| `saveScriptsByType(scripts, scriptType)` | 函数 | 将更新后的脚本数组保存至指定 `SCRIPT_TYPES` 作用域 |
| `getPluginLanes(script)` | 函数 | 提取脚本归一化后的 `'request'` 与 `'reply'` 插件通道列表 |
| `omitLegacyPluginScope(script)` | 函数 | 返回剥离旧版 `pluginOnly` 字段后的浅拷贝对象 |
| `normalizePluginScriptRecord(script)` | 函数 | 归一化脚本记录并补齐 `pluginLanes` 字段 |
| `isScopedAllowed()` | 函数 | 返回当前角色卡作用域正则脚本是否允许执行 |
| `setScopedAllowed(allowed)` | 函数 | 开启或关闭当前角色卡作用域正则脚本的执行授权 |
| `isPresetAllowed()` | 函数 | 返回当前预设作用域正则脚本是否允许执行 |
| `setPresetAllowed(allowed)` | 函数 | 开启或关闭当前预设作用域正则脚本的执行授权 |
| `isScriptPaused(scriptId)` | 函数 | 返回指定正则脚本当前是否因 ReDoS 性能保护被暂停 |
| `refreshPanel()` | 函数 | 按当前正则脚本状态重新渲染原生正则设置面板 |
| `testScript({ script, sampleText?, signal?, createWorker?, macroDeps?, characterOverride? })` | 函数 | 在隔离 WebWorker 线程中附带宏预处理与 `AbortSignal` 取消支持测试单条正则脚本，返回 `{ ok, status, matched, matchCount?, output, preparedFindRegex, elapsedMs, error, errorCode?, aborted? }` |

### registerRegexProvider

规则集合由当前状态推导、需要随时重新计算时使用。回调在每次正则处理时执行，始终读取当前的聊天、角色和设置。

```js
const { regex } = Luker.getContext();

const registration = regex.registerRegexProvider('my-plugin', () => [
  {
    id: 'my-rule-1',
    scriptName: 'My Regex Rule',
    findRegex: '/foo/g',
    replaceString: 'bar',
    trimStrings: [],
    placement: [regex.placement.USER_INPUT, regex.placement.AI_OUTPUT],
  },
]);

// 重新计算自动执行，refresh() 同时刷新已渲染的聊天消息
registration.refresh({ requestReload: true });

// 卸载
registration.unregister();
```

### registerManagedRegexProvider

由引擎保管脚本存储时使用，返回的句柄管理该插件的脚本集合。

```js
const { regex } = Luker.getContext();

const handle = regex.registerManagedRegexProvider('my-plugin', {
  reloadOnChange: true,
});

handle.upsertScript({
  id: 'my-rule-1',
  scriptName: 'My Regex Rule',
  findRegex: '/foo/g',
  replaceString: 'bar',
  trimStrings: [],
  placement: [regex.placement.USER_INPUT, regex.placement.AI_OUTPUT],
});
handle.setScripts([ /* 整组替换 */ ]);
handle.removeScript('my-rule-1');
handle.clearScripts();

// 卸载
handle.unregister();
```

### 脚本字段

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `id` | string | 仅托管入口 | 稳定标识符，`registerManagedRegexProvider` 以它作为存储键 |
| `scriptName` | string | 是 | 显示名称，出现在正则编辑器的「插件正则脚本」分组 |
| `findRegex` | string | 是 | `/pattern/flags` 形式的匹配式 |
| `replaceString` | string | 是 | 替换文本，`$1` 与 `$<name>` 引用捕获组 |
| `trimStrings` | string[] | 否 | 替换前从每个捕获组中移除的字符串，默认是空列表 |
| `placement` | number[] | 否 | 「作用范围」，`1` 是用户输入，`2` 是 AI 输出。规则至少需要一个 placement，除非只使用插件回复 |
| `pluginLanes` | string[] | 否 | 插件应用点。`request` 处理进入插件请求的文本，至少需要一个 `placement`；`reply` 处理插件请求返回的助手正文，不使用 `placement` |
| `disabled` | boolean | 否 | 为 true 时跳过该规则 |
| `markdownOnly` | boolean | 否 | 「仅格式显示」，规则改写聊天界面显示的内容 |
| `promptOnly` | boolean | 否 | 「仅格式提示词」，规则改写主聊天发送给模型的提示词 |
| `runOnEdit` | boolean | 否 | 编辑消息时也执行 |
| `substituteRegex` | number | 否 | `findRegex` 的宏替换模式，`0` 表示不替换 |
| `minDepth` | number \| null | 否 | 「最小深度」，只处理深度不小于该值的消息，深度 0 是最新一条 |
| `maxDepth` | number \| null | 否 | 「最大深度」，只处理深度不大于该值的消息 |

`placement` 与 `pluginLanes` 选择消息目标，`markdownOnly` 与 `promptOnly` 选择短暂视图。两组互相独立，规则可以组合使用，每个已选择的选项仅增加自己对应的处理。运行时脚本在全部持久化规则之后执行。

## 搜索工具 API

搜索插件通过 `context.registerExtensionApi('search-tools', ...)` 发布跨插件服务，并通过 `Luker.searchTools` 暴露函数调用工具定义与执行入口：

```js
const searchApi = Luker.getContext().getExtensionApi('search-tools');
if (searchApi) {
  const caps = searchApi.getActiveProviderCapabilities();
  const webResults = await searchApi.search({ query: '角色设定' });
  if (caps.supportsImageSearch) {
    const images = await searchApi.searchImages({ query: '角色设定图' });
  }
  const pageImages = await searchApi.extractPageImages({ url: 'https://example.com/wiki/Character' });
}

if (globalThis?.Luker?.searchTools) {
  const toolNames = Luker.searchTools.toolNames;
  const toolDefs = Luker.searchTools.getToolDefs();
  const isSearchTool = Luker.searchTools.isToolName('luker_web_image_search');
}
```

完整签名参见[搜索插件](/zh-CN/extensions/search-tools)与[图像生成 API](/zh-CN/development/extension-api/image-generation)。

## 扩展间通信

### registerExtensionApi

```js
context.registerExtensionApi('my-plugin', {
  doSomething: () => { /* ... */ },
  getData: () => myData,
});
```

将一个API对象注册到指定名称下，供其他扩展通过`getExtensionApi`获取。如果同名API已被注册，会在控制台输出警告并覆盖。

### getExtensionApi

```js
const api = context.getExtensionApi('other-plugin');
if (api) {
  api.doSomething();
}
```

按名称获取其他扩展注册的API对象。如果该名称尚未注册，返回`undefined`。

### 典型用途

扩展间通信最常见的场景是解耦：一个扩展提供能力，另一个扩展消费能力，而不需要硬编码依赖。例如，CardApp Studio通过`registerExtensionApi`将自身的编辑器API暴露出来，其他扩展可以在Studio就绪后直接调用。

编排器扩展遵循同样的约定 —— 它发布 `'orchestrator'`，带 `registerOrchestrationTool` / `unregisterOrchestrationTool` / `listExtensionTools`（以及 SillyTavern 桥接相关的辅助函数），让任何其他扩展均能贡献工具，由编排 agent 调用。详见 [编排器工具 API](./orchestrator-tools.md)。

## 事件系统

### eventSource

```js
// 监听
context.eventSource.on(eventName, handler, options?);

// 取消监听
context.eventSource.off(eventName, handler);

// 确保最先执行
context.eventSource.makeFirst(eventName, handler);

// 确保最后执行
context.eventSource.makeLast(eventName, handler);

// 查看监听器信息（调试用）
context.eventSource.getListenersMeta(eventName);

// 配置插件排序
context.eventSource.setOrderConfig(config);
```

### 监听器选项

```js
context.eventSource.on(eventName, handler, {
  priority: 10,  // 数字越大越先执行
});
```

### 事件类型

所有事件类型通过 `context.eventTypes` 访问。完整集合涵盖聊天生命周期、消息事件、生成钩子和应用级信号。

| 分组 | 示例 |
|------|------|
| 聊天生命周期 | `CHAT_CHANGED`、`CHAT_LOADED`、`CHAT_BRANCH_CREATED`、`CHAT_TRASHED`、`CHAT_RESTORED`、`CHAT_DELETED`、`GROUP_CHAT_TRASHED`、`GROUP_CHAT_RESTORED`、`GROUP_CHAT_DELETED` |
| 消息事件 | `MESSAGE_SENT`、`MESSAGE_RECEIVED`、`MESSAGE_RENDERED`、`MESSAGE_EDITED`、`MESSAGE_UPDATED`、`MESSAGE_DELETED`、`MESSAGE_SWIPED`、`MESSAGE_SWIPE_DELETED` |
| 生成钩子 | `GENERATION_STARTED`、`GENERATION_CONTEXT_READY`、`GENERATION_BEFORE_WORLD_INFO_SCAN`、`GENERATION_BEFORE_API_REQUEST`、`GENERATION_ENDED`、`GENERATION_STOPPED`、`WORLD_INFO_ACTIVATED` |
| 图像生成 | `IMAGE_GENERATION_STARTED`、`IMAGE_GENERATION_ENDED` |
| 应用级 | `APP_READY`、`SETTINGS_LOADED_AFTER`、`EXTENSIONS_FIRST_LOAD` |

完整的事件 payload 结构参见 [前端插件开发 → 事件系统](/zh-CN/development/frontend-plugin#事件系统)。

## 后台活动保护

`context.activityGuard` 与 `lukerContext.activityGuard` 提供基于租约的统一登记机制，将浏览器离开页面提醒、移动端后台保活与应用内切换聊天确认收敛到同一处状态。插件应通过租约登记长时间运行的任务，而不要自行绑定 `beforeunload` 监听器或直接操作保活内部状态。

### `context.activityGuard`

```ts
interface ActivityLeaseOptions {
    source: string;                      // 必填的非空标识，例如 'my-plugin:sync'
    label?: string;                      // 在切换聊天确认弹窗中展示的任务名称
    scope?: 'global' | 'chat';           // 默认: 'global'
    guardUnload?: boolean;               // 默认: true
    guardChatSwitch?: boolean;           // 默认: scope === 'chat'
    keepAlive?: boolean;                 // 默认: true
    ambient?: boolean;                   // 默认: false
    onCancel?: (() => void) | null;      // 仅在确认应用内切换聊天时调用
}

interface ActivitySnapshot {
    readonly source: string;
    readonly label: string;
    readonly scope: 'global' | 'chat';
    readonly guardUnload: boolean;
    readonly guardChatSwitch: boolean;
    readonly keepAlive: boolean;
    readonly ambient: boolean;
    readonly startedAt: number;
}

context.activityGuard: {
    acquire(options: ActivityLeaseOptions): () => void;
    run<T>(options: ActivityLeaseOptions, fn: () => T | Promise<T>): Promise<T>;
    hasUnloadGuard(): boolean;
    hasChatSwitchGuard(): boolean;
    hasKeepAliveHold(options?: {
        excludeAmbient?: boolean;
        excludeSources?: Iterable<string>;
    }): boolean;
    list(): Array<Readonly<ActivitySnapshot>>;
    subscribe(listener: () => void): () => void;
}
```

### 租约选项与方法

| 字段 / 方法 | 默认值 / 返回值 | 行为说明 |
|---|---|---|
| `source` | 必填字符串 | 去除首尾空白后非空的标识符；缺失或为空时抛出 `TypeError`。 |
| `label` | `''` | 经过本地化的任务描述；当 `guardChatSwitch` 为 `true` 且内容非空时显示在切换聊天确认弹窗中。 |
| `scope` | `'global'` | 绑定当前会话的任务传入 `'chat'`；跨聊天保留的工作区、文件或账户级任务传入 `'global'`。 |
| `guardUnload` | `true` | 计入 `hasUnloadGuard()`，并在活跃期间触发浏览器 `beforeunload` 离开提醒。 |
| `guardChatSwitch` | `scope === 'chat'` | 计入 `hasChatSwitchGuard()`，并在打开、新建、关闭、创建分支或删除聊天时触发应用内切换确认。 |
| `keepAlive` | `true` | 计入 `hasKeepAliveHold()`，在活跃期间维持移动端后台保活。 |
| `ambient` | `false` | 标记隐式请求级租约。`hasKeepAliveHold({ excludeAmbient: true })` 会跳过该类租约；当存在任意非 `ambient` 的聊天切换保护租约时，确认弹窗也会抑制 `ambient` 标签。 |
| `onCancel` | `null` | 仅在用户确认应用内切换聊天时调用，绝不在 `beforeunload` 时触发，可用于中止 `AbortController` 或取消当前聊天任务。 |
| `acquire(options)` | `() => void` | 注册租约并返回幂等的 `release()` 释放回调。 |
| `run(options, fn)` | `Promise<T>` | 申请租约、等待 `fn()` 执行完成，并在 `finally` 中释放租约。 |
| `list()` | `Readonly<ActivitySnapshot>[]` | 返回当前活跃租约的浅冻结快照数组，不包含内部 token 与 `onCancel` 钩子。 |
| `subscribe(listener)` | `() => void` | 在租约申请或释放时调用 `listener()`，并返回幂等的 `unsubscribe()` 取消订阅回调。 |

```js
const ctx = Luker.getContext();
const controller = new AbortController();

const summary = await ctx.activityGuard.run({
    source: 'my-plugin:summarize',
    label: ctx.translate('Chat summary'),
    scope: 'chat',
    onCancel: () => controller.abort(),
}, async () => {
    return await ctx.generateTask({
        taskMessages: [{ role: 'user', content: '总结最近一段剧情。' }],
        abortSignal: controller.signal,
    });
});
```

核心 LLM 请求接口 `generateTask`、`generateTaskStream`、`generateRaw`、`generateRawData`、`ChatCompletionService` 与 `TextCompletionService` 默认自动附带全局隐式租约，可通过传入 `activity: false` 退出或传入对象覆盖配置。详见[生成请求 → 后台活动保护](/zh-CN/development/extension-api/generation#后台活动保护)。

## 国际化（i18n）

插件应通过 i18n 辅助函数本地化用户可见字符串。语言数据在 `zh-CN ↔ zh-TW` 之间互为回退。

### t（模板字符串标签）

```ts
t`Tag ${name} not found`
```

带标签的模板字符串字面量，使用模板形式 `'Tag ${0} not found'` 作为查找 key，再把 `name` 替换回结果中。运行时翻译最顺手的 API。

### translate

```ts
translate(text: string, key?: string | null): string
```

在已加载的语言数据中查找 `text`（提供 `key` 时用 `key`）。未找到条目时原样返回 `text`。当你有不带插值的静态字符串时使用。

### getCurrentLocale

```ts
getCurrentLocale(): string
```

返回启动时解析的小写 locale 标识——通常是 `'en'`、`'zh-cn'`、`'zh-tw'`、`'ja-jp'` 等。如果你需要按 locale 分支行为，读这个。

### addLocaleData

```ts
addLocaleData(localeId: string, data: Record<string, string>): void
```

把插件提供的翻译合并到已加载的语言数据中。请在 i18n 系统启动后调用，例如在 `APP_READY` 时。当 `localeId` 是主 locale 时条目始终覆盖；当它是回退 locale 时条目只填充缺失的 key。合并的条目属于全局语言数据，会替换核心界面与其他插件中同一 key 的译文；只翻译插件自身文本时使用 [`createScopedI18n`](#createscopedi18n)。

```js
const ctx = Luker.getContext();

ctx.eventSource.on(ctx.eventTypes.APP_READY, () => {
    ctx.addLocaleData('zh-cn', {
        'My Plugin': '我的插件',
        'Settings saved': '设置已保存',
    });
    ctx.addLocaleData('en', {
        'My Plugin': 'My Plugin',
        'Settings saved': 'Settings saved',
    });
});
```

### createScopedI18n

```ts
createScopedI18n(tables: Record<string, Record<string, string>>): {
    t(strings: TemplateStringsArray, ...values: unknown[]): string;
    translate(text: string, key?: string | null): string;
    format(template: string, ...values: unknown[]): string;
    has(key: string): boolean;
}
```

创建绑定插件自身翻译表的翻译器。`tables` 的键为 locale 标识，例如 `'zh-cn'`、`'zh-tw'`，值为 key 到译文的对象。查找时先读取插件翻译表，按核心语言数据的顺序合并：先合并回退 locale 的条目，再由当前 locale 的条目覆盖。合并后该 key 的条目缺失或为空时，回退到 `translate`。当前 locale 翻译表中的空条目同样覆盖回退 locale 的条目，查找直接回退到 `translate`，不使用插件回退 locale 的译文。插件翻译表不写入全局语言数据，核心界面与其他插件的文字保持不变。新插件优先使用它，而非 `addLocaleData`。

- `t`：模板字符串标签，key 格式与 `t` 相同。
- `translate(text, key?)`：签名与 `translate` 相同。
- `format(template, ...values)`：翻译 `template` 后，依次用 `values` 填充 `${0}`、`${1}` 等占位符。
- `has(key)`：插件翻译表在当前 locale 顺序下是否为 `key` 提供非空译文。

翻译器在创建时复制 `tables`，之后对这些对象的修改不生效。带 `data-i18n` 属性的元素由核心按全局语言数据翻译，插件文本应改用翻译器渲染。

```js
const ctx = Luker.getContext();
const i18n = ctx.createScopedI18n({
    'zh-cn': { 'My Plugin': '我的插件', 'Saved ${0} items': '已保存 ${0} 项' },
    'zh-tw': { 'My Plugin': '我的外掛', 'Saved ${0} items': '已儲存 ${0} 項' },
});

const title = i18n.translate('My Plugin');
const status = i18n.t`Saved ${count} items`;
const sameStatus = i18n.format('Saved ${0} items', count);
```

## 设置与存储

### extensionSettings

```ts
context.extensionSettings: object
```

全局的纯对象，扩展在这里存储自己的配置。每个扩展通常使用自己的命名空间 key：

```js
const ctx = Luker.getContext();

if (!ctx.extensionSettings.my_extension) {
    ctx.extensionSettings.my_extension = { enabled: true, level: 1 };
}

ctx.extensionSettings.my_extension.level += 1;
ctx.saveSettingsDebounced();
```

### saveSettingsDebounced

```ts
context.saveSettingsDebounced(): void
```

debounce 形式的持久化触发。修改 `extensionSettings` 或任何设置对象后调用。短时间内多次调用会合并成一次保存。

### saveSettings

```ts
context.saveSettings(loopCounter?: number, options?: object): Promise<SettingsSaveOutcome>
```

捕获调用时的设置，并按顺序执行持久化。提示成功前须检查返回结果：

- `{ ok: true, status: 'saved', payload }` 确认捕获的 JSON 内容已保存。仅在完整存储基线已知且内容未变时省略请求。初始化默认值与调用方提供的未保存设置不代表存储确认。`directSave: true` 始终提交捕获的完整内容。更新已确认快照后触发 `SETTINGS_UPDATED`，等待监听器结束后返回。
- `{ ok: false, status: 'failed', error }` 表示捕获、传输或 HTTP 失败。后续排队请求继续执行，并返回各自的结果。
- `{ ok: false, status: 'deferred', reason }` 表示设置尚未就绪，或生成过程临时覆盖了响应长度，已安排防抖重试。这不表示持久化成功。重试执行时捕获实时设置。

持久化尝试失败后，清除存储基线与设置读取缓存。重新读取完整存储内容之前，后续尝试通过完整替换确认保存内容，即使目标设置等于上次确认的设置。

服务端返回 `world_deleted` 表示条件清理先于辅助引用写入完成，`world_deletion_unknown` 表示无法确认重叠删除的事务结果。引用拒绝均终止该次保存，不再提交完整内容，保留有效的已确认设置快照与读取缓存，不触发保存成功事件。即使存储设置未变，较早开始的完整读取也不能覆盖实时草稿。请重新加载世界书列表后重试引用修改。

排队调用保留各自捕获的内容与选项。返回结果不确认后续编辑或后续请求。修改返回内容或导出的设置不会改变存储基线。事件分发不占用持久化锁，监听器可以等待另一次保存。忽略结果的调用无需处理新增的拒绝异常。`saveSettingsDebounced` 仅安排保存，不提供持久化确认。

服务器设置读取开始或结束时存在尚未结束的保存，或读取期间发生保存完成或失败时，不应用该读取结果。此时 `getSettings()` 解析为 `undefined`，不改变快照依据与实时设置，也不触发 `SETTINGS_LOADED`。保存队列结束后可以再次读取最新内容。

`SETTINGS_UPDATED` 接收 `{ cardPresetSave }`，其中记录调用保存时选中的角色、预设条目、运行时缓存条目及预期预设内容。该记录只读。普通保存通过条件排队修改同步捕获的内容。预设管理器扩展写入保留其字段操作的所有权，并在依赖保存成功后，通过同一次角色卡写入同步已确认的非扩展修改。角色卡确认后，仅刷新捕获的缓存条目。等待保存时切换选择或修改调用方的选项不会改变同步目标。`cardPresetOwner` 由预设管理器保留使用，不是扩展停用角色卡同步的选项。

条件修改会比较捕获的旧值、缺失键与排队时的当前来源，并将数组作为完整值比较。外部修改与目标重叠时拒绝角色卡修改，互不重叠的修改保留。嵌套扩展写入仅保留指定路径的所有权，同时同步已确认的其他扩展修改。替换扩展根对象时拥有整个扩展根的所有权。仅同一捕获来源中已确认的写入可以将相同目标值视为前序操作。来源标识不包含预设内容或历史内容链。

`getPresetManager(...).writePresetExtensionField(...)` 在持久化期间发现捕获的全局名称、集合或来源被替换时拒绝 Promise。该错误可发生在已确认的 HTTP 提交之后；此前确认的设置或预设文件保持不变，但过时操作不会发布旧缓存或继续写入角色卡。排队字段修改仅与同一字段写入队列中已确认的前序操作组合。

预设扩展写入使用设置的 JSON 传输表示，确认保存内容、继续角色卡写入并发布读取缓存。对象中的 `undefined` 字段省略，数组中的空缺或 `undefined` 元素转换为 `null`，非有限数字转换为 `null`。条件写入保留捕获来源的所有权与其他字段。

### flushPendingSettingsSave

```ts
context.flushPendingSettingsSave(): Promise<void>
```

立即刷出尚未落盘的防抖设置保存，并等待进行中的设置持久化完成。调用会读写服务端持久化设置的原子接口前执行此方法，避免本地未保存修改被陈旧读取覆盖。

### reconcileServerSettingsDelta

```ts
context.reconcileServerSettingsDelta(operations: Array<object> | null | undefined): void
```

将服务端原子接口返回的 RFC 6902 JSON Patch 增量直接应用到前端内存中的实时设置镜像与基线快照，且不触发 `saveSettingsDebounced`。

### createIdempotencyHeaders

```ts
context.createIdempotencyHeaders(
    baseHeaders?: Record<string, string> | Headers | null,
    key?: string | null,
): Record<string, string>
```

复制 `baseHeaders` 为普通请求头对象并附带 `X-Idempotency-Key`。未显式传入 `key` 时生成新的 RFC 4122 v4 幂等键，同时清除 `baseHeaders` 中残留的旧幂等键。Layer 1 由 `/scripts/lib/idempotency.js` 导出，与 `lukerContext.createIdempotencyHeaders` 及 `getContext().createIdempotencyHeaders` 保持同一引用。

### restoreTrashToken / commitTrashToken

```ts
context.restoreTrashToken(
    tokenId: string,
    options?: { getRequestHeaders?: () => Record<string, string>, idempotencyKey?: string, fetchImpl?: typeof fetch },
): Promise<object>

context.commitTrashToken(
    tokenId: string,
    options?: { getRequestHeaders?: () => Record<string, string>, fetchImpl?: typeof fetch },
): Promise<object>
```

恢复或永久清理可撤销删除操作在服务端暂存的短期回收站条目，分别请求 `POST /api/trash/restore` 与 `POST /api/trash/commit`。恢复请求会自动附带 `X-Idempotency-Key`，两者默认绑定 `context.getRequestHeaders` 以携带 CSRF 请求头；请求失败时抛出携带 `status`、`code`、`conflicts` 与 `payload` 的结构化错误。

### saveMetadataDebounced

```ts
context.saveMetadataDebounced(): void
```

`chat_metadata` 修改的 debounce 形式 `saveMetadata` 包装。

### getExtensionManifest

```ts
getExtensionManifest(name: string): ExtensionManifest | null
```

返回指定扩展 manifest 的结构化克隆。可接受短名（`SillyTavern-MyExt`）或内部 key（`third-party/SillyTavern-MyExt`）；查找忽略大小写和重音符。未找到时返回 `null`。

### openThirdPartyExtensionMenu

```ts
openThirdPartyExtensionMenu(suggestUrl?: string): Promise<void>
```

打开第三方扩展安装对话框。提供 `suggestUrl` 时预填 URL 字段。

### accountStorage

```ts
context.accountStorage: {
    getItem(key: string): string | null,
    setItem(key: string, value: any): void,
    removeItem(key: string): void,
    getState(): object,
}
```

账户作用域的 key/value 存储。值会被强制为字符串。通过 `saveSettingsDebounced` 持久化。适合存储跨聊天保留、但不应随角色卡导出的用户专属设置。

```js
const ctx = Luker.getContext();
ctx.accountStorage.setItem('my-extension:last-seen', String(Date.now()));
const lastSeen = ctx.accountStorage.getItem('my-extension:last-seen');
```

### getTaskAiAssignment / writeTaskAiAssignment

```ts
context.getTaskAiAssignment(taskId: string): {
    connection: string,
    preset: string,
    defaultConnection: string,
    defaultPreset: string,
}

context.writeTaskAiAssignment(
    taskId: string,
    patch: { connection?: string, preset?: string },
): {
    connection: string,
    preset: string,
    defaultConnection: string,
    defaultPreset: string,
}
```

读取或更新持久化于 `extensionSettings.workbench.ai` 的平台任务 AI 分配，支持 `'memory'`、`'memory_graph'`、`'orch'`、`'card'`、`'world'`、`'preset'`、`'card-app-studio'`、`'sd'`、`'ask'` 与 `'default'`。读写前自动执行幂等迁移，写入后调度设置持久化，在 `/scripts/lens-shared/model/task-ai-assignment.js`、`lukerContext` 与 `getContext()` 保持一致。

## AI 页面桥接（`context.aiBridge`）

平台层 WebSocket 桥接接口，将当前在线浏览器标签页连接至 Luker 服务端 AI 虚拟文件系统与页面桥接端点（`/api/ai/ws-bridge`），用于在服务端写入后即时刷新前端缓存并响应跨标签页页面操作。

| 方法 | 签名 | 说明 |
|------|------|------|
| `getTabId()` | `() => string` | 返回当前浏览器标签页的桥接会话 ID |
| `isConnected()` | `() => boolean` | 返回页面桥接 WebSocket 当前是否已连接 |
| `flushPendingWrites()` | `() => Promise<void>` | 立即落盘待处理的防抖设置、角色卡与聊天保存队列，确保服务端存储与界面状态一致 |
| `connect()` | `() => void` | 在未连接时主动建立或重连页面桥接 WebSocket |

## 调试函数

### registerDebugFunction

```ts
registerDebugFunction(
    functionId: string,
    name: string,
    description: string,
    func: () => void | Promise<void>,
): void
```

在用户设置的调试菜单里加一个按钮。点击时调用 `func`。适合插件维护操作（清缓存、dump 状态、强制重载等）。

```js
const ctx = Luker.getContext();
ctx.registerDebugFunction(
    'my-plugin-clear-cache',
    'Clear my-plugin cache',
    'Removes all cached data stored by my-plugin.',
    () => {
        ctx.extensionSettings.my_plugin.cache = {};
        ctx.saveSettingsDebounced();
        toastr.success('Cache cleared');
    },
);
```

### getFrontendLogsSnapshot

```ts
getFrontendLogsSnapshot(options?: {
    limit?: number | null;     // 默认：300；传入 null 或 Infinity 返回全部缓冲条目
    sinceId?: number;          // 仅返回 id > sinceId 的条目
    startTime?: number | string;
    endTime?: number | string;
}): {
    entries: Array<{ id: number, level: string, timestamp: number, message: string, [key: string]: any }>;
    latestId: number;
}
```

返回 Luker 前端内存中捕获的浏览器控制台日志环形缓冲快照（与调试导出格式一致），支持按 `sinceId`、时间范围（`startTime` / `endTime`）以及末尾条数 `limit` 过滤。

```js
const ctx = Luker.getContext();
const { entries, latestId } = ctx.getFrontendLogsSnapshot({ limit: 100 });
console.log(`Captured ${entries.length} recent logs (latestId=${latestId})`);
```

## 数据库抓取器（Data Bank Scrapers）

### registerDataBankScraper

```ts
registerDataBankScraper(scraper: {
    id: string,
    name: string,
    description: string,
    iconClass: string,
    iconAvailable: boolean,
    init?: () => Promise<void>,
    isAvailable: () => Promise<boolean>,
    scrape: () => Promise<File[]>,
}): void
```

注册自定义的 Data Bank 来源。当用户在 Data Bank UI 中选中该抓取器时，调用 `scrape()`，返回的 `File[]` 会被加入数据库。

| 字段 | 说明 |
|------|------|
| `id` | 唯一标识；重复注册会被拒绝 |
| `name` / `description` | 抓取器选择器中显示的内容 |
| `iconClass` | FontAwesome class（如 `'fa-solid fa-globe'`） |
| `iconAvailable` | 图标是否可渲染 |
| `init` | 可选的一次性初始化；按需懒调用 |
| `isAvailable` | 当前是否可执行（前置条件已满足） |
| `scrape` | 执行抓取；返回新文件 |

## Tokenization（分词）

用于 token 计数任务（预算控制、上下文窗口计算）。

### getTokenCountAsync

```ts
getTokenCountAsync(text: string, padding?: number): Promise<number>
```

使用当前活动 tokenizer 返回 `text` 的 token 数。按 `${tokenizerType}-${hash}${modelHash}+${padding}` 缓存。空输入返回 `0`。

### getTextTokens

```ts
getTextTokens(tokenizerType: number, text: string): Promise<number[]>
```

返回 token id 列表。`tokenizerType` 是 `context.tokenizers.*` 之一（如 `context.tokenizers.OPENAI`、`context.tokenizers.LLAMA3`）。不支持编码的 tokenizer 返回 `[]`。

### getTokenizerModel

```ts
getTokenizerModel(): string
```

返回 tokenizer 配置的模型标识（如 `'gpt-4o'`、`'claude'`、`'llama3'`）。

### tokenizers

```ts
context.tokenizers: { NONE, GPT2, OPENAI, LLAMA, LLAMA3, MISTRAL, GEMMA, CLAUDE, ... }
```

支持的 tokenizer 类型的数字枚举。作为 `getTextTokens` 的第一个参数传入。

## 工具辅助函数

### uuidv4

```ts
uuidv4(): string
```

返回一个 RFC 4122 UUID v4。可用时使用 `crypto.randomUUID()`，否则用十六进制字符串回退。

### timestampToMoment

```ts
timestampToMoment(timestamp: string | number): moment.Moment
```

返回按 `getCurrentLocale()` 本地化的 `moment` 对象。无法解析输入时返回 `moment.invalid()`。

### humanizedDateTime

```ts
humanizedDateTime(timestamp?: number): string
```

返回适合作为文件名的时间戳字符串，格式 `YYYY-MM-DD@HHhMMmSSsMSms`。默认取 `Date.now()`。

### isMobile

```ts
isMobile(): boolean
```

移动端或平板平台（解析 UA）时返回 `true`。

### shouldSendOnEnter

```ts
shouldSendOnEnter(): boolean
```

按用户偏好和平台决定回车键是否应该发送（vs 插入换行）。

### escapeHtml

```ts
context.escapeHtml(str: string): string
```

转义 `&`、`<`、`>`、`"`、`'`，便于把纯文本安全嵌入 HTML。比手写转义更稳。

### download

```ts
context.download(content: string | Blob, fileName: string, contentType: string): void
```

按指定文件名和 MIME 类型触发浏览器下载。`content` 可以是字符串或 `Blob`。

### getFileText

```ts
context.getFileText(file: File): Promise<string>
```

把 `<input type="file">` change 事件里的 `File` 当文本读出。读取失败时拒绝。

### getStringHash

```ts
context.getStringHash(str: string, seed?: number): number
```

稳定的 32 位 FNV 风格哈希。适合做缓存 key、按内容 debounce 的标识、「上次以来变没变」之类的判断。**不是**加密哈希。

### createThumbnail

```ts
context.createThumbnail(dataUrl: string, maxWidth?: number, maxHeight?: number, type?: string): Promise<string>
```

把 data URL 解码为图片再缩成新的 data URL 返回。type 默认 `'image/jpeg'`。任一维度传 `null` 表示只按另一维度约束。

### isValidUrl

```ts
context.isValidUrl(value: string): boolean
```

`value` 能被 `new URL()` 解析时返回 `true`。发起 fetch 前做输入校验用。

### performFuzzySearch

```ts
context.performFuzzySearch(
    type: string,
    data: object[],
    keys: Array<string | { name: string, weight?: number }>,
    searchValue: string,
    fuzzySearchCaches?: object | null,
): Array<{ item: object, score: number, refIndex: number }>
```

在平台已命名的某个索引（`'characters'`、`'groups'`、`'tags'` 等）上跑一次 Fuse.js 模糊匹配，按相关度排序返回 Fuse 风格的结果对象。传入一个 out-cache 对象可在多次调用之间复用构建好的索引。

## 库捆绑（Lib Bundle）

插件偶尔需要用到核心已经打包进 `lib.core.bundle.js` 的第三方库。比起在每个插件里再打一遍或者依赖全局对象，推荐走 `context.lib`。

### context.lib

```ts
context.lib: {
    DOMPurify,
    lodash,
    DiffMatchPatch,
    showdown,
    yaml,
}
```

| 字段 | 库 |
|------|------|
| `DOMPurify` | HTML 消毒器（[DOMPurify](https://github.com/cure53/DOMPurify)） |
| `lodash` | 工具集合（[lodash](https://lodash.com/)） |
| `DiffMatchPatch` | diff/patch 引擎（[diff-match-patch](https://github.com/google/diff-match-patch)） |
| `showdown` | Markdown → HTML（[showdown](https://github.com/showdownjs/showdown)） |
| `yaml` | YAML 解析/序列化（[yaml](https://eemeli.org/yaml/)） |

```js
const ctx = Luker.getContext();
const safe = ctx.lib.DOMPurify.sanitize(userHtml);
const md = new ctx.lib.showdown.Converter().makeHtml(text);
```

## 密钥（Secrets）

供插件检查或列举连接密钥槽（API key、凭据等）的状态。context 表面只读——具体的 key 值留在 secrets 后端。

### context.secrets.KEYS

```ts
context.secrets.KEYS: Record<string, string>
```

公认的密钥槽标识目录（`OPENAI`、`CLAUDE`、`MISTRALAI` 等）。当作 `context.secrets.state` 的 key 使用。

### context.secrets.state

```ts
context.secrets.state: Record<string, boolean>
```

每个密钥槽当前是否已填的布尔实时映射。只读快照——直接修改不会持久化。

```js
const ctx = Luker.getContext();
if (!ctx.secrets.state[ctx.secrets.KEYS.OPENAI]) {
    toastr.warning('OpenAI API key 未设置。');
}
```

### context.secrets.openManager

```ts
context.secrets.openManager(key?: string | null): Promise<void>
```

打开 API 密钥管理器弹窗。传入密钥槽标识可聚焦该渠道，省略或传 `null` 时打开全局多渠道管理视图。

## 向量嵌入服务

### context.embeddingService

```ts
context.embeddingService: {
    embed(items: string[], options?: object): Promise<number[][]>,
    // ……EmbeddingService 完整表面
}
```

vectors / memory-graph 子系统共用的向量嵌入服务，会按当前配置的嵌入 provider 走。需要做相似度检索又不想自己复写一遍 provider 装配的插件可以用。

## 符号与常量

### context.symbols.ignore

```ts
context.symbols.ignore: typeof IGNORE_SYMBOL
```

哨兵 symbol，在 `null` 和 `undefined` 各有他用的 patch 上下文里表示「保持该值不变」。

### context.constants.unset

```ts
context.constants.unset: typeof UNSET_VALUE
```

哨兵值，传给 `writeExtensionField` / `writeExtensionFieldBulk` 用于**删除** key 而不是把它设为 `null`：

```js
await ctx.writeExtensionField(chid, 'my_field', ctx.constants.unset);  // 删除
await ctx.writeExtensionField(chid, 'my_field', null);                  // 设为 null
```

### context.constants.promptRoles / promptTypes

```ts
context.constants.promptRoles: { SYSTEM, USER, ASSISTANT }
context.constants.promptTypes: { NONE, IN_PROMPT, IN_CHAT, BEFORE_PROMPT }
```

`setExtensionPrompt` 及相关注入路径用的数值枚举。`promptRoles` 选择被注入 prompt 的 message role;`promptTypes` 选择注入位置。

```js
const ctx = Luker.getContext();
ctx.setExtensionPrompt(
    'my-plugin-pre',
    '前置上下文备注。',
    ctx.constants.promptTypes.BEFORE_PROMPT,
    0,
    false,
    ctx.constants.promptRoles.SYSTEM,
);
```

关于 `wiAnchor` / `wiPosition` 见[世界书 → 位置常量](/zh-CN/development/extension-api/world-info#位置常量)。

### CONNECT_API_MAP

```ts
context.CONNECT_API_MAP: Record<string, ConnectApiEntry>
```

支持的 API 源标识（如 `'openai'`、`'claude'`、`'novel'`）及其 UI 元数据的只读目录。在填充连接相关下拉框时有用。

### createModelIcon

```ts
context.createModelIcon(apiName: string, modelName?: string): string
```

返回某 provider 品牌图标的内联 SVG 标记，尺寸适合嵌在下拉框 / chip 里和模型名并排。`apiName` 传 `CONNECT_API_MAP` 的某个 key；可选的 `modelName` 让 helper 挑特定模型的变体（例如 Claude 普通 vs Claude reasoning）。

### mainApi / maxContext / menuType

```ts
context.mainApi: 'openai' | 'kobold' | 'novel' | 'textgenerationwebui'
context.maxContext: number
context.menuType: 'characters' | 'character_edit' | 'create' | 'group_create' | 'group_edit' | ''
```

当前活动主 API、配置的最大上下文长度、当前打开的右侧面板菜单类型的活只读视图。
