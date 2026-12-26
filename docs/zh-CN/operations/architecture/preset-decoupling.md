# 预设解耦

::: tip 分离提示词预设与 API 连接配置
Luker 将聊天补全预设中的生成参数与连接字段分类隔离，切换预设时仅更新提示词与采样参数，保持当前 API 接入点、密钥与模型不变。
:::

## 问题背景

在 SillyTavern 中，聊天补全预设将两类职责不同的配置混合保存在同一对象内：

- **生成参数** —— 提示词模板、提示词顺序、采样参数与上下文长度。
- **连接字段** —— API 地址、密钥引用、模型名称、代理配置与聊天补全来源。

混合存储导致切换预设时容易覆盖当前 API 接入点，分享预设前须手动剥离连接信息，也使角色卡难以安全携带推荐预设。

## 字段分类机制

Luker 将预设中的每个字段归类为连接字段或生成参数字段：

- **连接字段** —— API 来源、自定义接入点 URL、模型名称、反向代理地址与连接运行选项。
- **生成参数字段** —— Temperature、Top-P、最大回复 Token 数、提示词列表与采样参数。

```d2
direction: right

ST: "SillyTavern：耦合" {
  ST_PRESET: "聊天补全预设"
  ST_GEN: "生成参数\nTemperature / Top-P / ..."
  ST_CONN: "连接字段\nAPI URL / Key / Model" {
    style.fill: "#ffebee"
    style.stroke: "#c62828"
  }
  SWITCH1: "切换预设"

  ST_PRESET -> ST_GEN
  ST_PRESET -> ST_CONN
  SWITCH1 -> ST_GEN: {style.stroke-dash: 3}
  SWITCH1 -> ST_CONN: "意外覆盖" {style.stroke-dash: 3}
}

LK: "Luker：解耦" {
  LK_PRESET: "聊天补全预设"
  LK_CONN: "连接配置"
  LK_GEN: "只含生成参数"
  LK_CONN_F: "只含连接字段" {
    style.fill: "#e8f5e9"
    style.stroke: "#2e7d32"
  }
  SWITCH2: "切换预设"
  SWITCH3: "切换连接"

  LK_PRESET -> LK_GEN
  LK_CONN -> LK_CONN_F
  SWITCH2 -> LK_GEN: {style.stroke-dash: 3}
  SWITCH3 -> LK_CONN_F: {style.stroke-dash: 3}
  SWITCH2 -- LK_CONN_F: "跳过连接字段" {style.stroke-dash: 3}
}
```

## 切换预设时跳过连接字段

切换预设时，加载器按字段分类跳过全部连接字段，仅应用生成参数，保持当前 API 连接原样。

::: tip 连接字段的生效时机
仅在**API连接 → API连接配置**中显式切换配置时应用连接字段；常规预设切换与角色卡绑定预设加载均跳过连接字段。
:::

## 受影响的模块

### 预设加载

- 维护连接字段与生成参数字段分类表。
- 在预设切换与角色卡绑定加载时过滤连接字段。
- 导出预设时支持按需包含或剔除连接字段。

### 预设管理器

- 选择器界面感知解耦状态。
- 保存时保持兼容的预设 JSON 结构，加载时按分类过滤连接字段。
- 为[角色卡绑定预设](/zh-CN/core/presets/card-bound)渲染专属标识。

### API 连接配置

- 独立管理接入点、模型、代理、提示词缓存与函数调用开关。
- 切换连接配置时仅更新连接字段，保持当前提示词与采样参数不变。
- 配置变更经增量 patch 保存，详见[增量同步](/zh-CN/operations/architecture/incremental-sync)。

## 与角色卡绑定预设的关系

预设解耦是[角色卡绑定预设](/zh-CN/core/presets/card-bound)的前置基础：角色卡内嵌推荐提示词与采样参数后，载入角色卡时自动跳过连接字段，保护当前用户的 API 连接。

::: info 预设文件兼容性
预设 JSON 维持与 SillyTavern 兼容的存储格式，字段过滤在加载阶段完成，现有预设文件无需迁移。
:::

## 相关页面

- [角色卡绑定预设与人设](/zh-CN/core/presets/card-bound)
- [API 连接](/zh-CN/core/connections)
- [改进总览](/zh-CN/operations/architecture/overview)
