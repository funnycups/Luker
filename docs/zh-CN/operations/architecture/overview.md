# 改进总览

::: tip Luker 核心架构解决的问题
Luker 对 SillyTavern 的数据存储、增量同步、预设解耦、函数调用、网络传输与生成管线进行了系统重构，减少数据丢失风险、消除配置耦合，并提升长对话与弱网环境下的运行稳定性。
:::

Luker 改造了数据保存方式、预设与连接的职责边界、生成请求处理流程以及扩展工具能力。具体操作与配置步骤见对应功能页面。

## 改进一览

| 分类 | 改进 | 解决的问题 |
| --- | --- | --- |
| 架构 | [预设解耦](/zh-CN/operations/architecture/preset-decoupling) | 切换预设时保持当前 API 连接不变 |
| 架构 | [增量同步](/zh-CN/operations/architecture/incremental-sync) | 保存时仅传输变更字段，降低带宽消耗与并发冲突 |
| 架构 | [后端实时存储](/zh-CN/operations/architecture/backend-storage) | 变更到达服务端即落盘，避免浏览器崩溃丢数据 |
| 功能 | [函数调用运行时](/zh-CN/operations/architecture/function-call-runtime) | 原生与纯文本模型共用统一工具调用运行时 |
| 功能 | [角色卡绑定预设与人设](/zh-CN/core/presets/card-bound) | 角色卡携带作者推荐的生成预设与专属人设 |
| 功能 | [请求检查器](/zh-CN/operations/diagnostics/request-inspector) | 查看每次请求的输入、输出、报错与 Token 用量 |
| 功能 | [预设关联世界书](/zh-CN/core/presets/world-info) | 切换预设时自动启用对应世界书 |
| 功能 | [AI 帮答](/zh-CN/core/chat/impersonate) | 独立预设与工具调用起草回复，支持多候选草稿选择 |
| 功能 | [技能](/zh-CN/advanced/skills/) | 将长提示词拆分为按需读取的可复用知识包 |
| 基础设施 | [统一生成层](/zh-CN/operations/architecture/generation-layer) | 多家后端共享同一套流式解析、计量与确认管线 |
| 基础设施 | [性能优化](/zh-CN/operations/architecture/performance) | 并行加载资源、懒加载索引以加快启动与日常操作 |
| 基础设施 | [WebSocket 代理](/zh-CN/operations/architecture/ws-proxy) | 持久隧道与断点续传维持弱网下的生成稳定 |
| 基础设施 | [认证与配额](/zh-CN/getting-started/deployment/auth-and-quota) | 面向多人共享实例的 OAuth 登录与存储容量管理 |

进阶创作与自动化能力参阅[工作台](/zh-CN/advanced/workbench/)、[记忆图](/zh-CN/advanced/memory-graph)、[多 Agent 编排](/zh-CN/advanced/orchestrator/)、[联网搜索](/zh-CN/extensions/search-tools)与 [CardApp](/zh-CN/advanced/cardapp/)。

## 架构改进

### 预设解耦

SillyTavern 将 API 连接参数与生成预设打包在同一配置对象中，切换模型或预设时容易相互覆盖。

Luker 将两者分离：**API连接配置**负责接入点、密钥与模型，**聊天补全预设**负责提示词结构与采样参数。任意预设均可搭配任意连接，并支撑角色卡绑定预设与插件连接复用。

详见[预设解耦](/zh-CN/operations/architecture/preset-decoupling)与[API 连接](/zh-CN/core/connections)。

### 增量同步

全量保存每次编辑均序列化并上传整个聊天文件，对话变长后带宽开销与并发覆盖风险随之放大。

Luker 仅传输变更内容：追加新消息、按行修补消息以及深度合并元数据。服务端在每次写入后校验 integrity UUID，并发冲突时返回 `409 Conflict`。设置保存沿用相同增量机制。

详见[增量同步](/zh-CN/operations/architecture/incremental-sync)。

### 后端实时存储

由前端择机触发保存存在未落盘窗口，浏览器崩溃或页面意外关闭会导致近期修改与回复丢失。

Luker 将持久化职责移至服务端：变更与生成结果到达即写盘，前端串行发送聊天写入请求，后端通过 Generation Acknowledge 确认落盘后再返回响应，并支持自动聊天备份。

详见[后端实时存储](/zh-CN/operations/architecture/backend-storage)。

## 功能增强

### 函数调用运行时

不同模型对工具调用的支持各异，部分模型原生输出结构化调用，其余仅输出纯文本。

Luker 提供统一函数调用运行时，兼顾原生工具协议与纯文本提示解析，对上层扩展暴露一致的工具接口，并在连接配置中提供独立的开关与重试选项。

详见[函数调用运行时](/zh-CN/operations/architecture/function-call-runtime)。

### 角色卡绑定预设与人设

角色卡可内嵌推荐预设与角色专属人设，打开角色时自动应用，切离角色时恢复先前配置；绑定项在选择器中带有标识并随角色卡导入导出。

详见[角色卡绑定预设与人设](/zh-CN/core/presets/card-bound)。

### 请求检查器

请求检查器实时记录流式文本、图像生成、向量嵌入与重排请求的发送载荷、返回结果、耗时、协议报错与 Token 用量，与文件存储配额彼此独立。

详见[请求检查器](/zh-CN/operations/diagnostics/request-inspector)。

### AI 帮答

AI 帮答使用独立的聊天补全连接配置与内置 `plugin-only` 预设，通过工具调用提交起草内容，返回多条候选时弹出草稿选择窗口。

详见[AI 帮答](/zh-CN/core/chat/impersonate)。

### 技能

技能将可复用的写作规则、审查清单与工作流从臃肿的系统提示词中拆出，供 agent 按名称按需读取，并可随角色卡或预设分发。

详见[技能概览](/zh-CN/advanced/skills/)与[创作技能](/zh-CN/advanced/skills/authoring)。

## 基础设施

### 统一生成层

统一生成层将多后端请求转发、SSE 流解析、错误规范化、Token 计量与生成确认收敛为统一后端管线，使各提供商行为保持一致。

详见[统一生成层](/zh-CN/operations/architecture/generation-layer)。

### 认证与配额

多人共享实例支持在管理员面板配置 GitHub 与 Discord OAuth 登录、按用户分配存储配额，并在日志中审查服务活动。

详见[认证与配额](/zh-CN/getting-started/deployment/auth-and-quota)。

### 其他运行改进

- [API 连接](/zh-CN/core/connections) —— 可复用连接配置、独立网络代理、动态模型列表与提示词缓存
- [预设分组](/zh-CN/core/presets/preset-groups)与[提示词分组](/zh-CN/core/presets/prompt-groups) —— 折叠组织大规模预设与提示词条目
- [钩子执行排序](/zh-CN/operations/diagnostics/hook-order) —— 按事件独立指定内置与第三方扩展执行顺序
- [同步总览](/zh-CN/operations/sync/) —— 跨设备局域网直连配对与加密 S3 同步
