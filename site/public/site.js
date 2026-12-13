'use strict'
const $ = (id) => document.getElementById(id)
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
// map key -> name, as on www.imc.re (dust3 and tuscan are not in its table: ours)
const MAPS = { inferno: '炼狱小镇', infernonew: '新炼狱小镇', anubis: '阿努比斯', dust2: '沙漠2', dust3: '沙漠3', swyly: '死亡游乐园', ygyj: '远古遗迹', cache: '死城之谜', mirage: '荒漠迷城', nuke: '核子危机', vertigo: '殒命大厦', tuscan: '托斯卡纳' }
const mapName = (k) => (Object.hasOwn(MAPS, k) && MAPS[k]) || k || '未知地图'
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
// how much of the game is on the recording: { got, total, full } (null while the final score is unknown)
function coverage (m) {
  const s = score(m); const total = s.ct + s.t
  if (!s.final || !total) return null
  const got = Math.min(m.rounds.length, total)
  return { got, total, full: got >= total * 0.9 }
}
const covTag = (m) => { const c = coverage(m); return c ? `<span class="tag ${c.full ? 'ok' : 'warn'}" title="${c.full ? '录到九成以上的回合' : '中途进场或中断，只录到一部分回合'}">${c.full ? '完整' : '部分'}</span>` : '' }
const covText = (m) => { const c = coverage(m); return c ? `录到 ${c.got} / ${c.total} 回合` : `录到 ${m.rounds.length} 个回合` }
const result = (m) => m.aborted ? '<span class="tag" title="一方队伍人数不足，服务器提前结束了比赛">提前结束</span>' : m.winner === '平局' ? '<span class="tag">平局</span>' : m.winner ? `<span class="tag ${TEAMS[m.winner] || ''}">${esc(m.winner)}胜</span>` : '<span class="tag">结果未知</span>'

// notice on entering, once per browser (bump the key when the text changes); the footer always says it too
const NOTICE = 'notice-1'
const seen = () => { try { return localStorage.getItem(NOTICE) } catch (_) { return null } }
if (!seen()) {
  document.body.insertAdjacentHTML('beforeend', `<dialog id="notice" aria-labelledby="notice-h"><h2 id="notice-h">进站提醒</h2>
    <p>本站由玩家<b>纸箱</b>制作，与 <b>IMC 开发团队无关</b>，请勿因本站的事打扰他们。</p>
    <p>有事请咨询 QQ <b class="qq">3129280891</b></p>
    <form method="dialog"><button class="pri" autofocus>知道了</button></form></dialog>`)
  const d = $('notice')
  d.addEventListener('close', () => { try { localStorage.setItem(NOTICE, '1') } catch (_) {} })
  d.showModal()
}
