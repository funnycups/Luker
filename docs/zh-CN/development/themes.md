# 主题开发指南

本指南面向主题作者与扩展开发者，介绍 Luker 在 SillyTavern 主题格式基础上的扩展能力，包括声明式多配色定义、样式表层叠顺序、字体与阅读排版覆盖契约，以及主题存储接口。

## 主题文件格式

Luker 直接兼容标准的 SillyTavern 主题 JSON 文件，色彩变量、布局参数与 `custom_css` 的行为与 SillyTavern 一致。

Luker 随版本提供的内置主题由服务端以只读方式托管，并通过内部元数据字段 `builtin` 与 `builtin_stylesheet` 引用静态样式表。导入主题或基于内置主题创建可编辑副本时，Luker 会剥离这些内部字段，并生成内联完整 `custom_css` 的独立用户主题文件。

## 声明式主题配色

任意主题 JSON 均可在顶层声明 `palettes` 对象，在**用户设置 → 外观与阅读 → 主题与排版**下启用主题配色切换条。

### 配置示例

```json
{
  "name": "My Theme",
  "custom_css": "/* 基础样式与 html[data-theme-palette=\"...\"] 配色规则 */",
  "palettes": {
    "default": "auto",
    "auto": {
      "dark": "night",
      "light": "day",
      "swatch": "linear-gradient(90deg, #161d2e 50%, #eef2f7 50%)"
    },
    "items": [
      {
        "id": "night",
        "label": "Night",
        "title": "Night Sky",
        "theme_color": "#07090f",
        "swatch": "linear-gradient(135deg, #25488e 0%, #0b1020 100%)"
      },
      {
        "id": "day",
        "label": "Day",
        "title": "Morning Light",
        "theme_color": "#eef2f7",
        "swatch": "linear-gradient(135deg, #c7dcf8 0%, #f7f9fc 100%)"
      }
    ]
  }
}
```

### 字段说明

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `palettes.items` | array | 是 | 配色条目列表。至少包含两条 `id` 唯一的有效条目，否则配色切换条保持隐藏。 |
| `palettes.items[].id` | string | 是 | 写入 `html[data-theme-palette]` 的唯一标识，须匹配 `^[A-Za-z0-9_-]+$`。 |
| `palettes.items[].label` | string | 是 | 色块按钮下方的短名称，存在对应翻译键时会经过国际化查表。 |
| `palettes.items[].title` | string | 否 | 按钮提示文本与当前配色标题栏文案，缺省时沿用 `label`。 |
| `palettes.items[].theme_color` | string | 否 | 同步至浏览器主题色与移动端原生系统栏的安全 CSS 颜色值。 |
| `palettes.items[].swatch` | string | 否 | 圆形色块预览使用的安全 CSS 颜色或渐变，缺省时沿用 `theme_color`。 |
| `palettes.default` | string | 否 | 默认配色模式，可填写已声明的 `id`，或在 `palettes.auto` 有效时填写 `"auto"`；无效时回退至首条 `items[0].id`。 |
| `palettes.auto` | object | 否 | 启用跟随系统 `prefers-color-scheme` 的**自动**选项。 |
| `palettes.auto.dark` | string | 配置 `auto` 时必填 | 系统处于深色模式时选中的有效 `id`。 |
| `palettes.auto.light` | string | 配置 `auto` 时必填 | 系统处于浅色模式时选中的有效 `id`。 |
| `palettes.auto.swatch` | string | 否 | **自动**选项色块预览使用的安全 CSS 颜色或渐变。 |

`swatch` 与 `theme_color` 在注入前会经过安全校验，包含 `;`、`{`、`}`、`@`、`\`、`url(...)`、`expression(...)`、`javascript:` 或未配对括号的值会被丢弃。

### DOM 钩子与 CSS 写法

激活包含有效 `palettes` 的主题时，Luker 会在 `document.documentElement` 上设置以下状态：

- 类名 `theme-palettes-active`
- 属性 `data-theme-palette="<resolvedId>"`

在主题 CSS 中通过 `html[data-theme-palette="..."]` 定义各配色的变量与样式：

```css
html[data-theme-palette="night"] {
  color-scheme: dark;
  --SmartThemeBodyColor: #eef1f7;
  --SmartThemeBlurTintColor: #1a1f2c;
}

html[data-theme-palette="day"] {
  color-scheme: light;
  --SmartThemeBodyColor: #1c2433;
  --SmartThemeBlurTintColor: #f5f7fb;
}
```

切换至未声明 `palettes` 的主题时，Luker 会自动移除 `theme-palettes-active` 类名与 `data-theme-palette` 属性。

### 自适应角色卡 iframe 同步

配色切换后，Luker 会读取根元素的 `--SmartThemeBodyColor`、`--SmartThemeQuoteColor` 与 `color-scheme`，同步更新 `#chat` 内定义了 `--st-text` 或 `--fg` 的同源 iframe：

- 定义了 `--st-text` 的 iframe 会收到更新后的 `--SmartThemeTextColor` 与 `--SmartThemeBodyColor`。
- 定义了 `--fg` 的 iframe 会收到更新后的 `--fg`、`--accent` 以及根元素上的 `dark` 类名状态。
- 同步完成后向已接入的 iframe 派发 `resize` 事件。

## 样式表层叠顺序

Luker 在 `<head>` 中维护固定的样式表加载顺序：

1. `#builtin-theme-style` —— 只读内置主题挂载的静态样式表。
2. `#custom-style` —— 当前主题的 `custom_css` 或临时会话覆层。
3. `#theme-overrides-style` —— 位于尾部的 `css/theme-overrides.css`，承载**阅读与外观**覆盖规则。

## 字体与阅读排版覆盖契约

所有选项保持主题默认时，**阅读与外观**向根节点注入零属性与零 CSS 变量。用户配置覆盖项后，Luker 在 `document.documentElement` 上激活对应的 `data-*` 属性与 CSS 变量，并由 `css/theme-overrides.css` 中的普通优先级规则生效：

| 控制项 | 根节点属性 | 根节点 CSS 变量 | 作用选择器 |
|--------|------------|-----------------|------------|
| 界面字体 | `data-ui-font="custom"` | `--luker-ui-font` | 在 `html` 上设置 `--mainFontFamily` 与 `--lt-font`，并对 `body` 设置 `font-family` |
| 阅读字体 | `data-reading-font="custom"` | `--luker-reading-font` | `.mes_text`、`.mes_reasoning` |
| 正文字号 | `data-reading-size="custom"` | `--luker-reading-size` | `.mes_text`，值为 `clamp(11px, calc(var(--mainFontSize) ± Npx), 28px)` |
| 正文字重 | `data-reading-weight="custom"` | `--luker-reading-weight` | `.mes_text`、`.mes_reasoning` |
| 正文行距 | `data-reading-line-height="custom"` | `--luker-reading-line-height` | `.mes_text`、`.mes_reasoning`、`.mes_text > p`、`.mes_reasoning > p` |
| 段落间距 | `data-reading-para-spacing="custom"` | `--luker-reading-para-spacing` | `.mes_text > p:not(:last-child)`、`.mes_reasoning > p:not(:last-child)` |

### 主题编写建议

- 通过 `--mainFontFamily` 声明界面字体，避免在 `body` 或 `*` 上对 `font-family` 使用 `!important`。
- 避免对 `.mes_text`、`.mes_reasoning` 及段落的 `font-family`、`font-size`、`font-weight`、`line-height` 与 `margin-bottom` 使用 `!important`，确保用户的阅读排版覆盖可以正常生效。
- 保持代码块绑定 `--monoFontFamily` 或独立的 `pre code` 字体规则，使阅读字体覆盖维持代码块等宽显示。
- 保持背景容器 `#bg1` 的层级高于 `body::before` 等环境光晕伪元素，避免遮挡用户自定义背景图。

## 主题存储与 HTTP 接口

用户为单个主题设置的配色、界面字体、阅读字体与阅读排版覆盖项，以稀疏结构保存在用户设置的 `power_user.theme_overrides[themeKey]` 中。内置主题与同名用户主题共存时，内置主题的 `themeKey` 为 `builtin:<name>`，其余场景直接使用 `<name>`。

前端扩展优先使用 [`Luker.getContext().themes`](/zh-CN/development/extension-api/ui-and-popups#主题) 管理主题，以保持客户端缓存、自定义 CSS 草稿、覆盖配置与主题选择器同步。底层主题文档通过以下鉴权接口进行管理：

- `GET /api/themes/list` —— 返回 `names`、`builtin` 与 `user` 主题名称列表。
- `GET /api/themes/get?name=<name>&source=<builtin|user>` —— 读取指定主题文档，`source` 用于区分同名内置与用户主题。
- `POST /api/themes/save` —— 保存用户主题文档。
- `POST /api/themes/patch` —— 局部更新用户主题文档字段，例如更新 `custom_css`。
- `POST /api/themes/delete` —— 删除用户主题文档。

::: tip 相关页面
[主题系统](/zh-CN/features/themes) · [角色卡开发者指南](/zh-CN/development/card-developers) · [前端插件开发](/zh-CN/development/frontend-plugin)
:::
