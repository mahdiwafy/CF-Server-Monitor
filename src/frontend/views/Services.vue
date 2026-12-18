<template>
  <div class="container">
    <TerminalHeader :title="trans.services || 'Layanan'" />
    <div class="nav-bar">
      <router-link to="/" class="back-btn">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 18 9 12 15 6"></polyline></svg>
        {{ trans.back || 'Kembali' }}
      </router-link>
      <a href="/status" target="_blank" rel="noopener" class="back-btn">{{ trans.publicStatusPage || 'Halaman status publik' }} ↗</a>
    </div>

    <div v-if="loading" class="loading-state">
      <div class="loading-spinner"></div>
      <div class="loading-text">$ {{ trans.loading || 'Loading...' }}</div>
    </div>

    <template v-else>
      <div class="host-card">
        <div class="host-card-header">
          <div class="host-name"><span class="prompt">$</span> {{ trans.services || 'Layanan' }} <span class="svc-count">[{{ monitors.length }}]</span></div>
          <span class="status-badge" :class="{ online: downCount === 0, offline: downCount > 0 }">
            <span class="pulse-dot" :class="{ online: downCount === 0, offline: downCount > 0 }"></span>
            <span>{{ downCount === 0 ? (trans.allUp || 'Semua up') : downCount + ' down' }}</span>
          </span>
        </div>
        <div class="svc-list">
          <div v-if="!monitors.length" class="svc-empty">{{ trans.noData || 'Tidak ada data' }}</div>
          <div v-for="m in monitors" :key="m.id" class="svc-row">
            <span class="svc-dot" :class="m.status"></span>
            <div class="svc-main">
              <div class="svc-name">{{ m.name }} <span v-if="!m.enabled" class="badge">{{ trans.disabled || 'nonaktif' }}</span></div>
              <div class="svc-meta">{{ m.url }} · {{ trans.latency || 'latency' }} {{ m.latency || '-' }}ms · uptime 30d {{ m.uptime_30d ?? '-' }}% · {{ trans.every || 'tiap' }} {{ m.interval_min }}m<span v-if="m.error"> · <span class="svc-err">{{ m.error }}</span></span></div>
              <div v-if="m.incidents?.length" class="svc-incidents">
                <div v-for="i in m.incidents" :key="i.id">⚠ {{ fmt(i.started_at) }}<span v-if="i.ended_at"> → {{ fmt(i.ended_at) }}</span><span v-else> ({{ trans.ongoing || 'berlangsung' }})</span> — {{ i.error }}</div>
              </div>
            </div>
            <div v-if="isAdmin" class="svc-actions">
              <button class="btn btn-sm" @click="edit(m)">{{ trans.edit || 'Ubah' }}</button>
              <button class="btn btn-sm" @click="toggle(m)">{{ m.enabled ? (trans.disable || 'Nonaktifkan') : (trans.enable || 'Aktifkan') }}</button>
              <button class="btn btn-sm" @click="remove(m)">{{ trans.delete || 'Hapus' }}</button>
            </div>
          </div>
        </div>
      </div>

      <div v-if="isAdmin" class="host-card svc-form-card">
        <div class="host-card-header">
          <div class="host-name"><span class="prompt">$</span> {{ form.id ? (trans.editService || 'Ubah layanan') : (trans.addService || 'Tambah layanan') }}</div>
        </div>
        <div class="svc-form">
          <input v-model="form.name" class="form-input" :placeholder="trans.name || 'Nama'">
          <input v-model="form.url" class="form-input" placeholder="https://...">
          <input v-model="form.keyword" class="form-input" :placeholder="(trans.keywordOptional || 'Keyword (opsional)')">
          <input v-model.number="form.interval_min" type="number" min="1" class="form-input svc-interval" :title="trans.intervalMinutes || 'Interval (menit)'">
          <button class="btn btn-primary" @click="save">{{ trans.save || 'Simpan' }}</button>
          <button v-if="form.id" class="btn" @click="resetForm">{{ trans.cancel || 'Batal' }}</button>
        </div>
        <div v-if="msg" class="svc-msg">{{ msg }}</div>
      </div>
      <div v-else class="svc-empty svc-login-hint">{{ trans.loginToManageServices || 'Login admin untuk menambah/mengubah layanan.' }} <a href="/admin#/admin">{{ trans.login || 'Login' }}</a></div>
    </template>
    <Footer />
  </div>
</template>

<script setup>
import { ref, computed, onMounted } from 'vue'
import TerminalHeader from '../components/TerminalHeader.vue'
import Footer from '../components/Footer.vue'
import { fetchMonitors } from '../utils/extras.js'
import { http, isAdminLoggedIn } from '../utils/http'
import { useTranslation } from '../utils/i18n'

const trans = useTranslation()
const loading = ref(true)
const monitors = ref([])
const isAdmin = ref(isAdminLoggedIn())
const msg = ref('')
const form = ref({ id: null, name: '', url: '', keyword: '', interval_min: 5 })

const downCount = computed(() => monitors.value.filter(m => m.enabled && m.status === 'down').length)
const fmt = (ts) => ts ? new Date(ts).toLocaleString() : '-'

async function load() {
  monitors.value = await fetchMonitors()
  loading.value = false
}
function resetForm() { form.value = { id: null, name: '', url: '', keyword: '', interval_min: 5 } }
function edit(m) { form.value = { id: m.id, name: m.name, url: m.url, keyword: m.keyword || '', interval_min: m.interval_min || 5 } }
async function save() {
  const payload = { name: form.value.name, url: form.value.url, keyword: form.value.keyword, interval_min: form.value.interval_min }
  const res = form.value.id
    ? await http.put('/api/monitors', { ...payload, id: form.value.id, enabled: 1 }, { autoRedirect: false })
    : await http.post('/api/monitors', payload, { autoRedirect: false })
  msg.value = res?.error ? res.error : (trans.value.saved || 'Tersimpan')
  if (!res?.error) { resetForm(); await load() }
}
async function toggle(m) {
  await http.put('/api/monitors', { id: m.id, name: m.name, url: m.url, keyword: m.keyword || '', interval_min: m.interval_min, enabled: m.enabled ? 0 : 1 }, { autoRedirect: false })
  await load()
}
async function remove(m) {
  if (!confirm((trans.value.deleteConfirm || 'Hapus') + ' ' + m.name + '?')) return
  await http.delete('/api/monitors', { autoRedirect: false, body: { id: m.id } })
  await load()
}
onMounted(load)
</script>

<style scoped>
.svc-count { color: var(--text-muted); }
.svc-list { padding: 8px 16px 16px; }
.svc-row { display: flex; gap: 12px; align-items: flex-start; padding: 12px 0; border-bottom: 1px solid var(--border-color, rgba(128,128,128,.2)); }
.svc-row:last-child { border-bottom: none; }
.svc-dot { width: 10px; height: 10px; border-radius: 50%; margin-top: 6px; flex: none; background: #facc15; }
.svc-dot.up { background: #4ade80; }
.svc-dot.down { background: #f87171; }
.svc-main { flex: 1; min-width: 0; }
.svc-name { font-weight: 600; }
.svc-meta { color: var(--text-muted); font-size: 12px; word-break: break-all; }
.svc-err { color: #f87171; }
.svc-incidents { color: var(--text-muted); font-size: 12px; margin-top: 4px; }
.svc-actions { display: flex; gap: 6px; flex-wrap: wrap; }
.svc-empty { color: var(--text-muted); padding: 12px 0; font-size: 13px; }
.svc-form-card { margin-top: 16px; }
.svc-form { display: flex; gap: 8px; flex-wrap: wrap; padding: 12px 16px 16px; }
.svc-form .form-input { flex: 1 1 160px; }
.svc-form .svc-interval { flex: 0 0 90px; }
.svc-msg { padding: 0 16px 12px; font-size: 13px; }
.svc-login-hint { padding: 12px 4px; }
</style>
