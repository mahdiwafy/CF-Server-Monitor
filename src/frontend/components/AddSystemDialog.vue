<template>
  <div v-if="open" class="modal-overlay active" @click.self="close">
    <div class="modal-dialog bz-add-dialog" role="dialog" aria-modal="true" aria-label="Add System">
      <div class="modal-header">
        <div class="modal-title">Add System</div>
        <button class="modal-close" @click="close" aria-label="Tutup">✕</button>
      </div>

      <div v-if="loading" class="bz-note">Memuat pengaturan admin…</div>
      <div v-else-if="!isAdmin" class="bz-note">
        Menambah sistem butuh login admin.
        <a href="/admin#/admin">Login admin</a> lalu buka dialog ini lagi.
      </div>
      <template v-else>
        <div class="view-toggle bz-add-modes" role="tablist">
          <button type="button" class="toggle-btn" :class="{ active: mode === 'auto' }"
            @click="mode = 'auto'">Auto-join</button>
          <button type="button" class="toggle-btn" :class="{ active: mode === 'manual' }"
            @click="mode = 'manual'">Manual</button>
        </div>

        <div v-if="mode === 'auto' && !autoDiscovery" class="bz-note bz-note-warn">
          Auto-discovery belum aktif di pengaturan admin — aktifkan dulu di
          Admin → Settings, atau pakai mode Manual.
        </div>

        <div class="bz-add-form">
          <label class="form-label">Nama sistem
            <input v-model="name" class="form-input" placeholder="mis. ubuntu-server">
          </label>
          <label v-if="mode === 'manual'" class="form-label">Grup (opsional)
            <input v-model="group" class="form-input" placeholder="Default">
          </label>
          <label class="form-label">OS target
            <select v-model="targetOs" class="form-select">
              <option value="linux">Linux</option>
              <option value="windows">Windows</option>
              <option v-if="mode === 'manual'" value="docker">Docker</option>
              <option v-if="mode === 'manual'" value="mac">macOS</option>
            </select>
          </label>
          <label v-if="targetOs === 'linux'" class="form-label">Mode install
            <select v-model="installMode" class="form-select">
              <option value="current-user">User saat ini</option>
              <option value="cfsm-user">User khusus cfsm (systemd)</option>
            </select>
          </label>
          <label class="bz-check">
            <input v-model="autoUpdate" type="checkbox"> Auto-update agent
          </label>
        </div>

        <button v-if="mode === 'manual' && !createdId" type="button" class="btn btn-primary"
          :disabled="busy || !name.trim()" @click="createServer">
          {{ busy ? 'Membuat…' : 'Buat server & tampilkan perintah install' }}
        </button>
        <div v-if="createdId" class="bz-note bz-note-ok">
          Server “{{ name }}” dibuat. Jalankan perintah ini di mesin target:
        </div>
        <div v-if="mode === 'auto' && autoDiscovery" class="bz-note">
          Jalankan perintah ini di mesin target — server akan muncul otomatis
          di dashboard (maks ±2 menit).
        </div>

        <template v-if="command">
          <textarea ref="cmdRef" class="form-textarea bz-cmd-text" readonly rows="4"
            :value="command" @focus="$event.target.select()"></textarea>
          <div class="modal-footer">
            <button type="button" class="btn" @click="close">Tutup</button>
            <button type="button" class="btn btn-primary" @click="copy">
              {{ copied ? 'Tersalin ✓' : 'Copy perintah' }}
            </button>
          </div>
        </template>
        <div v-if="error" class="bz-note bz-note-bad">{{ error }}</div>
      </template>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { adminApi } from '../utils/api.js'
import { isAdminLoggedIn } from '../utils/http'
import { getApiBases } from '../utils/config.js'
import { buildAutoDiscoveryInstallCommand, buildCustomInstallCommand } from '../utils/install-command.js'
import { copyTextToClipboard } from '../utils/clipboard.js'
import { useTranslation } from '../utils/i18n'

const trans = useTranslation()
const open = ref(false)
const loading = ref(false)
const isAdmin = ref(false)
const mode = ref('auto')
const name = ref('')
const group = ref('')
const targetOs = ref('linux')
const installMode = ref('current-user')
const autoUpdate = ref(false)
const apiSecret = ref('')
const autoDiscovery = ref(false)
const ua = ref('')
const createdId = ref('')
const busy = ref(false)
const error = ref('')
const copied = ref(false)
const cmdRef = ref(null)

const host = computed(() => getApiBases()[0] || window.location.origin)
const command = computed(() => {
  if (!apiSecret.value) return ''
  if (mode.value === 'auto') {
    if (!autoDiscovery.value) return ''
    return buildAutoDiscoveryInstallCommand({
      host: host.value, targetOs: targetOs.value, installMode: installMode.value,
      name: name.value, autoUpdate: autoUpdate.value,
      secret: apiSecret.value, ua: ua.value, trans: trans.value
    })
  }
  if (!createdId.value) return ''
  return buildCustomInstallCommand({
    host: host.value, targetOs: targetOs.value, installMode: installMode.value,
    autoUpdate: autoUpdate.value, serverId: createdId.value,
    secret: apiSecret.value, ua: ua.value, trans: trans.value
  })
})

async function show() {
  open.value = true
  error.value = ''
  copied.value = false
  isAdmin.value = isAdminLoggedIn()
  if (!isAdmin.value) return
  loading.value = true
  const res = await adminApi({ action: 'get_settings' })
  loading.value = false
  if (res.error || !res.data) {
    isAdmin.value = false
    return
  }
  apiSecret.value = res.data.api_secret || ''
  autoDiscovery.value = res.data.settings?.auto_discovery === true ||
    res.data.settings?.auto_discovery === 'true'
  const rawUa = String(res.data.settings?.ua ?? '').trim()
  ua.value = rawUa && rawUa !== 'cfsm' ? rawUa : ''
  if (!autoDiscovery.value) mode.value = 'manual'
}
function close() { open.value = false }

async function createServer() {
  busy.value = true
  error.value = ''
  const res = await adminApi({ action: 'add', name: name.value.trim(), server_group: group.value.trim() })
  if (res.error) {
    error.value = res.error
    busy.value = false
    return
  }
  // Respons add tidak membawa id; ambil dari list (nama sama, terbaru).
  const list = await adminApi({ action: 'list' })
  const matches = (list.data?.servers || []).filter(s => s.name === name.value.trim())
  const found = matches[matches.length - 1]
  busy.value = false
  if (!found?.id) {
    error.value = 'Server dibuat, tapi ID-nya tidak ditemukan di daftar — buka Admin untuk perintah install.'
    return
  }
  createdId.value = String(found.id)
}

async function copy() {
  if (await copyTextToClipboard(command.value)) {
    copied.value = true
    setTimeout(() => { copied.value = false }, 1500)
  } else {
    cmdRef.value?.focus()
    cmdRef.value?.select()
    error.value = 'Copy otomatis butuh HTTPS — perintah sudah dipilih, tekan Ctrl+C.'
  }
}

function onOpenEvent() { show() }
function onKeydown(e) { if (e.key === 'Escape' && open.value) close() }
onMounted(() => {
  window.addEventListener('cfsm:add-system', onOpenEvent)
  window.addEventListener('keydown', onKeydown)
})
onUnmounted(() => {
  window.removeEventListener('cfsm:add-system', onOpenEvent)
  window.removeEventListener('keydown', onKeydown)
})
</script>
