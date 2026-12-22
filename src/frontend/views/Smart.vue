<template>
  <div class="container">
    <TerminalHeader title="S.M.A.R.T." />
    <div class="nav-bar">
      <router-link to="/" class="back-btn">‹ {{ trans.back || 'Kembali' }}</router-link>
      <router-link to="/containers" class="back-btn">Containers</router-link>
      <button type="button" class="back-btn bz-ml-auto" :disabled="loading" @click="load(true)">↻ Refresh</button>
    </div>

    <div class="host-card">
      <div class="host-card-header">
        <div class="host-name">S.M.A.R.T. <span class="bz-count">[{{ filtered.length }}]</span></div>
        <span class="status-badge">
          <span class="pulse-dot" :class="{ online: badCount === 0, offline: badCount > 0 }"></span>
          <span>{{ badCount === 0 ? 'Semua disk sehat' : badCount + ' disk GAGAL' }}</span>
        </span>
        <input v-model="query" class="form-input bz-search" type="search"
          placeholder="Cari disk / model / server…" aria-label="Cari disk">
      </div>

      <div v-if="loading" class="loading-state">
        <div class="loading-spinner"></div>
        <div class="loading-text">{{ trans.loading || 'Memuat…' }}</div>
      </div>
      <template v-else>
        <div v-if="!filtered.length" class="empty-state">
          {{ rows.length ? 'Tidak ada disk yang cocok.' :
             'Belum ada data SMART — collector extras belum terpasang/aktif di server mana pun.' }}
        </div>
        <div v-else class="bz-table-wrap">
          <table class="bz-table">
            <thead>
              <tr>
                <th>Disk</th><th class="bz-hide-sm">Server</th><th>Kesehatan</th>
                <th>Suhu</th><th class="bz-hide-md">Wear</th>
                <th class="bz-hide-sm">Power-on</th><th class="bz-hide-md">Kapasitas</th><th></th>
              </tr>
            </thead>
            <tbody>
              <template v-for="d in filtered" :key="d.serverId + '/' + d.device">
                <tr class="bz-clickable" @click="toggle(d)" :aria-expanded="openKey === keyOf(d)">
                  <td>
                    <span class="pulse-dot bz-dot" :class="{ online: d.healthy, offline: !d.healthy }"></span>
                    <span class="bz-strong bz-truncate" :title="d.device">{{ d.device }}</span>
                    <div v-if="d.model" class="bz-sub bz-truncate" :title="d.model">{{ d.model }}</div>
                  </td>
                  <td class="bz-hide-sm">
                    <router-link :to="'/server/' + d.serverId" class="bz-link bz-truncate"
                      :title="d.serverName" @click.stop>{{ d.serverName }}</router-link>
                    <div v-if="d.stale" class="bz-sub bz-warn-text">collector basi</div>
                  </td>
                  <td>
                    <span class="bz-badge" :class="d.healthy ? 'is-ok' : 'is-bad'">
                      {{ d.healthy ? 'Sehat' : 'GAGAL' }}
                    </span>
                  </td>
                  <td class="bz-num">{{ d.temp_c != null ? d.temp_c + '°C' : '-' }}</td>
                  <td class="bz-hide-md bz-num">{{ wearOf(d) != null ? fmtNum(wearOf(d)) + '%' : '-' }}</td>
                  <td class="bz-hide-sm bz-num">{{ d.power_on_hours != null ? d.power_on_hours + ' jam' : '-' }}</td>
                  <td class="bz-hide-md bz-num">{{ d.capacity_gb != null ? fmtNum(d.capacity_gb) + ' GB' : '-' }}</td>
                  <td class="bz-num bz-sub">{{ openKey === keyOf(d) ? '▾' : '▸' }}</td>
                </tr>
                <tr v-if="openKey === keyOf(d)" class="bz-detail-row">
                  <td colspan="8">
                    <div class="bz-detail">
                      <div class="bz-metrics">
                        <span v-if="d.interface">Interface <b>{{ d.interface }}</b></span>
                        <span v-if="d.firmware">Firmware <b>{{ d.firmware }}</b></span>
                        <span v-if="d.reallocated != null">Reallocated
                          <b :class="{ 'bz-bad-text': Number(d.reallocated) > 0 }">{{ d.reallocated }}</b></span>
                        <span v-if="d.pending != null">Pending
                          <b :class="{ 'bz-bad-text': Number(d.pending) > 0 }">{{ d.pending }}</b></span>
                        <span>Server <b>{{ d.serverName }}</b></span>
                      </div>

                      <div v-for="s in series(d)" :key="s.key" class="bz-spark">
                        <div class="bz-spark-head">
                          <span class="bz-strong">{{ s.label }}</span>
                          <span class="bz-sub">min {{ fmtNum(s.min) }}{{ s.unit }} ·
                            maks {{ fmtNum(s.max) }}{{ s.unit }} · terakhir {{ fmtNum(s.last) }}{{ s.unit }}</span>
                        </div>
                        <svg class="bz-spark-svg" viewBox="0 0 100 28" preserveAspectRatio="none" aria-hidden="true">
                          <polyline :points="s.points" fill="none" stroke="var(--chart-1)"
                            stroke-width="1.5" vector-effect="non-scaling-stroke" />
                        </svg>
                      </div>
                      <div v-if="!series(d).length" class="bz-sub">
                        Riwayat suhu/wear belum cukup (butuh ≥2 titik per jam dari collector).
                      </div>

                      <div v-if="d.attributes?.length" class="bz-attrs">
                        <div class="bz-strong bz-attrs-title">Atribut SMART</div>
                        <div v-for="a in d.attributes" :key="a.id + '-' + a.name"
                          class="bz-attr" :class="{ 'is-danger': isDangerAttr(a) }">
                          <span class="bz-truncate" :title="a.name">
                            <small class="bz-sub">#{{ a.id }}</small> {{ a.name }}</span>
                          <span class="bz-sub bz-attr-meta">
                            value {{ a.value ?? '-' }} · worst {{ a.worst ?? '-' }} ·
                            thresh {{ a.thresh ?? '-' }}</span>
                          <b class="bz-num" :title="String(a.raw ?? '-')">{{ a.raw ?? '-' }}</b>
                        </div>
                      </div>
                      <div v-else class="bz-sub">Atribut SMART tidak tersedia dari collector.</div>
                    </div>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
      </template>
    </div>
    <Footer />
  </div>
</template>

<script setup>
import { ref, computed, onMounted } from 'vue'
import { useRoute } from 'vue-router'
import TerminalHeader from '../components/TerminalHeader.vue'
import Footer from '../components/Footer.vue'
import { fetchExtrasMap, flattenDisks, fmtNum, wearOf, sparkline } from '../utils/extras.js'
import { useTranslation } from '../utils/i18n'

const trans = useTranslation()
const route = useRoute()
const loading = ref(true)
const rows = ref([])
const query = ref(String(route.query.q || ''))
const openKey = ref(null)
const keyOf = (d) => `${d.serverId}/${d.device}`

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return rows.value
  return rows.value.filter(d =>
    [d.device, d.model, d.serverName].some(v => String(v || '').toLowerCase().includes(q)))
})
const badCount = computed(() => rows.value.filter(d => !d.healthy).length)
const toggle = (d) => { openKey.value = openKey.value === keyOf(d) ? null : keyOf(d) }

const isDangerAttr = (a) => {
  const danger = [5, 197, 198].includes(Number(a.id)) ||
    /reallocated|pending|uncorrectable/i.test(String(a.name || ''))
  return danger && Number(a.raw) > 0
}
function series(d) {
  const out = []
  for (const def of [
    { key: 'temp_c', label: 'Riwayat suhu', unit: '°C' },
    { key: 'wear_pct', label: 'Riwayat wear', unit: '%' }
  ]) {
    const s = sparkline(d.history, def.key)
    if (s) out.push({ ...def, ...s })
  }
  return out
}

async function load(force = false) {
  loading.value = true
  rows.value = flattenDisks(await fetchExtrasMap(force))
  if (query.value && filtered.value.length === 1) openKey.value = keyOf(filtered.value[0])
  loading.value = false
}
onMounted(() => load())
</script>
