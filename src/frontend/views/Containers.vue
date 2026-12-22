<template>
  <div class="container">
    <TerminalHeader title="Containers" />
    <div class="nav-bar">
      <router-link to="/" class="back-btn">‹ {{ trans.back || 'Kembali' }}</router-link>
      <router-link to="/smart" class="back-btn">S.M.A.R.T.</router-link>
      <button type="button" class="back-btn bz-ml-auto" :disabled="loading" @click="load(true)">↻ Refresh</button>
    </div>

    <div class="host-card">
      <div class="host-card-header">
        <div class="host-name">Containers <span class="bz-count">[{{ filtered.length }}]</span></div>
        <span class="status-badge">
          <span class="pulse-dot" :class="{ online: downCount === 0, offline: downCount > 0 }"></span>
          <span>{{ upCount }} berjalan · {{ downCount }} berhenti</span>
        </span>
        <input v-model="query" class="form-input bz-search" type="search"
          placeholder="Cari container / server…" aria-label="Cari container">
      </div>

      <div v-if="loading" class="loading-state">
        <div class="loading-spinner"></div>
        <div class="loading-text">{{ trans.loading || 'Memuat…' }}</div>
      </div>
      <template v-else>
        <div v-if="error" class="bz-note bz-note-bad">{{ error }}</div>
        <div v-if="!isAdmin" class="bz-note">
          Kontrol start/stop/restart butuh login admin.
          <a href="/admin#/admin">Login admin</a>
        </div>
        <div v-if="!filtered.length" class="empty-state">
          {{ rows.length ? 'Tidak ada container yang cocok.' :
             'Belum ada data container — collector extras belum terpasang/aktif di server mana pun.' }}
        </div>
        <div v-else class="bz-table-wrap">
          <table class="bz-table">
            <thead>
              <tr>
                <th>Container</th><th class="bz-hide-sm">Server</th><th>Status</th>
                <th class="bz-hide-md">Health</th><th>CPU</th>
                <th class="bz-hide-sm">Memori</th><th class="bz-actions-col">Aksi</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="c in filtered" :key="c.serverId + '/' + c.name">
                <td>
                  <span class="pulse-dot bz-dot" :class="{ online: isContainerUp(c), offline: !isContainerUp(c) }"></span>
                  <span class="bz-strong bz-truncate" :title="c.name">{{ c.name }}</span>
                  <div class="bz-sub bz-truncate" :title="c.image || c.status">{{ c.image || c.status || '-' }}</div>
                  <div v-if="cmdFor(c)" class="bz-cmd" :class="cmdClass(cmdFor(c).status)">
                    {{ cmdFor(c).action }}: {{ cmdStatusLabel(cmdFor(c).status) }}
                    <span v-if="cmdFor(c).result" :title="String(cmdFor(c).result)">— {{ cmdFor(c).result }}</span>
                  </div>
                </td>
                <td class="bz-hide-sm">
                  <router-link :to="'/server/' + c.serverId" class="bz-link bz-truncate" :title="c.serverName">
                    {{ c.serverName }}
                  </router-link>
                  <div v-if="c.stale" class="bz-sub bz-warn-text">collector basi</div>
                </td>
                <td>
                  <span class="bz-badge" :class="isContainerUp(c) ? 'is-ok' : 'is-bad'">
                    {{ isContainerUp(c) ? 'Berjalan' : 'Berhenti' }}
                  </span>
                  <div class="bz-sub bz-truncate" :title="c.status">{{ c.status || '-' }}</div>
                </td>
                <td class="bz-hide-md">
                  <span v-if="c.health" class="bz-badge" :class="healthClass(c.health)">{{ c.health }}</span>
                  <span v-else class="bz-sub">-</span>
                </td>
                <td class="bz-num">{{ fmtNum(c.cpu_pct) }}%</td>
                <td class="bz-hide-sm bz-num">
                  {{ c.mem || '-' }}<span v-if="c.mem_pct != null" class="bz-sub"> ({{ fmtNum(c.mem_pct) }}%)</span>
                </td>
                <td class="bz-actions-col">
                  <div class="bz-actions">
                    <button v-if="!isContainerUp(c)" type="button" class="bz-btn is-start"
                      :disabled="!canControl(c)" @click="run(c, 'start')">Start</button>
                    <template v-else>
                      <button type="button" class="bz-btn is-stop"
                        :disabled="!canControl(c)" @click="run(c, 'stop')">Stop</button>
                      <button type="button" class="bz-btn"
                        :disabled="!canControl(c)" @click="run(c, 'restart')">Restart</button>
                    </template>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
    </div>
    <Footer />
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { useRoute } from 'vue-router'
import TerminalHeader from '../components/TerminalHeader.vue'
import Footer from '../components/Footer.vue'
import {
  fetchExtrasMap, flattenContainers, isContainerUp, fmtNum,
  postDockerCommand, fetchDockerCommands, cmdStatusLabel, cmdClass, isCmdFinished
} from '../utils/extras.js'
import { isAdminLoggedIn } from '../utils/http'
import { useTranslation } from '../utils/i18n'

const trans = useTranslation()
const route = useRoute()
const loading = ref(true)
const rows = ref([])
const query = ref(String(route.query.q || ''))
const error = ref('')
const isAdmin = ref(isAdminLoggedIn())
const commands = ref({}) // "serverId/name" -> command (lokal, dari aksi sesi ini)
const timers = new Map()

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return rows.value
  return rows.value.filter(c =>
    [c.name, c.serverName, c.image, c.status, c.health]
      .some(v => String(v || '').toLowerCase().includes(q)))
})
const upCount = computed(() => rows.value.filter(isContainerUp).length)
const downCount = computed(() => rows.value.length - upCount.value)
const healthClass = (h) => h === 'healthy' ? 'is-ok' : h === 'unhealthy' ? 'is-bad' : 'is-warn'
const keyOf = (c) => `${c.serverId}/${c.name}`
const cmdFor = (c) => commands.value[keyOf(c)] || null
const canControl = (c) => isAdmin.value && !c.stale &&
  !(cmdFor(c) && !isCmdFinished(cmdFor(c)))

async function load(force = false) {
  loading.value = true
  const map = await fetchExtrasMap(force)
  rows.value = flattenContainers(map)
  loading.value = false
}

// Poll status hanya untuk server yang baru diberi perintah, maks 90 dtk.
function pollCommand(serverId, containerName, commandId) {
  const key = `${serverId}/${containerName}`
  clearInterval(timers.get(key))
  const deadline = Date.now() + 90 * 1000
  timers.set(key, setInterval(async () => {
    const res = await fetchDockerCommands(serverId).catch(() => null)
    const cmd = res?.commands?.find(c => String(c.id) === String(commandId)) ||
      res?.commands?.find(c => c.container === containerName)
    if (cmd) commands.value = { ...commands.value, [key]: cmd }
    if ((cmd && isCmdFinished(cmd)) || Date.now() > deadline) {
      clearInterval(timers.get(key)); timers.delete(key)
      if (cmd && isCmdFinished(cmd)) load(true)
    }
  }, 3000))
}

async function run(c, action) {
  error.value = ''
  const verb = { start: 'menyalakan (start)', stop: 'mematikan (stop)', restart: 'me-restart' }[action]
  if (!window.confirm(`Yakin ${verb} container "${c.name}" di ${c.serverName}?`)) return
  const res = await postDockerCommand(c.serverId, c.name, action)
  if (res.status === 401) {
    isAdmin.value = false
    error.value = 'Belum login admin — login admin dulu untuk mengontrol Docker.'
    return
  }
  if (res.error || !(res.data?.ok ?? res.data?.id)) {
    error.value = res.error || 'Gagal mengirim perintah ke server.'
    return
  }
  commands.value = { ...commands.value, [keyOf(c)]:
    res.data.command || { id: res.data.id, action, status: 'pending', container: c.name } }
  pollCommand(c.serverId, c.name, res.data.id)
}

onMounted(() => load())
onUnmounted(() => { for (const t of timers.values()) clearInterval(t) })
</script>
