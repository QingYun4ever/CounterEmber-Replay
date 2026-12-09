'use strict'
// Things the bot says in the lobby by itself (all through the chat queue, so the 3 s rule holds):
// - the result of a game it just recorded, once it is back in the lobby (official stats when they are up, else what
//   it parsed from chat);
// - a hello when a player from the greet list comes into the lobby ("<name> 加入了大厅"), at most once per
//   greetCooldownMin per player.
const stats = require('./imcstats')
const pick = (a) => a[Math.floor(Math.random() * a.length)]
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
const TEAM = { 反恐精英: 'CT', 恐怖分子: 'T' }
const r2 = (x) => (typeof x === 'number' ? x.toFixed(2) : x)

const GREETS = ['{name} 来啦喵~ (=^･ω･^=)', '欢迎 {name} 回来喵 ฅ^•ﻌ•^ฅ', '{name}！等你好久了喵~', '嗨 {name} ≽^•⩊•^≼', '{name} 来了来了 (ฅ\'ω\'ฅ)']

class LobbyTalk {
  constructor (bot, opts = {}, { location, followList }) {
    this.bot = bot
    this.location = location
    this.followList = followList
    this.results = opts.results !== false
    this.greet = opts.greet !== false
    this.greetNames = (opts.greetNames || []).map(n => n.toLowerCase())
    this.greetEveryone = !!opts.greetEveryone
    this.greetCooldownMs = (opts.greetCooldownMin || 30) * 60000
    this.greeted = new Map()
    this.stats = { reports: 0, greets: 0 }
    bot.on('message', (m, pos) => {
      if (pos === 'chat' || pos === 'game_info') return
      const r = m.toString().trim().match(/^(\S+) 加入了大厅$/)
      if (r) this._joined(r[1])
    })
  }

  _wantGreet (name) {
    const n = name.toLowerCase()
    return this.greetEveryone || this.greetNames.includes(n) || this.followList().includes(n)
  }

  async _joined (name) {
    if (!this.greet || name === this.bot.username || !this._wantGreet(name)) return
    const now = Date.now()
    if (now - (this.greeted.get(name) || 0) < this.greetCooldownMs) return
    this.greeted.set(name, now)
    await sleep(2000 + Math.random() * 3000) // not instantly, like a person
    if (this.location() !== 'lobby') return
    this.stats.greets++
    console.log(`[lobby] greeting ${name}`)
    this.bot.chat(pick(GREETS).replace('{name}', name), 1)
  }

  // e: the match log entry of the game that just ended (before it is cleared)
  async report (e, why) {
    if (!this.results || !e || why !== 'game over') return
    // wait to be back in the lobby (the server sends everyone there after the scoreboard); when games follow each
    // other the bot is spectating the next one within seconds: then say it from there (spectators can chat too)
    for (let i = 0; i < 15 && this.location() !== 'lobby'; i++) await sleep(1000)
    await sleep(3000)
    let line = null
    const id = (e.statsUrl || '').split('/').pop() || e.id
    for (const wait of [0, 8000, 20000]) { // the official page shows up a few seconds after the game
      if (wait) await sleep(wait)
      try {
        const m = await stats.match(id)
        if (m && !m.error && !m.live) { line = this._lineOfficial(m); break }
      } catch (_) {}
    }
    if (!line) line = this._lineLocal(e)
    if (!line) return
    this.stats.reports++
    console.log(`[lobby] result: ${line}`)
    this.bot.chat(line, 1)
  }

  _lineOfficial (m) {
    const [a, b] = m.score.split(' : ').map(s => s.split(' ').pop())
    const mvp = m.players.find(p => p.mvp) || m.players[0]
    const res = m.winner === '平局' ? `${a}:${b} 打平了` : `${m.winner} ${Math.max(a, b)}:${Math.min(a, b)} 赢了`
    return `喵~ ${m.map} 打完啦：${res}${mvp ? `，MVP ${mvp.name}（${r2(mvp.rating)}）` : ''} ฅ^•ﻌ•^ฅ`
  }

  _lineLocal (e) {
    const r = e.result
    if (!r || !r.winner) return null
    const all = Object.values(r.teams || {}).flat()
    const mvp = all.find(p => p.mvp) || all.sort((x, y) => y.rating - x.rating)[0]
    return `喵~ ${e.map || ''} 打完啦：${TEAM[r.winner] || r.winner} 赢了${mvp ? `，MVP ${mvp.name}（${r2(mvp.rating)}）` : ''} ฅ^•ﻌ•^ฅ`
  }

  info () { return { results: this.results, greet: this.greet, greetNames: this.greetNames, greetEveryone: this.greetEveryone, stats: this.stats } }
}

module.exports = { LobbyTalk }
