'use strict'
// Read-only client for the public IMC.RE stats API (what https://www.imc.re/stats/counterember shows), shaped into
// small summaries an LLM can quote in one chat line. Endpoints were read from the site's own frontend.
const API = 'https://api.imc.re'
const GAME = 'counterember'
const r2 = (x) => (typeof x === 'number' ? Math.round(x * 100) / 100 : x)
const pct = (x) => (typeof x === 'number' ? Math.round(x * 1000) / 10 + '%' : x)
const bj = (t) => t ? new Date(t).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : null
const MODE = (m) => String(m || '').replace(/^COUNTEREMBER_/, '').toLowerCase()

const cache = new Map() // url -> { t, v }: the same question twice in a row should not hit the site twice
async function get (path, ttl = 30000) {
  const hit = cache.get(path)
  if (hit && Date.now() - hit.t < ttl) return hit.v
  const r = await fetch(API + path, { headers: { accept: 'application/json', 'user-agent': 'replay-bot' }, signal: AbortSignal.timeout(15000) })
  const text = await r.text()
  let v
  try { v = JSON.parse(text) } catch (_) { v = null }
  if (!r.ok) throw new Error(r.status === 404 || text === 'NOT_FOUND' ? 'not found' : `HTTP ${r.status} ${(v && v.message) || text.slice(0, 80)}`)
  cache.set(path, { t: Date.now(), v })
  if (cache.size > 200) cache.delete(cache.keys().next().value)
  return v
}

const metrics = (m = {}) => ({ rating: r2(m.rating), kd: r2(m.kd), adr: r2(m.adr), kast: pct(m.kast), hs: pct(m.hsRate), kills: m.kills, plants: m.plants, defuses: m.defuses, bestRating: r2(m.maxRating) })

async function player (name) {
  try {
    const j = await get(`/stats/${GAME}/players/${encodeURIComponent(name)}`)
    const s = j.summary || {}
    return {
      name: s.name, matches: s.matches, wins: s.wins, winRate: pct(s.winRate), mvps: s.mvps, ...metrics(s.metrics),
      rank: j.rank && j.rank.position ? `${j.rank.position}/${j.rank.total}` : (j.rank && j.rank.needMatches ? `还差 ${j.rank.needMatches} 场上榜` : null),
      firstMatch: bj(j.career && j.career.firstMatchAt), lastMatch: bj(j.career && j.career.lastMatchAt),
      hoursPlayed: j.career ? Math.round(j.career.playSeconds / 360) / 10 : null,
      winStreak: j.streaks, records: (j.records || []).slice(0, 4).map(x => ({ what: x.key, value: r2(x.value), map: x.map, when: bj(x.endedAt) })),
      url: `https://www.imc.re/stats/${GAME}/players/${encodeURIComponent(s.name || name)}`
    }
  } catch (e) {
    if (e.message !== 'not found') throw e
    const found = await get(`/stats/players/search?q=${encodeURIComponent(name)}`).catch(() => [])
    return { error: `没有找到玩家 ${name}`, similar: (found || []).filter(p => (p.games || []).includes(GAME)).slice(0, 5).map(p => p.name) }
  }
}

async function recentMatches (limit = 5) {
  const j = await get(`/stats/${GAME}/matches?page=1`)
  return (j.matches || []).slice(0, Math.min(10, limit)).map(m => ({
    id: m.id, map: m.map, mode: MODE(m.mode), score: (m.teams || []).map(t => `${t.id} ${t.score}`).join(' : '),
    winner: m.winner || '平局', ended: bj(m.endedAt), top: (m.top || []).map(t => `${t.name}(${t.team}) ${r2(t.value)}`)
  }))
}

async function match (id) {
  if (!/^[0-9a-f-]{8,36}$/i.test(id)) return { error: 'match id looks wrong' }
  if (id.length < 36) { // a short id: look it up among recent matches
    const recent = await get(`/stats/${GAME}/matches?page=1`)
    const m = (recent.matches || []).find(x => x.id.startsWith(id))
    if (!m) return { error: `最近的对局里没有 ${id}` }
    id = m.id
  }
  const j = await get(`/stats/matches/${id}`)
  const m = j.match
  return {
    id: m.id, map: m.map, mode: MODE(m.mode), live: m.live, winner: m.winner || '平局',
    score: (m.teams || []).map(t => `${t.id} ${t.score}`).join(' : '), started: bj(m.startedAt), ended: bj(m.endedAt),
    rounds: (m.rounds && m.rounds.list || []).length,
    players: (j.players || []).sort((a, b) => (b.metrics && b.metrics.rating || 0) - (a.metrics && a.metrics.rating || 0)).map(p => ({
      name: p.name, team: p.team, mvp: p.mvp || undefined, k: p.stats.kills, d: p.stats.deaths, a: p.stats.assists, rating: r2(p.metrics && p.metrics.rating), adr: r2(p.metrics && p.metrics.adr)
    })),
    url: `https://www.imc.re/stats/${GAME}/matches/${m.id}`
  }
}

const METRICS = ['rating', 'kills', 'kd', 'adr', 'kast', 'hsRate', 'plants', 'defuses']
async function leaderboard (metric = 'rating', period = 'all', limit = 10) {
  if (!METRICS.includes(metric)) metric = 'rating'
  if (!['all', 'today', 'yesterday'].includes(period)) period = 'all'
  // the API returns everyone who qualifies, ordered by rating whatever `metric` says: sort here
  const j = await get(`/stats/${GAME}/leaderboard?period=${period}`, 60000)
  const val = (p) => (p.metrics && p.metrics[metric]) || 0
  const rows = (j.players || []).slice().sort((a, b) => val(b) - val(a))
  return {
    period, metric, minMatches: j.minMatches, qualified: rows.length,
    players: rows.slice(0, Math.min(20, limit)).map((p, i) => ({ n: i + 1, name: p.name, [metric]: ['kast', 'hsRate'].includes(metric) ? pct(val(p)) : r2(val(p)), rating: r2(p.metrics.rating), matches: p.matches }))
  }
}

async function live () {
  const j = await get(`/stats/${GAME}/live`, 10000)
  return (j.matches || []).map(m => ({ id: m.id, map: m.map, mode: MODE(m.mode), score: (m.teams || []).map(t => `${t.id} ${t.score}`).join(' : ') }))
}

async function overview () {
  const j = await get(`/stats/${GAME}/overview`, 60000)
  return { totalMatches: j.totals && j.totals.matches, totalPlayers: j.totals && j.totals.players, top: (j.top || []).slice(0, 5).map(p => ({ name: p.name, rating: r2(p.metrics.rating), matches: p.matches })) }
}

module.exports = { player, recentMatches, match, leaderboard, live, overview, METRICS }
