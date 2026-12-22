# 预设包协议规范（`luker-preset-pack` v1）

`luker-preset-pack` v1 协议定义了可移植的脱敏 JSON 封包格式，用于分享完整的工作台整合配置或单个扩展模块配置，涵盖记忆图、多 agent 编排、联网搜索与图像生成，全流程不携带密钥、私有端点、本机连接绑定或可执行自定义工具。

## 封包结构

```json
{
  "format": "luker-preset-pack",
  "schemaVersion": 1,
  "kind": "bundle",
  "meta": {
    "id": "story-director-pack",
    "name": "Story Director Setup",
    "description": "Balanced director orchestration paired with long-term memory.",
    "author": "AuthorName",
    "tags": ["roleplay", "director"],
    "createdAt": "2026-12-13T12:00:00.000Z"
  },
  "payload": {
    "modules": {
      "memory": { "...": "..." },
      "orchestrator": { "...": "..." }
    },
    "auxiliaryPreset": "Clean Tool Helper",
    "workbenchPreset": "Clean Tool Helper"
  },
  "featurePresets": {
    "Clean Tool Helper": { "...": "..." }
  }
}
```

### 顶层字段

| 字段 | 必填 | 说明 |
|------|------|------|
| `format` | 是 | 固定为 `"luker-preset-pack"`。 |
| `schemaVersion` | 是 | 固定为 `1`。 |
| `kind` | 是 | 多模块整合包填 `"bundle"`，单模块包填已注册扩展声明的 `hooks.presetPack.kind`，如 `"memory"`、`"orchestrator"`、`"search"`、`"image"`。 |
| `meta` | 是 | 预设包元信息，包含必填的 `name` 以及可选的 `id`、`description`、`author`、`tags` 与 ISO-8601 `createdAt`。 |
| `payload` | 是 | 整合包包含按模块 `kind` 索引的 `modules` 及可选的 `auxiliaryPreset`、`workbenchPreset`；单模块包直接存放该模块经过校验的配置载荷。 |
| `featurePresets` | 否 | 随包附带的自定义全局对话补全预设映射，仅包含被当前封包内后台功能显式引用的预设。 |

## 安全与脱敏契约

所有导出与导入均经过 `public/scripts/lens-shared/model/settings-backup.js` 与 `pack-utils.js` 统一处理：

- **原型污染与嵌套深度保护** —— 拒绝任何包含 `__proto__`、`constructor`、`prototype` 键名的对象，以及嵌套超过调用栈保护上限 `MAX_PARSE_DEPTH = 32` 的恶意 JSON。
- **密钥与本机绑定剥离** —— 导出与导入时自动剥离 API 密钥、认证请求头、密码、代理与后端端点地址、本机连接配置绑定以及单聊天覆盖数据，并在应用与恢复时保留宿主本机的现有值。
- **递归剥离可执行 `customTools`** —— 无论 `customTools` 位于预设或模块配置中的哪一层嵌套，均会被递归清除，并向用户提示被清除的具体路径。

## 定向 `featurePresets` 打包规则

- **导出** —— 仅收集被所选模块、`auxiliaryPreset` 或 `workbenchPreset` 显式引用的全局自定义 OpenAI 预设，并对延迟加载的 `_summary` 预设先执行水合后再脱敏导出。系统不会自动打包当前主对话预设，`luker:current-preset` 与 `luker:builtin:*` 虚拟引用仅保留引用字符串，角色卡内嵌预设会生成未随包导出提示。
- **导入** —— 附带预设通过 `ctx.presets.save(..., { select: false })` 写入全局预设库，不切换当前主对话预设。若本机已存在脱敏内容完全一致的同名预设则直接复用；若同名预设内容不同，则自动分配不冲突的名称如 `<name> (imported)` 并重写所有引用字段。
- **原子回滚** —— 应用过程中任一模块写入或 `saveSettings()` 失败时，系统自动回滚所有受影响扩展、辅助与工作台预设槽位以及本次新建的附带预设。

## 跨入口兼容规则

- 在单模块入口拖入或粘贴 `"bundle"` 整合包时，校验器自动仅提取对应模块的配置段及该模块引用的 `featurePresets`，并给出提取提示。
- 在工作台顶层**预设包**弹窗导入单模块包时，校验器直接识别其真实 `kind` 并按单模块处理。
- 在单模块入口导入类型不匹配的其他单模块包时，返回明确的诊断报错。

## 模块载荷说明

### 记忆图（`kind: "memory"`）

涵盖开关状态、提取与召回方式、节奏参数、向量与注入位置配置、经过 `normalizeNodeTypeSchema` 规范化的 `schema` 节点列定义、`tagFilter`、提示词模板及 `presetBindings` 引用槽位，并对 `extractTemplate` 等提示词校验必需占位符如 <span v-pre>`{{nodes}}`</span> 与 <span v-pre>`{{edges}}`</span>。

### 多 agent 编排（`kind: "orchestrator"`）

涵盖全部运行模式、`pauseMemoryAutoTasks` 接管协调标记、`activePresetId`、`presetEntry`、`runtime` 参数与 `presetBindings`。导入的模式配置会写入隔离的 `pack-*` 槽位，不覆盖出厂默认预设与用户既有方案。

### 联网搜索（`kind: "search"`）

涵盖工具与请求前搜索开关、基于 `SEARCH_PROVIDERS` 校验的搜索引擎标识、安全搜索等级、结果数与抓取长度、世界书注入配置、搜索 agent 提示词、各引擎非敏感选项及 `presetBindings.agent`。

### 图像生成（`kind: "image"`）

涵盖现代 AI 插图开关、自动配图、插图画风预设列表、队列与显示参数以及安全提示词与触发开关，剥离全部生图后端地址、凭据与 `apiPresetName`。导入的插图预设采用冲突安全 ID 合并写入，不覆盖既有用户预设。

## 存储与扩展接入

- 用户保存的自定义预设包以 ID 键映射形式写入服务端全局状态命名空间 `workbench_preset_packs`，通过 `ctx.getGlobalState` 与 `ctx.updateGlobalState` 读写，与 `settings.json` 及浏览器本地存储隔离。
- 扩展通过 `workbench.registerSettings(def)` 声明 `hooks.presetPack` 与 `hooks.backup`，并通过 `ctx.getExtensionApi('workbench')?.openPresetPackModal?.({ kind })` 唤起对应模块视角的预设包管理器。钩子签名参见[工作台 API](/zh-CN/development/extension-api/workbench)。
