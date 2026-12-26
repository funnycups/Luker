<script setup lang="ts">
import DefaultTheme from 'vitepress/theme'
import ReadingModeSwitch from './components/ReadingModeSwitch.vue'
import ReadingModeBanner from './components/ReadingModeBanner.vue'
import { useReadingModeLifecycle } from './reading-mode'

const { Layout } = DefaultTheme

useReadingModeLifecycle()
</script>

<template>
  <Layout>
    <template #nav-bar-content-after>
      <ReadingModeSwitch variant="navbar" />
    </template>
    <template #nav-screen-content-after>
      <ReadingModeSwitch variant="screen" />
    </template>
    <template #doc-before>
      <ReadingModeBanner />
    </template>
  </Layout>
</template>
