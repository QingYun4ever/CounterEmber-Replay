'use strict'
// Fill winner / final score / player stats of recorded games from the official site (imc.re) where the sidecar
// (<file>.mcpr.json) lacks them: the bot missed the end of the game (sent to the lobby, restarted ...).
// node tools/fillresults.js [recordingsDir]
const fs = require('fs')
const path = require('path')
const stats = require('../src/imcstats')
const dir = process.argv[2] || path.join(__dirname, '..', 'recordings')
const T = { CT: '反恐精英', T: '恐怖分子' }
;(async () => {
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.mcpr.json'))) {
    const p = path.join(dir, f)
    const j = JSON.parse(fs.readFileSync(p, 'utf8'))
    const m = j.match
    if (!m || !m.id || (m.result && (m.result.aborted || (m.result.winner && m.result.score)))) continue
    let o = null
    try { o = await stats.match(m.id) } catch (e) { console.log(f, 'error', e.message); continue }
    if (!o || o.error || o.live) { console.log(f, 'not available', o && (o.error || 'live')); continue }
    m.result = m.result || { winner: null, teams: {} }
    if (!m.result.winner) m.result.winner = T[o.winner] || o.winner
    m.result.score = o.score
    m.result.official = true
    if (!Object.keys(m.result.teams || {}).length) {
      m.result.teams = {}
      for (const x of o.players) (m.result.teams[T[x.team] || x.team] = m.result.teams[T[x.team] || x.team] || []).push({ name: x.name, mvp: !!x.mvp, k: x.k, d: x.d, a: x.a, adr: Math.round(x.adr || 0), kast: null, rating: x.rating, provisional: false, rounds: null })
    }
    fs.writeFileSync(p + '.tmp', JSON.stringify(j, null, 1)); fs.renameSync(p + '.tmp', p)
    console.log(f, '->', m.result.winner, o.score)
  }
})()
