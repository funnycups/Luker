<script setup>
import { computed, reactive } from 'vue'
import { useData } from 'vitepress'
import {
  REGEX_PLACEMENTS,
  REGEX_SCOPE_PRESETS,
  evaluateRegexScope,
} from '../regex-scope-logic.mjs'

const { lang } = useData()

const locale = computed(() => {
  const raw = String(lang.value || 'en').toLowerCase()
  if (raw === 'zh-cn') return 'zh-CN'
  if (raw === 'zh-tw') return 'zh-TW'
  return 'en'
})

const COPY = {
  en: {
    title: 'Regex Scope Simulator',
    statusActive: 'Active',
    statusInactive: 'Inactive',
    reset: 'Clear all',
    presetsLabel: 'Common scenarios',
    presets: {
      strip_status_for_plugins: 'Strip status blocks for prompts & plugins',
      display_only: 'Display only',
      clean_chat_file: 'Clean saved chat permanently',
      filter_plugin_reply: 'Filter plugin replies',
    },
    controlsHeading: 'Editor options',
    resultsHeading: 'Affected pipelines',
    groups: {
      affects: 'Affects',
      pluginMessages: 'Plugin Messages',
      ephemerality: 'Ephemerality',
    },
    affectsDormantHint: 'Ignored while only Plugin Replies is ticked',
    placements: {
      userInput: 'User Input',
      aiOutput: 'AI Output',
      slashCommand: 'Slash Commands',
      worldInfo: 'World Info',
      reasoning: 'Reasoning',
    },
    flags: {
      pluginRequest: 'Plugin Requests',
      pluginReply: 'Plugin Replies',
      markdownOnly: 'Alter Chat Display',
      promptOnly: 'Alter Outgoing Prompt',
    },
    modes: {
      direct: 'Direct',
      permanent: 'Rewrites file',
      indirect: 'Via saved chat',
      inactive: 'Inactive',
    },
    pluginReplyTargetTag: 'Returned assistant text',
    lanes: {
      chatFile: {
        title: 'Saved Chat File',
        desc: 'Stored chat messages on disk',
      },
      chatDisplay: {
        title: 'Chat Display',
        desc: 'Messages rendered in the chat interface',
      },
      mainPrompt: {
        title: 'Main Outgoing Prompt',
        desc: 'Prompt text assembled for the main model',
      },
      pluginRequest: {
        title: 'Plugin Request Input',
        desc: 'Input text for Memory Graph, Orchestrator, TTS Attribution, AI Illustration',
      },
      pluginReply: {
        title: 'Plugin Reply Output',
        desc: 'Assistant text returned by a plugin request',
      },
    },
    warnings: {
      no_target: 'No target is selected. The rule is saved, but does not run until at least one option under Affects or Plugin Replies is ticked.',
      plugin_request_needs_placement: 'Plugin Requests requires at least one message type under Affects; without one, plugin request inputs are never processed.',
      ephemerality_needs_placement: 'No message type is selected under Affects. Alter Chat Display and Alter Outgoing Prompt stay inactive, and only Plugin Replies runs.',
      world_info_needs_prompt_or_plugin_request: 'World Info only runs on outgoing prompt or plugin-request passes. Tick Alter Outgoing Prompt or Plugin Requests to process World Info entries.',
      slash_command_not_in_prompt_or_plugin_request: 'Slash Commands never matches outgoing prompt or plugin-request passes; it only runs on Chat Display or saved chat rewrites.',
      reasoning_not_in_plugin_request: 'Reasoning is not passed to Plugin Requests; it only applies to Chat Display, Main Outgoing Prompt, or saved chat rewrites.',
      plugin_reply_ignores_placements: 'Plugin Replies ignores the Affects message types. Ticking message types alone has no effect while only Plugin Replies is active.',
    },
    notes: {
      permanent_chat_rewrite: 'Permanent chat rewrite mode: neither Ephemerality nor Plugin Messages is ticked. The rule rewrites saved chat messages once, so Chat Display, Main Outgoing Prompt, and Plugin Requests read the rewritten text automatically.',
      display_and_prompt_both_checked: 'Both Alter Chat Display and Alter Outgoing Prompt are ticked. The rule runs twice per message, adding redundant overhead with no extra benefit unless you need to preserve the unmodified saved chat file; otherwise, untick both so the rule rewrites the saved message once.',
    },
  },
  'zh-CN': {
    title: '正则作用范围模拟器',
    statusActive: '规则生效',
    statusInactive: '规则未执行',
    reset: '清空勾选',
    presetsLabel: '典型场景',
    presets: {
      strip_status_for_plugins: '同步清洗主提示词与插件请求',
      display_only: '仅改写界面显示',
      clean_chat_file: '永久清理聊天存档',
      filter_plugin_reply: '处理插件返回正文',
    },
    controlsHeading: '编辑器勾选项',
    resultsHeading: '管线生效状态',
    groups: {
      affects: '作用范围',
      pluginMessages: '插件消息',
      ephemerality: '短暂',
    },
    affectsDormantHint: '仅勾选插件回复时忽略此组',
    placements: {
      userInput: '用户输入',
      aiOutput: 'AI 输出',
      slashCommand: '快捷命令',
      worldInfo: '世界信息',
      reasoning: '思考',
    },
    flags: {
      pluginRequest: '插件请求',
      pluginReply: '插件回复',
      markdownOnly: '仅格式显示',
      promptOnly: '仅格式提示词',
    },
    modes: {
      direct: '直接生效',
      permanent: '改写存档',
      indirect: '随存档生效',
      inactive: '未生效',
    },
    pluginReplyTargetTag: '插件返回的助手正文',
    lanes: {
      chatFile: {
        title: '聊天存档文件',
        desc: '本地保存的聊天记录正文',
      },
      chatDisplay: {
        title: '聊天界面显示',
        desc: '聊天窗口中呈现给用户的消息',
      },
      mainPrompt: {
        title: '发给主模型的提示词',
        desc: '主聊天生成时组装并发送的上下文',
      },
      pluginRequest: {
        title: '发给插件请求的输入文本',
        desc: '记忆图、多 Agent 编排、对白归属、AI 插图等后台请求的输入',
      },
      pluginReply: {
        title: '插件返回的助手正文',
        desc: '插件后台请求返回的助手输出内容',
      },
    },
    warnings: {
      no_target: '未勾选任何作用目标。规则仅会保存，不会执行，需至少勾选作用范围中的一项消息类型或插件回复。',
      plugin_request_needs_placement: '勾选插件请求时，须在作用范围中至少勾选一项消息类型，否则进入插件请求的文本不会被处理。',
      ephemerality_needs_placement: '作用范围中未勾选任何消息类型。仅格式显示与仅格式提示词均未生效，当前只有插件回复执行。',
      world_info_needs_prompt_or_plugin_request: '世界信息仅在组装主提示词或插件请求时执行。需同时勾选仅格式提示词或插件请求，世界书条目才会被处理。',
      slash_command_not_in_prompt_or_plugin_request: '快捷命令仅在聊天界面显示或改写聊天存档时触发，不会在主提示词或插件请求阶段匹配。',
      reasoning_not_in_plugin_request: '思考内容不会进入插件请求管线，仅在聊天界面显示、主提示词或改写聊天存档时生效。',
      plugin_reply_ignores_placements: '插件回复不读取作用范围中的消息类型。仅启用插件回复时，已勾选的消息类型不起作用。',
    },
    notes: {
      permanent_chat_rewrite: '永久改写存档模式：短暂与插件消息均未勾选。规则在保存或编辑消息时改写一次聊天存档，聊天界面、主提示词与插件请求随后均直接读取改写后的正文。',
      display_and_prompt_both_checked: '同时勾选了仅格式显示与仅格式提示词。规则会对每条消息重复执行两次，浪费性能且无额外收益；除非必须保留原始未改写的聊天存档，否则请取消两项勾选，改为在保存时改写一次。',
    },
  },
  'zh-TW': {
    title: '正則作用範圍模擬器',
    statusActive: '規則生效',
    statusInactive: '規則未執行',
    reset: '清空勾選',
    presetsLabel: '典型場景',
    presets: {
      strip_status_for_plugins: '同步清洗主提示詞與外掛請求',
      display_only: '僅改寫介面顯示',
      clean_chat_file: '永久清理聊天存檔',
      filter_plugin_reply: '處理外掛回傳正文',
    },
    controlsHeading: '編輯器勾選項',
    resultsHeading: '管線生效狀態',
    groups: {
      affects: '影響條目',
      pluginMessages: '外掛訊息',
      ephemerality: '暫時性',
    },
    affectsDormantHint: '僅勾選外掛回覆時忽略此組',
    placements: {
      userInput: '使用者輸入',
      aiOutput: 'AI 輸出',
      slashCommand: '斜線命令',
      worldInfo: '世界資訊',
      reasoning: '思考',
    },
    flags: {
      pluginRequest: '外掛請求',
      pluginReply: '外掛回覆',
      markdownOnly: '僅修改聊天顯示',
      promptOnly: '僅修改系統提示詞',
    },
    modes: {
      direct: '直接生效',
      permanent: '改寫存檔',
      indirect: '隨存檔生效',
      inactive: '未生效',
    },
    pluginReplyTargetTag: '外掛回傳的助手正文',
    lanes: {
      chatFile: {
        title: '聊天存檔檔案',
        desc: '本機儲存的聊天記錄正文',
      },
      chatDisplay: {
        title: '聊天介面顯示',
        desc: '聊天視窗中呈現給使用者的訊息',
      },
      mainPrompt: {
        title: '傳送給主模型的提示詞',
        desc: '主聊天生成時組裝並傳送的上下文',
      },
      pluginRequest: {
        title: '傳送給外掛請求的輸入文字',
        desc: '記憶圖、多 Agent 編排、對白歸屬、AI 插圖等背景請求的輸入',
      },
      pluginReply: {
        title: '外掛回傳的助手正文',
        desc: '外掛背景請求回傳的助手輸出內容',
      },
    },
    warnings: {
      no_target: '未勾選任何作用目標。規則僅會儲存，不會執行，須至少勾選影響條目中的一項訊息類型或外掛回覆。',
      plugin_request_needs_placement: '勾選外掛請求時，須在影響條目中至少勾選一項訊息類型，否則進入外掛請求的文字不會被處理。',
      ephemerality_needs_placement: '影響條目中未勾選任何訊息類型。僅修改聊天顯示與僅修改系統提示詞均未生效，目前只有外掛回覆執行。',
      world_info_needs_prompt_or_plugin_request: '世界資訊僅在組裝主提示詞或外掛請求時執行。須同時勾選僅修改系統提示詞或外掛請求，世界書條目才會被處理。',
      slash_command_not_in_prompt_or_plugin_request: '斜線命令僅在聊天介面顯示或改寫聊天存檔時觸發，不會在主提示詞或外掛請求階段比對。',
      reasoning_not_in_plugin_request: '思考內容不會進入外掛請求管線，僅在聊天介面顯示、主提示詞或改寫聊天存檔時生效。',
      plugin_reply_ignores_placements: '外掛回覆不讀取影響條目中的訊息類型。僅啟用外掛回覆時，已勾選的訊息類型不起作用。',
    },
    notes: {
      permanent_chat_rewrite: '永久改寫存檔模式：暫時性與外掛訊息均未勾選。規則在儲存或編輯訊息時改寫一次聊天存檔，聊天介面、主提示詞與外掛請求隨後均直接讀取改寫後的正文。',
      display_and_prompt_both_checked: '同時勾選了僅修改聊天顯示與僅修改系統提示詞。規則會對每條訊息重複執行兩次，浪費效能且無額外收益；除非必須保留原始未改寫的聊天存檔，否則請取消兩項勾選，改為在儲存時改寫一次。',
    },
  },
}

const LANE_ORDER = ['chatFile', 'chatDisplay', 'mainPrompt', 'pluginRequest', 'pluginReply']
const BLOCKING_WARNINGS = new Set(['no_target', 'plugin_request_needs_placement'])

const initialPreset = REGEX_SCOPE_PRESETS[0].state

const state = reactive({
  placements: [...initialPreset.placements],
  pluginRequest: initialPreset.pluginRequest,
  pluginReply: initialPreset.pluginReply,
  markdownOnly: initialPreset.markdownOnly,
  promptOnly: initialPreset.promptOnly,
})

const t = computed(() => COPY[locale.value] || COPY.en)
const evaluation = computed(() => evaluateRegexScope(state))

const isAffectsDormant = computed(() => (
  state.pluginReply && !state.markdownOnly && !state.promptOnly && !state.pluginRequest
))

const activePresetId = computed(() => {
  const currentSet = new Set(state.placements)
  for (const preset of REGEX_SCOPE_PRESETS) {
    const target = preset.state
    if (
      state.pluginRequest === target.pluginRequest &&
      state.pluginReply === target.pluginReply &&
      state.markdownOnly === target.markdownOnly &&
      state.promptOnly === target.promptOnly &&
      currentSet.size === target.placements.length &&
      target.placements.every((item) => currentSet.has(item))
    ) {
      return preset.id
    }
  }
  return null
})

function applyPreset(preset) {
  state.placements = [...preset.state.placements]
  state.pluginRequest = preset.state.pluginRequest
  state.pluginReply = preset.state.pluginReply
  state.markdownOnly = preset.state.markdownOnly
  state.promptOnly = preset.state.promptOnly
}

function resetAll() {
  state.placements = []
  state.pluginRequest = false
  state.pluginReply = false
  state.markdownOnly = false
  state.promptOnly = false
}

function hasPlacement(key) {
  return state.placements.includes(key)
}

function togglePlacement(key) {
  if (state.placements.includes(key)) {
    state.placements = state.placements.filter((item) => item !== key)
  } else {
    const next = new Set([...state.placements, key])
    state.placements = REGEX_PLACEMENTS.filter((item) => next.has(item))
  }
}

function laneBadgeText(laneKey, mode) {
  if (laneKey === 'chatFile' && mode === 'direct') {
    return t.value.modes.permanent
  }
  return t.value.modes[mode] || mode
}

function laneCardClass(laneKey, mode) {
  if (mode === 'direct' && laneKey === 'chatFile') {
    return 'is-permanent'
  }
  return `is-${mode}`
}

function isBlockingWarning(code) {
  return BLOCKING_WARNINGS.has(code)
}
</script>

<template>
  <section class="rss-shell" :data-active="String(evaluation.active)">
    <header class="rss-header">
      <div class="rss-title-row">
        <span class="rss-title">{{ t.title }}</span>
        <span class="rss-overall-pill" :class="evaluation.active ? 'is-active' : 'is-inactive'">
          <span class="rss-dot" aria-hidden="true" />
          {{ evaluation.active ? t.statusActive : t.statusInactive }}
        </span>
      </div>
      <button type="button" class="rss-reset-btn" data-action="reset" @click="resetAll">
        {{ t.reset }}
      </button>
    </header>

    <div class="rss-presets">
      <span class="rss-section-eyebrow">{{ t.presetsLabel }}</span>
      <div class="rss-preset-list" role="group" :aria-label="t.presetsLabel">
        <button
          v-for="preset in REGEX_SCOPE_PRESETS"
          :key="preset.id"
          type="button"
          class="rss-preset-chip"
          :class="{ 'is-selected': activePresetId === preset.id }"
          :aria-pressed="activePresetId === preset.id"
          :data-preset="preset.id"
          @click="applyPreset(preset)"
        >
          {{ t.presets[preset.id] }}
        </button>
      </div>
    </div>

    <div class="rss-grid">
      <div class="rss-controls">
        <div class="rss-column-heading">{{ t.controlsHeading }}</div>

        <fieldset class="rss-group" :class="{ 'is-dormant': isAffectsDormant }">
          <legend class="rss-group-legend">
            <span>{{ t.groups.affects }}</span>
            <span v-if="isAffectsDormant" class="rss-dormant-hint">{{ t.affectsDormantHint }}</span>
          </legend>
          <div class="rss-checkbox-list">
            <label
              v-for="key in REGEX_PLACEMENTS"
              :key="key"
              class="rss-checkbox"
              :class="{ 'is-checked': hasPlacement(key) }"
            >
              <input
                type="checkbox"
                :checked="hasPlacement(key)"
                :data-placement="key"
                @change="togglePlacement(key)"
              />
              <span>{{ t.placements[key] }}</span>
            </label>
          </div>
        </fieldset>

        <fieldset class="rss-group">
          <legend class="rss-group-legend">{{ t.groups.pluginMessages }}</legend>
          <div class="rss-checkbox-list">
            <label class="rss-checkbox" :class="{ 'is-checked': state.pluginRequest }">
              <input v-model="state.pluginRequest" type="checkbox" data-flag="pluginRequest" />
              <span>{{ t.flags.pluginRequest }}</span>
            </label>
            <label class="rss-checkbox" :class="{ 'is-checked': state.pluginReply }">
              <input v-model="state.pluginReply" type="checkbox" data-flag="pluginReply" />
              <span>{{ t.flags.pluginReply }}</span>
            </label>
          </div>
        </fieldset>

        <fieldset class="rss-group">
          <legend class="rss-group-legend">{{ t.groups.ephemerality }}</legend>
          <div class="rss-checkbox-list">
            <label class="rss-checkbox" :class="{ 'is-checked': state.markdownOnly }">
              <input v-model="state.markdownOnly" type="checkbox" data-flag="markdownOnly" />
              <span>{{ t.flags.markdownOnly }}</span>
            </label>
            <label class="rss-checkbox" :class="{ 'is-checked': state.promptOnly }">
              <input v-model="state.promptOnly" type="checkbox" data-flag="promptOnly" />
              <span>{{ t.flags.promptOnly }}</span>
            </label>
          </div>
        </fieldset>
      </div>

      <div class="rss-results">
        <div class="rss-column-heading">{{ t.resultsHeading }}</div>

        <div class="rss-lanes">
          <article
            v-for="laneKey in LANE_ORDER"
            :key="laneKey"
            class="rss-lane-card"
            :class="laneCardClass(laneKey, evaluation.lanes[laneKey].mode)"
            :data-lane="laneKey"
            :data-lane-mode="evaluation.lanes[laneKey].mode"
          >
            <div class="rss-lane-top">
              <div class="rss-lane-heading">
                <span class="rss-lane-indicator" aria-hidden="true" />
                <span class="rss-lane-title">{{ t.lanes[laneKey].title }}</span>
              </div>
              <span class="rss-lane-badge">
                {{ laneBadgeText(laneKey, evaluation.lanes[laneKey].mode) }}
              </span>
            </div>
            <div class="rss-lane-desc">{{ t.lanes[laneKey].desc }}</div>
            <div
              v-if="evaluation.lanes[laneKey].mode !== 'inactive'"
              class="rss-lane-tags"
            >
              <template v-if="laneKey === 'pluginReply'">
                <span class="rss-tag">{{ t.pluginReplyTargetTag }}</span>
              </template>
              <template v-else>
                <span
                  v-for="placementKey in evaluation.lanes[laneKey].placements"
                  :key="placementKey"
                  class="rss-tag"
                >
                  {{ t.placements[placementKey] }}
                </span>
              </template>
            </div>
          </article>
        </div>
      </div>
    </div>

    <div
      v-if="evaluation.warnings.length > 0 || evaluation.notes.length > 0"
      class="rss-callouts"
      role="status"
      aria-live="polite"
    >
      <div
        v-for="code in evaluation.warnings"
        :key="code"
        class="rss-callout"
        :class="isBlockingWarning(code) ? 'is-danger' : 'is-warning'"
        :data-warning="code"
      >
        <svg class="rss-callout-icon" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
          <path
            fill-rule="evenodd"
            d="M8.485 2.495c.673-1.167 2.357-1.167 3.03 0l6.28 10.875c.673 1.167-.17 2.625-1.516 2.625H3.72c-1.347 0-2.189-1.458-1.515-2.625L8.485 2.495zM10 6a.75.75 0 01.75.75v3.5a.75.75 0 01-1.5 0v-3.5A.75.75 0 0110 6zm0 9a1 1 0 100-2 1 1 0 000 2z"
            clip-rule="evenodd"
          />
        </svg>
        <span class="rss-callout-text">{{ t.warnings[code] }}</span>
      </div>

      <div
        v-for="code in evaluation.notes"
        :key="code"
        class="rss-callout"
        :class="code === 'permanent_chat_rewrite' ? 'is-accent' : 'is-info'"
        :data-note="code"
      >
        <svg class="rss-callout-icon" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
          <path
            fill-rule="evenodd"
            d="M18 10a8 8 0 11-16 0 8 8 0 0116 0zm-7-4a1 1 0 11-2 0 1 1 0 012 0zM9 9a.75.75 0 000 1.5h.253a.25.25 0 01.244.304l-.459 2.066A1.75 1.75 0 0010.747 15H11a.75.75 0 000-1.5h-.253a.25.25 0 01-.244-.304l.459-2.066A1.75 1.75 0 009.253 9H9z"
            clip-rule="evenodd"
          />
        </svg>
        <span class="rss-callout-text">{{ t.notes[code] }}</span>
      </div>
    </div>
  </section>
</template>

<style scoped>
.rss-shell {
  margin: 1.5rem 0;
  padding: 1.25rem;
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  background-color: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
}

.rss-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  padding-bottom: 0.9rem;
  border-bottom: 1px solid var(--vp-c-divider);
}

.rss-title-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.65rem;
}

.rss-title {
  font-size: 1rem;
  font-weight: 700;
  letter-spacing: -0.01em;
  color: var(--vp-c-text-1);
}

.rss-overall-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.4rem;
  padding: 0.15rem 0.6rem;
  border-radius: 999px;
  font-size: 0.75rem;
  font-weight: 600;
  line-height: 1.5;
}

.rss-overall-pill.is-active {
  background-color: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
}

.rss-overall-pill.is-inactive {
  background-color: var(--vp-c-bg-mute);
  color: var(--vp-c-text-3);
}

.rss-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background-color: currentColor;
}

.rss-reset-btn {
  padding: 0.3rem 0.75rem;
  border: 1px solid var(--vp-c-divider);
  border-radius: 5px;
  background-color: var(--vp-c-bg);
  color: var(--vp-c-text-2);
  font-size: 0.8rem;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 0.15s ease, color 0.15s ease, background-color 0.15s ease;
}

.rss-reset-btn:hover {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1);
}

.rss-presets {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  padding: 0.9rem 0;
  border-bottom: 1px solid var(--vp-c-divider);
}

.rss-section-eyebrow,
.rss-column-heading {
  font-size: 0.75rem;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--vp-c-text-2);
}

.rss-preset-list {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}

.rss-preset-chip {
  padding: 0.4rem 0.75rem;
  border: 1px solid var(--vp-c-divider);
  border-radius: 6px;
  background-color: var(--vp-c-bg);
  color: var(--vp-c-text-2);
  font-size: 0.82rem;
  font-weight: 500;
  line-height: 1.35;
  text-align: left;
  cursor: pointer;
  transition: border-color 0.15s ease, background-color 0.15s ease, color 0.15s ease;
}

.rss-preset-chip:hover {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-text-1);
}

.rss-preset-chip.is-selected {
  border-color: var(--vp-c-brand-1);
  background-color: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
  font-weight: 600;
}

.rss-grid {
  display: grid;
  grid-template-columns: minmax(220px, 0.88fr) minmax(0, 1.22fr);
  gap: 1.25rem;
  padding-top: 1rem;
}

.rss-controls,
.rss-results {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  min-width: 0;
}

.rss-group {
  margin: 0;
  padding: 0.75rem 0.85rem;
  border: 1px solid var(--vp-c-divider);
  border-radius: 6px;
  background-color: var(--vp-c-bg);
  transition: opacity 0.15s ease;
}

.rss-group.is-dormant {
  opacity: 0.65;
}

.rss-group-legend {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem;
  padding: 0 0.25rem;
  font-size: 0.8rem;
  font-weight: 600;
  color: var(--vp-c-text-1);
}

.rss-dormant-hint {
  font-size: 0.72rem;
  font-weight: 500;
  color: var(--vp-c-text-3);
}

.rss-checkbox-list {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  margin-top: 0.35rem;
}

.rss-checkbox {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  padding: 0.35rem 0.5rem;
  border-radius: 5px;
  font-size: 0.88rem;
  color: var(--vp-c-text-2);
  cursor: pointer;
  user-select: none;
  transition: background-color 0.15s ease, color 0.15s ease;
}

.rss-checkbox:hover {
  background-color: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
}

.rss-checkbox.is-checked {
  background-color: var(--vp-c-brand-soft);
  color: var(--vp-c-text-1);
  font-weight: 500;
}

.rss-checkbox input {
  width: 1rem;
  height: 1rem;
  margin: 0;
  accent-color: var(--vp-c-brand-1);
  cursor: pointer;
  flex-shrink: 0;
}

.rss-lanes {
  display: flex;
  flex-direction: column;
  gap: 0.6rem;
}

.rss-lane-card {
  padding: 0.7rem 0.9rem;
  border: 1px solid var(--vp-c-divider);
  border-left-width: 3px;
  border-radius: 6px;
  background-color: var(--vp-c-bg);
  transition: border-color 0.15s ease, background-color 0.15s ease, opacity 0.15s ease;
}

.rss-lane-card.is-direct {
  border-color: var(--vp-c-brand-1);
  background-color: var(--vp-c-bg);
}

.rss-lane-card.is-permanent {
  border-color: var(--luker-accent, var(--vp-c-warning-1));
  background-color: var(--luker-accent-soft, var(--vp-c-warning-soft));
}

.rss-lane-card.is-indirect {
  border-color: var(--luker-accent, var(--vp-c-warning-1));
  border-style: dashed;
  border-left-style: solid;
  background-color: var(--vp-c-bg);
}

.rss-lane-card.is-inactive {
  border-left-color: var(--vp-c-divider);
  background-color: var(--vp-c-bg-mute);
  opacity: 0.78;
}

.rss-lane-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
}

.rss-lane-heading {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-width: 0;
}

.rss-lane-indicator {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
  background-color: var(--vp-c-text-3);
}

.rss-lane-card.is-direct .rss-lane-indicator {
  background-color: var(--vp-c-brand-1);
}

.rss-lane-card.is-permanent .rss-lane-indicator,
.rss-lane-card.is-indirect .rss-lane-indicator {
  background-color: var(--luker-accent, var(--vp-c-warning-1));
}

.rss-lane-title {
  font-size: 0.9rem;
  font-weight: 600;
  color: var(--vp-c-text-1);
}

.rss-lane-card.is-inactive .rss-lane-title {
  color: var(--vp-c-text-2);
}

.rss-lane-badge {
  flex-shrink: 0;
  padding: 0.12rem 0.52rem;
  border-radius: 999px;
  font-size: 0.72rem;
  font-weight: 600;
  line-height: 1.5;
  background-color: var(--vp-c-bg-soft);
  color: var(--vp-c-text-3);
}

.rss-lane-card.is-direct .rss-lane-badge {
  background-color: var(--vp-c-brand-soft);
  color: var(--vp-c-brand-1);
}

.rss-lane-card.is-permanent .rss-lane-badge,
.rss-lane-card.is-indirect .rss-lane-badge {
  background-color: var(--luker-accent-soft, var(--vp-c-warning-soft));
  color: var(--luker-accent, var(--vp-c-warning-1));
}

.rss-lane-desc {
  margin-top: 0.25rem;
  font-size: 0.8rem;
  line-height: 1.45;
  color: var(--vp-c-text-2);
}

.rss-lane-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem;
  margin-top: 0.5rem;
}

.rss-tag {
  display: inline-flex;
  align-items: center;
  padding: 0.12rem 0.48rem;
  border: 1px solid var(--vp-c-divider);
  border-radius: 4px;
  background-color: var(--vp-c-bg-soft);
  font-size: 0.74rem;
  font-weight: 500;
  color: var(--vp-c-text-1);
}

.rss-callouts {
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
  margin-top: 1rem;
  padding-top: 0.9rem;
  border-top: 1px solid var(--vp-c-divider);
}

.rss-callout {
  display: flex;
  align-items: flex-start;
  gap: 0.55rem;
  padding: 0.65rem 0.85rem;
  border-radius: 6px;
  border-left: 3px solid transparent;
  font-size: 0.84rem;
  line-height: 1.55;
}

.rss-callout.is-danger {
  border-left-color: var(--vp-c-danger-1);
  background-color: var(--vp-c-danger-soft);
  color: var(--vp-c-text-1);
}

.rss-callout.is-danger .rss-callout-icon {
  color: var(--vp-c-danger-1);
}

.rss-callout.is-warning {
  border-left-color: var(--vp-c-warning-1);
  background-color: var(--vp-c-warning-soft);
  color: var(--vp-c-text-1);
}

.rss-callout.is-warning .rss-callout-icon {
  color: var(--vp-c-warning-1);
}

.rss-callout.is-accent {
  border-left-color: var(--luker-accent, var(--vp-c-warning-1));
  background-color: var(--luker-accent-soft, var(--vp-c-warning-soft));
  color: var(--vp-c-text-1);
}

.rss-callout.is-accent .rss-callout-icon {
  color: var(--luker-accent, var(--vp-c-warning-1));
}

.rss-callout.is-info {
  border-left-color: var(--vp-c-brand-1);
  background-color: var(--vp-c-brand-soft);
  color: var(--vp-c-text-1);
}

.rss-callout.is-info .rss-callout-icon {
  color: var(--vp-c-brand-1);
}

.rss-callout-icon {
  width: 1rem;
  height: 1rem;
  margin-top: 0.2rem;
  flex-shrink: 0;
}

.rss-callout-text {
  min-width: 0;
}

@media (max-width: 720px) {
  .rss-shell {
    padding: 0.95rem;
  }

  .rss-grid {
    grid-template-columns: 1fr;
    gap: 1rem;
  }

  .rss-preset-chip {
    min-height: 36px;
  }

  .rss-checkbox {
    min-height: 36px;
  }
}
</style>
