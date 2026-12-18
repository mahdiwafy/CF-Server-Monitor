<template>
  <div class="extras-sections">
    <div class="chart-card full-width">
      <div class="chart-card-header">
        <span class="chart-title"><span class="chart-title-icon">▸</span> {{ trans.smartDisk || 'SMART Disk' }}</span>
        <span v-if="extras" class="extras-updated">{{ trans.lastUpdate || 'Update' }}: {{ updatedText }}</span>
      </div>
      <div class="extras-body">
        <div v-if="loading" class="extras-empty">$ {{ trans.loading || 'Loading...' }}</div>
        <div v-else-if="!extras" class="extras-empty">{{ trans.extrasNoCollector || 'Belum ada data collector (SMART/systemd/Docker) untuk server ini.' }}</div>
        <table v-else-if="smart.length" class="terminal-table extras-table">
          <thead><tr><th>Device</th><th>{{ trans.status || 'Status' }}</th><th>Temp</th><th>Reallocated</th><th>Pending</th><th>Power-on</th></tr></thead>
          <tbody>
            <tr v-for="d in smart" :key="d.device">
              <td>{{ d.device }}</td>
              <td :class="d.healthy ? 'extras-ok' : 'extras-bad'">{{ d.healthy ? (trans.healthy || 'Sehat') : (trans.failed || 'GAGAL') }}</td>
              <td>{{ d.temp_c ?? '-' }}°C</td>
              <td>{{ d.reallocated ?? '-' }}</td>
              <td>{{ d.pending ?? '-' }}</td>
              <td>{{ d.power_on_hours ?? '-' }} {{ trans.hours || 'jam' }}</td>
            </tr>
          </tbody>
        </table>
        <div v-else class="extras-empty">{{ trans.noData || 'Tidak ada data' }}</div>
      </div>
    </div>

    <div class="chart-card full-width">
      <div class="chart-card-header">
        <span class="chart-title"><span class="chart-title-icon">▸</span> systemd {{ trans.failedUnits || 'Failed' }}</span>
        <span class="chart-current-value" :class="{ 'extras-bad': systemdFailed.length }">{{ systemdFailed.length }}</span>
      </div>
      <div class="extras-body">
        <div v-if="!extras" class="extras-empty">{{ trans.extrasNoCollector || 'Belum ada data collector untuk server ini.' }}</div>
        <div v-else-if="systemdFailed.length" class="extras-chips">
          <span v-for="u in systemdFailed" :key="u" class="badge badge-extras-bad">{{ u }}</span>
        </div>
        <div v-else class="extras-ok">{{ trans.noFailedUnits || 'Tidak ada unit failed' }}</div>
      </div>
    </div>

    <div class="chart-card full-width">
      <div class="chart-card-header">
        <span class="chart-title"><span class="chart-title-icon">▸</span> Docker {{ trans.containers || 'Container' }}</span>
        <span class="chart-current-value">{{ containers.length }}</span>
      </div>
      <div class="extras-body">
        <div v-if="!extras" class="extras-empty">{{ trans.extrasNoCollector || 'Belum ada data collector untuk server ini.' }}</div>
        <table v-else-if="containers.length" class="terminal-table extras-table">
          <thead><tr><th>{{ trans.name || 'Nama' }}</th><th>{{ trans.status || 'Status' }}</th><th>Health</th><th>CPU</th><th>RAM</th></tr></thead>
          <tbody>
            <tr v-for="c in containers" :key="c.name">
              <td>{{ c.name }}</td>
              <td :class="isUp(c) ? 'extras-ok' : 'extras-bad'">{{ c.status }}</td>
              <td :class="c.health === 'unhealthy' ? 'extras-bad' : 'extras-ok'">{{ c.health || '-' }}</td>
              <td>{{ c.cpu_pct ?? '-' }}%</td>
              <td>{{ c.mem || '-' }}</td>
            </tr>
          </tbody>
        </table>
        <div v-else class="extras-empty">{{ trans.noData || 'Tidak ada data' }}</div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, onMounted } from 'vue'
import { fetchExtrasMap } from '../utils/extras.js'
import { useTranslation } from '../utils/i18n'

const props = defineProps({ serverId: { type: String, required: true } })
const trans = useTranslation()
const loading = ref(true)
const extras = ref(null)

const smart = computed(() => extras.value?.smart || [])
const systemdFailed = computed(() => extras.value?.systemd_failed || [])
const containers = computed(() => extras.value?.containers || [])
const updatedText = computed(() => extras.value?.updated_at ? new Date(extras.value.updated_at).toLocaleString() : '-')
const isUp = (c) => String(c.status || '').startsWith('Up')

onMounted(async () => {
  const map = await fetchExtrasMap()
  extras.value = map[props.serverId] || null
  loading.value = false
})
</script>

<style scoped>
.extras-sections { display: flex; flex-direction: column; gap: 16px; margin-top: 16px; }
.extras-body { padding: 12px 16px; overflow-x: auto; }
.extras-empty { color: var(--text-muted); font-size: 13px; }
.extras-updated { color: var(--text-muted); font-size: 12px; }
.extras-ok { color: #4ade80; }
.extras-bad { color: #f87171; }
.extras-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.extras-table { width: 100%; }
</style>
