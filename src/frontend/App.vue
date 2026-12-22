<template>
  <div>
    <router-view />
    <CommandPalette />
    <AddSystemDialog />
  </div>
</template>

<script setup>
import { useTheme } from './composables/useTheme'
import CommandPalette from './components/CommandPalette.vue'
import AddSystemDialog from './components/AddSystemDialog.vue'

const { initTheme } = useTheme()

initTheme()
</script>