'use strict'
const RS = { elimination: '全歼', bomb_defused: '拆弹', bomb_exploded: '爆炸', time_up: '时间到', time: '时间到', timeout: '时间到' }
// with round numbers: the whole game, the rounds that are not on the recording left empty
function rounds (m) {
  const c = coverage(m); const cell = (x, n) => `<div class="rd ${TEAMS[x.w] || ''}" title="${x.w ? esc(x.w) + '获胜' : ''}">${n}<small>${esc(RS[x.r] || x.r || '')}</small></div>`
  const by = new Map(m.rounds.map(x => [x.n, x]))
  if (!c || m.rounds.some(x => !x.n) || by.size !== m.rounds.length) return m.rounds.map((x, i) => cell(x, x.n || i + 1)).join('')
  return Array.from({ length: c.total }, (_, i) => by.has(i + 1) ? cell(by.get(i + 1), i + 1) : `<div class="rd miss" title="没有录到">${i + 1}<small>未录</small></div>`).join('')
}
const num = (v, n = 0) => typeof v === 'number' ? v.toFixed(n) : '—'
const table = ([team, rows]) => `<h3 class="c-${TEAMS[team] || ''}">${esc(team)}</h3><div class="tw"><table><thead><tr><th>玩家</th><th>K</th><th>D</th><th>A</th><th>ADR</th><th>Rating</th></tr></thead><tbody>${rows.map(r =>
  `<tr><td>${esc(r.name)}${r.mvp ? ' <span class="tag warn">MVP</span>' : ''}</td><td>${num(r.k)}</td><td>${num(r.d)}</td><td>${num(r.a)}</td><td>${num(r.adr)}</td><td><b>${num(r.rating, 2)}</b></td></tr>`).join('')}</tbody></table></div>`
async function load () {
  const name = location.pathname.split('/').pop()
  const r = await fetch('/api/r/' + name)
  if (!r.ok) { $('page').innerHTML = `<div class="empty">${r.status === 404 ? '找不到这个录像' : '加载失败，请刷新重试'}</div>`; return }
  const m = await r.json(); const s = score(m); const teams = Object.entries(m.teams || {})
  document.title = `${mapName(m.map)} ${s.ct}:${s.t} · CounterEmber 录像`
  $('page').innerHTML = `<section class="glass card"><div class="now">
      <div><h1>${esc(mapName(m.map))}</h1>${result(m)} ${covTag(m)}</div>
      <div class="score"><span class="ct">${s.ct}<small> CT</small></span><span class="x">:</span><span class="t">${s.t}<small> T</small></span></div>
      <div class="hint">${esc((m.start || '').slice(0, 16))} – ${hm(m.end)}<br>录像 ${fmtDur(m.recMs)} · ${covText(m)} · ${fmtSize(m.size)}</div>
      <span class="grow"></span><div class="row">${downloads(m, '下载 .mcpr')}
      ${/^[0-9a-f-]{36}$/.test(m.id) ? `<a class="btn" href="https://www.imc.re/stats/counterember/matches/${m.id}" target="_blank" rel="noopener">官方战绩</a>` : ''}</div></div></section>
    ${teams.length ? `<section class="glass card"><h2>数据统计</h2>${teams.map(table).join('')}</section>` : ''}
    ${m.rounds.length ? `<section class="glass card"><h2>录到的回合</h2><div class="rounds">${rounds(m)}</div></section>` : ''}
    <p class="hint sum">文件名 ${esc(m.name)}<br>SHA-256 ${esc(m.sha256)}</p>`
}
load().catch(() => { $('page').innerHTML = '<div class="empty">加载失败，请刷新重试</div>' })
