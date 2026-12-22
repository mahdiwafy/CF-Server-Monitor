<template>
  <div class="extras-sections">
    <!-- 1. Docker -->
    <section v-if="show('docker')" class="chart-card full-width">
      <div class="chart-card-header">
        <span class="chart-title"><span class="chart-title-icon">▸</span> Docker</span>
        <span class="chart-current-value">{{ containers.length }} container</span>
      </div>
      <div class="extras-body">
        <div v-if="loading" class="extras-empty">Memuat…</div>
        <div v-else-if="!extras" class="extras-empty">
          Belum ada data collector untuk server ini — collector belum terpasang/tidak aktif, jadi Docker tidak bisa dikontrol dari sini.
        </div>
        <template v-else>
          <div v-if="isStale" class="extras-note extras-note-warn">
            Data collector basi (terakhir {{ updatedText }}) — collector belum terpasang/tidak aktif, tombol kontrol dinonaktifkan.
          </div>
          <div v-if="dockerError" class="extras-note extras-note-bad">{{ dockerError }}</div>
          <div v-if="!containers.length" class="extras-empty">Tidak ada container.</div>
          <div v-else class="extras-grid">
            <article v-for="c in containers" :key="c.name" class="extras-item">
              <div class="extras-row">
                <span class="extras-name" :title="c.name">{{ c.name }}</span>
                <span class="extras-badge" :class="isUp(c) ? 'is-ok' : 'is-bad'">{{ isUp(c) ? 'Berjalan' : 'Berhenti' }}</span>
                <span v-if="c.health" class="extras-badge" :class="healthClass(c.health)">{{ c.health }}</span>
              </div>
              <div class="extras-sub" :title="c.status">{{ c.status || '-' }}</div>
              <div class="extras-metrics">
                <span>CPU <b>{{ fmtNum(c.cpu_pct) }}%</b></span>
                <span>RAM <b>{{ c.mem || '-' }}</b><template v-if="c.mem_pct != null"> ({{ fmtNum(c.mem_pct) }}%)</template></span>
              </div>
              <div class="extras-actions">
                <button v-if="!isUp(c)" type="button" class="extras-btn is-start"
                  :disabled="!canControl" @click="runCommand(c, 'start')">Start</button>
                <template v-else>
                  <button type="button" class="extras-btn is-stop"
                    :disabled="!canControl" @click="runCommand(c, 'stop')">Stop</button>
                  <button type="button" class="extras-btn"
                    :disabled="!canControl" @click="runCommand(c, 'restart')">Restart</button>
                </template>
              </div>
              <div v-if="commandFor(c.name)" class="extras-cmd" :class="cmdClass(commandFor(c.name).status)">
                {{ actionLabel(commandFor(c.name).action) }}: {{ cmdStatusLabel(commandFor(c.name).status) }}
                <span v-if="commandFor(c.name).result" class="extras-cmd-result" :title="String(commandFor(c.name).result)">
                  — {{ commandFor(c.name).result }}
                </span>
              </div>
            </article>
          </div>
          <div v-if="recentCommands.length" class="extras-history">
            <div class="extras-subtitle">Riwayat perintah terakhir</div>
            <div v-for="cmd in recentCommands" :key="cmd.id" class="extras-history-row">
              <span class="extras-name" :title="cmd.container">{{ cmd.container }}</span>
              <span>{{ actionLabel(cmd.action) }}</span>
              <span class="extras-badge" :class="cmdClass(cmd.status)">{{ cmdStatusLabel(cmd.status) }}</span>
              <span class="extras-sub">{{ fmtTime(cmd.finished_at || cmd.requested_at) }}</span>
              <span v-if="cmd.result" class="extras-cmd-result" :title="String(cmd.result)">{{ cmd.result }}</span>
            </div>
          </div>
        </template>
      </div>
    </section>

    <!-- 2. Top Proses -->
    <section v-if="show('processes') && extras && (topCpu.length || topMem.length)" class="chart-card full-width">
      <div class="chart-card-header">
        <span class="chart-title"><span class="chart-title-icon">▸</span> Top Proses</span>
        <span class="chart-current-value">{{ extras.process_count || 0 }} proses</span>
      </div>
      <div class="extras-body extras-two-col">
        <div class="extras-col">
          <div class="extras-subtitle">CPU terbanyak</div>
          <div v-for="p in topCpu" :key="'c' + p.pid" class="extras-bar-row">
            <div class="extras-row">
              <span class="extras-name" :title="p.name">{{ p.name }} <small class="extras-sub">pid {{ p.pid }}</small></span>
              <b>{{ fmtNum(p.cpu_pct) }}%</b>
            </div>
            <div class="extras-bar"><span :style="{ width: barPct(p.cpu_pct, maxCpu) + '%' }"></span></div>
            <div class="extras-sub">RAM {{ fmtNum(p.rss_mb) }} MB<template v-if="p.mem_pct != null"> ({{ fmtNum(p.mem_pct) }}%)</template></div>
          </div>
          <div v-if="!topCpu.length" class="extras-empty">Tidak ada data</div>
        </div>
        <div class="extras-col">
          <div class="extras-subtitle">RAM terbanyak</div>
          <div v-for="p in topMem" :key="'m' + p.pid" class="extras-bar-row">
            <div class="extras-row">
              <span class="extras-name" :title="p.name">{{ p.name }} <small class="extras-sub">pid {{ p.pid }}</small></span>
              <b>{{ fmtNum(p.rss_mb) }} MB</b>
            </div>
            <div class="extras-bar"><span :style="{ width: barPct(p.rss_mb, maxMem) + '%' }"></span></div>
            <div class="extras-sub"><template v-if="p.mem_pct != null">{{ fmtNum(p.mem_pct) }}% RAM · </template>CPU {{ fmtNum(p.cpu_pct) }}%</div>
          </div>
          <div v-if="!topMem.length" class="extras-empty">Tidak ada data</div>
        </div>
      </div>
    </section>

    <!-- 3. Koneksi -->
    <section v-if="show('connections') && extras && connections" class="chart-card full-width">
      <div class="chart-card-header">
        <span class="chart-title"><span class="chart-title-icon">▸</span> Koneksi</span>
      </div>
      <div class="extras-body">
        <div class="extras-total">{{ connections.total ?? 0 }} <small>koneksi total</small></div>
        <div class="extras-chips">
          <span v-for="s in stateChips" :key="s.state" class="extras-badge is-neutral" :title="s.state">
            {{ s.label }}: <b>{{ s.count }}</b>
          </span>
        </div>
        <div class="extras-two-col">
          <div class="extras-col">
            <div class="extras-subtitle">Proses dengan koneksi terbanyak</div>
            <div v-for="c in connTopProcess" :key="c.name" class="extras-bar-row">
              <div class="extras-row">
                <span class="extras-name" :title="c.name">{{ c.name }}</span><b>{{ c.count }}</b>
              </div>
              <div class="extras-bar"><span :style="{ width: barPct(c.count, maxConnProcess) + '%' }"></span></div>
            </div>
            <div v-if="!connTopProcess.length" class="extras-empty">Tidak ada data</div>
          </div>
          <div class="extras-col">
            <div class="extras-subtitle">Remote terbanyak</div>
            <div v-for="c in connTopRemote" :key="c.remote" class="extras-bar-row">
              <div class="extras-row">
                <span class="extras-name" :title="c.remote">{{ c.remote }}</span><b>{{ c.count }}</b>
              </div>
              <div class="extras-bar"><span :style="{ width: barPct(c.count, maxConnRemote) + '%' }"></span></div>
            </div>
            <div v-if="!connTopRemote.length" class="extras-empty">Tidak ada data</div>
          </div>
        </div>
      </div>
    </section>

    <!-- 4. SMART -->
    <section v-if="show('smart') && extras" class="chart-card full-width">
      <div class="chart-card-header">
        <span class="chart-title"><span class="chart-title-icon">▸</span> SMART Disk</span>
        <span class="extras-sub">Update: {{ updatedText }}</span>
      </div>
      <div class="extras-body">
        <div v-if="!smart.length" class="extras-empty">Tidak ada data SMART.</div>
        <div v-else class="extras-grid">
          <article v-for="d in smart" :key="d.device" class="extras-item">
            <button type="button" class="extras-disk-head" @click="toggleDisk(d.device)"
              :aria-expanded="openDisk === d.device">
              <span class="extras-row">
                <span class="extras-name" :title="diskTitle(d)">{{ d.device }}</span>
                <span class="extras-badge" :class="d.healthy ? 'is-ok' : 'is-bad'">
                  {{ d.healthy ? 'Sehat' : 'GAGAL' }}
                </span>
                <span class="extras-sub">{{ openDisk === d.device ? '▾ tutup' : '▸ detail' }}</span>
              </span>
              <span v-if="d.model" class="extras-sub extras-truncate" :title="d.model">{{ d.model }}</span>
              <span class="extras-metrics">
                <span v-if="d.temp_c != null">Suhu <b>{{ d.temp_c }}°C</b></span>
                <span v-if="wearOf(d) != null">Wear <b>{{ fmtNum(wearOf(d)) }}%</b></span>
                <span v-if="d.power_on_hours != null">Power-on <b>{{ d.power_on_hours }} jam</b></span>
                <span v-if="d.capacity_gb != null">Kapasitas <b>{{ fmtNum(d.capacity_gb) }} GB</b></span>
              </span>
            </button>

            <div v-if="openDisk === d.device" class="extras-disk-detail">
              <div class="extras-metrics">
                <span v-if="d.interface">Interface <b>{{ d.interface }}</b></span>
                <span v-if="d.firmware">Firmware <b>{{ d.firmware }}</b></span>
                <span v-if="d.serial">Serial <b :title="d.serial">{{ d.serial }}</b></span>
                <span v-if="d.reallocated != null">Reallocated <b :class="{ 'is-bad-text': num(d.reallocated) > 0 }">{{ d.reallocated }}</b></span>
                <span v-if="d.pending != null">Pending <b :class="{ 'is-bad-text': num(d.pending) > 0 }">{{ d.pending }}</b></span>
              </div>

              <template v-for="series in historySeries(d)" :key="series.key">
                <div class="extras-spark">
                  <div class="extras-row">
                    <span class="extras-subtitle">{{ series.label }}</span>
                    <span class="extras-sub">min {{ fmtNum(series.min) }}{{ series.unit }} · maks {{ fmtNum(series.max) }}{{ series.unit }}</span>
                  </div>
                  <svg class="extras-spark-svg" viewBox="0 0 100 28" preserveAspectRatio="none" aria-hidden="true">
                    <polygon :points="`0,28 ${series.points} 100,28`" fill="hsl(220 70% 50%)" fill-opacity="0.35" stroke="none" />
                    <polyline :points="series.points" fill="none" stroke="hsl(220 70% 50%)" stroke-width="1" vector-effect="non-scaling-stroke" />
                  </svg>
                </div>
              </template>

              <div v-if="d.attributes?.length" class="extras-attrs">
                <div class="extras-subtitle">Atribut SMART</div>
                <div v-for="a in d.attributes" :key="a.id + '-' + a.name"
                  class="extras-attr" :class="{ 'is-danger': isDangerAttr(a) }">
                  <div class="extras-row">
                    <span class="extras-name" :title="a.name"><small class="extras-sub">#{{ a.id }}</small> {{ a.name }}</span>
                    <b :title="String(a.raw ?? '-')">{{ a.raw ?? '-' }}</b>
                  </div>
                  <div class="extras-sub">
                    value {{ a.value ?? '-' }} · worst {{ a.worst ?? '-' }} · thresh {{ a.thresh ?? '-' }} · raw {{ a.raw ?? '-' }}
                  </div>
                </div>
              </div>
              <div v-else class="extras-empty">Atribut SMART tidak tersedia dari collector.</div>
            </div>
          </article>
        </div>
      </div>
    </section>

    <!-- 5. Detail Sistem -->
    <section v-if="show('system') && extras && hasSystemDetail" class="chart-card full-width">
      <div class="chart-card-header">
        <span class="chart-title"><span class="chart-title-icon">▸</span> Detail Sistem</span>
        <span class="chart-current-value">uptime {{ uptimeText }}</span>
      </div>
      <div class="extras-body extras-groups">
        <div v-if="cpuCores.length" class="extras-group">
          <div class="extras-subtitle">CPU per-core</div>
          <div class="extras-cores">
            <div v-for="(v, i) in cpuCores" :key="i" class="extras-core">
              <div class="extras-row"><span class="extras-sub">core{{ i }}</span><b>{{ fmtNum(v) }}%</b></div>
              <div class="extras-bar"><span :style="{ width: clampPct(v) + '%' }"></span></div>
            </div>
          </div>
        </div>

        <div v-if="temperatures.length" class="extras-group">
          <div class="extras-subtitle">Suhu</div>
          <div class="extras-chips">
            <span v-for="t in temperatures" :key="t.sensor" class="extras-badge is-neutral" :title="t.sensor">
              {{ t.sensor }}: <b>{{ t.temp_c }}°C</b>
            </span>
          </div>
        </div>

        <div v-if="mem" class="extras-group">
          <div class="extras-subtitle">Memori</div>
          <div class="extras-row">
            <span>Terpakai <b>{{ fmtMb(mem.used) }}</b> dari {{ fmtMb(mem.total) }}</span>
            <b>{{ fmtNum(mem.pct) }}%</b>
          </div>
          <div class="extras-bar"><span :style="{ width: clampPct(mem.pct) + '%' }"></span></div>
          <div class="extras-sub">
            Tersedia {{ fmtMb(mem.available) }}<template v-if="mem.cached != null"> · cache {{ fmtMb(mem.cached) }}</template><template v-if="mem.buffers != null"> · buffers {{ fmtMb(mem.buffers) }}</template><template v-if="mem.swapTotal"> · swap {{ fmtMb(mem.swapTotal) }}</template>
          </div>
        </div>

        <div v-if="mounts.length" class="extras-group">
          <div class="extras-subtitle">Penyimpanan</div>
          <div v-for="m in mounts" :key="m.mount" class="extras-bar-row">
            <div class="extras-row">
              <span class="extras-name" :title="m.mount">{{ m.mount }}</span>
              <b>{{ fmtNum(m.used_pct) }}%</b>
            </div>
            <div class="extras-bar"><span :style="{ width: clampPct(m.used_pct) + '%' }"></span></div>
            <div class="extras-sub">
              <template v-if="m.used_gb != null">{{ fmtNum(m.used_gb) }} GB terpakai dari </template>{{ fmtNum(m.size_gb) }} GB<template v-if="m.avail_gb != null"> · sisa {{ fmtNum(m.avail_gb) }} GB</template>
            </div>
          </div>
        </div>

        <div v-if="interfaces.length" class="extras-group">
          <div class="extras-subtitle">Jaringan</div>
          <div class="extras-grid">
            <div v-for="i in interfaces" :key="i.name" class="extras-item">
              <div class="extras-name" :title="i.name">{{ i.name }}</div>
              <div class="extras-metrics">
                <span>RX <b>{{ fmtNum(i.rx_gb) }} GB</b></span>
                <span>TX <b>{{ fmtNum(i.tx_gb) }} GB</b></span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- 6. GPU -->
    <section v-if="show('gpu') && extras && gpus.length" class="chart-card full-width">
      <div class="chart-card-header">
        <span class="chart-title"><span class="chart-title-icon">▸</span> GPU</span>
        <span class="chart-current-value">{{ gpus.length }} GPU</span>
      </div>
      <div class="extras-body">
        <div class="extras-grid">
          <article v-for="(g, i) in gpus" :key="i" class="extras-item">
            <div class="extras-row">
              <span class="extras-name" :title="g.name">{{ g.name || 'GPU' }}</span>
              <span v-if="g.vendor" class="extras-badge is-neutral">{{ g.vendor }}</span>
            </div>
            <template v-if="g.util_pct != null">
              <div class="extras-row"><span class="extras-sub">Utilisasi</span><b>{{ fmtNum(g.util_pct) }}%</b></div>
              <div class="extras-bar"><span :style="{ width: clampPct(g.util_pct) + '%' }"></span></div>
            </template>
            <template v-if="g.mem_total_mb">
              <div class="extras-row">
                <span class="extras-sub">VRAM</span>
                <b>{{ fmtMb(g.mem_used_mb) }} / {{ fmtMb(g.mem_total_mb) }}</b>
              </div>
              <div class="extras-bar"><span :style="{ width: clampPct(num(g.mem_used_mb) / num(g.mem_total_mb) * 100) + '%' }"></span></div>
            </template>
            <div class="extras-metrics">
              <span v-if="g.temp_c != null">Suhu <b>{{ fmtNum(g.temp_c) }}°C</b></span>
              <span v-if="g.power_w != null">Daya <b>{{ fmtNum(g.power_w) }} W</b></span>
            </div>
          </article>
        </div>
      </div>
    </section>

    <!-- 7. Interface detail -->
    <section v-if="show('interfaces') && extras && interfacesDetail.length" class="chart-card full-width">
      <div class="chart-card-header">
        <span class="chart-title"><span class="chart-title-icon">▸</span> Interface Jaringan</span>
        <span class="chart-current-value">{{ interfacesDetail.length }} interface</span>
      </div>
      <div class="bz-table-wrap">
        <table class="bz-table">
          <thead>
            <tr><th>Interface</th><th>RX</th><th>TX</th>
              <th class="bz-hide-md">Total RX/TX</th><th class="bz-hide-sm">Error/Drop</th></tr>
          </thead>
          <tbody>
            <tr v-for="i in interfacesDetail" :key="i.name">
              <td>
                <span class="pulse-dot bz-dot" :class="{ online: i.operstate === 'up', offline: i.operstate && i.operstate !== 'up' }"></span>
                <span class="bz-strong bz-truncate" :title="i.name">{{ i.name }}</span>
                <div class="bz-sub bz-truncate">
                  {{ i.operstate || '-' }}<span v-if="i.speed_mbps"> · {{ i.speed_mbps }} Mbps</span>
                </div>
              </td>
              <td class="bz-num">{{ fmtRate(i.rx_bps) }}</td>
              <td class="bz-num">{{ fmtRate(i.tx_bps) }}</td>
              <td class="bz-hide-md bz-num">{{ fmtNum(i.rx_gb) }} / {{ fmtNum(i.tx_gb) }} GB</td>
              <td class="bz-hide-sm bz-num"
                :class="{ 'bz-bad-text': num(i.rx_errors) + num(i.tx_errors) > 0 }">
                {{ num(i.rx_errors) + num(i.tx_errors) }} err ·
                {{ num(i.rx_dropped) + num(i.tx_dropped) }} drop
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- 8. Disk IO -->
    <section v-if="show('diskio') && extras && diskIo.length" class="chart-card full-width">
      <div class="chart-card-header">
        <span class="chart-title"><span class="chart-title-icon">▸</span> Disk IO</span>
        <span class="chart-current-value">{{ diskIo.length }} device</span>
      </div>
      <div class="bz-table-wrap">
        <table class="bz-table">
          <thead>
            <tr><th>Device</th><th>Baca</th><th>Tulis</th>
              <th class="bz-hide-md">IOPS R/W</th><th class="bz-hide-sm">Await · Util</th></tr>
          </thead>
          <tbody>
            <tr v-for="d in diskIo" :key="d.device">
              <td><span class="bz-strong bz-truncate" :title="d.device">{{ d.device }}</span>
                <div v-if="d.in_flight" class="bz-sub">{{ d.in_flight }} in-flight</div>
              </td>
              <td class="bz-num">{{ fmtRate(d.read_bps) }}</td>
              <td class="bz-num">{{ fmtRate(d.write_bps) }}</td>
              <td class="bz-hide-md bz-num">{{ fmtNum(d.read_iops) }} / {{ fmtNum(d.write_iops) }}</td>
              <td class="bz-hide-sm bz-num">
                {{ d.await_ms == null ? '-' : fmtNum(d.await_ms) + ' ms' }} · {{ fmtNum(d.util_pct) }}%
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- 9. ZFS -->
    <section v-if="show('zfs') && extras && zfsPools.length" class="chart-card full-width">
      <div class="chart-card-header">
        <span class="chart-title"><span class="chart-title-icon">▸</span> ZFS Pools</span>
        <span class="chart-current-value">{{ zfsPools.length }} pool</span>
      </div>
      <div class="extras-body">
        <div class="extras-grid">
          <article v-for="p in zfsPools" :key="p.name" class="extras-item">
            <div class="extras-row">
              <span class="extras-name" :title="p.name">{{ p.name }}</span>
              <span class="extras-badge" :class="p.health === 'ONLINE' ? 'is-ok' : 'is-bad'">{{ p.health || '-' }}</span>
            </div>
            <div class="extras-row">
              <span class="extras-sub">{{ fmtNum(p.alloc_gb) }} / {{ fmtNum(p.size_gb) }} GB</span>
              <b>{{ fmtNum(p.used_pct) }}%</b>
            </div>
            <div class="extras-bar"><span :style="{ width: clampPct(p.used_pct) + '%' }"></span></div>
            <div class="extras-metrics">
              <span>Bebas <b>{{ fmtNum(p.free_gb) }} GB</b></span>
              <span v-if="p.frag_pct != null">Frag <b>{{ fmtNum(p.frag_pct) }}%</b></span>
            </div>
            <div v-if="p.scan" class="extras-sub" :title="p.scan">{{ p.scan }}</div>
          </article>
        </div>
      </div>
    </section>

    <!-- 10. Proxmox -->
    <section v-if="show('proxmox') && extras && proxmox" class="chart-card full-width">
      <div class="chart-card-header">
        <span class="chart-title"><span class="chart-title-icon">▸</span> Proxmox Guests</span>
        <span class="chart-current-value">{{ proxmox.running }}/{{ proxmox.total }} berjalan</span>
      </div>
      <div v-if="!proxmoxGuests.length" class="extras-body extras-empty">Tidak ada guest.</div>
      <div v-else class="bz-table-wrap">
        <table class="bz-table">
          <thead>
            <tr><th>Guest</th><th>Status</th><th class="bz-hide-sm">CPU</th>
              <th class="bz-hide-md">Memori</th><th class="bz-hide-md">Disk</th></tr>
          </thead>
          <tbody>
            <tr v-for="g in proxmoxGuests" :key="g.vmid">
              <td>
                <span class="pulse-dot bz-dot" :class="{ online: g.status === 'running', offline: g.status !== 'running' }"></span>
                <span class="bz-strong bz-truncate" :title="g.name">{{ g.name || g.vmid }}</span>
                <div class="bz-sub">{{ g.type || 'vm' }} · id {{ g.vmid }}</div>
              </td>
              <td><span class="bz-badge" :class="g.status === 'running' ? 'is-ok' : ''">{{ g.status || '-' }}</span></td>
              <td class="bz-hide-sm bz-num">{{ g.cpu_pct == null ? '-' : fmtNum(g.cpu_pct) + '%' }}</td>
              <td class="bz-hide-md bz-num">
                {{ g.mem_mb == null ? '-' : fmtMb(g.mem_mb) }}<span v-if="g.max_mem_mb" class="bz-sub"> / {{ fmtMb(g.max_mem_mb) }}</span>
              </td>
              <td class="bz-hide-md bz-num">
                {{ g.disk_gb == null ? '-' : fmtNum(g.disk_gb) + ' GB' }}<span v-if="g.max_disk_gb" class="bz-sub"> / {{ fmtNum(g.max_disk_gb) }} GB</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- 11. systemd services -->
    <section v-if="show('systemd') && extras" class="chart-card full-width">
      <div class="chart-card-header">
        <span class="chart-title"><span class="chart-title-icon">▸</span> systemd Services</span>
        <span class="chart-current-value" :class="{ 'is-bad-text': systemdFailedCount > 0 }">
          {{ systemdSummary ? `${systemdSummary.running} berjalan · ${systemdSummary.failed} failed`
             : `${systemdFailed.length} failed` }}
        </span>
      </div>
      <template v-if="systemdServices.length">
        <div class="bz-table-wrap">
          <table class="bz-table">
            <thead>
              <tr><th>Service</th><th>Status</th><th class="bz-hide-sm">CPU</th>
                <th>Memori</th><th class="bz-hide-md">Peak · Restart</th></tr>
            </thead>
            <tbody>
              <tr v-for="u in visibleSystemd" :key="u.name">
                <td>
                  <span class="pulse-dot bz-dot" :class="{ online: u.state === 'active', offline: u.state === 'failed' }"></span>
                  <span class="bz-strong bz-truncate" :title="u.name">{{ u.name }}</span>
                  <div v-if="u.desc" class="bz-sub bz-truncate" :title="u.desc">{{ u.desc }}</div>
                </td>
                <td>
                  <span class="bz-badge" :class="u.state === 'failed' ? 'is-bad' : u.state === 'active' ? 'is-ok' : 'is-warn'">
                    {{ u.state }}{{ u.sub ? ' · ' + u.sub : '' }}
                  </span>
                </td>
                <td class="bz-hide-sm bz-num">{{ u.cpu_pct == null ? '-' : fmtNum(u.cpu_pct) + '%' }}</td>
                <td class="bz-num">{{ u.mem_mb == null ? '-' : fmtMb(u.mem_mb) }}</td>
                <td class="bz-hide-md bz-num">
                  {{ u.mem_peak_mb == null ? '-' : fmtMb(u.mem_peak_mb) }} · {{ u.restarts ?? 0 }}×
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-if="systemdServices.length > SYSTEMD_VISIBLE" class="extras-body">
          <button type="button" class="extras-btn" @click="showAllSystemd = !showAllSystemd">
            {{ showAllSystemd ? 'Tampilkan lebih sedikit'
               : `Tampilkan semua ${systemdServices.length} service` }}
          </button>
          <span class="extras-sub"> (failed selalu di atas; collector mengirim maks. 40 teratas)</span>
        </div>
      </template>
      <div v-else class="extras-body">
        <div v-if="systemdFailed.length" class="extras-chips">
          <span v-for="u in systemdFailed" :key="u" class="extras-badge is-bad" :title="u">{{ u }}</span>
        </div>
        <div v-else class="is-ok-text">Tidak ada unit failed</div>
      </div>
    </section>
  </div>
</template>

<script setup>
import { ref, computed, onMounted, onUnmounted } from 'vue'
import { fetchExtrasMap, postDockerCommand, fetchDockerCommands } from '../utils/extras.js'
import { sortSystemdServices, fmtRate } from '../utils/beszel.js'

const props = defineProps({
  serverId: { type: String, required: true },
  // null = semua section (mode flow); array = hanya section ini (mode tabs)
  sections: { type: Array, default: null }
})
const show = (key) => !props.sections || props.sections.includes(key)

const loading = ref(true)
const extras = ref(null)
const commands = ref([])
const dockerError = ref('')
const openDisk = ref(null)
let pollTimer = null
let pollDeadline = 0

const smart = computed(() => extras.value?.smart || [])
const systemdFailed = computed(() => extras.value?.systemd_failed || [])
const systemdServices = computed(() => sortSystemdServices(extras.value?.systemd_services))
const systemdSummary = computed(() => extras.value?.systemd_summary || null)
const systemdFailedCount = computed(() =>
  systemdSummary.value?.failed ?? systemdFailed.value.length)
const SYSTEMD_VISIBLE = 15
const showAllSystemd = ref(false)
const visibleSystemd = computed(() =>
  showAllSystemd.value ? systemdServices.value : systemdServices.value.slice(0, SYSTEMD_VISIBLE))
const gpus = computed(() => extras.value?.gpus || [])
const interfacesDetail = computed(() => extras.value?.interfaces_detail || [])
const diskIo = computed(() => extras.value?.disk_io || [])
const zfsPools = computed(() => extras.value?.zfs_pools || [])
const proxmox = computed(() => extras.value?.proxmox || null)
const proxmoxGuests = computed(() => proxmox.value?.guests || [])
const containers = computed(() => extras.value?.containers || [])
const topCpu = computed(() => extras.value?.top_cpu || [])
const topMem = computed(() => extras.value?.top_mem || [])
const connections = computed(() => extras.value?.connections || null)
const cpuCores = computed(() => extras.value?.cpu_cores_pct || [])
const temperatures = computed(() => extras.value?.temperatures || [])
const mounts = computed(() => extras.value?.mounts || [])
const interfaces = computed(() => extras.value?.interfaces || [])
const hasSystemDetail = computed(() =>
  cpuCores.value.length || temperatures.value.length || mounts.value.length ||
  interfaces.value.length || !!extras.value?.mem_mb?.MemTotal)

const num = (v) => {
  const n = parseFloat(String(v ?? '').replace(',', '.'))
  return Number.isFinite(n) ? n : 0
}
const fmtNum = (v) => {
  if (v == null || v === '') return '-'
  const n = num(v)
  return Number.isInteger(n) ? String(n) : n.toFixed(1)
}
const clampPct = (v) => Math.min(100, Math.max(0, num(v)))
const barPct = (v, max) => (max > 0 ? Math.min(100, Math.max(0, (num(v) / max) * 100)) : 0)
const maxOf = (list, key) => list.reduce((m, x) => Math.max(m, num(x?.[key])), 0)

const maxCpu = computed(() => maxOf(topCpu.value, 'cpu_pct'))
const maxMem = computed(() => maxOf(topMem.value, 'rss_mb'))
const connTopProcess = computed(() => connections.value?.top_process || [])
const connTopRemote = computed(() => connections.value?.top_remote || [])
const maxConnProcess = computed(() => maxOf(connTopProcess.value, 'count'))
const maxConnRemote = computed(() => maxOf(connTopRemote.value, 'count'))

const STATE_LABELS = {
  ESTAB: 'Terhubung', ESTABLISHED: 'Terhubung', LISTEN: 'Mendengarkan',
  'TIME-WAIT': 'TIME-WAIT (menunggu tutup)', 'CLOSE-WAIT': 'CLOSE-WAIT (menunggu ditutup aplikasi)',
  'SYN-SENT': 'SYN-SENT (menghubungi)', 'SYN-RECV': 'SYN-RECV (dihubungi)',
  'FIN-WAIT-1': 'FIN-WAIT-1 (menutup)', 'FIN-WAIT-2': 'FIN-WAIT-2 (menutup)',
  CLOSED: 'Tertutup', CLOSING: 'Menutup', 'LAST-ACK': 'LAST-ACK (menutup)',
  UNCONN: 'Tidak terhubung',
}
const stateChips = computed(() =>
  Object.entries(connections.value?.states || {})
    .map(([state, count]) => ({ state, count, label: STATE_LABELS[state] || state }))
    .sort((a, b) => num(b.count) - num(a.count)))

const uptimeText = computed(() => {
  const s = num(extras.value?.uptime_s)
  if (s >= 86400) return `${Math.floor(s / 86400)} hari ${Math.floor((s % 86400) / 3600)} jam`
  if (s >= 3600) return `${Math.floor(s / 3600)} jam ${Math.floor((s % 3600) / 60)} menit`
  return `${Math.floor(s / 60)} menit`
})
const updatedText = computed(() =>
  extras.value?.updated_at ? new Date(extras.value.updated_at).toLocaleString('id-ID') : '-')
const isStale = computed(() => {
  if (!extras.value) return true
  const t = Date.parse(extras.value.updated_at || '')
  return !Number.isFinite(t) || Date.now() - t > 15 * 60 * 1000
})

const mem = computed(() => {
  const m = extras.value?.mem_mb || {}
  if (!m.MemTotal) return null
  const total = num(m.MemTotal)
  const available = num(m.MemAvailable)
  const used = Math.max(0, total - available)
  return {
    total, available, used,
    pct: total ? (used / total) * 100 : 0,
    cached: m.Cached ?? null, buffers: m.Buffers ?? null, swapTotal: num(m.SwapTotal),
  }
})
const fmtMb = (mb) => (num(mb) >= 1024 ? `${(num(mb) / 1024).toFixed(1)} GB` : `${fmtNum(mb)} MB`)

// --- Docker ---
const isUp = (c) => String(c.status || '').startsWith('Up')
const healthClass = (h) =>
  h === 'healthy' ? 'is-ok' : h === 'unhealthy' ? 'is-bad' : 'is-warn'

const PENDING = ['pending', 'queued', 'waiting', 'running', 'in_progress', 'processing']
const DONE = ['done', 'success', 'succeeded', 'completed', 'ok']
const FAILED = ['failed', 'error', 'timeout']
const isPending = (cmd) => PENDING.includes(String(cmd?.status || '').toLowerCase())
const isFinished = (cmd) => {
  const s = String(cmd?.status || '').toLowerCase()
  return DONE.includes(s) || FAILED.includes(s)
}
const hasRunningCommand = computed(() => commands.value.some(isPending))
const canControl = computed(() => !!extras.value && !isStale.value && !hasRunningCommand.value)
const recentCommands = computed(() => commands.value.slice(0, 5))
const commandFor = (name) => commands.value.find((c) => c.container === name) || null
const actionLabel = (a) => ({ start: 'Start', stop: 'Stop', restart: 'Restart' }[a] || a)
const cmdStatusLabel = (s) => {
  const v = String(s || '').toLowerCase()
  if (['pending', 'queued', 'waiting'].includes(v)) return 'menunggu'
  if (['running', 'in_progress', 'processing'].includes(v)) return 'dijalankan'
  if (DONE.includes(v)) return 'selesai'
  if (FAILED.includes(v)) return 'gagal'
  return s || '-'
}
const cmdClass = (s) => {
  const v = String(s || '').toLowerCase()
  if (DONE.includes(v)) return 'is-ok'
  if (FAILED.includes(v)) return 'is-bad'
  return 'is-warn'
}
const fmtTime = (t) => {
  if (!t) return ''
  const d = new Date(t)
  return Number.isFinite(d.getTime()) ? d.toLocaleString('id-ID') : String(t)
}

async function refreshExtras() {
  const map = await fetchExtrasMap(true)
  if (map[props.serverId]) extras.value = map[props.serverId]
}

async function loadCommands() {
  try {
    const res = await fetchDockerCommands(props.serverId)
    if (res.status === 200 || res.commands.length) commands.value = res.commands
    return res
  } catch {
    return null
  }
}

function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
}

function startPolling(commandId) {
  stopPolling()
  pollDeadline = Date.now() + 90 * 1000
  pollTimer = setInterval(async () => {
    await loadCommands()
    const cmd = commandId
      ? commands.value.find((c) => String(c.id) === String(commandId))
      : commands.value.find(isPending)
    if ((cmd && isFinished(cmd)) || (!cmd && !hasRunningCommand.value) || Date.now() > pollDeadline) {
      stopPolling()
      await refreshExtras()
      await loadCommands()
    }
  }, 3000)
}

async function runCommand(container, action) {
  dockerError.value = ''
  const verb = { start: 'menyalakan (start)', stop: 'mematikan (stop)', restart: 'me-restart' }[action]
  if (!window.confirm(`Yakin ${verb} container "${container.name}"?`)) return
  const res = await postDockerCommand(props.serverId, container.name, action)
  if (res.status === 401) {
    dockerError.value = 'Belum login admin — login admin dulu untuk mengontrol Docker.'
    return
  }
  if (res.status === 409) {
    dockerError.value = res.error || 'Collector tidak aktif atau ada perintah lain yang sedang berjalan.'
    await loadCommands()
    if (hasRunningCommand.value) startPolling(null)
    return
  }
  if (res.error || !(res.data?.ok ?? res.data?.id)) {
    dockerError.value = res.error || 'Gagal mengirim perintah ke server.'
    return
  }
  await loadCommands()
  startPolling(res.data.id)
}

// --- SMART ---
const toggleDisk = (device) => { openDisk.value = openDisk.value === device ? null : device }
const diskTitle = (d) => [d.device, d.model].filter(Boolean).join(' — ')
const wearOf = (d) => d.wear_pct ?? d.wear_level_pct ?? d.percentage_used ?? null
const DANGER_IDS = [5, 197, 198]
const isDangerAttr = (a) => {
  const name = String(a.name || '').toLowerCase()
  const danger = DANGER_IDS.includes(num(a.id)) ||
    /reallocated|pending|uncorrectable/.test(name)
  return danger && num(a.raw) > 0
}
function historySeries(d) {
  const rows = extras.value?.smart_history?.[d.device] || []
  if (!Array.isArray(rows) || rows.length < 2) return []
  const defs = [
    { key: 'temp_c', label: 'Riwayat suhu', unit: '°C' },
    { key: 'wear_pct', label: 'Riwayat wear', unit: '%' },
  ]
  const out = []
  for (const def of defs) {
    const vals = rows.map((r) => r?.[def.key]).filter((v) => v != null && Number.isFinite(num(v))).map(num)
    if (vals.length < 2) continue
    const min = Math.min(...vals)
    const max = Math.max(...vals)
    const span = max - min || 1
    const points = vals.map((v, i) =>
      `${((i / (vals.length - 1)) * 100).toFixed(1)},${(26 - ((v - min) / span) * 24).toFixed(1)}`).join(' ')
    out.push({ ...def, min, max, points })
  }
  return out
}

onMounted(async () => {
  const map = await fetchExtrasMap()
  extras.value = map[props.serverId] || null
  loading.value = false
  await loadCommands()
  if (hasRunningCommand.value) startPolling(null)
})
onUnmounted(stopPolling)
</script>

<style scoped>
.extras-sections { display: flex; flex-direction: column; gap: 16px; margin-top: 16px; min-width: 0; }
.extras-sections *, .extras-sections *::before, .extras-sections *::after { box-sizing: border-box; }
.extras-body { padding: 12px 16px; min-width: 0; }
.extras-empty, .extras-sub { color: var(--text-muted); font-size: 12px; }
.extras-subtitle { font-weight: 600; font-size: 13px; margin-bottom: 8px; }
.extras-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 260px), 1fr)); gap: 12px; }
.extras-two-col { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr)); gap: 20px; }
.extras-col, .extras-group { min-width: 0; }
.extras-groups { display: flex; flex-direction: column; gap: 20px; }
.extras-item {
  border: 1px solid var(--border-color); border-radius: 8px; padding: 10px 12px;
  background: var(--bg-secondary); min-width: 0;
  display: flex; flex-direction: column; gap: 6px;
}
.extras-row {
  display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px;
  justify-content: space-between; min-width: 0;
}
.extras-name {
  font-weight: 600; min-width: 0; flex: 1 1 auto;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.extras-truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.extras-metrics { display: flex; flex-wrap: wrap; gap: 4px 16px; font-size: 13px; color: var(--text-muted); }
.extras-metrics b { color: var(--text-primary); }
.extras-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
.extras-badge {
  font-size: 11px; line-height: 1.5; padding: 1px 8px; border-radius: 999px;
  border: 1px solid var(--border-active); color: var(--text-muted);
  max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.extras-badge.is-ok, .is-ok-text { color: hsl(140 50% 48%); border-color: hsl(140 50% 48% / .5); }
.extras-badge.is-bad, .is-bad-text { color: #ef4444; border-color: rgba(239, 68, 68, .5); }
.extras-badge.is-warn { color: #eab308; border-color: rgba(234, 179, 8, .5); }
.extras-note { font-size: 13px; border-radius: 8px; padding: 8px 12px; margin-bottom: 12px; overflow-wrap: anywhere; }
.extras-note-warn { color: #eab308; border: 1px solid rgba(234, 179, 8, .5); }
.extras-note-bad { color: #ef4444; border: 1px solid rgba(239, 68, 68, .5); }
.extras-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 2px; }
.extras-btn {
  font: inherit; font-size: 13px; cursor: pointer; padding: 5px 14px; border-radius: 6px;
  border: 1px solid var(--border-active); background: var(--bg-card-solid); color: var(--text-primary);
}
.extras-btn:hover:not(:disabled) { background: var(--bg-hover-solid); }
.extras-btn:disabled { opacity: .45; cursor: not-allowed; }
.extras-btn.is-start { color: hsl(140 50% 48%); border-color: hsl(140 50% 48% / .5); }
.extras-btn.is-stop { color: #ef4444; border-color: rgba(239, 68, 68, .5); }
.extras-cmd { font-size: 12px; overflow-wrap: anywhere; }
.extras-cmd.is-ok { color: hsl(140 50% 48%); }
.extras-cmd.is-bad { color: #ef4444; }
.extras-cmd.is-warn { color: #eab308; }
.extras-cmd-result { color: var(--text-muted); overflow-wrap: anywhere; }
.extras-history { margin-top: 16px; display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.extras-history-row {
  display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; font-size: 12px; min-width: 0;
}
.extras-history-row .extras-name { flex: 0 1 auto; }
.extras-bar-row { display: flex; flex-direction: column; gap: 3px; padding: 5px 0; min-width: 0; }
.extras-bar {
  height: 6px; border-radius: 999px; background: var(--bg-hover-solid, rgba(127,127,127,.25));
  overflow: hidden; min-width: 0;
}
.extras-bar > span { display: block; height: 100%; border-radius: 999px; background: hsl(220 70% 50%); }
.extras-total { font-size: 28px; font-weight: 700; line-height: 1.2; margin-bottom: 8px; }
.extras-total small { font-size: 13px; font-weight: 400; color: var(--text-muted); }
.extras-disk-head {
  font: inherit; color: inherit; text-align: left; cursor: pointer;
  background: none; border: none; padding: 0; width: 100%; min-width: 0;
  display: flex; flex-direction: column; gap: 6px;
}
.extras-disk-detail { display: flex; flex-direction: column; gap: 12px; min-width: 0;
  border-top: 1px solid var(--border-color); padding-top: 10px; }
.extras-spark-svg { width: 100%; height: 36px; display: block; }
.extras-attrs { display: flex; flex-direction: column; min-width: 0; }
.extras-attr { padding: 5px 8px; border-radius: 6px; min-width: 0; }
.extras-attr:nth-child(even) { background: var(--bg-hover); }
.extras-attr.is-danger { background: rgba(239, 68, 68, .12); color: #ef4444; }
.extras-attr.is-danger .extras-sub { color: #ef4444; }
.extras-cores { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 110px), 1fr)); gap: 10px 16px; }
.extras-core { min-width: 0; display: flex; flex-direction: column; gap: 3px; }
</style>
