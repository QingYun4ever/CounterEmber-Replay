'use strict'
let all = []; let map = ''; let shown = 60; let fullOnly = false
const href = (m) => '/r/' + encodeURIComponent(m.name)
function card (m) {
  const s = score(m)
  return `<article class="glass recc${m.available || m.r2 ? '' : ' gone'}">
    <div class="t1"><a class="map" href="${href(m)}">${esc(mapName(m.map))}</a>${covTag(m)}<span class="grow"></span>${result(m)}</div>
    <div class="t1"><span class="sc"><span class="c-ct">${s.ct}</span> : <span class="c-t">${s.t}</span></span><span class="hint">${s.final ? '最终比分 · ' : ''}${covText(m)}</span></div>
    <div class="meta"><span>${hm(m.start)} – ${hm(m.end)}</span><span>录像 ${fmtDur(m.recMs)}</span><span>${fmtSize(m.size)}</span></div>
    <div class="acts">${downloads(m, '下载')}<a class="btn" href="${href(m)}">详情</a></div>
  </article>`
}
function render () {
  const q = $('q').value.trim().toLowerCase()
  const hit = all.filter(m => (!map || m.map === map) && (!fullOnly || (coverage(m) || {}).full) && (!q || (m.map || '').toLowerCase().includes(q) || mapName(m.map).toLowerCase().includes(q) || (m.id || m.name).toLowerCase().includes(q) || m.name.toLowerCase().includes(q) || m.players.some(p => p.toLowerCase().includes(q))))
  const cnt = {}; for (const m of all) cnt[m.map] = (cnt[m.map] || 0) + 1
  $('maps').innerHTML = [['', '全部'], ...Object.entries(cnt).sort((a, b) => b[1] - a[1]).map(([k]) => [k, mapName(k)])].map(([k, t]) => `<button class="sm" data-map="${esc(k)}" aria-pressed="${k === map}">${esc(t)}</button>`).join('')
  $('sum').textContent = `${hit.length} 场`
  const page = hit.slice(0, shown); const day = (m) => (m.start || m.name).slice(0, 10)
  $('list').innerHTML = page.length ? [...new Set(page.map(day))].map(d => `<h2 class="day">${esc(d)}</h2><div class="recs">${page.filter(m => day(m) === d).map(card).join('')}</div>`).join('') : `<div class="empty">${all.length ? '没有符合条件的录像，换个关键词或地图试试' : '还没有录像'}</div>`
  $('more').hidden = hit.length <= shown
}
async function load () {
  try { const r = await fetch('/api/list'); if (!r.ok) throw new Error(r.status); all = await r.json(); render() } catch (e) { if (!all.length) $('list').innerHTML = '<div class="empty">列表加载失败，请刷新重试</div>' }
}
$('q').oninput = () => { shown = 60; render() }
$('maps').onclick = (e) => { const b = e.target.closest('button'); if (b) { map = b.dataset.map; shown = 60; render() } }
$('full').onclick = () => { fullOnly = !fullOnly; $('full').setAttribute('aria-pressed', fullOnly); shown = 60; render() }
$('more').onclick = () => { shown += 60; render() }
load(); setInterval(() => { if (!document.hidden) load() }, 120000)
