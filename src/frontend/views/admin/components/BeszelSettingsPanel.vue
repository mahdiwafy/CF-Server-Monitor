<template>
  <div v-if="activeTab === 'beszel'" class="bz-settings">
    <div v-if="loading" class="loading-state">
      <div class="loading-spinner"></div>
      <div class="loading-text">Memuat…</div>
    </div>
    <template v-else>
      <div v-if="unauthorized" class="bz-note bz-note-bad">
        Sesi admin tidak valid (401) — login ulang untuk mengelola bagian ini.
      </div>
      <div v-if="error" class="bz-note bz-note-bad">{{ error }}</div>
      <div v-if="msg" class="bz-note bz-note-ok">{{ msg }}</div>

      <!-- Notification channels -->
      <section class="settings-section bz-settings-section">
        <div class="section-title">Notification Channels</div>
        <p class="section-subtitle">
          Channel enabled dipakai untuk semua alert (menggantikan channel lama dari
          Settings). Secret tidak pernah ditampilkan kembali; saat edit, field secret
          yang dikosongkan berarti tetap memakai nilai lama.
        </p>
        <p v-if="legacy" class="bz-sub">
          Channel lama (Settings): {{ legacy.channel_configured ? 'terkonfigurasi' : 'belum terkonfigurasi' }}
          <template v-if="legacy.channel_type">· tipe {{ legacy.channel_type }}</template>
          — dipakai hanya bila tidak ada channel enabled di bawah.
        </p>

        <div v-if="!channels.length" class="empty-state">Belum ada channel.</div>
        <div v-else class="bz-table-wrap">
          <table class="bz-table">
            <thead><tr><th>Channel</th><th class="bz-hide-sm">Tipe</th><th>Status</th><th class="bz-actions-col">Aksi</th></tr></thead>
            <tbody>
              <tr v-for="c in channels" :key="c.id">
                <td>
                  <span class="bz-strong bz-truncate" :title="c.name">{{ c.name }}</span>
                  <div class="bz-sub bz-truncate">
                    {{ c.configured ? 'terkonfigurasi' : 'config belum lengkap' }}
                    <span v-if="c.chat_id">· chat {{ c.chat_id }}</span>
                    <span v-if="c.has_secret">· secret tersimpan</span>
                  </div>
                </td>
                <td class="bz-hide-sm">{{ channelTypeMeta(c.type).label }}</td>
                <td>
                  <span class="bz-badge" :class="c.enabled ? 'is-ok' : ''">
                    {{ c.enabled ? 'Enabled' : 'Disabled' }}
                  </span>
                </td>
                <td class="bz-actions-col">
                  <div class="bz-actions">
                    <button type="button" class="bz-btn" :disabled="busy" @click="test(c)">Tes</button>
                    <button type="button" class="bz-btn" :disabled="busy" @click="toggleChannel(c)">
                      {{ c.enabled ? 'Disable' : 'Enable' }}
                    </button>
                    <button type="button" class="bz-btn" @click="editChannel(c)">Ubah</button>
                    <button type="button" class="bz-btn is-stop" :disabled="busy" @click="removeChannel(c)">Hapus</button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <form class="bz-form" @submit.prevent="saveChannel">
          <label class="form-label">Nama
            <input v-model="channelForm.name" class="form-input" required maxlength="80"
              placeholder="mis. Telegram utama">
          </label>
          <label class="form-label">Tipe
            <select v-model="channelForm.type" class="form-select">
              <option v-for="t in CHANNEL_TYPES" :key="t.value" :value="t.value">{{ t.label }}</option>
            </select>
          </label>
          <label v-for="f in channelTypeMeta(channelForm.type).fields" :key="f.key" class="form-label">
            {{ f.label }}{{ f.required && !channelForm.id ? ' *' : '' }}
            <input v-model="channelForm.config[f.key]" class="form-input"
              :type="f.secret ? 'password' : 'text'" autocomplete="off"
              :placeholder="channelForm.id && f.secret ? 'kosong = tetap' : (f.placeholder || '')">
          </label>
          <label class="bz-check bz-form-check">
            <input v-model="channelForm.enabled" type="checkbox"> Enabled
          </label>
          <div class="bz-form-actions">
            <button type="submit" class="btn btn-primary btn-sm" :disabled="busy">
              {{ channelForm.id ? 'Simpan channel' : '+ Tambah channel' }}
            </button>
            <button v-if="channelForm.id" type="button" class="btn btn-sm" @click="resetChannelForm">Batal</button>
          </div>
        </form>
      </section>

      <!-- API tokens -->
      <section class="settings-section bz-settings-section">
        <div class="section-title">API Tokens (read-only)</div>
        <p class="section-subtitle">
          Token <code>cfsm_…</code> untuk <code>GET /api/v1/status</code> dan
          <code>GET /api/v1/alerts</code> (header <code>X-API-Token</code> atau
          <code>Authorization: Bearer</code>). Token hanya ditampilkan sekali saat dibuat.
        </p>
        <div v-if="newToken" class="bz-note bz-note-warn">
          Simpan token ini sekarang — tidak akan ditampilkan lagi:
          <div class="bz-token-row">
            <code class="bz-token">{{ newToken }}</code>
            <button type="button" class="bz-btn" @click="copyToken">Salin</button>
            <button type="button" class="bz-btn" @click="newToken = ''">Sembunyikan</button>
          </div>
        </div>
        <div v-if="!tokens.length" class="empty-state">Belum ada token.</div>
        <div v-else class="bz-table-wrap">
          <table class="bz-table">
            <thead><tr><th>Token</th><th class="bz-hide-md">Dibuat</th><th class="bz-hide-sm">Terakhir dipakai</th><th>Status</th><th class="bz-actions-col">Aksi</th></tr></thead>
            <tbody>
              <tr v-for="t in tokens" :key="t.id">
                <td>
                  <span class="bz-strong bz-truncate" :title="t.name">{{ t.name }}</span>
                  <div class="bz-sub"><code>{{ t.prefix }}…</code> · scope {{ t.scope }}
                    <span v-if="t.expires_at">· kedaluwarsa {{ fmtDateTime(t.expires_at) }}</span>
                  </div>
                </td>
                <td class="bz-hide-md bz-num">{{ fmtDateTime(t.created_at) }}</td>
                <td class="bz-hide-sm bz-num">{{ fmtDateTime(t.last_used_at) }}</td>
                <td>
                  <span class="bz-badge" :class="t.revoked ? 'is-bad' : 'is-ok'">
                    {{ t.revoked ? 'Dicabut' : 'Aktif' }}
                  </span>
                </td>
                <td class="bz-actions-col">
                  <div class="bz-actions">
                    <button v-if="!t.revoked" type="button" class="bz-btn is-stop"
                      :disabled="busy" @click="revoke(t)">Cabut</button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <form class="bz-form" @submit.prevent="createToken">
          <label class="form-label">Nama token
            <input v-model="tokenForm.name" class="form-input" required maxlength="80"
              placeholder="mis. home-assistant">
          </label>
          <label class="form-label">Kedaluwarsa (hari, 0 = tidak)
            <input v-model.number="tokenForm.expires_days" type="number" min="0" max="3650" class="form-input">
          </label>
          <div class="bz-form-actions">
            <button type="submit" class="btn btn-primary btn-sm" :disabled="busy">+ Buat token</button>
          </div>
        </form>
      </section>

      <!-- Pause / resume -->
      <section class="settings-section bz-settings-section">
        <div class="section-title">Pause Server</div>
        <p class="section-subtitle">
          Server yang di-pause tidak dievaluasi alert-nya dan tidak mengirim notifikasi
          extras (SMART/systemd/Docker) sampai di-resume atau masa pause habis.
        </p>
        <div v-if="!servers.length" class="empty-state">Tidak ada server.</div>
        <div v-else class="bz-table-wrap">
          <table class="bz-table">
            <thead><tr><th>Server</th><th>Status</th><th class="bz-hide-sm">Pause (menit, 0 = sampai resume)</th><th class="bz-actions-col">Aksi</th></tr></thead>
            <tbody>
              <tr v-for="s in servers" :key="s.id">
                <td>
                  <span class="bz-strong bz-truncate" :title="s.name || s.id">{{ s.name || s.id }}</span>
                  <div v-if="pausedMap[s.id]" class="bz-sub bz-warn-text">
                    {{ pausedMap[s.id].paused_until
                      ? 'pause s.d. ' + fmtDateTime(pausedMap[s.id].paused_until)
                      : 'pause sampai di-resume' }}
                    <span v-if="pausedMap[s.id].reason">· {{ pausedMap[s.id].reason }}</span>
                  </div>
                </td>
                <td>
                  <span class="bz-badge" :class="pausedMap[s.id] ? 'is-warn' : 'is-ok'">
                    {{ pausedMap[s.id] ? 'Paused' : 'Aktif' }}
                  </span>
                </td>
                <td class="bz-hide-sm">
                  <input v-if="!pausedMap[s.id]" v-model.number="pauseMinutes[s.id]"
                    type="number" min="0" max="43200" class="form-input bz-pause-min" placeholder="0">
                </td>
                <td class="bz-actions-col">
                  <div class="bz-actions">
                    <button v-if="!pausedMap[s.id]" type="button" class="bz-btn"
                      :disabled="busy" @click="pause(s)">Pause</button>
                    <button v-else type="button" class="bz-btn is-start"
                      :disabled="busy" @click="resume(s)">Resume</button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- Backup -->
      <section class="settings-section bz-settings-section">
        <div class="section-title">Backup &amp; Restore</div>
        <p class="section-subtitle">
          Export mengunduh JSON (server, settings tanpa secret, alert rules, channels
          tanpa secret, monitors, paused, users, token metadata, agregat history).
          Import menggabungkan alert rules/channels/monitors/paused/users dari file
          backup — baris yang sudah ada tidak ditimpa, channel terimpor dalam keadaan
          disabled karena secret tidak diekspor. Import server/settings tetap lewat
          fitur import lama di tab Settings.
        </p>
        <div class="bz-form">
          <label class="form-label">History agregat (hari)
            <input v-model.number="historyDays" type="number" min="0" max="3650" class="form-input">
          </label>
          <div class="bz-form-actions">
            <button type="button" class="btn btn-primary btn-sm" :disabled="busy" @click="exportNow">
              ⬇ Export backup JSON
            </button>
          </div>
          <label class="form-label">Import dari file backup
            <input type="file" accept="application/json,.json" class="form-input"
              @change="onImportFile">
          </label>
        </div>
        <div v-if="importResult" class="bz-note bz-note-ok">{{ importResult }}</div>
      </section>

      <!-- Users -->
      <section class="settings-section bz-settings-section">
        <div class="section-title">Users</div>
        <p class="section-subtitle">
          Fondasi multi-user saja — <b>login multi-user belum aktif</b>
          (<code>login_enabled: false</code>). Login tetap admin tunggal + passkey;
          user di sini belum bisa dipakai masuk.
        </p>
        <div v-if="!users.length" class="empty-state">Belum ada user.</div>
        <div v-else class="bz-table-wrap">
          <table class="bz-table">
            <thead><tr><th>Username</th><th class="bz-hide-sm">Role</th><th>Status</th><th class="bz-actions-col">Aksi</th></tr></thead>
            <tbody>
              <tr v-for="u in users" :key="u.id">
                <td>
                  <span class="bz-strong bz-truncate" :title="u.username">{{ u.username }}</span>
                  <div class="bz-sub">
                    {{ u.has_password ? 'password tersimpan' : 'tanpa password' }} · login belum aktif
                  </div>
                </td>
                <td class="bz-hide-sm">{{ u.role }}</td>
                <td>
                  <span class="bz-badge" :class="u.enabled ? 'is-ok' : ''">
                    {{ u.enabled ? 'Enabled' : 'Disabled' }}
                  </span>
                </td>
                <td class="bz-actions-col">
                  <div class="bz-actions">
                    <button type="button" class="bz-btn" @click="editUser(u)">Ubah</button>
                    <button type="button" class="bz-btn is-stop" :disabled="busy" @click="removeUser(u)">Hapus</button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <form class="bz-form" @submit.prevent="saveUser">
          <label class="form-label">Username
            <input v-model="userForm.username" class="form-input" required
              pattern="[a-z0-9._-]{3,64}" placeholder="a-z0-9._- (3-64)">
          </label>
          <label class="form-label">Role
            <select v-model="userForm.role" class="form-select">
              <option value="viewer">viewer</option>
              <option value="admin">admin</option>
            </select>
          </label>
          <label class="form-label">Password {{ userForm.id ? '(kosong = tetap)' : '(opsional, min. 8)' }}
            <input v-model="userForm.password" type="password" autocomplete="new-password"
              class="form-input" minlength="8">
          </label>
          <label class="bz-check bz-form-check">
            <input v-model="userForm.enabled" type="checkbox"> Enabled
          </label>
          <div class="bz-form-actions">
            <button type="submit" class="btn btn-primary btn-sm" :disabled="busy">
              {{ userForm.id ? 'Simpan user' : '+ Tambah user' }}
            </button>
            <button v-if="userForm.id" type="button" class="btn btn-sm" @click="resetUserForm">Batal</button>
          </div>
        </form>
      </section>
    </template>
  </div>
</template>

<script setup>
import { ref, computed, watch } from 'vue'
import { copyTextToClipboard } from '../../../utils/clipboard.js'
import {
  CHANNEL_TYPES, channelTypeMeta, fmtDateTime,
  fetchChannels, createChannel, updateChannel, deleteChannel, testChannel,
  fetchApiTokens, createApiToken, revokeApiToken,
  fetchPausedServers, pauseServer, resumeServer,
  fetchUsers, createUser, updateUser, deleteUser,
  downloadBackup, importBackup,
} from '../../../utils/beszel.js'

const props = defineProps({
  activeTab: { type: String, default: '' },
  servers: { type: Array, default: () => [] },
})

const loading = ref(false)
const loaded = ref(false)
const unauthorized = ref(false)
const busy = ref(false)
const error = ref('')
const msg = ref('')
const channels = ref([])
const legacy = ref(null)
const tokens = ref([])
const newToken = ref('')
const paused = ref([])
const pauseMinutes = ref({})
const users = ref([])
const historyDays = ref(30)
const importResult = ref('')

const blankChannel = () => ({ id: null, name: '', type: 'telegram', enabled: true, config: {} })
const channelForm = ref(blankChannel())
const tokenForm = ref({ name: '', expires_days: 0 })
const blankUser = () => ({ id: null, username: '', role: 'viewer', password: '', enabled: true })
const userForm = ref(blankUser())

const pausedMap = computed(() => {
  const map = {}
  for (const p of paused.value) map[p.server_id] = p
  return map
})

async function load() {
  loading.value = true
  const [ch, tk, ps, us] = await Promise.all([
    fetchChannels(), fetchApiTokens(), fetchPausedServers(), fetchUsers(),
  ])
  loading.value = false
  loaded.value = true
  unauthorized.value = [ch, tk, ps, us].some((r) => r.status === 401)
  if (unauthorized.value) return
  channels.value = ch.data?.channels || []
  legacy.value = ch.data?.legacy || null
  tokens.value = tk.data?.tokens || []
  paused.value = ps.data?.paused || []
  users.value = us.data?.users || []
  const firstError = [ch, tk, ps, us].find((r) => r.error)
  if (firstError) error.value = firstError.error
}

watch(() => props.activeTab, (tab) => {
  if (tab === 'beszel' && !loaded.value) load()
}, { immediate: true })
// Ganti site (multi-API) / refresh server di admin: muat ulang data panel.
watch(() => props.servers, () => {
  if (loaded.value && props.activeTab === 'beszel') load()
})

async function act(fn, okMsg, { reload = true } = {}) {
  busy.value = true
  error.value = ''; msg.value = ''
  const res = await fn()
  busy.value = false
  if (res.status === 401) { unauthorized.value = true; return res }
  if (res.error) { error.value = res.error; return res }
  if (okMsg) msg.value = okMsg
  if (reload) await load()
  return res
}

// --- channels ---
function resetChannelForm() { channelForm.value = blankChannel() }
function editChannel(c) {
  // Secret tidak dikembalikan API — form mulai kosong, kosong = tetap.
  channelForm.value = { id: c.id, name: c.name, type: c.type, enabled: c.enabled, config: {} }
}
async function saveChannel() {
  const config = {}
  for (const f of channelTypeMeta(channelForm.value.type).fields) {
    const v = channelForm.value.config[f.key]
    if (v != null && String(v).trim() !== '') config[f.key] = String(v).trim()
  }
  const payload = {
    name: channelForm.value.name.trim(), type: channelForm.value.type,
    enabled: channelForm.value.enabled, config,
  }
  const res = await act(
    () => channelForm.value.id
      ? updateChannel(channelForm.value.id, payload)
      : createChannel(payload),
    channelForm.value.id ? 'Channel diperbarui.' : 'Channel dibuat.')
  if (!res.error) resetChannelForm()
}
const toggleChannel = (c) => act(
  () => updateChannel(c.id, { name: c.name, type: c.type, enabled: !c.enabled, config: {} }),
  c.enabled ? 'Channel dinonaktifkan.' : 'Channel diaktifkan.')
const test = (c) => act(() => testChannel(c.id),
  `Pesan tes terkirim ke “${c.name}”.`, { reload: false })
function removeChannel(c) {
  if (!confirm(`Hapus channel “${c.name}”?`)) return
  act(() => deleteChannel(c.id), 'Channel dihapus.')
}

// --- tokens ---
async function createToken() {
  const res = await act(
    () => createApiToken({
      name: tokenForm.value.name.trim(),
      expires_days: Number(tokenForm.value.expires_days) || 0,
    }),
    'Token dibuat — salin sekarang.')
  if (!res.error && res.data?.token) {
    newToken.value = res.data.token
    tokenForm.value = { name: '', expires_days: 0 }
  }
}
async function copyToken() {
  const ok = await copyTextToClipboard(newToken.value).catch(() => false)
  msg.value = ok ? 'Token disalin.' : 'Gagal menyalin — salin manual.'
}
function revoke(t) {
  if (!confirm(`Cabut token “${t.name}”? Token langsung tidak bisa dipakai.`)) return
  act(() => revokeApiToken(t.id), 'Token dicabut.')
}

// --- pause ---
const pause = (s) => act(
  () => pauseServer(s.id, Number(pauseMinutes.value[s.id]) || 0),
  `Server “${s.name || s.id}” di-pause.`)
const resume = (s) => act(
  () => resumeServer(s.id), `Server “${s.name || s.id}” di-resume.`)

// --- backup ---
async function exportNow() {
  busy.value = true
  error.value = ''; msg.value = ''
  const res = await downloadBackup(Number(historyDays.value) || 0)
  busy.value = false
  if (res.status === 401) { unauthorized.value = true; return }
  if (res.error) { error.value = res.error; return }
  msg.value = 'Backup diunduh (cfsm-backup.json).'
}
async function onImportFile(event) {
  const file = event.target.files?.[0]
  event.target.value = ''
  if (!file) return
  importResult.value = ''
  let parsed
  try {
    parsed = JSON.parse(await file.text())
  } catch {
    error.value = 'File bukan JSON yang valid.'
    return
  }
  if (!confirm('Import backup ini? Baris yang sudah ada tidak ditimpa; channel terimpor disabled.')) return
  const res = await act(() => importBackup(parsed), '')
  if (!res.error && res.data?.imported) {
    const c = res.data.imported
    importResult.value =
      `Terimpor: ${c.alert_rules} alert rule, ${c.notification_channels} channel (disabled), ` +
      `${c.service_monitors} monitor, ${c.paused_servers} paused, ${c.users} user; ` +
      `${c.skipped} dilewati. ${res.data.note || ''}`
  }
}

// --- users ---
function resetUserForm() { userForm.value = blankUser() }
function editUser(u) {
  userForm.value = { id: u.id, username: u.username, role: u.role, password: '', enabled: u.enabled }
}
async function saveUser() {
  const payload = {
    username: userForm.value.username.trim().toLowerCase(),
    role: userForm.value.role, enabled: userForm.value.enabled,
  }
  if (userForm.value.password) payload.password = userForm.value.password
  const res = await act(
    () => userForm.value.id ? updateUser(userForm.value.id, payload) : createUser(payload),
    userForm.value.id ? 'User diperbarui.' : 'User dibuat (login multi-user belum aktif).')
  if (!res.error) resetUserForm()
}
function removeUser(u) {
  if (!confirm(`Hapus user “${u.username}”?`)) return
  act(() => deleteUser(u.id), 'User dihapus.')
}
</script>
