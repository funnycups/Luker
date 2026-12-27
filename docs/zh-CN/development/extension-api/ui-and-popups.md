# UI 与弹窗

显示对话框、在长操作期间阻塞 UI、渲染插件模板、格式化消息内容的相关 API。

## 弹窗

### Popup 类

```ts
new Popup(content: string | HTMLElement | JQuery, type: POPUP_TYPE, inputValue?: string, options?: PopupOptions): Popup
```

完整可控的弹窗原语。当你需要返回值、自定义按钮或输入控件时使用。

| `PopupOptions` 字段 | 说明 |
|------|------|
| `okButton` / `cancelButton` | 自定义按钮文本。传 `false` 隐藏 |
| `rows` | 输入行数（INPUT 类型） |
| `placeholder` | 输入占位符 |
| `tooltip` | 弹窗主体的 tooltip |
| `wide` / `wider` / `large` | 尺寸预设 |
| `transparent` | 透明背景 |
| `defaultResult` | Esc 关闭时的默认 `POPUP_RESULT` |
| `customButtons` | `{ text, tooltip?, result?, classes?, icon?, action?, appendAtEnd? }` 数组 |
| `customInputs` | `{ id, label, tooltip?, defaultState?, type?, rows?, min?, max?, step?, disabled? }` 数组 |
| `allowEscapeClose` | 是否允许 Esc 关闭 |
| `closeOnBackdropClick` | 点击遮罩背景时取消并关闭弹窗 |
| `danger` | 将确认按钮渲染为危险操作样式 |
| `flush` | 移除默认内边距以承载自定义铺满布局 |
| `className` | 追加到弹窗元素的空格分隔 CSS 类名 |
| `ariaLabel` | 设置到弹窗元素的无障碍标签 |
| `onOpen(popup)` / `onClosing(popup)` / `onClose(popup)` | 生命周期钩子 |
| `cropAspect` / `cropImage` | CROP 类型配置 |

### Popup 实例方法

| 方法 | 返回 | 备注 |
|------|------|------|
| `await popup.show()` | `Promise<string \| number \| boolean \| null>` | 追加 + 显示。resolve 时返回结果值 |
| `await popup.complete(result)` | `Promise<void>` | 程序化关闭。`onClosing` 取消时返回 `undefined` |
| `popup.completeAffirmative()` | —— | OK 的快捷方式 |
| `popup.completeNegative()` | —— | Cancel 的快捷方式 |
| `popup.completeCancelled()` | —— | Esc 的快捷方式 |

`popup.value` 保存 INPUT 类型的输入字符串；`popup.cropData` 保存 CROP 类型的 data URL。

### POPUP_TYPE

```ts
context.POPUP_TYPE: {
    TEXT: 1,        // 内容 + 按钮
    CONFIRM: 2,     // Yes / No 焦点
    INPUT: 3,       // 文本输入，返回值
    DISPLAY: 4,     // 仅内容，X 关闭
    CROP: 5,        // 图片裁剪，返回 data URL
}
```

### POPUP_RESULT

```ts
context.POPUP_RESULT: {
    AFFIRMATIVE: 1,
    NEGATIVE: 0,
    CANCELLED: null,
    CUSTOM1: 1001,
    // ...
    CUSTOM9: 1009,
}
```

未填 `result` 字段的自定义按钮会被自动分配 `CUSTOM1`–`CUSTOM9` 值。

### callGenericPopup

```ts
callGenericPopup(
    content: string | HTMLElement | JQuery,
    type: POPUP_TYPE,
    inputValue?: string,
    popupOptions?: PopupOptions,
): Promise<POPUP_RESULT | string | boolean | null>
```

`new Popup(...).show()` 的函数式快捷方式。当你不需要持有弹窗实例引用时使用。

```js
const ctx = Luker.getContext();

// 确认
const result = await ctx.callGenericPopup(
    'Delete this conversation?',
    ctx.POPUP_TYPE.CONFIRM,
);
if (result === ctx.POPUP_RESULT.AFFIRMATIVE) {
    // ...
}

// 输入
const userInput = await ctx.callGenericPopup(
    'Enter your name:',
    ctx.POPUP_TYPE.INPUT,
    'Anonymous',
    { rows: 1 },
);

// 仅展示
await ctx.callGenericPopup(
    '<h3>Done</h3><p>Plugin initialized.</p>',
    ctx.POPUP_TYPE.DISPLAY,
);
```

### callPopup（已弃用）

```ts
callPopup(text: string, type: string, ...): Promise<any>
```

旧版弹窗助手，使用字符串键的类型（`'text'`、`'confirm'`、`'input'` 等）。请迁移到 `callGenericPopup`，使用数字 `POPUP_TYPE` 值。

### openRequestInspector

```ts
openRequestInspector(requestId?: string): Promise<void>
```

打开 Luker 的请求检查器弹窗。传入非空 `requestId` 时直接展示对应请求的详情视图；若记录不存在或已过期，则回退到请求列表并给出提示。

```js
const ctx = Luker.getContext();
await ctx.openRequestInspector('req_abc123');
```

## 加载器

### loader.show / loader.hide

```ts
loader.show(options?: ActionLoaderOptions): ActionLoaderHandle
loader.hide(handle?: ActionLoaderHandle): Promise<void>
```

在长操作期间阻塞 UI 的推荐 API。`loader.show()` 返回一个 handle；把它传回 `loader.hide(handle)` 可关闭那一个加载器。`loader.hide()` 不带参数则关闭所有加载器。

| `ActionLoaderOptions` 字段 | 默认值 | 说明 |
|------|------|------|
| `blocking` | `true` | 遮罩是否阻塞输入 |
| `toastMode` | `'stoppable'` | `'none'` / `'static'` / `'stoppable'` |
| `slug` | `null` | 用于 handle 查找的可选 ID |
| `message` | `'Generating...'` | 遮罩内显示的文本 |
| `title` | `''` | 文本上方的可选标题 |
| `stopTooltip` | `'Stop'` | Stop 按钮的 tooltip |
| `overlayContent` | `null` | 自定义 DOM 内容 |
| `onStop` | `null` | 用户点击 Stop 时调用 |
| `onHide` | `null` | 加载器隐藏时调用 |

```js
const ctx = Luker.getContext();

const handle = ctx.loader.show({
    message: 'Importing...',
    toastMode: 'stoppable',
    onStop: () => abortController.abort(),
});

try {
    await doImport();
} finally {
    await ctx.loader.hide(handle);
}
```

### loader 命名空间工具

| 方法 | 说明 |
|------|------|
| `loader.active()` | 当前所有活动 handle |
| `loader.get(id)` | 按 id 查找 handle |
| `loader.isBlocking()` | 是否有阻塞型加载器在活动 |
| `loader.ToastMode` | toast 模式枚举 |
| `loader.Handle` | `ActionLoaderHandle` 类 |
| `loader.createOverlay()` | 构建默认遮罩元素 |

### showLoader / hideLoader（已弃用）

旧版入口。请迁移到 `loader.show` / `loader.hide`。旧的 `showLoader()` 现在只是一层薄封装，转发到现代 API。

## 模板

### renderExtensionTemplateAsync

```ts
renderExtensionTemplateAsync(
    extensionName: string,
    templateId: string,
    templateData?: object,
    sanitize?: boolean,
    localize?: boolean,
): Promise<string>
```

从 `scripts/extensions/${extensionName}/${templateId}.html` 加载 HTML 模板并返回渲染后的 HTML。会应用 sanitization（DOMPurify）和本地化（i18n 自动翻译）。

对于位于 `scripts/extensions/third-party/MyExt/dialog.html` 的第三方扩展：

```js
const ctx = Luker.getContext();
const html = await ctx.renderExtensionTemplateAsync('third-party/MyExt', 'dialog', {
    title: 'Settings',
    items: ['a', 'b', 'c'],
});
const popup = new ctx.Popup(html, ctx.POPUP_TYPE.DISPLAY);
await popup.show();
```

### renderExtensionTemplate（已弃用）

同步版本。请迁移到异步版本——底层 loader 是异步的，同步版本会阻塞事件循环。

## 消息格式化

### messageFormatting

```ts
messageFormatting(
    mes: string,
    ch_name: string,
    isSystem: boolean,
    isUser: boolean,
    messageId: number,
    sanitizerOverrides?: object,
    isReasoning?: boolean,
): string
```

返回消息渲染后的 HTML，会应用：
- Markdown 渲染
- 自定义 CSS class 注入
- 代码语法高亮
- 宏替换
- 正则流水线（根据 flag 在 `AI_OUTPUT` / `USER_INPUT` 位置生效）

当你在插件 UI（例如预览弹窗）中渲染类消息内容、并希望与聊天样式一致时使用。

```js
const ctx = Luker.getContext();
const html = ctx.messageFormatting(
    rawText,
    'Preview',
    /* isSystem */ false,
    /* isUser */ false,
    /* messageId */ -1,
);
```

### markdownConverter

```ts
context.markdownConverter: showdown.Converter
```

Luker 全局 markdown 配置好的共享 `showdown.Converter` 实例（emoji、字中下划线、表格、GitHub-flavored 扩展等）。用 `.makeHtml(source)` 渲染 markdown 跟 Luker 聊天管道一致，无需自建 converter 再镜像它的 option 集。Live binding——每次访问取最新值（markdown 选项变更时底层 converter 会重建）。

```js
const ctx = Luker.getContext();
const html = ctx.markdownConverter.makeHtml('**hello**');
```

## 工具封装

### ModuleWorkerWrapper

```ts
new ModuleWorkerWrapper(updateFn: () => Promise<void>): { update(): Promise<void> }
```

用于周期性 worker 函数的互斥封装——前一次 tick 还没结束时，避免重叠执行。常见用法：

```js
const ctx = Luker.getContext();

const worker = new ctx.ModuleWorkerWrapper(async () => {
    await doExpensiveTick();
});

// 周期性触发；并发调用会被串行化
setInterval(() => worker.update(), 5000);
```

### Toast

Toast 通知使用全局 `toastr` 库（参见 [toastr.js 文档](https://github.com/CodeSeven/toastr)）。无处不在——因为它本身就是全局对象，不通过 `getContext()` 暴露：

```js
toastr.success('Imported successfully');
toastr.warning('Some entries skipped', 'Import Warning', { timeOut: 5000 });
toastr.error('Import failed: ' + error.message);
```

## 共享组件

用于常见扩展面板 / 弹窗 UI 模式的可复用 HTML 字符串生成器。每个组件均在各层 API 上暴露。

### renderLukerTabs

```ts
renderLukerTabs(options: {
    id: string,
    scope: string,
    tabs: Array<{ key: string, label: string, contentHtml: string }>,
    defaultTab?: string,
    moduleName: string,
}): string
```

为扩展面板或弹窗 UI 渲染一个分页面板。返回完整的 HTML 字符串；显隐由模块加载时挂载的委托点击处理器负责切换，调用方只需把返回的标记插入 DOM 即可。分页选择会持久化到 `extension_settings[moduleName].tabState[scope]`——同一个模块下不同的 `scope` 各自保存独立的选择。

各层暴露同一个函数：

```js
// Layer 1 — ESM
import { renderLukerTabs } from '/scripts/lib/luker-tabs.js';

// Layer 2 — lukerContext
const { renderLukerTabs } = lukerContext;

// Layer 3 — getContext
const { renderLukerTabs } = Luker.getContext();
```

| 字段 | 类型 | 说明 |
|------|------|------|
| `id` | `string` | 分页根元素的唯一 DOM id |
| `scope` | `string` | 面板 scope 键；不同 scope 各自保存独立的持久化选择 |
| `tabs` | `Array<{key,label,contentHtml}>` | 按显示顺序排列的分页定义 |
| `defaultTab` | `string?` | 无持久化状态时的初始分页 key |
| `moduleName` | `string` | `extension_settings` 的 bucket 键（如 `'memory_graph'`） |

```js
const ctx = Luker.getContext();

const html = ctx.renderLukerTabs({
    id: 'my_ext_tabs',
    scope: 'my-ext-drawer',
    moduleName: 'my_extension',
    defaultTab: 'general',
    tabs: [
        { key: 'general',  label: 'General',  contentHtml: '<div>…</div>' },
        { key: 'advanced', label: 'Advanced', contentHtml: '<div>…</div>' },
    ],
});
```

### renderFieldHelpButton

```ts
renderFieldHelpButton(options: {
    title: string,
    bodyHtml: string,
    targetSelectId?: string,
}): string
```

渲染一个小小的「?」图标按钮，点击后弹出标题 + 正文的弹窗。用于挂在标签或标题旁的通用字段说明。

各层暴露同一个函数：

```js
// Layer 1 — ESM
import { renderFieldHelpButton } from '/scripts/lib/field-help.js';

// Layer 2 — lukerContext
const { renderFieldHelpButton } = lukerContext;

// Layer 3 — getContext
const { renderFieldHelpButton } = Luker.getContext();
```

| 字段 | 类型 | 说明 |
|------|------|------|
| `title` | `string` | 弹窗标题 |
| `bodyHtml` | `string` | 弹窗正文 HTML——传入前请对不受信任的内容做转义 |
| `targetSelectId` | `string?` | 可选，附近 `<select>` 的 id，用于上下文相关的帮助 |

```js
const ctx = Luker.getContext();

const labelHtml = `<label>Query rewrite ${ctx.renderFieldHelpButton({
    title: 'About query rewrite',
    bodyHtml: escapeHtml('Rewrites the raw query for better vector search…'),
})}</label>`;
```

### showUndoToast

```ts
showUndoToast(options: {
    message: string,
    title?: string,
    timeoutMs?: number,
    onUndo?: () => Promise<void> | void,
    onCommit?: () => Promise<void> | void,
}): { dismiss: () => void }
```

显示附带撤销按钮的限时提示条。用户在 `timeoutMs` 窗口内点击撤销时执行 `onUndo`，超时未操作时执行 `onCommit`。Layer 1 由 `/scripts/undo-toast.js` 导出，同时挂载在 `context.showUndoToast` 与 `context.ui.showUndoToast`。

### 选择器与标签输入原语

```ts
createLukerSelect(options?: object): HTMLDivElement
enhanceLukerSelect(selectEl: HTMLSelectElement, options?: object): object
syncLukerSelect(selectEl: HTMLSelectElement, nextValue?: string | string[]): void
destroyLukerSelect(selectEl: HTMLSelectElement): void
isLukerSelectActive(targetEl?: Element | null, options?: { includeFocus?: boolean }): boolean
closeLukerSelectsIn(rootEl: Element | Document | null): void
destroyLukerSelectsIn(rootEl: Element | Document | null): void

enhanceLukerTagInput(selectEl: HTMLSelectElement, options?: object): object
syncLukerTagInput(selectEl: HTMLSelectElement): void
destroyLukerTagInput(selectEl: HTMLSelectElement): void
```

面向原生 `<select>` 下拉框与多值标签输入的创建与渐进增强原语。Layer 1 由 `/scripts/lens-shared/select.js` 与 `/scripts/lens-shared/tag-input.js` 导出，在 `lukerContext`、`getContext()` 顶层以及冻结命名空间 `context.ui` 中保持同一引用；`context.ui` 汇聚 `renderLukerTabs`、`renderFieldHelpButton`、`showUndoToast`、`createLukerSelect`、`enhanceLukerSelect`、`syncLukerSelect`、`destroyLukerSelect`、`isLukerSelectActive`、`closeLukerSelectsIn`、`destroyLukerSelectsIn`、`enhanceLukerTagInput`、`syncLukerTagInput` 与 `destroyLukerTagInput`。

### behaviorSummary

```ts
context.behaviorSummary: {
    createExternalFieldFocuser(): object,
    renderTemplateParts(template: string, tokens?: Record<string, any>): DocumentFragment,
    createBehaviorSummary(options: object): object,
    mountBehaviorSummary(options: object): { update: () => void, destroy: () => void },
    summaryModelToLines(model: object): string[],
}
```

渲染实时行为摘要卡片的共享辅助集合，用于工作台视图、抽屉与弹窗。点击摘要中的交互标记会自动展开折叠区域、定位并高亮对应的表单控件。Layer 1 由 `/scripts/lens-shared/behavior-summary.js` 导出，与 `lukerContext.behaviorSummary` 及 `getContext().behaviorSummary` 保持同一引用。

## 主题

通过 `context.themes` 查询主题列表、获取当前启用主题并按名称删除用户主题，无需操作 `#themes` DOM 元素或直接调用 `/api/themes/delete`。

### themes.list / themes.getActive

```ts
interface ThemeSummary {
    name: string;
    source: 'user' | 'builtin';
    builtin: boolean;
    key: string;
    active: boolean;
}

context.themes.list(): ThemeSummary[]
context.themes.getActive(): ThemeSummary | null
```

`themes.list()` 按显示顺序返回客户端已知的全部内置与用户主题。当用户主题与内置主题同名共存时，两条记录均会返回，并分别携带 `source` 与偏好键 `key`：用户主题为 `<name>`，内置主题为 `builtin:<name>`。`themes.getActive()` 返回当前启用的主题记录，无启用主题时返回 `null`。

### themes.apply / themes.save / themes.patch

```ts
context.themes.apply(
    name: string,
    options?: { source?: 'user' | 'builtin', persist?: boolean, forceRefresh?: boolean },
): Promise<boolean>

context.themes.save(
    name: string,
    themeDoc?: Record<string, any>,
    options?: { apply?: boolean, saveSettings?: boolean },
): Promise<object | null>

context.themes.patch(
    name: string,
    patch: Record<string, any>,
    options?: { apply?: boolean },
): Promise<object>
```

`themes.apply()` 实时切换至指定的内置或用户主题并同步主题选择器，未将 `persist` 设为 `false` 时同步持久化 `power_user.theme`。`themes.save()` 通过 `POST /api/themes/save` 保存用户主题文档并按需即时应用。`themes.patch()` 通过 `POST /api/themes/patch` 局部更新现有用户主题文档，并在目标主题处于启用状态时重新应用样式。

### themes.delete

```ts
interface DeleteUserThemeResult {
    deleted: true;
    name: string;
    wasActive: boolean;
    activeTheme: ThemeSummary | null;
    fallbackError: Error | null;
}

context.themes.delete(name: string): Promise<DeleteUserThemeResult>
```

按名称调用 `POST /api/themes/delete` 删除用户主题，并同步刷新主题选择器、客户端缓存、本地主题样式草稿、`power_user.theme_overrides` 覆盖配置与本地配色记录。

- 删除未启用的用户主题时保持当前主题不变，不切换也不重新应用样式；若被删除的用户主题与当前启用的内置主题同名，Luker 自动将该内置主题的覆盖设置与配色键从 `builtin:<name>` 迁回 `<name>`。
- 删除当前启用的用户主题时，自动回退至同名内置主题或剩余首套主题并重新应用样式。
- `themes.delete()` 不弹出确认对话框，也不弹出通知提示，交互确认与反馈由调用方自行控制。
- 参数非法、尝试删除只读内置主题或服务端删除失败时抛出带 `code` 与 `status` 的 `Error`，`code` 取值为 `'invalid_args'`、`'builtin_theme_readonly'`、`'not_found'` 或 `'delete_failed'`，失败时不改动本地缓存与设置。

```js
const ctx = Luker.getContext();

const unusedUserThemes = ctx.themes.list().filter((entry) => !entry.builtin && !entry.active);
for (const entry of unusedUserThemes) {
    await ctx.themes.delete(entry.name);
}
```

### themes.rename

```ts
context.themes.rename(oldName: string, newName: string): Promise<object>
```

通过 `POST /api/themes/rename` 原子重命名用户主题，同步更新客户端缓存、`power_user.theme_overrides`、本地主题样式草稿、配色偏好与主题选择器。

### themes.deleteBatch / themes.restore

```ts
context.themes.deleteBatch(
    names: string[],
    options?: { undoable?: boolean },
): Promise<{
    removed: string[],
    failed: Array<{ name: string, error: Error }>,
    undoToken: string | null,
    expiresAt: number | null,
    wasActiveName: string | null,
    fallbackError: Error | null,
    activeTheme: ThemeSummary | null,
    localExtrasByName: Record<string, { cssDraft?: object | null, palettePref?: string | null }>,
}>

context.themes.restore(
    tokenId: string,
    context?: {
        deletedNames?: string[],
        wasActiveName?: string | null,
        localExtrasByName?: Record<string, { cssDraft?: object | null, palettePref?: string | null }>,
    },
): Promise<object>
```

`themes.deleteBatch()` 通过 `POST /api/themes/delete-batch` 在单次原子请求中删除一个或多个用户主题，`undoable` 未设为 `false` 时生成服务端回收站恢复凭据，并在删除激活主题时仅执行一次回退切换。`themes.restore()` 根据 `themes.deleteBatch()` 返回的凭据恢复主题并重新同步客户端缓存与本地覆盖配置。
