<template>
  <div class="container">
    <TerminalHeader title="Alerts" />
    <div class="nav-bar">
      <router-link to="/" class="back-btn">‹ {{ trans.back || 'Kembali' }}</router-link>
      <button type="button" class="back-btn bz-ml-auto" :disabled="loading" @click="load">↻ Refresh</button>
    </div>

    <div v-if="loading" class="loading-state">
      <div class="loading-spinner"></div>
      <div class="loading-text">{{ trans.loading || 'Memuat…' }}</div>
    </div>

    <template v-else>
      <div v-if="unauthorized" class="host-card">
        <div class="bz-note">
          Halaman Alerts butuh login admin — rule, event, ack, dan snooze hanya
          bisa dilihat/diubah setelah login.
          <a href="/admin#/admin">Login admin</a>
        </div>
      </div>

      <template v-else>
        <div v-if="error" class="bz-note bz-note-bad">{{ error }}</div>
        <div v-if="msg" class="bz-note bz-note-ok">{{ msg }}</div>

        <!-- Rules -->
        <div class="host-card">
          <div class="host-card-header">
            <div class="host-name">Alert Rules <span class="bz-count">[{{ rules.length }}]</span></div>
            <span class="status-badge">
              <span class="pulse-dot" :class="{ online: firingCount === 0, offline: firingCount > 0 }"></span>
              <span>{{ firingCount }} firing · {{ rules.filter(r => r.enabled).length }} aktif</span>
            </span>
            <button type="button" class="btn btn-primary btn-sm bz-ml-auto" @click="startCreate">
              + Rule baru
            </button>
          </div>

          <form v-if="showForm" class="bz-form" @submit.prevent="save">
            <label class="form-label">Server
              <select v-model="form.server_id" class="form-select" required>
                <option value="" disabled>Pilih server…</option>
                <option v-for="s in servers" :key="s.id" :value="s.id">{{ s.name || s.id }}</option>
              </select>
            </label>
            <label class="form-label">Nama rule
              <input v-model="form.name" class="form-input" placeholder="mis. CPU tinggi" maxlength="80">
            </label>
            <label class="form-label">Metric
              <select v-model="form.metric" class="form-select" @change="onMetricChange">
                <option v-for="m in ALERT_METRICS" :key="m.value" :value="m.value">
                  {{ m.label }} ({{ m.unit }})
                </option>
              </select>
            </label>
            <label class="form-label">Operator
              <select v-model="form.operator" class="form-select">
                <option v-for="op in operatorsFor(form.metric)" :key="op" :value="op">{{ op }}</option>
              </select>
            </label>
            <label class="form-label">Threshold ({{ metricMeta(form.metric).unit }})
              <input v-model.number="form.threshold" type="number" min="0" step="any"
                class="form-input" required>
            </label>
            <label class="form-label">Durasi (menit)
              <input v-model.number="form.duration_min" type="number" min="0" max="1440"
                class="form-input" title="Berapa menit kondisi harus bertahan sebelum firing; 0 = langsung">
            </label>
            <label class="form-label">Ulangi notif (menit)
              <input v-model.number="form.repeat_min" type="number" min="0" max="10080"
                class="form-input" title="0 = notif sekali saat firing">
            </label>
            <label class="bz-check bz-form-check">
              <input v-model="form.enabled" type="checkbox"> Aktif
            </label>
            <div class="bz-form-actions">
              <button type="submit" class="btn btn-primary btn-sm" :disabled="saving">
                {{ form.id ? 'Simpan perubahan' : 'Buat rule' }}
              </button>
              <button type="button" class="btn btn-sm" @click="cancelForm">Batal</button>
            </div>
          </form>

          <div v-if="!rules.length" class="empty-state">
            Belum ada alert rule. Buat rule pertama dengan tombol “Rule baru”.
          </div>
          <div v-else class="bz-table-wrap">
            <table class="bz-table">
              <thead>
                <tr>
                  <th>Rule</th><th class="bz-hide-sm">Server</th><th>Kondisi</th>
                  <th class="bz-hide-md">Nilai terakhir</th><th>Status</th>
                  <th class="bz-actions-col">Aksi</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="r in rules" :key="r.id">
                  <td>
                    <span class="pulse-dot bz-dot" :class="stateDot(r)"></span>
                    <span class="bz-strong bz-truncate" :title="r.name">{{ r.name }}</span>
                    <div class="bz-sub bz-truncate">
                      {{ metricMeta(r.metric).label }}
                      <span v-if="!r.enabled">· nonaktif</span>
                      <span v-if="isFuture(r.snoozed_until)" class="bz-warn-text">
                        · snooze s.d. {{ fmtDateTime(r.snoozed_until) }}</span>
                      <span v-if="r.acked_at">· ack {{ fmtDateTime(r.acked_at) }}</span>
                    </div>
                  </td>
                  <td class="bz-hide-sm">
                    <router-link :to="'/server/' + r.server_id" class="bz-link bz-truncate"
                      :title="serverName(r.server_id)">{{ serverName(r.server_id) }}</router-link>
                  </td>
                  <td class="bz-num">
                    {{ r.operator }} {{ r.threshold }} {{ metricMeta(r.metric).unit }}
                    <div class="bz-sub">
                      durasi {{ r.duration_min || 0 }}m<template v-if="r.repeat_min"> · ulang {{ r.repeat_min }}m</template>
                    </div>
                  </td>
                  <td class="bz-hide-md bz-num">
                    {{ r.last_value == null ? '-' : r.last_value + ' ' + metricMeta(r.metric).unit }}
                    <div v-if="r.last_evaluated_at" class="bz-sub">{{ fmtDateTime(r.last_evaluated_at) }}</div>
                  </td>
                  <td>
                    <span class="bz-badge" :class="stateBadge(r)">{{ stateLabel(r) }}</span>
                  </td>
                  <td class="bz-actions-col">
                    <div class="bz-actions">
                      <button v-if="r.state === 'firing'" type="button" class="bz-btn"
                        :disabled="busy" @click="ackRule(r)">Ack</button>
                      <button type="button" class="bz-btn" :disabled="busy"
                        @click="snoozeRule(r)">{{ isFuture(r.snoozed_until) ? 'Unsnooze' : 'Snooze 1j' }}</button>
                      <button type="button" class="bz-btn" @click="startEdit(r)">Ubah</button>
                      <button type="button" class="bz-btn is-stop" :disabled="busy"
                        @click="removeRule(r)">Hapus</button>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <!-- Events -->
        <div class="host-card bz-section-gap">
          <div class="host-card-header">
            <div class="host-name">Riwayat Event <span class="bz-count">[{{ events.length }}]</span></div>
            <div class="view-toggle bz-ml-auto" role="group" aria-label="Filter event">
              <button v-for="f in eventFilters" :key="f.value" type="button" class="toggle-btn"
                :class="{ active: eventFilter === f.value }" @click="eventFilter = f.value">
                {{ f.label }}
              </button>
            </div>
          </div>
          <div v-if="!filteredEvents.length" class="empty-state">Tidak ada event.</div>
          <div v-else class="bz-table-wrap">
            <table class="bz-table">
              <thead>
                <tr>
                  <th>Event</th><th class="bz-hide-sm">Server</th>
                  <th class="bz-hide-md">Mulai</th><th>Status</th>
                  <th class="bz-actions-col">Aksi</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="e in filteredEvents" :key="e.id">
                  <td>
                    <span class="pulse-dot bz-dot"
                      :class="{ online: e.status === 'resolved', offline: e.status === 'firing' }"></span>
                    <span class="bz-truncate" :title="e.message">{{ e.message || metricMeta(e.metric).label }}</span>
                    <div class="bz-sub bz-truncate">
                      {{ metricMeta(e.metric).label }} = {{ e.value ?? '-' }}
                      (threshold {{ e.threshold ?? '-' }} {{ metricMeta(e.metric).unit }})
                      <span v-if="e.acked_at">· ack {{ fmtDateTime(e.acked_at) }}</span>
                      <span v-if="isFuture(e.snoozed_until)" class="bz-warn-text">
                        · snooze s.d. {{ fmtDateTime(e.snoozed_until) }}</span>
                    </div>
                  </td>
                  <td class="bz-hide-sm">
                    <router-link :to="'/server/' + e.server_id" class="bz-link bz-truncate"
                      :title="serverName(e.server_id)">{{ serverName(e.server_id) }}</router-link>
                  </td>
                  <td class="bz-hide-md bz-num">
                    {{ fmtDateTime(e.started_at) }}
                    <div v-if="e.resolved_at" class="bz-sub">pulih {{ fmtDateTime(e.resolved_at) }}</div>
                  </td>
                  <td>
                    <span class="bz-badge" :class="e.status === 'firing' ? 'is-bad' : 'is-ok'">
                      {{ e.status === 'firing' ? 'Firing' : 'Resolved' }}
                    </span>
                  </td>
                  <td class="bz-actions-col">
                    <div v-if="e.status === 'firing'" class="bz-actions">
                      <button type="button" class="bz-btn" :disabled="busy" @click="ackEvent(e)">Ack</button>
                      <button type="button" class="bz-btn" :disabled="busy"
                        @click="snoozeEvent(e)">Snooze 1j</button>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </template>
    </template>
    <Footer />
  </div>
</template>

<script setup>
import { ref, computed, onMounted } from 'vue'
import TerminalHeader from '../components/TerminalHeader.vue'
import Footer from '../components/Footer.vue'
import { http } from '../utils/http'
import { useTranslation } from '../utils/i18n'
import {
  ALERT_METRICS, metricMeta, operatorsFor, fmtDateTime, isFuture,
  fetchAlertRules, fetchAlertEvents, createAlertRule, updateAlertRule,
  deleteAlertRule, ackAlertRule, snoozeAlertRule, ackAlertEvent, snoozeAlertEvent,
} from '../utils/beszel.js'

const trans = useTranslation()
const loading = ref(true)
const unauthorized = ref(false)
const error = ref('')
const msg = ref('')
const busy = ref(false)
const saving = ref(false)
const rules = ref([])
const events = ref([])
const servers = ref([])
const showForm = ref(false)
const eventFilter = ref('all')
const eventFilters = [
  { value: 'all', label: 'Semua' },
  { value: 'firing', label: 'Firing' },
  { value: 'resolved', label: 'Resolved' },
]
const blankForm = () => ({
  id: null, server_id: '', name: '', metric: 'cpu', operator: '>=',
  threshold: 90, duration_min: 0, repeat_min: 0, enabled: true,
})
const form = ref(blankForm())

const firingCount = computed(() => rules.value.filter((r) => r.state === 'firing').length)
const filteredEvents = computed(() =>
  eventFilter.value === 'all' ? events.value
    : events.value.filter((e) => e.status === eventFilter.value))
const serverName = (id) => servers.value.find((s) => String(s.id) === String(id))?.name || id
const stateLabel = (r) => !r.enabled ? 'Nonaktif'
  : r.state === 'firing' ? 'Firing' : r.state === 'pending' ? 'Pending' : 'OK'
const stateBadge = (r) => !r.enabled ? ''
  : r.state === 'firing' ? 'is-bad' : r.state === 'pending' ? 'is-warn' : 'is-ok'
const stateDot = (r) => ({
  online: r.enabled && r.state !== 'firing',
  offline: r.enabled && r.state === 'firing',
})

async function load() {
  loading.value = true
  error.value = ''
  const [rulesRes, eventsRes, serversRes] = await Promise.all([
    fetchAlertRules(), fetchAlertEvents(100),
    http.get('/api/servers', { autoRedirect: false }),
  ])
  loading.value = false
  if (rulesRes.status === 401 || eventsRes.status === 401) {
    unauthorized.value = true
    return
  }
  unauthorized.value = false
  if (rulesRes.error) error.value = rulesRes.error
  rules.value = rulesRes.data?.rules || []
  events.value = eventsRes.data?.events || []
  servers.value = serversRes.data?.servers || []
}

function startCreate() {
  form.value = { ...blankForm(), server_id: servers.value[0]?.id || '' }
  showForm.value = true
}
function startEdit(r) {
  form.value = {
    id: r.id, server_id: r.server_id, name: r.name || '', metric: r.metric,
    operator: r.operator, threshold: r.threshold,
    duration_min: r.duration_min || 0, repeat_min: r.repeat_min || 0,
    enabled: Boolean(r.enabled),
  }
  showForm.value = true
}
function cancelForm() { showForm.value = false; form.value = blankForm() }
function onMetricChange() {
  if (!operatorsFor(form.value.metric).includes(form.value.operator)) form.value.operator = '>='
}

async function save() {
  saving.value = true
  error.value = ''; msg.value = ''
  const payload = {
    server_id: form.value.server_id, name: form.value.name.trim(),
    metric: form.value.metric, operator: form.value.operator,
    threshold: Number(form.value.threshold),
    duration_min: Number(form.value.duration_min) || 0,
    repeat_min: Number(form.value.repeat_min) || 0,
    enabled: form.value.enabled,
  }
  const res = form.value.id
    ? await updateAlertRule(form.value.id, payload)
    : await createAlertRule(payload)
  saving.value = false
  if (res.status === 401) { unauthorized.value = true; return }
  if (res.error) { error.value = res.error; return }
  msg.value = form.value.id ? 'Rule diperbarui.' : 'Rule dibuat.'
  cancelForm()
  await load()
}

async function act(fn, okMsg) {
  busy.value = true
  error.value = ''; msg.value = ''
  const res = await fn()
  busy.value = false
  if (res.status === 401) { unauthorized.value = true; return }
  if (res.error) { error.value = res.error; return }
  msg.value = okMsg
  await load()
}
const ackRule = (r) => act(() => ackAlertRule(r.id), `Rule “${r.name}” di-ack.`)
const snoozeRule = (r) => act(
  () => snoozeAlertRule(r.id, isFuture(r.snoozed_until) ? 0 : 60),
  isFuture(r.snoozed_until) ? 'Snooze dibatalkan.' : 'Rule di-snooze 1 jam.')
const ackEvent = (e) => act(() => ackAlertEvent(e.id), 'Event di-ack.')
const snoozeEvent = (e) => act(() => snoozeAlertEvent(e.id, 60), 'Event di-snooze 1 jam.')
function removeRule(r) {
  if (!confirm(`Hapus rule “${r.name}”?`)) return
  act(() => deleteAlertRule(r.id), 'Rule dihapus.')
}

onMounted(load)
</script>
