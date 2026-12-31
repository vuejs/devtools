<script setup lang="ts">
import { computed } from 'vue'
import { RouterLink } from 'vue-router'
import { useDevtoolsClient } from '../../composables/devtools-client'
import { useDevtoolsColorMode } from '../../composables/color-mode'
import { useDevtoolsSettings } from '../../composables/settings'
import { canReloadChromeInspectedTab, reloadChromeInspectedTab } from '../../utils/chrome'

const { apps, selectApp, selectedAppId } = useDevtoolsClient()
const { dark, setDarkMode } = useDevtoolsColorMode()
const { settings } = useDevtoolsSettings()
const isChromeDevtoolsPanel = canReloadChromeInspectedTab()

const expandSidebar = computed({
  get: () => settings.expandSidebar,
  set: (value: boolean) => {
    settings.expandSidebar = value
  },
})

const selectedAppValue = computed({
  get: () => selectedAppId.value ?? '',
  set: (value: string) => {
    if (value) selectApp(value)
  },
})

function reloadTab() {
  if (!reloadChromeInspectedTab()) window.location.reload()
}

function reloadPanel() {
  window.location.reload()
}
</script>

<template>
  <div class="bg-base color-base">
    <div class="flex gap-2 border-b border-base px-3 py-2">
      <button
        class="settings-button text-primary-700 dark:text-primary-300"
        type="button"
        @click="setDarkMode(!dark)"
      >
        <span :class="dark ? 'i-carbon-moon' : 'i-carbon-sun'" aria-hidden="true" />
        {{ dark ? 'Dark' : 'Light' }}
      </button>

      <button
        class="settings-button text-primary-700 dark:text-primary-300"
        type="button"
        @click="expandSidebar = !expandSidebar"
      >
        <span
          :class="expandSidebar ? 'i-carbon-side-panel-close' : 'i-carbon-side-panel-open'"
          aria-hidden="true"
        />
        {{ expandSidebar ? 'Minimize Sidebar' : 'Expand Sidebar' }}
      </button>

      <RouterLink class="settings-button settings-button-primary no-underline" to="/settings">
        <span class="i-carbon-settings-adjust" aria-hidden="true" />
        Settings
      </RouterLink>
    </div>

    <div class="flex gap-2 px-3 py-2">
      <select
        v-if="apps.length > 1"
        v-model="selectedAppValue"
        class="settings-select min-w-44"
        aria-label="Toggle app"
      >
        <option v-for="app in apps" :key="app.id" :value="app.id">
          {{ app.name }}{{ app.version ? ` (${app.version})` : ''
          }}{{ app.vapor ? ' · vapor' : '' }}
        </option>
      </select>

      <button v-if="isChromeDevtoolsPanel" class="settings-button" type="button" @click="reloadTab">
        <span class="i-carbon-renew" aria-hidden="true" />
        Reload Tab
      </button>

      <button
        v-if="isChromeDevtoolsPanel"
        class="settings-button"
        type="button"
        @click="reloadPanel"
      >
        <span class="i-carbon-plug" aria-hidden="true" />
        Reload Panel
      </button>

      <button v-else class="settings-button" type="button" @click="reloadPanel">
        <span class="i-carbon-renew" aria-hidden="true" />
        Refresh Page
      </button>
    </div>
  </div>
</template>
