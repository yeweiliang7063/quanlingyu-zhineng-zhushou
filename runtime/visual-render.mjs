import { existsSync, writeFileSync, readFileSync, mkdirSync, rmSync, statSync, mkdtempSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const APP_ROOT = fileURLToPath(new URL('..', import.meta.url))
const FONT_STACK = "'Microsoft YaHei', 'PingFang SC', 'SimHei', sans-serif"

export function findElectronRenderer() {
  if (process.env.TY_ELECTRON_RENDERER && existsSync(process.env.TY_ELECTRON_RENDERER)) return process.env.TY_ELECTRON_RENDERER
  for (const name of ['全领域智能助手.exe', '全领域智能助手']) {
    const p = join(APP_ROOT, 'desktop', name)
    if (existsSync(p)) return p
  }
  return ''
}

export function findHeadlessBrowser() {
  if (process.env.TY_HEADLESS_BROWSER && existsSync(process.env.TY_HEADLESS_BROWSER)) return process.env.TY_HEADLESS_BROWSER
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    '/usr/bin/microsoft-edge',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ]
  for (const p of candidates) if (existsSync(p)) return p
  return ''
}

function xmlEsc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function wrapUnits(text, maxUnits) {
  const lines = []
  let cur = ''
  let units = 0
  for (const ch of String(text || '').replace(/\r?\n/g, ' ')) {
    const w = ch.charCodeAt(0) < 128 ? 0.55 : 1
    if (units + w > maxUnits && cur) { lines.push(cur); cur = ''; units = 0 }
    cur += ch
    units += w
  }
  if (cur) lines.push(cur)
  return lines.slice(0, 4)
}

export function renderSvgWithBrowser(svg, svgAbs, pngAbs, { width, height } = {}) {
  mkdirSync(dirname(svgAbs), { recursive: true })
  writeFileSync(svgAbs, svg, 'utf8')
  const out = { svgPath: svgAbs, pngPath: '', pngRendered: false, renderer: '' }
  const browser = findHeadlessBrowser()
  const electron = findElectronRenderer()
  if ((!browser && !electron) || !pngAbs) return out
  mkdirSync(dirname(pngAbs), { recursive: true })
  const tmpDir = mkdtempSync(join(tmpdir(), 'ty-svg-render-'))
  const profileDir = join(tmpDir, 'profile')
  const htmlPath = join(tmpDir, 'render.html')
  const pngTmp = join(tmpDir, 'out.png')
  const validPng = () => existsSync(pngTmp) && statSync(pngTmp).size > 200 && (() => {
    try { const b = readFileSync(pngTmp); return b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 } catch { return false }
  })()
  try {
    writeFileSync(htmlPath, `<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;width:${width}px;height:${height}px;overflow:hidden;background:transparent}svg{display:block;width:${width}px;height:${height}px}</style></head><body>${svg}</body></html>`, 'utf8')
    if (electron) {
      try {
        spawnSync(electron, ['--ty-offscreen-render', htmlPath, pngTmp, String(Math.round(width)), String(Math.round(height)), profileDir], { timeout: 25000, encoding: 'utf8', windowsHide: true })
      } catch { /* Electron 离屏失败时回退 Edge */ }
    }
    if (!validPng() && browser) {
      spawnSync(browser, [
        '--headless', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
        '--hide-scrollbars', '--no-first-run', '--disable-extensions',
        `--user-data-dir=${profileDir}`, '--force-device-scale-factor=1',
        `--window-size=${Math.round(width)},${Math.round(height)}`,
        `--screenshot=${pngTmp}`, `file:///${htmlPath.replace(/\\/g, '/')}`,
      ], { timeout: 25000, encoding: 'utf8', windowsHide: true })
    }
    if (validPng()) {
      writeFileSync(pngAbs, readFileSync(pngTmp))
      out.pngPath = pngAbs
      out.pngRendered = true
      out.renderer = electron ? 'Electron Chromium' : (browser.includes('msedge') ? 'Microsoft Edge' : 'Chromium/Chrome')
    }
  } catch { /* PNG 渲染失败时仍保留 SVG */ } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }) } catch { /* 清理尽力而为 */ }
  }
  return out
}

const CHART_COLORS = ['#2F5597', '#E07A5F', '#3D9970', '#8E5EA2', '#D4A017', '#4AA3DF']

export function buildChartSvg({ type = 'bar', title = '', labels = [], values = [], series = [], seriesName = '', width = 1200, height = 760 } = {}) {
  const w = Math.max(480, Number(width) || 1200)
  const h = Math.max(360, Number(height) || 760)
  const W = Math.round(w), H = Math.round(h)
  const cleanLabels = (labels || []).map((x) => String(x ?? ''))
  let seriesList = []
  if (Array.isArray(series) && series.length && Array.isArray(series[0]?.values)) {
    seriesList = series.map((s, i) => ({ name: String(s.name || `系列${i + 1}`), values: (s.values || []).map((v) => Number(v) || 0) }))
  } else {
    seriesList = [{ name: String(seriesName || '数值'), values: (values || []).map((v) => Number(v) || 0) }]
  }
  const count = cleanLabels.length || Math.max(0, ...seriesList.map((s) => s.values.length))
  const cats = count ? cleanLabels.concat(Array.from({ length: Math.max(0, count - cleanLabels.length) }, (_, i) => `项${i + 1}`)).slice(0, count) : []
  const out = []
  out.push(`<rect width="${W}" height="${H}" fill="#FFFFFF"/>`)
  out.push(`<text x="${W / 2}" y="56" text-anchor="middle" font-family="${FONT_STACK}" font-size="28" font-weight="700" fill="#1F2937">${xmlEsc(title || '数据图表')}</text>`)

  if (type === 'pie') {
    const vals = seriesList[0].values
    const total = vals.reduce((a, b) => a + Math.max(0, b), 0) || 1
    const cx = W * 0.36, cy = H * 0.56, r = Math.min(W, H) * 0.31
    let angle = -Math.PI / 2
    vals.forEach((v, i) => {
      const a2 = angle + (Math.max(0, v) / total) * Math.PI * 2
      const large = a2 - angle > Math.PI ? 1 : 0
      const x1 = cx + r * Math.cos(angle), y1 = cy + r * Math.sin(angle)
      const x2 = cx + r * Math.cos(a2), y2 = cy + r * Math.sin(a2)
      const d = vals.length === 1
        ? `M ${cx} ${cy - r} A ${r} ${r} 0 1 1 ${cx - 0.01} ${cy - r}`
        : `M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z`
      out.push(`<path d="${d}" fill="${CHART_COLORS[i % CHART_COLORS.length]}" stroke="#FFFFFF" stroke-width="2"/>`)
      angle = a2
    })
    const lx = W * 0.68
    vals.forEach((v, i) => {
      const y = 150 + i * 42
      if (y > H - 60) return
      const pct = ((Math.max(0, v) / total) * 100).toFixed(1)
      out.push(`<rect x="${lx}" y="${y - 18}" width="22" height="22" rx="4" fill="${CHART_COLORS[i % CHART_COLORS.length]}"/>`)
      out.push(`<text x="${lx + 34}" y="${y}" font-family="${FONT_STACK}" font-size="20" fill="#374151">${xmlEsc(cats[i] || `项${i + 1}`)}：${pct}%</text>`)
    })
  } else {
    const left = 110, right = W - 50, top = 110, bottom = H - 130
    const plotW = right - left, plotH = bottom - top
    const allVals = seriesList.flatMap((s) => s.values.slice(0, count))
    let minV = Math.min(0, ...allVals), maxV = Math.max(0, ...allVals)
    if (maxV === minV) maxV = minV + 1
    const span = maxV - minV
    minV -= span * 0.04
    maxV += span * 0.08
    const yOf = (v) => bottom - ((v - minV) / (maxV - minV)) * plotH
    for (let g = 0; g <= 5; g += 1) {
      const val = minV + ((maxV - minV) * g) / 5
      const y = yOf(val)
      out.push(`<line x1="${left}" y1="${y}" x2="${right}" y2="${y}" stroke="#E5E7EB" stroke-width="1.5"/>`)
      out.push(`<text x="${left - 14}" y="${y + 6}" text-anchor="end" font-family="${FONT_STACK}" font-size="16" fill="#6B7280">${Number(val.toFixed(2))}</text>`)
    }
    out.push(`<line x1="${left}" y1="${top}" x2="${left}" y2="${bottom}" stroke="#9CA3AF" stroke-width="2"/>`)
    out.push(`<line x1="${left}" y1="${bottom}" x2="${right}" y2="${bottom}" stroke="#9CA3AF" stroke-width="2"/>`)
    const groupW = plotW / Math.max(1, count)
    cats.forEach((label, i) => {
      const cx = left + groupW * (i + 0.5)
      const lines = String(label).length > 8 ? [label.slice(0, 8) + '…'] : [String(label)]
      lines.forEach((t, li) => {
        out.push(`<text x="${cx}" y="${bottom + 28 + li * 22}" text-anchor="middle" font-family="${FONT_STACK}" font-size="17" fill="#374151">${xmlEsc(t)}</text>`)
      })
    })
    if (type === 'line') {
      seriesList.forEach((s, si) => {
        const color = CHART_COLORS[si % CHART_COLORS.length]
        const pts = cats.map((_, i) => `${(left + groupW * (i + 0.5)).toFixed(1)},${yOf(s.values[i] || 0).toFixed(1)}`)
        out.push(`<polyline points="${pts.join(' ')}" fill="none" stroke="${color}" stroke-width="4" stroke-linejoin="round"/>`)
        cats.forEach((_, i) => {
          const x = left + groupW * (i + 0.5), y = yOf(s.values[i] || 0)
          out.push(`<circle cx="${x}" cy="${y}" r="6" fill="#FFFFFF" stroke="${color}" stroke-width="3.5"/>`)
        })
      })
    } else {
      const barW = Math.max(4, (groupW * 0.68) / seriesList.length)
      seriesList.forEach((s, si) => {
        const color = CHART_COLORS[si % CHART_COLORS.length]
        cats.forEach((_, i) => {
          const v = s.values[i] || 0
          const y = yOf(v), y0 = yOf(0)
          const rectY = Math.min(y, y0), rectH = Math.max(2, Math.abs(y0 - y))
          const x = left + groupW * i + groupW * 0.16 + si * barW
          out.push(`<rect x="${x.toFixed(1)}" y="${rectY.toFixed(1)}" width="${(barW - 3).toFixed(1)}" height="${rectH.toFixed(1)}" rx="3" fill="${color}"/>`)
        })
      })
    }
    seriesList.forEach((s, si) => {
      const lx = left + si * 190
      out.push(`<rect x="${lx}" y="${H - 42}" width="20" height="14" rx="3" fill="${CHART_COLORS[si % CHART_COLORS.length]}"/>`)
      out.push(`<text x="${lx + 28}" y="${H - 30}" font-family="${FONT_STACK}" font-size="18" fill="#374151">${xmlEsc(s.name)}</text>`)
    })
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${out.join('')}</svg>`
}

const POSTER_PALETTES = {
  ocean: { bg1: '#0B2545', bg2: '#145DA0', accent: '#F4D35E', text: '#FFFFFF', sub: '#DCEBFF', card: '#1D4E89', darkText: '#0B2545' },
  coral: { bg1: '#FFF6F1', bg2: '#FFDCCB', accent: '#D64528', text: '#2B1B17', sub: '#6E4B40', card: '#FFFFFF', darkText: '#FFFFFF' },
  ink: { bg1: '#1B1C21', bg2: '#33353E', accent: '#E6B35A', text: '#F7F4EC', sub: '#CDC9BD', card: '#3B3E48', darkText: '#1B1C21' },
  forest: { bg1: '#0E3B2D', bg2: '#1F755A', accent: '#F2C14E', text: '#FFFFFF', sub: '#D7F1E6', card: '#246A54', darkText: '#0E3B2D' },
}

const POSTER_SIZES = {
  xhs: [1242, 1660],
  story: [1080, 1920],
  banner: [1920, 640],
  square: [1080, 1080],
}

export function buildPosterSvg({ title = '', subtitle = '', points = [], badge = '', footer = '', size = 'xhs', palette = 'ocean', layout = 'bold', width = 0, height = 0 } = {}) {
  const pal = POSTER_PALETTES[palette] || POSTER_PALETTES.ocean
  const [defW, defH] = POSTER_SIZES[size] || POSTER_SIZES.xhs
  const W = Math.round(Number(width) || defW), H = Math.round(Number(height) || defH)
  const items = (points || []).map((x) => String(x ?? '')).filter(Boolean).slice(0, 5)
  const isBanner = W > H * 1.5
  const pad = Math.round(Math.min(W, H) * 0.08)
  const titleFont = isBanner ? Math.round(H * 0.16) : Math.round(Math.min(W, H) * 0.105)
  const titleLines = wrapUnits(title, isBanner ? 20 : 10)
  const subLines = subtitle ? wrapUnits(subtitle, isBanner ? 40 : 24) : []
  const parts = []
  parts.push(`<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="${pal.bg1}"/><stop offset="100%" stop-color="${pal.bg2}"/></linearGradient></defs>`)
  parts.push(`<rect width="${W}" height="${H}" fill="url(#bg)"/>`)
  parts.push(`<circle cx="${W - pad * 0.5}" cy="${pad * 1.4}" r="${W * 0.28}" fill="${pal.accent}" opacity="0.14"/>`)
  parts.push(`<circle cx="${pad * 0.6}" cy="${H - pad * 1.2}" r="${W * 0.22}" fill="${pal.accent}" opacity="0.10"/>`)

  if (badge) {
    const bw = Math.min(W - pad * 2, badge.length * 34 + 64)
    parts.push(`<rect x="${pad}" y="${pad}" width="${bw}" height="58" rx="29" fill="${pal.accent}"/>`)
    parts.push(`<text x="${pad + bw / 2}" y="${pad + 39}" text-anchor="middle" font-family="${FONT_STACK}" font-size="28" font-weight="700" fill="${pal.darkText}">${xmlEsc(badge.slice(0, 14))}</text>`)
  }

  let cursorY = badge ? pad + 150 : pad + 80
  if (layout === 'split' && !isBanner) {
    titleLines.forEach((line) => {
      cursorY += titleFont * 1.2
      parts.push(`<text x="${pad}" y="${cursorY}" font-family="${FONT_STACK}" font-size="${titleFont}" font-weight="700" fill="${pal.text}">${xmlEsc(line)}</text>`)
    })
    cursorY += 20
    subLines.forEach((line) => {
      cursorY += 46
      parts.push(`<text x="${pad}" y="${cursorY}" font-family="${FONT_STACK}" font-size="36" fill="${pal.sub}">${xmlEsc(line)}</text>`)
    })
    cursorY += 60
    const availH = Math.max(300, H - cursorY - pad - 120)
    const cardH = Math.min(240, (availH - items.length * 28) / Math.max(1, items.length))
    items.forEach((it, i) => {
      const y = cursorY + i * (cardH + 28)
      parts.push(`<rect x="${pad}" y="${y}" width="${W - pad * 2}" height="${cardH}" rx="28" fill="${pal.card}"/>`)
      parts.push(`<rect x="${pad + 30}" y="${y + cardH / 2 - 32}" width="64" height="64" rx="16" fill="${pal.accent}"/>`)
      parts.push(`<text x="${pad + 62}" y="${y + cardH / 2 + 12}" text-anchor="middle" font-family="${FONT_STACK}" font-size="32" font-weight="700" fill="${pal.darkText}">${String(i + 1).padStart(2, '0')}</text>`)
      const ls = wrapUnits(it, 22)
      ls.slice(0, 2).forEach((l, li) => {
        parts.push(`<text x="${pad + 120}" y="${y + cardH / 2 - (ls.length > 1 ? 8 : 0) + li * 48 + 12}" font-family="${FONT_STACK}" font-size="34" font-weight="600" fill="${pal.text}">${xmlEsc(l)}</text>`)
      })
    })
  } else {
    cursorY += titleLines.length ? titleFont * 0.9 : 0
    titleLines.forEach((line) => {
      const tx = isBanner ? pad : W / 2
      const anchor = isBanner ? 'start' : 'middle'
      parts.push(`<text x="${tx}" y="${cursorY}" text-anchor="${anchor}" font-family="${FONT_STACK}" font-size="${titleFont}" font-weight="700" fill="${pal.text}">${xmlEsc(line)}</text>`)
      cursorY += titleFont * 1.22
    })
    parts.push(`<rect x="${isBanner ? pad : W / 2 - 60}" y="${cursorY - 20}" width="120" height="10" rx="5" fill="${pal.accent}"/>`)
    cursorY += 70
    subLines.forEach((line) => {
      const tx = isBanner ? pad : W / 2
      const anchor = isBanner ? 'start' : 'middle'
      parts.push(`<text x="${tx}" y="${cursorY}" text-anchor="${anchor}" font-family="${FONT_STACK}" font-size="${Math.round(titleFont * 0.42)}" fill="${pal.sub}">${xmlEsc(line)}</text>`)
      cursorY += Math.round(titleFont * 0.62)
    })
    cursorY += 20
    if (isBanner) {
      const startX = pad, boxW = (W - pad * 2 - (items.length - 1) * 24) / Math.max(1, items.length)
      items.slice(0, 4).forEach((it, i) => {
        const x = startX + i * (boxW + 24), y = H * 0.58
        parts.push(`<rect x="${x}" y="${y}" width="${boxW}" height="${H * 0.22}" rx="20" fill="${pal.card}"/>`)
        const ls = wrapUnits(it, 14)
        ls.slice(0, 2).forEach((l, li) => {
          parts.push(`<text x="${x + boxW / 2}" y="${y + H * 0.11 + li * 36}" text-anchor="middle" font-family="${FONT_STACK}" font-size="28" font-weight="600" fill="${pal.text}">${xmlEsc(l)}</text>`)
        })
      })
    } else {
      const boxW = W - pad * 2
      items.forEach((it, i) => {
        const bh = 110
        parts.push(`<rect x="${pad}" y="${cursorY}" width="${boxW}" height="${bh}" rx="24" fill="${pal.card}"/>`)
        parts.push(`<circle cx="${pad + 56}" cy="${cursorY + bh / 2}" r="10" fill="${pal.accent}"/>`)
        const ls = wrapUnits(it, 22)
        parts.push(`<text x="${pad + 92}" y="${cursorY + bh / 2 + 14}" font-family="${FONT_STACK}" font-size="36" font-weight="600" fill="${pal.text}">${xmlEsc(ls[0])}</text>`)
        cursorY += bh + 28
      })
    }
  }
  if (footer) {
    parts.push(`<line x1="${pad}" y1="${H - pad * 0.9}" x2="${W - pad}" y2="${H - pad * 0.9}" stroke="${pal.sub}" stroke-opacity="0.35" stroke-width="2"/>`)
    parts.push(`<text x="${pad}" y="${H - pad * 0.35}" font-family="${FONT_STACK}" font-size="28" fill="${pal.sub}">${xmlEsc(footer.slice(0, 40))}</text>`)
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${parts.join('')}</svg>`
}
