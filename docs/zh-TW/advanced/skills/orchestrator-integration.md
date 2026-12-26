# 編排器整合

::: tip 編排器 Skill 整合的作用
透過模式層級與單個 agent 層級的 Skill 可見清單與停用清單，精確控制編排執行期各個 agent 可讀取的知識包集合。
:::

::: quick
## 方式一：在編排工作區手動設定可見與停用清單 {#quick-manual}

1. 按快速鍵 `Alt+W` 或開啟魔杖選單 → **工作台**，進入**編排**工作區。
2. 在頂列模式選擇器中選定目標執行模式，每種模式獨立儲存各自的 Skill 策略。
3. 設定該模式全部助手的預設可見範圍：開啟**準備階段**，捲動到共享 **Skill** 列，從下拉選單選取目標 Skill 並新增。
4. 為單一助手覆寫可見範圍：切換到**流程**點選目標助手或在**準備階段**展開其設定，依需調整 **Skill** 標籤：
   - **在模式預設值基礎上追加**：保留首位的繼承標記，再從下拉選單新增額外 Skill。
   - **完全取代模式預設值**：移除繼承標記，僅保留該助手允許讀取的 Skill。
   - **屏蔽某條繼承來的 Skill**：將該名稱加入該助手的停用清單，停用優先順序高於可見清單。
5. 點擊**儲存**。

![在編排編輯器中為助手新增 Skill 標籤](/images/skills/rp-demo-11-director-chip-added.png)

## 方式二：透過 AI 問問調整綁定策略 {#quick-ai}

1. 開啟**工作台 → AI 問問**。
2. 複製並傳送以下範例指令，明確寫出模式、助手與 Skill 名稱：

```text
在 Director 模式下，保留全部助手的共享 Skill 清單，僅向文風評審追加 dialogue-discipline，並在主筆的停用清單中屏蔽 event-summary-rules-zh。
```

3. 展開回覆下方的行級差異卡片確認修改，如需回退直接點擊**復原**。

![AI 問問更新 Skill 綁定後展示的行級差異卡片](/images/skills/ai-assistant-skill-created.png)

## 驗證執行期可見目錄 {#quick-verify}

返回主聊天傳送訊息，開啟懸浮**執行面板**並展開目標助手列，確認其可用 Skill 目錄與所配繼承、追加與停用規則一致。
:::

::: full
編排器裡的每個 Agent 都有一份 Skill 清單，決定它執行時能讀到哪些知識包。

## 編輯 Agent 的 Skill

在**工作台 → 編排**的**流程**中點選助手（或在**準備階段**展開設定），即可編輯它的 **Skill** 清單：

- **繼承標記**：沿用該模式的預設清單。
- **具名項目**：這個 Agent 額外可見的 Skill。點項目可以移除，也可以從已安裝的 Skill 裡新增。
- **停用清單**：明確不讓這個 Agent 看到的 Skill，優先順序高於可見清單。

**準備階段**中的共享 **Skill** 列是模式層級預設值，作用於該模式下的所有 Agent。編輯單一 Agent 只改它自己的覆寫。

切換執行模式時，Skill 列依該模式的設定重新顯示。每種模式各自保存一份策略。

## 清單如何合併

- Agent 沒有設定清單：繼承模式預設值。
- Agent 的清單以繼承標記開頭：保留模式預設值，再追加自己的項目。
- Agent 的清單不以繼承標記開頭：完全取代模式預設值。
- 停用清單在兩層之間取聯集，停用的名稱優先。

## Agent 看到什麼

執行時把可見 Skill 的名稱與描述作為一份簡短目錄注入 Agent 的上下文。Agent 需要正文時依名稱讀取，也可以在一份 Skill 內搜尋。它只能存取可見範圍內的 Skill。

## Skill 缺失

Skill 依名稱引用。改名、刪除或尚未安裝時，執行時在派遣階段跳過它，Agent 看不到這個 Skill，但派遣不會失敗。編輯器裡對應項目會變灰並提示未安裝。

角色卡或預設帶來的 Skill 沒有裝齊時，編排仍可執行；補裝後引用自動恢復。

## 用 AI 編輯

[工作台 AI 問問](/zh-TW/advanced/workbench/ai-assistant)支援依自然語言修改繫結關係。描述要讓哪個 agent 看到哪些 Skill，AI 直接更新方案並在回覆下方提供行級差異與復原按鈕。

## 相關頁面

- [Skills 概覽](/zh-TW/advanced/skills/) —— 什麼是 Skill、作用域與可見性
- [創作 Skill](/zh-TW/advanced/skills/authoring) —— 寫自己的 Skill
- [Skill 管理](/zh-TW/advanced/skills/management) —— 安裝、遷移、刪除
- [Director 模式](/zh-TW/advanced/orchestrator/director) —— 出廠自帶完整 Skill 整合的多 agent 設定
- [工作台 AI 問問](/zh-TW/advanced/workbench/ai-assistant) —— 用自然語言修改策略
:::
