<template>
  <div v-if="open" class="bz-palette-overlay" @click.self="close">
    <div class="bz-palette" role="dialog" aria-modal="true" aria-label="Command palette">
      <input ref="inputRef" v-model="query" class="bz-palette-input" type="text"
        placeholder="Cari server, container, disk, halaman…"
        @keydown.down.prevent="move(1)" @keydown.up.prevent="move(-1)"
        @keydown.enter.prevent="choose(active)" @keydown.esc.prevent="close">
      <div v-if="loading" class="bz-palette-empty">Memuat…</div>
      <div v-else-if="!results.length" class="bz-palette-empty">Tidak ada hasil.</div>
      <ul v-else class="bz-palette-list" role="listbox">
        <li v-for="(item, i) in results" :key="item.key"
          class="bz-palette-item" :class="{ active: i === active }"
          role="option" :aria-selected="i === active"
          @mouseenter="active = i" @click="choose(i)">
          <span class="bz-palette-kind">{{ item.kind }}</span>
          <span class="bz-palette-label bz-truncate">{{ item.label }}</span>
          <span class="bz-palette-hint bz-truncate">{{ item.hint }}</span>
        </li>
      </ul>
      <div class="bz-palette-foot">↑↓ navigasi · Enter buka · Esc tutup</div>
    </div>
  </div>
</template>

<script setup>
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { useRouter } from 'vue-router'
import { fetchExtrasMap, flattenContainers, flattenDisks, isContainerUp } from '../utils/extras.js'
import { http } from '../utils/http'

const router = useRouter()
const open = ref(false)
const loading = ref(false)
const query = ref('')
const active = ref(0)
const inputRef = ref(null)
const items = ref([])
let serversCache = null
let serversCacheAt = 0

const PAGES = [
  { key: 'p-home', kind: 'Halaman', label: 'Systems (Dashboard)', hint: '/', to: '/' },
  { key: 'p-containers', kind: 'Halaman', label: 'Containers', hint: '/containers', to: '/containers' },
  { key: 'p-smart', kind: 'Halaman', label: 'S.M.A.R.T.', hint: '/smart', to: '/smart' },
  { key: 'p-alerts', kind: 'Halaman', label: 'Alerts', hint: '/alerts', to: '/alerts' },
  { key: 'p-services', kind: 'Halaman', label: 'Layanan / Network Monitors', hint: '/services', to: '/services' },
  { key: 'p-admin', kind: 'Halaman', label: 'Admin / Settings', hint: '/admin', to: '/admin' },
  { key: 'p-add', kind: 'Aksi', label: 'Tambah sistem (Add System)', hint: 'dialog', action: 'add-system' }
]

const results = computed(() => {
  const q = query.value.trim().toLowerCase()
  const list = q
    ? items.value.filter(i => `${i.kind} ${i.label} ${i.hint}`.toLowerCase().includes(q))
    : items.value
  return list.slice(0, 40)
})
watch(results, () => { active.value = 0 })

async function loadItems() {
  loading.value = true
  const out = [...PAGES]
  try {
    // Server: cache 30 dtk di memori, hanya diambil saat palette dibuka.
    if (!serversCache || Date.now() - serversCacheAt > 30000) {
      const res = await http.get('/api/servers', { autoRedirect: false })
      serversCache = res?.data?.servers || []
      serversCacheAt = Date.now()
    }
    for (const s of serversCache) {
      if (!s?.id) continue
      out.push({ key: 's-' + s.id, kind: 'Server', label: s.name || s.id,
        hint: [s.os, s.region].filter(Boolean).join(' · '), to: '/server/' + s.id })
    }
  } catch { /* halaman tetap bisa dicari */ }
  const map = await fetchExtrasMap() // cache bersama dashboard, tanpa polling
  for (const c of flattenContainers(map)) {
    out.push({ key: `c-${c.serverId}/${c.name}`, kind: 'Container', label: c.name,
      hint: `${c.serverName} · ${isContainerUp(c) ? 'berjalan' : 'berhenti'}${c.health ? ' · ' + c.health : ''}`,
      to: { path: '/containers', query: { q: c.name } } })
  }
  for (const d of flattenDisks(map)) {
    out.push({ key: `d-${d.serverId}/${d.device}`, kind: 'Disk',
      label: `${d.device}${d.model ? ' — ' + d.model : ''}`,
      hint: `${d.serverName} · ${d.healthy ? 'sehat' : 'GAGAL'}${d.temp_c != null ? ' · ' + d.temp_c + '°C' : ''}`,
      to: { path: '/smart', query: { q: d.device } } })
  }
  items.value = out
  loading.value = false
}

async function show() {
  open.value = true
  query.value = ''
  active.value = 0
  await nextTick()
  inputRef.value?.focus()
  loadItems()
}
function close() { open.value = false }
function move(delta) {
  if (!results.value.length) return
  active.value = (active.value + delta + results.value.length) % results.value.length
}
function choose(i) {
  const item = results.value[i]
  if (!item) return
  close()
  if (item.action === 'add-system') {
    window.dispatchEvent(new CustomEvent('cfsm:add-system'))
  } else if (item.to) {
    router.push(item.to)
  }
}

function onKeydown(e) {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    open.value ? close() : show()
  }
}
function onOpenEvent() { show() }

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('cfsm:command-palette', onOpenEvent)
})
onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('cfsm:command-palette', onOpenEvent)
})
</script>
