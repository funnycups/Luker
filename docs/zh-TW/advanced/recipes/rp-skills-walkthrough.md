# 用 Skills 調整角色扮演輸出

::: tip 本篇實戰涵蓋內容
示範如何為 Director 編排補充自訂寫作規範 Skill，支援透過**工作台 → AI 問問**以自然語言自動建立並綁定，或在 Skill 管理器中手動編寫 `SKILL.md`。
:::

::: quick
## 方式一：由 AI 問問一步編寫並掛載 {#quick-path-a}

1. 按快速鍵 `Alt+W` 或開啟魔杖選單 → **工作台**，切換到 **AI 問問**，也可在**編排**頂列直接點擊 **AI**。

![工作台 AI 問問輸入介面](/images/skills/ai-assistant-skill-opened.png)

2. 複製並傳送以下寫作規範指令，同時指明可見助手範圍：

```text
請編寫一條全域 Skill，讓 Director 避開翻譯腔：角色對話中不要出現「當 X 的時候」句式，不要用「——」破折號分隔短句，把「是嗎？」改為「是吧？」。讓 Director 模式下所有 agent 均可見。
```

3. 展開回覆下方的行級差異卡片核對新建的 `SKILL.md` 與綁定位置；需要微調時在同一會話繼續追問，如需回退點擊**復原**。

![AI 問問建立並綁定 Skill 後顯示的行級差異卡片](/images/skills/ai-assistant-skill-created.png)

## 方式二：在編輯器中手動編寫並掛載 {#quick-path-b}

1. 開啟**工作台 → 編排 → 準備階段**，點擊**管理技能…**。
2. 點擊**新建**，填寫小寫英文**名稱**如 `natural-dialogue`、一句話**描述**，並選取作用域如**全域**或**角色卡**。
3. 在內嵌編輯器中取代正文為具體規則與 `✗` / `✓` 正反對照範例，點擊**儲存**。

![內嵌 Skill 編輯器中的檔案樹與正文編輯區](/images/skills/rp-demo-8.5-editor-body-pasted.png)

4. 返回**工作台 → 編排 → 準備階段**或**流程**點選目標助手，在 **Skill** 下拉選單中選取新建條目並新增，點擊**儲存**。

![Director 編排可見清單中已新增的新 Skill 標籤](/images/skills/rp-demo-11-director-chip-added.png)

## 在真實回合中驗證效果 {#quick-verify}

返回聊天傳送一則角色扮演訊息，開啟懸浮**執行面板**並展開文風評審或主筆列，確認新 Skill 已進入可用目錄並在評審中生效。
:::

::: full
Skills 是提供給 Agent 的知識包。Director 派遣子代理時，會把「它可以讀取哪些 Skills」的清單和查詢工具一併提供給它，由它判斷哪條相關，再讀取正文。

核心是一條能實際改變輸出的 Skill。Luker 自帶一批出廠 Skill 作為起點。其中一條口吻規則規定每個角色（包括三無、android 這類冷感人設）首先是有感官與本能的角色，禁止在情緒戲中出現「她注意到對方瞳孔散大」這種觀察分析體。該 Skill 預設包含在 Director 設定中，執行時所有子代理均可見。

出廠集合涵蓋不到的規則，需要自行補充：可以讓**工作台 → AI 問問**代為編寫（推薦），也可以手動編寫。

---

## 由 AI 問問編寫

開啟**工作台**（快速鍵 `Alt+W` 或魔杖選單 → **工作台**）→ **AI 問問**（或在**編排**工作區頂列點 **AI**）。

![AI 問問介面](/images/skills/ai-assistant-skill-opened.png)

在輸入框中用自然語言描述需求：

> 請編寫一條 Skill，讓 Director 避開翻譯腔。角色對話中不要出現「當 X 的時候」這種句式，不要用「——」破折號分隔短句，把「是嗎？」改為「是吧？」。讓 Director 模式下所有 agent 都能看到。

點擊**傳送**。**AI 問問**會起草 `SKILL.md`、安裝到對應作用域，並同步掛載到 Director 模式下所有 agent 可見的位置，同時在回覆下方附帶可展開的行級差異卡片與**復原**按鈕：

![AI 問問完成 Skill 建立與繫結](/images/skills/ai-assistant-skill-created.png)

下次在聊天中傳送角色扮演訊息觸發 Director 時，相關的子 agent（這裡是文風評審）就能在可見清單中看到這條新規則，評審時按需讀取。

如需繼續完善這條 Skill（新增規則、放寬約束、改名），可以在同一會話中繼續對話；每輪寫入均附帶獨立行級差異與跨重新整理復原支援。

---

## 手動編寫（進階）

適合你已經明確知道需要哪些段落、希望自行確定措辭、不希望受 LLM 套話影響的情況。

在**工作台 → 編排 → 準備階段**點擊**管理技能...**，再點擊**新建**。填寫名稱、描述和作用域後，系統會自動生成一份模板 `SKILL.md` 並開啟內嵌編輯器：

![內嵌 Skill 編輯器 —— 檔案樹與正文區](/images/skills/rp-demo-8.5-editor-body-pasted.png)

將模板正文替換為所需內容。需要格式參考時，可以開啟任意一條自帶 Skill 檢視：它們使用雙語段落、`✗` / `✓` 例子對照，結尾包含一個 Self-check 段。儲存後回到**編排 → 流程**或**準備階段**，將新 Skill 加入對應清單。

詳見 [Skill 管理](/zh-TW/advanced/skills/management)。

---

## 相關

- [Skills 概覽](/zh-TW/advanced/skills/) —— Skill 是什麼、作用域如何使用、agent 如何讀取
- [Skills 整合](/zh-TW/advanced/orchestrator/skills) —— 讓 Skill 對某個 agent 可見
- [工作台 AI 問問](/zh-TW/advanced/workbench/ai-assistant) —— 統一 AI 問問完整能力
- [創作 Skill](/zh-TW/advanced/skills/authoring) —— SKILL.md 格式、frontmatter、多檔案
:::
