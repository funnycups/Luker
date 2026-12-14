# 預設包協定規範（`luker-preset-pack` v1）

`luker-preset-pack` v1 協定定義了可移植的去敏 JSON 封包格式，用於分享完整的工作台整合設定或單一擴充套件模組設定，涵蓋記憶圖、多智能體編排、聯網搜尋與圖像生成，全流程不攜帶金鑰、私有端點、本機連線綁定或可執行自訂工具。

## 封包結構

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

### 頂層欄位

| 欄位 | 必填 | 說明 |
|------|------|------|
| `format` | 是 | 固定為 `"luker-preset-pack"`。 |
| `schemaVersion` | 是 | 固定為 `1`。 |
| `kind` | 是 | 多模組整合包填 `"bundle"`，單模組包填已註冊擴充套件宣告的 `hooks.presetPack.kind`，如 `"memory"`、`"orchestrator"`、`"search"`、`"image"`。 |
| `meta` | 是 | 預設包中繼資料，包含必填的 `name` 以及選填的 `id`、`description`、`author`、`tags` 與 ISO-8601 `createdAt`。 |
| `payload` | 是 | 整合包包含依模組 `kind` 索引的 `modules` 及選填的 `auxiliaryPreset`、`workbenchPreset`；單模組包直接存放該模組通過驗證的設定資料。 |
| `featurePresets` | 否 | 隨包附帶的自訂全域對話補全預設對應，僅包含被目前封包內背景功能明確參照的預設。 |

## 安全與去敏契約

所有匯出與匯入均經由 `public/scripts/lens-shared/model/settings-backup.js` 與 `pack-utils.js` 統一處理：

- **原型污染與巢狀深度保護** —— 拒絕任何包含 `__proto__`、`constructor`、`prototype` 鍵名的物件，以及巢狀超過呼叫堆疊保護上限 `MAX_PARSE_DEPTH = 32` 的惡意 JSON。
- **金鑰與本機綁定移除** —— 匯出與匯入時自動移除 API 金鑰、驗證標頭、密碼、代理與後端端點位址、本機連線設定檔綁定以及單一聊天覆寫資料，並在套用與還原時保留宿主本機既有值。
- **遞迴移除可執行 `customTools`** —— 無論 `customTools` 位於預設或模組設定中的哪一層巢狀，均會被遞迴清除，並向使用者提示被清除的具體路徑。

## 定向 `featurePresets` 打包規則

- **匯出** —— 僅收集被所選模組、`auxiliaryPreset` 或 `workbenchPreset` 明確參照的全域自訂 OpenAI 預設，並對延遲載入的 `_summary` 預設先執行補全後再去敏匯出。系統不會自動打包目前主對話預設，`luker:current-preset` 與 `luker:builtin:*` 虛擬參照僅保留參照字串，角色卡內嵌預設會產生未隨包匯出提示。
- **匯入** —— 附帶預設透過 `ctx.presets.save(..., { select: false })` 寫入全域預設庫，不切換目前主對話預設。若本機已存在去敏內容完全一致的同名預設則直接沿用；若同名預設內容不同，則自動分配不衝突的名稱如 `<name> (imported)` 並重寫所有參照欄位。
- **原子回滾** —— 套用過程中任一模組寫入或 `saveSettings()` 失敗時，系統自動回滾所有受影響擴充套件、輔助與工作台預設欄位以及本次新建的附帶預設。

## 跨入口相容規則

- 在單模組入口拖入或貼上 `"bundle"` 整合包時，驗證器自動僅擷取對應模組的設定段及該模組參照的 `featurePresets`，並顯示擷取提示。
- 在工作台頂層**預設包**視窗匯入單模組包時，驗證器直接辨識其真實 `kind` 並依單模組處理。
- 在單模組入口匯入類型不符的其他單模組包時，回傳明確的診斷錯誤。

## 模組資料說明

### 記憶圖（`kind: "memory"`）

涵蓋開關狀態、擷取與召回方式、節奏參數、向量與注入位置設定、經由 `normalizeNodeTypeSchema` 規範化的 `schema` 節點欄位定義、`tagFilter`、提示詞範本及 `presetBindings` 參照欄位，並對 `extractTemplate` 等提示詞驗證必需預留位置如 <span v-pre>`{{nodes}}`</span> 與 <span v-pre>`{{edges}}`</span>。

### 多智能體編排（`kind: "orchestrator"`）

涵蓋全部執行模式、`pauseMemoryAutoTasks` 接管協調標記、`activePresetId`、`presetEntry`、`runtime` 參數與 `presetBindings`。匯入的模式設定會寫入隔離的 `pack-*` 欄位，不覆蓋出廠預設與使用者既有方案。

### 聯網搜尋（`kind: "search"`）

涵蓋工具與請求前搜尋開關、依據 `SEARCH_PROVIDERS` 驗證的搜尋引擎識別碼、安全搜尋等級、結果數與擷取長度、世界書注入設定、搜尋 agent 提示詞、各引擎非敏感選項及 `presetBindings.agent`。

### 圖像生成（`kind: "image"`）

涵蓋現代 AI 插圖開關、自動配圖、插圖畫風預設清單、佇列與顯示參數以及安全提示詞與觸發開關，移除全部生圖後端位址、憑證與 `apiPresetName`。匯入的插圖預設採用衝突安全 ID 合併寫入，不覆蓋既有使用者預設。

## 儲存與擴充套件接入

- 使用者儲存的自訂預設包以 ID 鍵對應形式寫入伺服器全域狀態命名空間 `workbench_preset_packs`，透過 `ctx.getGlobalState` 與 `ctx.updateGlobalState` 讀寫，與 `settings.json` 及瀏覽器本機儲存隔離。
- 擴充套件透過 `workbench.registerSettings(def)` 宣告 `hooks.presetPack` 與 `hooks.backup`，並透過 `ctx.getExtensionApi('workbench')?.openPresetPackModal?.({ kind })` 開啟對應模組視角的預設包管理器。鉤子簽名請參閱[工作台 API](/zh-TW/development/extension-api/workbench)。
