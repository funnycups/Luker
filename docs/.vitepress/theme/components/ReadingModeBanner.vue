<script setup lang="ts">
import { computed } from 'vue'
import { useData } from 'vitepress'
import { useReadingMode } from '../reading-mode'

const { lang, frontmatter } = useData()
const { mode, pageOverride, hasDualMode, isReady, setMode, clearPageOverride } = useReadingMode()

const isDocPage = computed(() => frontmatter.value.layout !== 'home' && frontmatter.value.layout !== false)

const bannerKind = computed<'override' | 'dual-quick' | 'dual-full' | 'full-only' | null>(() => {
  if (!isReady.value || !isDocPage.value) return null
  if (pageOverride.value !== null) return 'override'
  if (hasDualMode.value) {
    return mode.value === 'quick' ? 'dual-quick' : 'dual-full'
  }
  return 'full-only'
})

const copy = computed(() => {
  if (lang.value === 'zh-CN') {
    return {
      overrideFullText: '已为定位到目标章节临时展开完整版。',
      overrideFullReturn: '返回快速上手',
      overrideFullPersist: '切换为完整版',
      overrideQuickText: '已为定位到目标章节临时展开快速上手视图。',
      overrideQuickReturn: '返回完整版',
      overrideQuickPersist: '切换为快速上手',
      quickBadge: '快速上手',
      quickText: '当前显示精简操作步骤。',
      quickSwitch: '切换至完整版',
      fullBadge: '完整版',
      fullText: '当前显示完整说明与参数参考。',
      fullSwitch: '切换至快速上手',
      fullOnlyText: '本页面不区分快速上手与完整版，当前展示全部内容。',
    }
  }
  if (lang.value === 'zh-TW') {
    return {
      overrideFullText: '已為定位到目標章節臨時展開完整版。',
      overrideFullReturn: '返回快速上手',
      overrideFullPersist: '切換為完整版',
      overrideQuickText: '已為定位到目標章節臨時展開快速上手檢視。',
      overrideQuickReturn: '返回完整版',
      overrideQuickPersist: '切換為快速上手',
      quickBadge: '快速上手',
      quickText: '目前顯示精簡操作步驟。',
      quickSwitch: '切換至完整版',
      fullBadge: '完整版',
      fullText: '目前顯示完整說明與參數參考。',
      fullSwitch: '切換至快速上手',
      fullOnlyText: '本頁面不區分快速上手與完整版，目前展示全部內容。',
    }
  }
  return {
    overrideFullText: 'Temporarily showing the full guide to locate the target section.',
    overrideFullReturn: 'Return to Quick Start',
    overrideFullPersist: 'Switch to Full Guide',
    overrideQuickText: 'Temporarily showing Quick Start to locate the target section.',
    overrideQuickReturn: 'Return to Full Guide',
    overrideQuickPersist: 'Switch to Quick Start',
    quickBadge: 'Quick Start',
    quickText: 'Showing step-by-step setup.',
    quickSwitch: 'View Full Guide',
    fullBadge: 'Full Guide',
    fullText: 'Showing complete reference and details.',
    fullSwitch: 'Switch to Quick Start',
    fullOnlyText: 'This page does not split into Quick Start and Full Guide; the complete guide is shown below.',
  }
})
</script>

<template>
  <aside
    v-if="bannerKind"
    class="luker-reading-mode-banner"
    :class="`luker-reading-mode-banner--${bannerKind}`"
    :data-banner-kind="bannerKind"
    role="status"
    aria-live="polite"
  >
    <template v-if="bannerKind === 'override'">
      <div class="luker-reading-mode-banner__body">
        <span class="luker-reading-mode-banner__text">
          {{ pageOverride === 'full' ? copy.overrideFullText : copy.overrideQuickText }}
        </span>
      </div>
      <div class="luker-reading-mode-banner__actions">
        <button
          type="button"
          class="luker-reading-mode-banner__btn luker-reading-mode-banner__btn--primary"
          data-banner-action="restore"
          @click="clearPageOverride"
        >
          {{ pageOverride === 'full' ? copy.overrideFullReturn : copy.overrideQuickReturn }}
        </button>
        <button
          type="button"
          class="luker-reading-mode-banner__btn"
          data-banner-action="persist-override"
          @click="setMode(pageOverride!, { persist: true })"
        >
          {{ pageOverride === 'full' ? copy.overrideFullPersist : copy.overrideQuickPersist }}
        </button>
      </div>
    </template>

    <template v-else-if="bannerKind === 'dual-quick'">
      <div class="luker-reading-mode-banner__body">
        <span class="luker-reading-mode-banner__badge luker-reading-mode-banner__badge--quick">
          {{ copy.quickBadge }}
        </span>
        <span class="luker-reading-mode-banner__text">{{ copy.quickText }}</span>
      </div>
      <div class="luker-reading-mode-banner__actions">
        <button
          type="button"
          class="luker-reading-mode-banner__btn luker-reading-mode-banner__btn--primary"
          data-banner-action="to-full"
          @click="setMode('full', { persist: true })"
        >
          {{ copy.quickSwitch }}
        </button>
      </div>
    </template>

    <template v-else-if="bannerKind === 'dual-full'">
      <div class="luker-reading-mode-banner__body">
        <span class="luker-reading-mode-banner__badge luker-reading-mode-banner__badge--full">
          {{ copy.fullBadge }}
        </span>
        <span class="luker-reading-mode-banner__text">{{ copy.fullText }}</span>
      </div>
      <div class="luker-reading-mode-banner__actions">
        <button
          type="button"
          class="luker-reading-mode-banner__btn"
          data-banner-action="to-quick"
          @click="setMode('quick', { persist: true })"
        >
          {{ copy.fullSwitch }}
        </button>
      </div>
    </template>

    <template v-else-if="bannerKind === 'full-only'">
      <div class="luker-reading-mode-banner__body">
        <span class="luker-reading-mode-banner__text">{{ copy.fullOnlyText }}</span>
      </div>
    </template>
  </aside>
</template>
