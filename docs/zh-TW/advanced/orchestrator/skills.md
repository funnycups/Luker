# 編排中的 Skills

::: tip 編排技能繫結的作用
編排技能繫結用於控制每位編排 agent 可見並依需載入的 Skill 範圍，使系統提示詞保持精簡，同時支援角色卡作用域 Skill 覆蓋全域同名版本。
:::

::: quick
## 方式一：透過 AI 問問一步建立並掛載 {#quick-path-a}

1. 按快速鍵 `Alt+W` 或開啟魔杖選單 → **工作台**，點擊 **AI 問問**。
2. 複製並傳送以下範例指令，同時寫明規則內容與目標可見助手：

```text
建立一條全域 Skill，命名為 dialogue-pacing，要求角色對白簡練自然並禁止在回覆結尾昇華總結，並將其掛載給 Director 模式下的全部助手。
```

3. 在回覆下方展開行級差異卡片核對寫入的 Skill 與綁定變更，如需回退直接點擊**復原**。

![AI 問問自動建立並掛載 Skill 後展示的行級差異卡片](/images/skills/ai-assistant-skill-created.png)

## 方式二：在編排工作區手動掛載既有 Skill {#quick-path-b}

1. 確認已安裝至少一條 Skill；如清單為空，先點擊**工作台 → 編排 → 準備階段 → 管理技能… → 瀏覽 Luker 內建 Skills** 安裝內建條目。
2. 開啟**工作台 → 編排 → 準備階段**設定全部助手共享清單，或在**流程**中點選指定助手如文風評審設定單助手清單。
3. 捲動到 Skill 清單區域，展開下拉選單選取目標 Skill 並點擊新增，確認該 Skill 標籤出現在清單中。
4. 點擊**儲存**。

![Director 編輯器中新增後的 Skill 標籤清單](/images/skills/rp-demo-11-director-chip-added.png)

## 驗證執行期可見 {#quick-verify}

1. 返回主聊天傳送一則訊息觸發編排執行。
2. 開啟懸浮**執行面板**並展開目標助手列，確認已掛載的 Skill 出現在可用目錄中並依需被讀取。
:::

::: full
編排器派遣某位 agent 時，該 agent 僅能看到為其分配的 Skill 清單。關於 Skill 的結構與 `SKILL.md` 編寫方式，詳見 [Skills 概覽](/zh-TW/advanced/skills/)。

## 掛載方式

- **由 AI 問問代勞**：在**工作台 → AI 問問**中編寫或修改 Skill 時說明可見對象，例如「讓 Director 下全部 agent 可見」或「僅對文風評審可見」。AI 在同一輪對話中寫入 Skill 並繫結到對應助手，回覆下方附帶行級差異卡片與**復原**按鈕。端對端示例見 [用 Skills 調整角色扮演輸出](/zh-TW/advanced/recipes/rp-skills-walkthrough)。
- **自行掛載**：開啟**工作台 → 編排 → 準備階段**，或在**流程**中點選某位助手，捲動到 Skill 清單區域。每位助手各有一份獨立清單，同時提供一份全部助手共享清單。從下拉選單中選取 Skill 並新增後儲存即可生效。

![Director 編輯器中的 Skill 清單，剛新增的一條 Skill](/images/skills/rp-demo-11-director-chip-added.png)

## Agent 看到的目錄與解析順序

派遣時，執行環境在 agent 的系統提示詞前附加一份精簡目錄，僅列出可見 Skill 的名稱與描述。agent 依據描述判斷相關性，並在需要時依名稱讀取正文。

依名稱讀取正文時依序檢查角色卡、預設與全域作用域，前者覆蓋後者。載入角色卡期間，同名的角色卡 Skill 覆蓋全域版本；切換至其他角色卡後自動恢復全域版本。

## 相關頁面

- [Skills 概覽](/zh-TW/advanced/skills/) —— Skill 的結構與作用域
- [Skill 管理](/zh-TW/advanced/skills/management) —— 安裝、匯入、刪除與切換作用域
- [創作 Skill](/zh-TW/advanced/skills/authoring) —— Skill 正文的寫作規範
- [編排器整合](/zh-TW/advanced/skills/orchestrator-integration) —— 繼承規則、萬用字元與停用清單
- [工作台 AI 問問](/zh-TW/advanced/workbench/ai-assistant) —— 用自然語言起草並繫結 Skill
- [用 Skills 調整角色扮演輸出](/zh-TW/advanced/recipes/rp-skills-walkthrough) —— 端對端實戰示例
:::
