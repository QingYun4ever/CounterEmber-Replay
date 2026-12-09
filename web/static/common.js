'use strict'
/* shared helpers for every page */
const $ = (id) => document.getElementById(id)
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
const setHtml = (el, h) => { if (typeof el === 'string') el = $(el); if (el && el._h !== h) { el._h = h; el.innerHTML = h } } // no-op redraws would eat clicks
const TZ = 'Asia/Shanghai'
const _dtf = new Intl.DateTimeFormat('zh-CN', { timeZone: TZ, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
const fmtTime = (ms) => { const o = {}; _dtf.formatToParts(new Date(ms)).forEach(p => { o[p.type] = p.value }); return `${o.year}-${o.month}-${o.day} ${o.hour === '24' ? '00' : o.hour}:${o.minute}:${o.second}` }
const fmtClock = (ms) => fmtTime(ms).slice(11)
const fmtDur = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); const h = Math.floor(s / 3600); return `${h ? h + ':' : ''}${String(Math.floor(s / 60) % 60).padStart(h ? 2 : 1, '0')}:${String(s % 60).padStart(2, '0')}` }
const fmtSize = (b) => b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.round(b / 1024) + ' KB'
const TEAMS = { 反恐精英: 'ct', 恐怖分子: 't' }

async function cmd (line) {
  const r = await fetch('/api/cmd', { method: 'POST', headers: { 'content-type': 'application/json', 'x-ui': '1' }, body: JSON.stringify({ line }) })
  return r.json()
}

// result of the structural check of a recording (src/mcprcheck.js): file complete and readable, header present
const checkTag = (c) => !c ? '<span class="tag" title="还没检查">检查中…</span>'
  : c.ok ? '<span class="tag ok" title="能解压、开头完整（登录包、配置、进服包）、记录完整、校验值正确、资源包齐全">✓ 文件完好</span>'
    : `<span class="tag bad" title="${esc((c.problems || []).join('\n'))}">✗ 文件有问题</span>`

// Before ending a recording by hand: say which one and what stopping does (a game stopped midway becomes two files).
async function confirmStopRec () {
  let s = null
  try { s = await (await fetch('/api/state')).json() } catch (_) {}
  const r = s && s.rec
  if (!r || !r.recording) return confirm('现在没有在录像。仍然执行 rec stop？')
  const name = (r.file || '').split('/').pop()
  if (r.match && r.kept) {
    return confirm(`⚠ 正在录一整局对局：\n${name}\n已录 ${fmtDur(r.durationMs)}\n\n` +
      '对局结束时会自动保存，不需要手动停止。\n现在停止会把这局切成两个文件（bot 会马上在同一局开新文件）。\n\n确定要停止吗？')
  }
  return confirm(`正在录：${name}（${fmtDur(r.durationMs)}）\n保存并结束这个录像？`)
}

// top bar: brand, navigation, live status pills (all pages)
function topbar (cur) {
  const nav = [['/', '概览'], ['/recordings', '录像'], ['/logs', '日志']]
  document.body.insertAdjacentHTML('afterbegin', `<header class="top">
    <div class="brand"><span class="dot" id="tb-dot"></span>Replay Bot</div>
    <nav class="nav">${nav.map(([h, t]) => `<a href="${h}" class="${h === cur ? 'cur' : ''}">${t}</a>`).join('')}</nav>
    <span class="grow"></span><div class="pills" id="tb-pills"></div></header>`)
}
const LOC = { connecting: '连接中', lobby: '大厅', match: '对局中', spectating: '旁观（非自动）' }
function renderTopbar (s) {
  if (!s) { setHtml('tb-pills', '<span class="pill bad">与 bot 断开，重连中…</span>'); $('tb-dot').className = 'dot'; return }
  const on = s.bot.state === 'play'
  $('tb-dot').className = 'dot' + (on ? ' on' : '')
  const r = s.rec
  const pills = [
    `<span class="pill ${on ? 'ok' : ''}">${on ? esc(s.username) : esc(s.bot.state) + '…'}</span>`,
    `<span class="pill ${s.matches.location === 'match' ? 'acc' : ''}">${LOC[s.matches.location] || esc(s.matches.location)}</span>`,
    r.recording ? `<span class="pill ${r.paused ? 'paused' : 'rec'}">${r.paused ? '⏸ 暂停' : '● 录制'} ${fmtDur(r.durationMs)}</span>` : '<span class="pill">未录制</span>'
  ]
  const d = s.disk
  if (d && d.free != null && d.free < 3e9) pills.push(`<span class="pill bad" title="录像共 ${fmtSize(d.recBytes)}，${d.files} 个文件">磁盘只剩 ${(d.free / 1e9).toFixed(1)} GB</span>`)
  setHtml('tb-pills', pills.join(''))
}

// one SSE connection per page: state every second, log entries as they come
function live ({ onState, onLog } = {}) {
  let es
  const open = () => {
    es = new EventSource('/api/events')
    es.addEventListener('state', (e) => { const s = JSON.parse(e.data); renderTopbar(s); onState && onState(s) })
    if (onLog) es.addEventListener('log', (e) => onLog(JSON.parse(e.data)))
    es.onerror = () => { renderTopbar(null) }
  }
  open()
}
