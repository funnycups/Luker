# TTS 基礎設定與語音對應

::: tip 文字轉語音的作用
文字轉語音可將角色回覆合成為語音並自動朗讀，支援本地免費引擎、雲端語音介面與自架服務，並透過語音映射為不同說話人指定獨立聲線。
:::

::: quick
## 步驟 1：開啟並啟用文字轉語音 {#quick-enable}

1. 開啟**擴充功能** → **文字轉語音**，或開啟**工作台** → **擴充套件設定** → **文字轉語音**。
2. 開啟**啟用文字轉語音**開關。

![TTS 提供者與常用設定](/images/tts/01-tts-providers.png)

## 步驟 2：選擇語音提供者 {#quick-provider}

### 方案 A：零金鑰免費語音 {#quick-path-free}

1. 在**選擇 TTS 提供者**下拉選單中選取 **Kokoro** 本地神經語音或 **System** 作業系統內建語音。
2. 點擊提供者設定區下方的**重新整理**按鈕取得可用語音清單。

### 方案 B：使用 OpenAI 雲端語音 {#quick-path-cloud}

1. 先在**API 連線**面板中填寫並儲存 OpenAI 的 API 金鑰。
2. 回到**擴充功能** → **文字轉語音**，將**選擇 TTS 提供者**切換為 **OpenAI**。
3. 選取模型如 `tts-1` 或 `gpt-4o-mini-tts`，點擊**重新整理**驗證金鑰並載入音色清單。

## 步驟 3：在語音映射中分配音色 {#quick-voicemap}

1. 在**語音映射**區塊點擊**管理語音**。
2. 將 `[Default Voice]` 列或目前角色列的下拉選單從 `disabled` 改為任意已載入音色。
3. 點擊**完成**儲存。

![TTS 語音映射管理彈窗](/images/tts/02-tts-voice-map.png)

## 步驟 4：設定朗讀篩選 {#quick-filters}

1. 展開**朗讀內容**分組。
2. 開啟**跳過程式碼塊**與**跳過 `<標記>` 塊**，避免讀出格式標記。
3. 若僅希望朗讀引號內的角色台詞，開啟**僅朗讀「引號」中的文字**。

![TTS 全域朗讀篩選開關](/images/tts/03-tts-narration-filters.png)

## 步驟 5：驗證語音播放 {#quick-verify}

1. 保持**自動生成**開啟即可在收到新回覆後自動朗讀。
2. 對聊天中任意既有角色回覆點擊**訊息動作** → **朗讀訊息**，頁面立即依步驟 3 指定的音色開始播放。
:::

::: full
## 開啟 TTS 與選擇提供者

開啟**擴充功能** → **文字轉語音**並開啟**啟用文字轉語音**。啟用工作台後，同一套設定面板同步掛載在**工作台** → **擴充套件設定** → **文字轉語音**。

![TTS 提供者與常用設定](/images/tts/01-tts-providers.png)

在**選擇 TTS 提供者**下拉選單中選定引擎並填寫對應參數，點擊**重新整理**儲存設定並載入音色列表。點擊**可用語音**可瀏覽並試聽目前提供者回傳的全部音色。

### 內建提供者分類

#### 免費與本地引擎

| 提供者 | 執行條件 | 說明 |
|---|---|---|
| **System** | 瀏覽器與作業系統內建語音 | 離線可用且零設定，語速隨系統語音設定控制。 |
| **Kokoro** | 瀏覽器 Web Worker | 首次下載後在瀏覽器本地透過 WASM 或 WebGPU 執行 Kokoro-82M ONNX 模型。 |
| **SpeechT5** | 本地伺服器端 Transformers | 在 Luker 主機本地合成語音，支援上傳自訂說話人向量。 |
| **Edge** | Edge TTS 伺服器端外掛 | 透過 Edge TTS 伺服器端外掛呼叫 Microsoft Edge 神經語音。 |
| **Google Translate** | 網路連線 | 免費介面，無須填寫 API 金鑰。 |
| **Pollinations** | 網路連線 | 免費介面，無須填寫 API 金鑰。 |

#### 雲端語音 API

| 提供者 | 憑證來源 | 說明 |
|---|---|---|
| **OpenAI** | 已儲存的 OpenAI API 金鑰 | 支援 `tts-1`、`tts-1-hd` 與 `gpt-4o-mini-tts`。 |
| **Google Gemini TTS** | 已儲存的 Google AI Studio 或 Vertex AI 金鑰 | 呼叫原生 Gemini 語音合成模型。 |
| **ElevenLabs** | ElevenLabs API 金鑰 | 支援多語種模型、語音庫與自訂複製音色。 |
| **MiniMax** | MiniMax API 金鑰 | 支援國際站與中國大陸站介面及音色參數設定。 |
| **Fish Audio** | Fish Audio API 金鑰 | 支援社群語音模型與自訂參考音色。 |
| **Volcengine** | 火山引擎 App ID 與 Access Token | 支援豆包語音合成模型與自訂音色 ID。 |
| **Azure** | Azure 語音金鑰與區域 | 支援 Azure 神經語音目錄與風格參數。 |
| **Novel** | 已儲存的 NovelAI API 金鑰 | 使用 NovelAI 語音種子合成朗讀。 |
| **Electron Hub** | Electron Hub API 金鑰 | 統一雲端 TTS 聚合介面。 |
| **Chutes** | Chutes API 金鑰 | 託管雲端語音介面。 |
| **OpenAI Compatible** | 自訂端點與可選金鑰 | 接入任意相容 `/v1/audio/speech` 的雲端代理或自建閘道。 |

#### 自架語音引擎

| 提供者 | 對應本地或遠端服務 |
|---|---|
| **GPT-SoVITS-V2 (Unofficial)**、**GPT-SoVITS-Adapter**、**GSVI** | 本地 GPT-SoVITS 推論服務 |
| **CosyVoice (Unofficial)** | 本地 CosyVoice 服務 |
| **AllTalk** | 本地 AllTalk TTS 服務 |
| **XTTSv2** | 本地 XTTS v2 介面服務 |
| **Chatterbox** | 本地 Chatterbox TTS 服務 |
| **TTS WebUI** | 本地統一 TTS WebUI 服務 |
| **SBVits2** | 本地 Style-Bert-VITS2 服務 |
| **VITS** | 本地 `vits-simple-api` 服務 |
| **Silero** | 本地 Silero 介面服務 |
| **VoxSherpa** | 本地 VoxSherpa 服務 |

### 常用播放選項

| 選項 | 作用 |
|---|---|
| **自動生成** | 收到新的 AI 回覆時自動排隊朗讀。 |
| **朗讀使用者訊息** | 自動朗讀使用者發出的訊息。 |
| **音檔播放速度** | 調整播放倍速，範圍 `0` 至 `3.0`，適用於非 System 提供者。 |

## 語音映射管理

在**語音映射**區塊點擊**管理語音**開啟說話人分配彈窗。語音映射依 TTS 提供者分別儲存，切換提供者時保留各自獨立的音色設定。

![TTS 語音映射管理彈窗](/images/tts/02-tts-voice-map.png)

- **`[Default Voice]`**：未單獨指定音色的說話人均遵循此預設音色。初始值為 `disabled`，需為預設列或對應角色指定有效音色後方能發聲。
- **聊天參與者**：目前角色卡、群聊成員與目前使用者人設自動列出。
- **手動新增說話人**：在彈窗頂部輸入框填入名稱並點擊**新增**，可提前登錄額外說話人；自訂條目可透過列尾 `✕` 按鈕移除。
- 點擊**完成**套用並儲存全部改動。

## TTS 朗讀流程

```d2
direction: down

MSG: "角色回覆" {
  style.fill: "#e1f5ff"
  style.font-size: 20
}

FILTER: "朗讀內容篩選" {
  style.fill: "#fff3e0"
  style.font-size: 20
}

NPC: "NPC 對白歸屬 · 可選" {
  style.fill: "#f3e5f5"
  style.font-size: 20
}

MAP: "語音映射" {
  style.fill: "#e8f5e9"
  style.font-size: 20
}

PLAY: "TTS 提供者 → 語音播放" {
  style.fill: "#fce4ec"
  style.font-size: 20
}

MSG -> FILTER
FILTER -> NPC: "引號對白"
FILTER -> MAP: "作者聲線"
NPC -> MAP: "說話人名稱"
MAP -> PLAY: "音色 ID 與文字"
```

## 全域朗讀篩選

展開**朗讀內容**分組，可精細控制送往語音引擎的文字範圍：

![TTS 全域朗讀篩選開關](/images/tts/03-tts-narration-filters.png)

| 選項 | 作用 |
|---|---|
| **按段落朗讀（使用「串流」時）** | 串流輸出期間生成完段落即送入朗讀佇列，需同時開啟**自動生成**。 |
| **按段落朗讀（不使用「串流」時）** | 回覆完成後依段落切分並依序排隊合成。 |
| **僅朗讀「引號」中的文字** | 僅擷取引號對白並跳過旁白，支援 `"…"`、`“…”`、`「…」`、`『…』` 與 `«…»`。 |
| **忽略 \*（星號）內的文字（包括「引號」）** | 合成前移除全部 `*星號*` 包裹內容。 |
| **僅朗讀翻譯後的文字** | 啟用翻譯擴充功能時朗讀翻譯後的顯示文字。 |
| **跳過程式碼塊** | 過濾三反引號與三波浪線包裹的程式碼區塊。 |
| **跳過 `<標記>` 塊** | 過濾成對尖括號標記及內部文字。 |
| **將 \*（星號）視為普通文字傳送至 TTS 引擎（否則忽略）** | 保留文字中的 `*` 符號，供後續分段或引擎解析。 |
| **為引號、星號內文字與其他文字使用不同語音** | 在**語音映射**中將說話人拆分為 `("Quotes")`、`(*Text inside asterisks*)` 與 `(Other text)` 獨立槽位。建議同時開啟**將 \*（星號）視為普通文字傳送至 TTS 引擎（否則忽略）**，並關閉**僅朗讀「引號」中的文字**與**忽略 \*（星號）內的文字（包括「引號」）**。 |
| **套用正規表示式篩選** | 開啟後依<strong>正規表示式規則（刪除匹配文字）</strong>填入的表示式移除匹配片段。 |

## 單條訊息多角色分聲線朗讀

基礎語音映射依訊息作者分配單一音色。若單條回覆內出現多名 NPC 的引號對白，請前往 [TTS NPC 對白歸屬](/zh-TW/extensions/tts/npc-attribution)開啟背景 AI 說話人識別，使各句對白依各自角色聲線朗讀。

## 相關頁面

- [TTS NPC 對白歸屬](/zh-TW/extensions/tts/npc-attribution)——自動識別單條訊息內的多角色對白並分聲線朗讀
- [API 連線](/zh-TW/core/connections#儲存連線設定)——儲存供背景 AI 功能選用的 API 連線設定
- [正則規則作用範圍](/zh-TW/extensions/regex/scope)——設定文字清洗規則的作用通道
:::
