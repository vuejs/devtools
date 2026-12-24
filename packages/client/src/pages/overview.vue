<script setup lang="ts">
import { computed } from 'vue'
import DevToolsLogo from '../components/common/DevToolsLogo.vue'
import { useDevtoolsClient, useOverviewComponentCount } from '../composables/devtools-client'
import { version } from '../../package.json'

const { apps, pageCount, selectedApp } = useDevtoolsClient()
const { count: totalComponents, status: countStatus, retry } = useOverviewComponentCount()

const vueVersion = computed(() => selectedApp.value?.version ?? apps.value[0]?.version ?? '-')

const target = globalThis as typeof globalThis & {
  chrome?: {
    devtools?: unknown
  }
}
const isInChromePanel = typeof target.chrome !== 'undefined' && !!target.chrome.devtools

function isMacOS() {
  if (typeof navigator === 'undefined') return false
  return navigator.platform
    ? navigator.platform.toLowerCase().includes('mac')
    : /Macintosh/.test(navigator.userAgent)
}
</script>

<template>
  <div class="h-full w-full flex overflow-auto text-4">
    <div class="mx-auto h-full max-w-300 w-full px-20 flex flex-col gap-2">
      <div class="flex-auto" />

      <div class="mt-20 flex flex-col items-center">
        <div class="-mt-10 flex items-center justify-center">
          <DevToolsLogo class="h-18 color-base" />
        </div>
        <div v-if="!isInChromePanel" class="-mt-1 mb-6 flex gap-1 text-center text-sm op40">
          <span>Vue DevTools</span>
          <code>v{{ version }}</code>
        </div>
      </div>

      <div class="grid grid-cols-[repeat(auto-fit,minmax(10rem,1fr))] gap-3">
        <div class="overview-card">
          <div class="i-logos-vue text-3xl" />
          <code>v{{ vueVersion }}</code>
        </div>

        <RouterLink class="overview-card" to="/pages" replace>
          <div class="i-carbon-tree-view-alt text-3xl" />
          <div>{{ pageCount }} pages</div>
        </RouterLink>

        <div class="flex flex-col gap-2">
          <RouterLink class="overview-card" to="/components" replace>
            <div class="i-carbon-assembly-cluster text-3xl" />
            <div v-if="totalComponents !== undefined">{{ totalComponents }} components</div>
            <div v-else>Components</div>
            <span v-if="countStatus === 'loading'" class="text-sm">Counting…</span>
          </RouterLink>
          <button
            v-if="countStatus === 'error'"
            type="button"
            class="cursor-pointer text-sm underline"
            @click="retry"
          >
            Count unavailable. Retry
          </button>
        </div>
      </div>

      <div class="mt-5 flex flex-wrap items-center justify-center gap-6">
        <a
          href="https://github.com/vuejs/devtools"
          target="_blank"
          class="color-inherit op50 transition-[opacity,color] duration-200 flex items-center gap-1 no-underline hover:text-blue hover:op100"
        >
          <div class="i-carbon-star" />
          Star on GitHub
        </a>
        <a
          href="https://github.com/vuejs/devtools/discussions/111"
          target="_blank"
          class="color-inherit op50 transition-[opacity,color] duration-200 flex items-center gap-1 no-underline hover:text-yellow hover:op100"
        >
          <div class="i-carbon-data-enrichment" />
          Ideas & Suggestions
        </a>
        <a
          href="https://github.com/vuejs/devtools/discussions/112"
          target="_blank"
          class="color-inherit op50 transition-[opacity,color] duration-200 flex items-center gap-1 no-underline hover:text-lime hover:op100"
        >
          <div class="i-carbon-plan" />
          Project Roadmap
        </a>
        <a
          href="https://github.com/vuejs/devtools/issues"
          target="_blank"
          class="color-inherit op50 transition-[opacity,color] duration-200 flex items-center gap-1 no-underline hover:text-rose hover:op100"
        >
          <div class="i-carbon-debug" />
          Bug Reports
        </a>
        <RouterLink
          to="/settings"
          replace
          class="color-inherit op50 transition-[opacity,color] duration-200 flex items-center gap-1 no-underline hover:op100"
        >
          <div class="i-carbon-settings" />
          Settings
        </RouterLink>
      </div>

      <div class="flex-auto" />

      <div
        class="cursor-default flex flex-wrap items-center justify-center gap-1 pb-2 text-3.5 color-muted"
      >
        Press
        <template v-if="isMacOS()">
          <kbd class="keycap">⌘ Command</kbd>
          <span>+</span>
          <kbd class="keycap">K</kbd>
        </template>
        <template v-else>
          <kbd class="keycap">Ctrl</kbd>
          <span>+</span>
          <kbd class="keycap">K</kbd>
        </template>
        to toggle Command Palette
      </div>

      <template v-if="!isInChromePanel">
        <div
          class="cursor-default flex flex-wrap items-center justify-center gap-1 pb-8 text-3.5 color-muted"
        >
          Press
          <template v-if="isMacOS()">
            <kbd class="keycap">⇧ Shift</kbd>
            <span>+</span>
            <kbd class="keycap">⌥ Option</kbd>
            <span>+</span>
            <kbd class="keycap">D</kbd>
          </template>
          <template v-else>
            <kbd class="keycap">Shift</kbd>
            <span>+</span>
            <kbd class="keycap">Alt</kbd>
            <span>+</span>
            <kbd class="keycap">D</kbd>
          </template>
          to toggle DevTools
        </div>
      </template>
    </div>
  </div>
</template>
