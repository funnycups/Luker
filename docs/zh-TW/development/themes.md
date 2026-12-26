# 主題開發指南

本指南面向主題作者與擴充套件開發者，介紹 Luker 的主題欄位歸屬邊界、宣告式多配色定義、樣式表層疊順序、字體與閱讀排版覆寫契約，以及主題儲存介面。

## 主題檔案格式與歸屬邊界

Luker 將視覺皮膚文件、依主題個人覆寫與全域個人偏好劃分為正交的職責層：

- **主題本體文件** —— 儲存在內建 `default/content/themes/*.json` 或使用者 `themes/<name>.json` 中，包含 `main_text_color`、`italics_text_color`、`underline_text_color`、`quote_text_color`、`blur_tint_color`、`chat_tint_color`、`user_mes_blur_tint_color`、`bot_mes_blur_tint_color`、`shadow_color`、`border_color` 等顏色變數，`blur_strength`、`shadow_width`、`noShadows` 等效果參數，版面基準預設值 `chat_display` 與 `avatar_style`，以及 `custom_css` 與 `palettes`。在 `power_user` 上，這些欄位以不可列舉的執行期存取器暴露，讀取目前主題文件與使用者主題未儲存草稿，不寫入 `settings.json`。
- **依主題個人覆寫** —— 以稀疏結構儲存在 `settings.json` 的 `power_user.theme_overrides[themeKey]` 中，包含 `palette`、`ui_font`、`reading_font`、`typography`、`chat_display` 與 `avatar_style`。
- **全域個人偏好** —— 直接儲存在 `settings.json` 的 `power_user` 頂層，涵蓋 `font_scale`、`chat_width`、`reduced_motion`、`fast_ui_mode`、`waifuMode`、`media_display`、`hideChatAvatars_enabled`、`toastr_position` 以及訊息中繼資料開關。切換、匯入、派生或匯出主題均保持全域個人偏好不變，並在匯入外部主題 JSON 時自動剝離舊版全域偏好欄位。

Luker 隨版本提供的內建主題由伺服端以唯讀方式託管，並透過內部中繼資料欄位 `builtin` 與 `builtin_stylesheet` 參照靜態樣式表。匯入主題或基於內建主題建立可編輯副本時，Luker 剝離內部欄位，產生內嵌完整 `custom_css` 且烘焙目前生效 `chat_display` 與 `avatar_style` 的獨立使用者主題檔案。

## 宣告式主題配色

任意主題 JSON 均可在頂層宣告 `palettes` 物件，在**使用者設定 → 外觀與閱讀 → 主題與排版**下啟用主題配色切換列。

### 設定範例

```json
{
  "name": "My Theme",
  "custom_css": "/* 基礎樣式與 html[data-theme-palette=\"...\"] 配色規則 */",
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

### 欄位說明

| 欄位 | 型別 | 必填 | 說明 |
|------|------|------|------|
| `palettes.items` | array | 是 | 配色條目清單。至少包含兩條 `id` 唯一的有效條目，否則配色切換列維持隱藏。 |
| `palettes.items[].id` | string | 是 | 寫入 `html[data-theme-palette]` 的唯一識別碼，須符合 `^[A-Za-z0-9_-]+$`。 |
| `palettes.items[].label` | string | 是 | 色塊按鈕下方的短名稱，存在對應翻譯鍵時會經過國際化查表。 |
| `palettes.items[].title` | string | 否 | 按鈕提示文字與目前配色標題列文案，缺省時沿用 `label`。 |
| `palettes.items[].theme_color` | string | 否 | 同步至瀏覽器主題色與行動端原生系統列的安全 CSS 顏色值。 |
| `palettes.items[].swatch` | string | 否 | 圓形色塊預覽使用的安全 CSS 顏色或漸層，缺省時沿用 `theme_color`。 |
| `palettes.default` | string | 否 | 預設配色模式，可填寫已宣告的 `id`，或在 `palettes.auto` 有效時填寫 `"auto"`；無效時回退至首條 `items[0].id`。 |
| `palettes.auto` | object | 否 | 啟用跟隨系統 `prefers-color-scheme` 的**自動**選項。 |
| `palettes.auto.dark` | string | 設定 `auto` 時必填 | 系統處於深色模式時選取的有效 `id`。 |
| `palettes.auto.light` | string | 設定 `auto` 時必填 | 系統處於淺色模式時選取的有效 `id`。 |
| `palettes.auto.swatch` | string | 否 | **自動**選項色塊預覽使用的安全 CSS 顏色或漸層。 |

`swatch` 與 `theme_color` 在注入前會經過安全驗證，包含 `;`、`{`、`}`、`@`、`\`、`url(...)`、`expression(...)`、`javascript:` 或未配對括號的值會被丟棄。

### DOM 鉤子與 CSS 寫法

啟用包含有效 `palettes` 的主題時，Luker 會在 `document.documentElement` 上設定以下狀態：

- 類別名稱 `theme-palettes-active`
- 屬性 `data-theme-palette="<resolvedId>"`

在主題 CSS 中透過 `html[data-theme-palette="..."]` 定義各配色的變數與樣式：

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

切換至未宣告 `palettes` 的主題時，Luker 會自動移除 `theme-palettes-active` 類別名稱與 `data-theme-palette` 屬性。

### 自適應角色卡 iframe 同步

配色切換後，Luker 會讀取根元素的 `--SmartThemeBodyColor`、`--SmartThemeQuoteColor` 與 `color-scheme`，同步更新 `#chat` 內定義了 `--st-text` 或 `--fg` 的同源 iframe：

- 定義了 `--st-text` 的 iframe 會收到更新後的 `--SmartThemeTextColor` 與 `--SmartThemeBodyColor`。
- 定義了 `--fg` 的 iframe 會收到更新後的 `--fg`、`--accent` 以及根元素上的 `dark` 類別狀態。
- 同步完成後向已接入的 iframe 派發 `resize` 事件。

## 樣式表層疊順序

Luker 在 `<head>` 中維護固定的樣式表載入順序：

1. `#builtin-theme-style` —— 唯讀內建主題掛載的靜態樣式表。
2. `#custom-style` —— 目前主題的 `custom_css` 或暫時工作階段覆層。
3. `#theme-overrides-style` —— 位於尾部的 `css/theme-overrides.css`，承載**閱讀與外觀**覆寫規則。

## 字體與閱讀排版覆寫契約

所有選項維持主題預設時，**閱讀與外觀**向根節點注入零屬性與零 CSS 變數。使用者設定覆寫項目後，Luker 在 `document.documentElement` 上啟用對應的 `data-*` 屬性與 CSS 變數，並由 `css/theme-overrides.css` 中的一般優先順序規則生效：

| 控制項 | 根節點屬性 | 根節點 CSS 變數 | 作用選擇器 |
|--------|------------|-----------------|------------|
| 介面字體 | `data-ui-font="custom"` | `--luker-ui-font` | 在 `html` 上設定 `--mainFontFamily` 與 `--lt-font`，並對 `body` 設定 `font-family` |
| 閱讀字體（全部） | `data-reading-font="custom"` | `--luker-reading-font` | `#chat .mes .mes_text`、`#chat .mes .mes_reasoning` |
| 正文字號（全部） | `data-reading-size="custom"` | `--luker-reading-size` | `#chat .mes .mes_text`，值為 `clamp(11px, calc(var(--mainFontSize) ± Npx), 28px)` |
| 正文字重（全部） | `data-reading-weight="custom"` | `--luker-reading-weight` | `#chat .mes .mes_text`、`#chat .mes .mes_reasoning` |
| 正文行距（全部） | `data-reading-line-height="custom"` | `--luker-reading-line-height` | `#chat .mes .mes_text`、`#chat .mes .mes_reasoning`、`#chat .mes .mes_text > p`、`#chat .mes .mes_reasoning > p` |
| 段落間距（全部） | `data-reading-para-spacing="custom"` | `--luker-reading-para-spacing` | `#chat .mes .mes_text > p:not(:last-child)`、`#chat .mes .mes_reasoning > p:not(:last-child)` |
| 角色覆寫（助手 / 使用者） | `data-<role>-reading-*="custom"` | `--luker-<role>-reading-*` | 對應屬性作用於 `#chat .mes[is_user="false"]:not(.smallSysMes)` 或 `#chat .mes[is_user="true"]` |

### 主題編寫建議

- 透過 `--mainFontFamily` 宣告介面字體，避免在 `body` 或 `*` 上對 `font-family` 使用 `!important`。
- 避免對 `.mes_text`、`.mes_reasoning` 及段落的 `font-family`、`font-size`、`font-weight`、`line-height` 與 `margin-bottom` 使用 `!important`，確保使用者的閱讀排版覆寫可以正常生效。
- 保持程式碼區塊繫結 `--monoFontFamily` 或獨立的 `pre code` 字體規則，使閱讀字體覆寫維持程式碼區塊等寬顯示。
- 保持背景容器 `#bg1` 的層級高於 `body::before` 等環境光暈偽元素，避免遮擋使用者自訂背景圖。

## 主題儲存與 HTTP 介面

使用者為單一主題設定的 `palette`、`ui_font`、`reading_font`、`typography`、`reading_roles`、`chat_display` 與 `avatar_style` 覆寫項目，以稀疏結構儲存在使用者設定的 `power_user.theme_overrides[themeKey]` 中。內建主題與同名使用者主題共存時，內建主題的 `themeKey` 為 `builtin:<name>`，其餘情境直接使用 `<name>`。派生主題副本或匯出主題時，目前生效的 `chat_display` 與 `avatar_style` 烘焙進目標主題 JSON 基準，並從派生副本繼承的 `theme_overrides` 條目中剔除已烘焙的對應鍵。

前端外掛優先使用 [`Luker.getContext().themes`](/zh-TW/development/extension-api/ui-and-popups#主題) 管理主題，以保持用戶端快取、主題樣式草稿、覆寫設定與主題選擇器同步。底層主題文件透過以下驗證介面進行管理：

- `GET /api/themes/list` —— 回傳 `names`、`builtin` 與 `user` 主題名稱清單。
- `GET /api/themes/get?name=<name>&source=<builtin|user>` —— 讀取指定主題文件，`source` 用於區分同名內建與使用者主題。
- `POST /api/themes/save` —— 儲存使用者主題文件。
- `POST /api/themes/patch` —— 局部更新使用者主題文件欄位。
- `POST /api/themes/rename` —— 原子重新命名使用者主題，並級聯更新 `settings.json` 中的主題參照與覆寫鍵。
- `POST /api/themes/delete` —— 刪除單一使用者主題文件。
- `POST /api/themes/delete-batch` —— 原子批次刪除使用者主題，支援資源回收筒暫存與覆寫設定清理。

使用者上傳的本機字體與清洗後的線上字體清單存放於 `<userRoot>/user/fonts/` 並預設隨 `fonts` 同步分類跨裝置同步，透過 `/user/fonts/*` 提供靜態存取，前端外掛可透過 `Luker.getContext().fonts` 呼叫，底層驗證介面為 `GET /api/fonts/list`、`POST /api/fonts/upload`、`POST /api/fonts/import-url`、`POST /api/fonts/rename` 與 `POST /api/fonts/delete`。

::: tip 相關頁面
[主題系統](/zh-TW/core/settings/themes) · [角色卡開發者指南](/zh-TW/development/card-developers) · [前端外掛開發](/zh-TW/development/frontend-plugin)
:::
