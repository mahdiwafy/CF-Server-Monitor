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
              <td>{{ d.device }}<br><small>{{ d.model || '' }}</small></td>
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


    <div v-if="extras && (topCpu.length || topMem.length)" class="chart-card full-width">
      <div class="chart-card-header">
        <span class="chart-title"><span class="chart-title-icon">▸</span> Top Proses</span>
        <span class="chart-current-value">{{ extras.process_count || 0 }} proses</span>
      </div>
      <div class="extras-body extras-two-col">
        <table class="terminal-table extras-table">
          <thead><tr><th colspan="3">CPU terbanyak</th></tr><tr><th>Proses</th><th>CPU</th><th>RAM</th></tr></thead>
          <tbody><tr v-for="p in topCpu" :key="'c'+p.pid"><td>{{ p.name }} <small>({{ p.pid }})</small></td><td>{{ p.cpu_pct }}%</td><td>{{ p.rss_mb }} MB</td></tr></tbody>
        </table>
        <table class="terminal-table extras-table">
          <thead><tr><th colspan="3">RAM terbanyak</th></tr><tr><th>Proses</th><th>RAM</th><th>CPU</th></tr></thead>
          <tbody><tr v-for="p in topMem" :key="'m'+p.pid"><td>{{ p.name }} <small>({{ p.pid }})</small></td><td>{{ p.rss_mb }} MB ({{ p.mem_pct }}%)</td><td>{{ p.cpu_pct }}%</td></tr></tbody>
        </table>
      </div>
    </div>

    <div v-if="extras && connections" class="chart-card full-width">
      <div class="chart-card-header">
        <span class="chart-title"><span class="chart-title-icon">▸</span> Koneksi</span>
        <span class="chart-current-value">{{ connections.total }} total</span>
      </div>
      <div class="extras-body">
        <div class="extras-chips">
          <span v-for="(n, state) in connections.states" :key="state" class="badge">{{ state }}: {{ n }}</span>
        </div>
        <div class="extras-two-col">
          <table v-if="connections.top_process?.length" class="terminal-table extras-table">
            <thead><tr><th>Proses</th><th>Koneksi</th></tr></thead>
            <tbody><tr v-for="c in connections.top_process" :key="c.name"><td>{{ c.name }}</td><td>{{ c.count }}</td></tr></tbody>
          </table>
          <table v-if="connections.top_remote?.length" class="terminal-table extras-table">
            <thead><tr><th>Remote</th><th>Koneksi</th></tr></thead>
            <tbody><tr v-for="c in connections.top_remote" :key="c.remote"><td>{{ c.remote }}</td><td>{{ c.count }}</td></tr></tbody>
          </table>
        </div>
      </div>
    </div>

    <div v-if="extras && (cpuCores.length || temperatures.length || mounts.length)" class="chart-card full-width">
      <div class="chart-card-header">
        <span class="chart-title"><span class="chart-title-icon">▸</span> Detail Sistem</span>
        <span class="chart-current-value">uptime {{ uptimeText }}</span>
      </div>
      <div class="extras-body">
        <div v-if="cpuCores.length" class="extras-chips">
          <span v-for="(v, i) in cpuCores" :key="i" class="badge">core{{ i }}: {{ v }}%</span>
        </div>
        <div v-if="temperatures.length" class="extras-chips">
          <span v-for="t in temperatures" :key="t.sensor" class="badge">{{ t.sensor }}: {{ t.temp_c }}°C</span>
        </div>
        <div v-if="memText" class="extras-empty">{{ memText }}</div>
        <div class="extras-two-col">
          <table v-if="mounts.length" class="terminal-table extras-table">
            <thead><tr><th>Mount</th><th>Ukuran</th><th>Terpakai</th></tr></thead>
            <tbody><tr v-for="m in mounts" :key="m.mount"><td>{{ m.mount }}</td><td>{{ m.size_gb }} GB</td><td>{{ m.used_pct }}%</td></tr></tbody>
          </table>
          <table v-if="interfaces.length" class="terminal-table extras-table">
            <thead><tr><th>Interface</th><th>RX</th><th>TX</th></tr></thead>
            <tbody><tr v-for="i in interfaces" :key="i.name"><td>{{ i.name }}</td><td>{{ i.rx_gb }} GB</td><td>{{ i.tx_gb }} GB</td></tr></tbody>
          </table>
        </div>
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
const topCpu = computed(() => extras.value?.top_cpu || [])
const topMem = computed(() => extras.value?.top_mem || [])
const connections = computed(() => extras.value?.connections || null)
const cpuCores = computed(() => extras.value?.cpu_cores_pct || [])
const temperatures = computed(() => extras.value?.temperatures || [])
const mounts = computed(() => extras.value?.mounts || [])
const interfaces = computed(() => extras.value?.interfaces || [])
const uptimeText = computed(() => {
  const s = extras.value?.uptime_s || 0
  return s >= 86400 ? `${Math.floor(s / 86400)} hari` : `${Math.floor(s / 3600)} jam`
})
const memText = computed(() => {
  const m = extras.value?.mem_mb || {}
  if (!m.MemTotal) return ''
  return `RAM total ${m.MemTotal} MB · available ${m.MemAvailable ?? '-'} MB · cache ${m.Cached ?? '-'} MB · buffers ${m.Buffers ?? '-'} MB · swap ${m.SwapTotal ?? 0} MB`
})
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
.extras-two-col { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 16px; }
</style>
