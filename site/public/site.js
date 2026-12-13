'use strict'
const $ = (id) => document.getElementById(id)
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
const TEAMS = { 反恐精英: 'ct', 恐怖分子: 't' }
const fmtDur = (ms) => { const s = Math.floor((ms || 0) / 1000); return s < 60 ? `${s} 秒` : `${Math.round(s / 60)} 分钟` }
const fmtSize = (b) => (b / 1e6).toFixed(1) + ' MB'
// the bucket first (fast, keeps everything), this server's own copy as the second way
function downloads (m, label) {
  const own = m.available ? '/dl/' + encodeURIComponent(m.name) : null; const r2 = /^https:\/\//.test(m.r2 || '') ? m.r2 : null
  if (!own && !r2) return '<span class="hint">文件已过期</span>'
  return `<a class="btn pri" href="${esc(r2 || own)}" download>${label}</a>${r2 && own ? `<a class="btn" href="${esc(own)}" download>香港线路</a>` : ''}`
}
const hm = (t) => esc((t || '').slice(11, 16))
// official final score, else the rounds we saw
function score (m) {
  const f = (m.score || '').match(/CT (\d+) : T (\d+)/)
  const w = m.rounds.map(r => r.w || r)
  return f ? { ct: +f[1], t: +f[2], final: true } : { ct: w.filter(x => TEAMS[x] === 'ct').length, t: w.filter(x => TEAMS[x] === 't').length, final: false }
}
const result = (m) => m.winner === '平局' ? '<span class="tag">平局</span>' : m.winner ? `<span class="tag ${TEAMS[m.winner] || ''}">${esc(m.winner)}胜</span>` : '<span class="tag">结果未知</span>'
