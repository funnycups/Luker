<script setup lang="ts">
import { computed } from 'vue'
import { useData } from 'vitepress'
import { useReadingMode } from '../reading-mode'

const props = withDefaults(
  defineProps<{
    variant?: 'navbar' | 'screen'
  }>(),
  {
    variant: 'navbar',
  },
)

const { lang } = useData()
const { mode, setMode } = useReadingMode()

const labels = computed(() => {
  if (lang.value === 'zh-CN') {
    return {
      ariaLabel: '阅读模式',
      heading: '阅读模式',
      quick: '快速上手',
      full: '完整版',
    }
  }
  if (lang.value === 'zh-TW') {
    return {
      ariaLabel: '閱讀模式',
      heading: '閱讀模式',
      quick: '快速上手',
      full: '完整版',
    }
  }
  return {
    ariaLabel: 'Reading mode',
    heading: 'Reading mode',
    quick: 'Quick Start',
    full: 'Full Guide',
  }
})
</script>

<template>
  <div
    class="luker-reading-mode-switch"
    :class="`luker-reading-mode-switch--${props.variant}`"
  >
    <span v-if="props.variant === 'screen'" class="luker-reading-mode-switch__label">
      {{ labels.heading }}
    </span>
    <div
      class="luker-reading-mode-switch__track"
      role="group"
      :aria-label="labels.ariaLabel"
    >
      <button
        type="button"
        class="luker-reading-mode-switch__btn"
        :class="{ 'is-active': mode === 'quick' }"
        :aria-pressed="mode === 'quick'"
        data-mode-option="quick"
        @click="setMode('quick', { persist: true })"
      >
        {{ labels.quick }}
      </button>
      <button
        type="button"
        class="luker-reading-mode-switch__btn"
        :class="{ 'is-active': mode === 'full' }"
        :aria-pressed="mode === 'full'"
        data-mode-option="full"
        @click="setMode('full', { persist: true })"
      >
        {{ labels.full }}
      </button>
    </div>
  </div>
</template>
