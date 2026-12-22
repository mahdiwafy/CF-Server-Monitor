// Beszel/Recharts-identical SVG chart renderer (henrygd/beszel, MIT values).
// Replaces Chart.js: monotoneX curve, horizontal grid only (border/50),
// 12px Inter ticks (muted, y tracking-tighter, tabular-nums), bottom legend
// (8px rounded-2 swatch, pt-3), shadcn tooltip, margin {top:12,right:5},
// y-axis width = longest tick label + 20, x tickMargin 8 / minTickGap 12.
const NS = 'http://www.w3.org/2000/svg'
const el = (tag, attrs = {}, text) => {
  const n = document.createElementNS(NS, tag)
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v)
  if (text != null) n.textContent = text
  return n
}
const cssVar = (name, fb) => getComputedStyle(document.body).getPropertyValue(name).trim() || fb

function tickStep(start, stop, count) {
  const e10 = Math.sqrt(50), e5 = Math.sqrt(10), e2 = Math.sqrt(2)
  const step0 = Math.abs(stop - start) / Math.max(0, count)
  let step1 = Math.pow(10, Math.floor(Math.log10(step0)))
  const err = step0 / step1
  if (err >= e10) step1 *= 10; else if (err >= e5) step1 *= 5; else if (err >= e2) step1 *= 2
  return step1
}
function niceTicks(max, count = 5) {
  if (!(max > 0)) return { ticks: [0], max: 1 }
  const step = tickStep(0, max, count)
  const top = Math.ceil(max / step) * step
  const ticks = []
  for (let v = 0; v <= top + step / 1e6; v += step) ticks.push(+v.toPrecision(12))
  return { ticks, max: top }
}
// d3 curveMonotoneX (Fritsch–Carlson), as Recharts type="monotoneX"
function monotonePath(pts) {
  if (!pts.length) return ''
  if (pts.length === 1) return `M${pts[0][0]},${pts[0][1]}`
  const n = pts.length, s = [], t = []
  for (let i = 0; i < n - 1; i++) {
    const dx = pts[i + 1][0] - pts[i][0]
    s[i] = dx ? (pts[i + 1][1] - pts[i][1]) / dx : 0
  }
  t[0] = s[0]; t[n - 1] = s[n - 2]
  for (let i = 1; i < n - 1; i++) t[i] = (s[i - 1] * s[i] <= 0) ? 0 : (s[i - 1] + s[i]) / 2
  for (let i = 0; i < n - 1; i++) {
    if (!s[i]) { t[i] = 0; t[i + 1] = 0; continue }
    const a = t[i] / s[i], b = t[i + 1] / s[i], q = a * a + b * b
    if (q > 9) { const k = 3 / Math.sqrt(q); t[i] = k * a * s[i]; t[i + 1] = k * b * s[i] }
  }
  let d = `M${pts[0][0]},${pts[0][1]}`
  for (let i = 0; i < n - 1; i++) {
    const dx = (pts[i + 1][0] - pts[i][0]) / 3
    d += `C${pts[i][0] + dx},${pts[i][1] + t[i] * dx} ${pts[i + 1][0] - dx},${pts[i + 1][1] - t[i + 1] * dx} ${pts[i + 1][0]},${pts[i + 1][1]}`
  }
  return d
}

export class BeszelChart {
  constructor(canvas, config) {
    this.data = config.data
    this.cfg = config.options || {}
    // stub so legacy code touching chart.options.scales.x.ticks keeps working
    this.options = { scales: { x: { ticks: {} } }, plugins: { legend: { labels: {} } } }
    this.hiddenIdx = new Set()
    canvas.style.display = 'none'
    this.root = document.createElement('div')
    this.root.className = 'bz-chart'
    canvas.parentNode.insertBefore(this.root, canvas)
    this.tooltip = document.createElement('div')
    this.tooltip.className = 'bz-chart-tooltip'
    this.tooltip.style.display = 'none'
    this.root.appendChild(this.tooltip)
    this.ro = new ResizeObserver(() => this.render())
    this.ro.observe(this.root)
    this.root.addEventListener('mousemove', (e) => this.onMove(e))
    this.root.addEventListener('mouseleave', () => this.clearHover())
    this.root.addEventListener('touchmove', (e) => { if (e.touches[0]) this.onMove(e.touches[0]) }, { passive: true })
    this.render()
  }
  setDatasetVisibility(i, vis) { vis ? this.hiddenIdx.delete(i) : this.hiddenIdx.add(i); this.render() }
  isDatasetVisible(i) { return !this.hiddenIdx.has(i) && !this.data.datasets[i]?.hidden }
  resize() { this.render() }
  update() { this.render() }
  destroy() { this.ro.disconnect(); this.root.remove() }

  series() {
    return this.data.datasets.map((ds, i) => ({ ds, i })).filter(({ ds, i }) =>
      this.isDatasetVisible(i) && !ds.disabledProbe && !ds.noDataProbe)
  }
  points(ds) {
    return (ds.data || []).map(p => ({ x: Number(p?.x), y: (p?.y === null || p?.y === undefined || Number.isNaN(+p.y)) ? null : +p.y }))
      .filter(p => Number.isFinite(p.x)).sort((a, b) => a.x - b.x)
  }
  fmtTick(v, ds) {
    if (this.cfg.tickFormat) return this.cfg.tickFormat(v)
    const num = Math.abs(v) >= 100 ? Math.round(v) : +v.toFixed(2)
    return `${num}${this.cfg.unit || ''}`
  }
  fmtVal(v, ds) {
    if (v === null) return this.cfg.timeoutText || 'Timeout'
    if (ds.formatValue) return ds.formatValue(v)
    if (this.cfg.formatValue) return this.cfg.formatValue(v)
    return `${(+v).toFixed(2)}${this.cfg.unit || ''}`
  }

  render() {
    const W = this.root.clientWidth, H = this.root.clientHeight
    if (!W || !H) return
    this.root.querySelectorAll('svg,.bz-chart-legend').forEach(n => n.remove())
    const series = this.series()
    const all = series.flatMap(({ ds }) => this.points(ds))
    const xs = all.map(p => p.x)
    const xMin = xs.length ? Math.min(...xs) : 0, xMax = xs.length ? Math.max(...xs) : 1
    const rightAxis = series.some(({ ds }) => ds.yAxisID === 'y1')
    const maxOf = (list) => Math.max(0, ...list.flatMap(({ ds }) => this.points(ds).map(p => p.y ?? 0)))
    const y = niceTicks(this.cfg.yMax ?? maxOf(series.filter(({ ds }) => ds.yAxisID !== 'y1')) * (this.cfg.yMax ? 1 : 1.0))
    const y1 = niceTicks(maxOf(series.filter(({ ds }) => ds.yAxisID === 'y1')))
    // y width = longest label + 20 (Beszel useYAxisWidth)
    const mctx = document.createElement('canvas').getContext('2d')
    mctx.font = '12px InterVariable, Inter, sans-serif'
    const labelW = Math.max(0, ...y.ticks.map(v => mctx.measureText(this.fmtTick(v)).width * 0.95))
    const yW = labelW + 20
    const legendH = this.cfg.legend ? 28 : 0
    const top = 12, right = rightAxis ? 44 : 5, bottom = 30 + legendH
    const plotW = Math.max(10, W - yW - right), plotH = Math.max(10, H - top - bottom)
    this.geom = { yW, top, plotW, plotH, xMin, xMax, y, y1, series }
    const X = (v) => yW + (xMax === xMin ? plotW / 2 : ((v - xMin) / (xMax - xMin)) * plotW)
    const Y = (v, ax) => top + plotH - (v / (ax === 'y1' ? y1.max : y.max)) * plotH
    this.X = X; this.Y = Y
    const svg = el('svg', { width: W, height: H, class: 'bz-chart-svg' })
    const border = cssVar('--border', '#2a2b2d'), muted = cssVar('--muted-foreground', '#a7aaae')
    // CartesianGrid vertical={false}: stroke border/50
    for (const v of y.ticks) {
      svg.appendChild(el('line', { x1: yW, x2: yW + plotW, y1: Y(v), y2: Y(v), stroke: border, 'stroke-opacity': 0.5 }))
      const t = el('text', { x: yW - 8, y: Y(v), 'text-anchor': 'end', 'dominant-baseline': 'middle', fill: muted, class: 'bz-tick bz-tick-y' }, this.fmtTick(v))
      svg.appendChild(t)
    }
    if (rightAxis) for (const v of y1.ticks) {
      svg.appendChild(el('text', { x: yW + plotW + 8, y: Y(v, 'y1'), 'dominant-baseline': 'middle', fill: muted, class: 'bz-tick bz-tick-y' },
        this.cfg.tickFormatRight ? this.cfg.tickFormatRight(v) : `${+v.toFixed(1)}`))
    }
    // X ticks: minTickGap 12, tickMargin 8
    if (xs.length) {
      const uniq = [...new Set(xs)].sort((a, b) => a - b)
      const maxLabels = Math.max(2, Math.floor(plotW / 72))
      const step = Math.max(1, Math.ceil(uniq.length / maxLabels))
      let lastRight = -Infinity
      for (let i = 0; i < uniq.length; i += step) {
        const label = this.cfg.formatTime ? this.cfg.formatTime(uniq[i]) : new Date(uniq[i]).toLocaleTimeString()
        const w = mctx.measureText(label).width
        const cx = Math.min(Math.max(X(uniq[i]), yW + w / 2), yW + plotW - w / 2)
        if (cx - w / 2 < lastRight + 12) continue
        lastRight = cx + w / 2
        svg.appendChild(el('text', { x: cx, y: top + plotH + 8 + 10, 'text-anchor': 'middle', fill: muted, class: 'bz-tick' }, label))
      }
    }
    // areas then lines (Recharts order), monotoneX, isolated dots r=2
    for (const pass of ['area', 'line']) {
      for (const { ds } of series) {
        const pts = this.points(ds)
        const segs = []; let cur = []
        pts.forEach((p, idx) => {
          if (p.y === null) { if (cur.length) segs.push(cur); cur = [] }
          else cur.push([X(p.x), Y(p.y, ds.yAxisID), p, idx])
        })
        if (cur.length) segs.push(cur)
        for (const seg of segs) {
          const d = monotonePath(seg)
          if (pass === 'area' && ds.fill) {
            const base = top + plotH
            svg.appendChild(el('path', { d: `${d}L${seg[seg.length - 1][0]},${base}L${seg[0][0]},${base}Z`, fill: ds.borderColor, 'fill-opacity': ds.opacity ?? 0.4, stroke: 'none' }))
          } else if (pass === 'line') {
            svg.appendChild(el('path', {
              d, fill: 'none', stroke: ds.borderColor,
              'stroke-width': ds.borderWidth ?? (ds.fill ? 1 : 1.5),
              ...(ds.borderDash ? { 'stroke-dasharray': ds.borderDash.join(' ') } : {}),
              'stroke-linejoin': 'round', 'stroke-linecap': 'round'
            }))
            if (seg.length === 1) svg.appendChild(el('circle', { cx: seg[0][0], cy: seg[0][1], r: 2, fill: ds.borderColor }))
          }
        }
      }
    }
    this.hoverG = el('g', { class: 'bz-hover', style: 'display:none' })
    svg.appendChild(this.hoverG)
    this.root.insertBefore(svg, this.tooltip)
    if (this.cfg.legend) {
      const legend = document.createElement('div')
      legend.className = 'bz-chart-legend'
      this.data.datasets.forEach((ds, i) => {
        if (ds.disabledProbe || ds.noDataProbe) return
        const item = document.createElement('button')
        item.type = 'button'; item.className = 'bz-legend-item'
        if (!this.isDatasetVisible(i)) item.classList.add('is-hidden')
        item.innerHTML = `<span class="bz-legend-swatch" style="background:${ds.borderColor}"></span><span></span>`
        item.lastChild.textContent = ds.label
        item.onclick = () => { this.hiddenIdx.has(i) ? this.hiddenIdx.delete(i) : this.hiddenIdx.add(i); this.render() }
        legend.appendChild(item)
      })
      this.root.appendChild(legend)
    }
  }
  clearHover() { this.tooltip.style.display = 'none'; if (this.hoverG) this.hoverG.style.display = 'none' }
  onMove(e) {
    if (!this.geom) return
    const rect = this.root.getBoundingClientRect()
    const mx = e.clientX - rect.left, my = e.clientY - rect.top
    const { yW, top, plotW, plotH, xMin, xMax, series } = this.geom
    if (mx < yW || mx > yW + plotW || my < top || my > top + plotH) return this.clearHover()
    const targetX = xMin + ((mx - yW) / plotW) * (xMax - xMin)
    const rows = []
    let snapX = null
    for (const { ds } of series) {
      const pts = this.points(ds).filter(p => p.y !== null)
      if (!pts.length) continue
      let best = pts[0]
      for (const p of pts) if (Math.abs(p.x - targetX) < Math.abs(best.x - targetX)) best = p
      if (snapX === null) snapX = best.x
      rows.push({ ds, p: best })
    }
    if (!rows.length) return this.clearHover()
    const cx = this.X(snapX)
    this.hoverG.innerHTML = ''
    this.hoverG.style.display = ''
    const border = cssVar('--border', '#2a2b2d')
    this.hoverG.appendChild(el('line', { x1: cx, x2: cx, y1: top, y2: top + plotH, stroke: border }))
    for (const { ds, p } of rows) {
      this.hoverG.appendChild(el('circle', { cx: this.X(p.x), cy: this.Y(p.y, ds.yAxisID), r: 4, fill: ds.borderColor, stroke: cssVar('--background', '#161718'), 'stroke-width': 2 }))
    }
    const title = this.cfg.tooltipTitle ? this.cfg.tooltipTitle(snapX)
      : new Date(snapX).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    this.tooltip.innerHTML = `<div class="bz-tt-label"></div>` + rows.map(({ ds, p }) =>
      `<div class="bz-tt-row"><span class="bz-tt-ind" style="background:${ds.borderColor}"></span><span class="bz-tt-name"></span><span class="bz-tt-val"></span></div>`).join('')
    this.tooltip.querySelector('.bz-tt-label').textContent = title
    this.tooltip.querySelectorAll('.bz-tt-row').forEach((row, i) => {
      row.querySelector('.bz-tt-name').textContent = rows[i].ds.label
      row.querySelector('.bz-tt-val').textContent = this.fmtVal(rows[i].p.y, rows[i].ds)
    })
    this.tooltip.style.display = 'grid'
    const tw = this.tooltip.offsetWidth, th = this.tooltip.offsetHeight
    let left = cx + 12; if (left + tw > this.root.clientWidth) left = cx - tw - 12
    this.tooltip.style.left = `${Math.max(0, left)}px`
    this.tooltip.style.top = `${Math.min(Math.max(0, my - th / 2), this.root.clientHeight - th)}px`
  }
}
