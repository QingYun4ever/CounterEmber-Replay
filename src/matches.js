'use strict'
// Match list polling and joining (`/ce game spectate <uuid>`).
// The list comes from the official site (api.imc.re/stats/counterember/live) instead of a `/ce game list` in game
// every 15 s (thousands of commands a day; an in-game reply that came 0.4 s after our 3 s timeout read as "no matches"
// and ended a game that was still on). `/ce game list` is only the fallback when the site does not answer, at most
// once a minute, and only on ce-1.
const EventEmitter = require('events')
const https = require('https')
const { ABORTED } = require('./hud')

function fetchLive (timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const req = https.get('https://api.imc.re/stats/counterember/live', { headers: { 'user-agent': 'replay-bot', accept: 'application/json' }, timeout: timeoutMs }, (res) => {
      let d = ''
      res.on('data', c => { d += c })
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error('HTTP ' + res.statusCode))
        try { resolve(JSON.parse(d).matches || []) } catch (e) { reject(e) }
      })
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', reject)
  })
}
// site entry -> the in-game list's shape (updatedAt moves once a round, so only a long silence means stale) ({ id, mode, name (state), map, ct, t, spec })
const fromSite = (m) => {
  const sc = Object.fromEntries((m.teams || []).map(t => [t.id, t.score]))
  const age = Date.now() - Date.parse(m.updatedAt || 0)
  return { id: m.id, mode: String(m.mode || '').replace(/^COUNTEREMBER_/, '').toLowerCase(), name: age > 15 * 60000 ? 'Stale' : 'Live', map: m.map, ct: m.playerCount || 0, t: 0, spec: 0, round: m.round, score: `CT ${sc.CT ?? '?'} : T ${sc.T ?? '?'}`, source: 'site' }
}

const RE = /^([0-9a-f-]{36})\s+(\S+)\s+(\S+)\s+地图:\s*(\S+)\s+CT:(\d+)\s+T:(\d+)\s+旁观:(\d+)/
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

class Matches extends EventEmitter {
  constructor (bot, opts = {}) {
    super()
    this.bot = bot
    this.list = []
    this.current = null // match id we are spectating
    this.following = null // match we are recording: survives the server sending us to the lobby between rounds
    this._missingF = 0
    this.polling = false
    this.pollMs = opts.pollMs || 15000
    this.auto = opts.auto !== false // join the first match whenever we are not in one
    // A new game is only joined up to this round; otherwise we wait in the lobby for the next one to start (0 = join any).
    // 780 official games simulated: 384 complete recordings with 3, 210 with "first in the list", 280 with "lowest round, never wait".
    this.maxJoinRound = opts.maxJoinRound ?? 3
    this.waiting = null // { games, round }: games are on, but all too far in
    this.modes = opts.modes || ['bomb_defusal'] // only these game modes are auto-joined (practice rooms are skipped)
    this.lastRefresh = 0
    this.lastJoinAt = 0
    this._batch = new Map()
    this._bt = null
    this._waiters = []
    this._missing = 0
    this._pollTimer = null
    this.banned = new Map() // match id -> do not auto-join again before (a match we were just thrown out of can linger in the list)
    this.where = opts.where || null // Where: are we on ce-1 (no commands anywhere else)
    this.useSite = opts.site !== false
    this.lastGameList = 0
    this.refusals = new Map() // match id -> refused joins in a row
    this.source = null
    bot.on('message', (m, pos) => { if (pos !== 'chat' && pos !== 'game_info') this._onMessage(m) }) // players could type fake lines
    // a server switch only takes us out of the match: the game goes on and we go back in (index.js gives up on it if
    // we do not manage within a few minutes; the poller ends it when it disappears from the list)
    bot._client.on('state', (n) => { if (n === 'configuration') this._left('server switch') })
    // Spectator = in a match, anything else = lobby. If the server puts us back into a normal game mode while we think
    // we are in a match, the match is over (or we were removed): do not wait for two empty lists.
    bot.on('game', () => {
      if (this.current && Date.now() - this.lastJoinAt > 8000 && this.bot.game && this.bot.game.gameMode !== 'spectator') this._left('back in lobby (game mode ' + this.bot.game.gameMode + ')')
    })
  }

  static parse (text) {
    return String(text).split('\n').map(l => l.trim().replace(/^\|\s*/, '').match(RE)).filter(Boolean)
      .map(f => ({ id: f[1], mode: f[2], name: f[3], map: f[4], ct: +f[5], t: +f[6], spec: +f[7] }))
  }

  _onMessage (m) {
    const text = m.toString()
    if (this.current && Date.now() - this.lastJoinAt < 8000 && /无法加入该对局/.test(text)) {
      const n = (this.refusals.get(this.current) || 0) + 1
      this.refusals.set(this.current, n)
      this._left(n >= 3 ? 'server refused the join 3 times' : 'server refused the join')
      return
    }
    // the in-game list starts with a count line; "0" means really no matches (silence means nothing)
    const hdr = text.match(/===\s*活跃对局:\s*(\d+)\s*===/)
    if (hdr && +hdr[1] === 0 && this._waiters.length) { this._batch.clear(); this._commit(); return }
    // game over: the scoreboard and the stats link follow within a second, then the server sends everyone back
    if (this.following && (/^比赛结束！/.test(text) || ABORTED.test(text))) { const id = this.following; const why = ABORTED.test(text) ? 'game aborted (too few players)' : 'game over'; setTimeout(() => { if (this.following === id) this._ended(why) }, 8000) }
    const found = Matches.parse(text)
    if (!found.length) return
    for (const f of found) this._batch.set(f.id, f)
    clearTimeout(this._bt)
    this._bt = setTimeout(() => this._commit(), 400) // list arrives as several chat lines
  }

  _commit (list = null) {
    this.list = list || [...this._batch.values()]
    if (!list) this._batch.clear()
    this.lastRefresh = Date.now()
    this._waiters.splice(0).forEach(r => r(this.list))
    this.emit('list', this.list)
    // the site does not list every game (some 1v1s are missing): while we are inside the match, trust that over the list
    const inside = this.source === 'site' && this.location === 'match'
    if (this.current && !inside) {
      // a single missed list (lag) must not make us think the match ended
      if (this.list.some(m => m.id === this.current)) this._missing = 0
      else if (++this._missing >= 2) this._left('match ended')
    }
    if (this.following && !inside) {
      if (this.list.some(m => m.id === this.following)) this._missingF = 0
      else if (++this._missingF >= 2) this._ended('gone from the match list')
    }
  }

  _left (why) {
    if (!this.current) return
    console.log(`[matches] left ${this.current.slice(0, 8)} (${why})`)
    // Back in the lobby (it was our camera teleporting to a lobby player, see camera.js) or a join refused while a round is ending:
    // both mean 'try again shortly'. Anything else (match over, server switch) gets a long pause.
    const pause = /^back in lobby/.test(why) ? 3000 : /3 times/.test(why) ? 5 * 60000 : /refused/.test(why) ? 12000 : 90000
    this.banned.set(this.current, Date.now() + pause)
    this.current = null
    this._missing = 0
    this.emit('left', why)
  }

  // The match we were recording is over (or we gave up on it).
  _ended (why) {
    if (!this.following) return
    const id = this.following
    console.log(`[matches] match ${id.slice(0, 8)} over (${why})`)
    this.following = null
    this._missingF = 0
    this.banned.set(id, Date.now() + 10 * 60000) // finished matches linger in the list for a while
    if (this.current === id) this._left(why)
    this.emit('ended', id, why)
  }

  // Where are we? 'connecting' | 'lobby' | 'match' (spectating a match we joined) | 'spectating' (spectator but not via us)
  get location () {
    if (this.bot._client.state !== 'play' || !this.bot.game) return 'connecting'
    if (this.bot.game.gameMode !== 'spectator') return 'lobby'
    return this.current ? 'match' : 'spectating'
  }

  // Fresh list: from the site; if it does not answer, `/ce game list` in game (on ce-1 only, at most once a minute).
  // Resolves with the list. No answer at all keeps the old list and does not count as "the match is gone".
  async refresh (timeoutMs = 5000) {
    if (this.useSite) {
      try {
        const l = (await fetchLive()).map(fromSite)
        this.source = 'site'
        this._commit(l)
        return this.list
      } catch (e) {
        if (!this._siteErrAt || Date.now() - this._siteErrAt > 600000) { this._siteErrAt = Date.now(); console.warn('[matches] imc.re live list failed (' + e.message + '); using /ce game list for now') }
      }
    }
    if (this.where && !this.where.onCE) return this.list
    if (Date.now() - this.lastGameList < 60000) return this.list
    this.lastGameList = Date.now()
    return new Promise((resolve) => {
      if (this.bot._client.state !== 'play') return resolve(this.list)
      const w = (l) => { clearTimeout(t); this.source = 'game'; resolve(l) }
      const t = setTimeout(() => { this._waiters.splice(this._waiters.indexOf(w) >>> 0, 1); resolve(this.list) }, timeoutMs)
      this._waiters.push(w)
      this.bot.chat('/ce game list')
    })
  }

  // sel: index into the current list, or a match uuid.
  join (sel) {
    const s = String(sel).trim()
    const m = /^\d+$/.test(s) ? this.list[+s] : { id: s }
    if (!m) throw new Error(`no match #${s}; refresh the list first`)
    if (this.where && !this.where.onCE) throw new Error('not on ce-1 (' + this.where.lastWhy + ')')
    const wasSpec = this.bot.game && this.bot.game.gameMode === 'spectator'
    if (this.following && this.following !== m.id) this._ended('switched to another match')
    this.following = m.id
    this._missingF = 0
    this.bot.chat(`/ce game spectate ${m.id}`)
    this.current = m.id
    this.lastJoinAt = Date.now()
    this._missing = 0
    console.log(`[matches] joining ${m.id}${m.map ? ' ' + m.map : ''}`)
    this.emit('joined', m.id)
    // not spectating 6 s later => the command did not work; allow a retry
    setTimeout(() => {
      if (this.bot.game && this.bot.game.gameMode === 'spectator') this.refusals.delete(m.id)
      if (this.current === m.id && !wasSpec && this.bot.game && this.bot.game.gameMode !== 'spectator') {
        console.warn('[matches] join did not switch us to spectator; will retry')
        this._left('join failed')
      }
    }, 6000)
    return `joining ${m.id}`
  }


  // A manual `/ce game spectate <id>` typed through `say` should count as our current match.
  noteChat (text) {
    const m = String(text).match(/^\/ce game spectate\s+([0-9a-f-]{36})/)
    if (m) { if (this.following && this.following !== m[1]) this._ended('switched to another match'); this.following = m[1]; this._missingF = 0; this.current = m[1]; this.lastJoinAt = Date.now(); this.emit('joined', m[1]) }
  }

  wanted (m) { return this.modes.includes(m.mode) }
  joinable (m) { return this.wanted(m) && m.name !== 'Ended' && m.name !== 'Stale' && m.ct + m.t > 0 }

  async tick () {
    const l = await this.refresh()
    console.log(`[matches] poll (${this.source || '-'}) -> ${l.length} match(es), current ${this.current ? this.current.slice(0, 8) : 'none'}`)
    if (this.where && !this.where.onCE) return // not on ce-1: no /ce commands (they would all be "Unknown command")
    const now = Date.now()
    // The server parks us as a spectator in a practice room after a (re)login; a second spectate is refused from there.
    if (this.location === 'spectating' && now - this.lastJoinAt > 10000) {
      console.log('[matches] parked in a match we did not choose -> /ce hub')
      this.bot.chat('/ce hub')
      await sleep(3000)
    }
    const free = (m) => this.joinable(m) && (this.banned.get(m.id) || 0) < now
    // stay with the match we are recording (wait while it is between rounds); otherwise take the first joinable one
    const fol = this.following && this.list.find(m => m.id === this.following)
    let next = fol && free(fol) ? fol : null
    this.waiting = null
    if (!this.following) { // (missing from one list does not mean over: _commit decides that)
      const open = this.list.filter(free).sort((a, b) => (a.round ?? 0) - (b.round ?? 0) || (b.ct + b.t) - (a.ct + a.t)) // (the in-game list has no rounds)
      next = open.find(m => !this.maxJoinRound || (m.round ?? 0) <= this.maxJoinRound) || null
      if (!next && open.length && !this.current) this.waiting = { games: open.length, round: open[0].round }
    }
    const w = this.waiting ? `${this.waiting.games} game(s) on, the earliest in round ${this.waiting.round}: waiting for a new one` : ''
    if (w && w !== this._waitMsg) console.log('[matches] ' + w)
    this._waitMsg = w
    if (this.auto && !this.current && next && now - this.lastJoinAt > 3000) { if (!fol) console.log(`[matches] new game ${next.id.slice(0, 8)} ${next.map}, round ${next.round ?? '?'}`); this.join(next.id) }
  }

  setPolling (on, ms) {
    if (ms) this.pollMs = Math.max(3000, ms)
    clearTimeout(this._pollTimer)
    this.polling = !!on
    if (!on) return 'polling off'
    const loop = async () => {
      if (!this.polling) return
      try { await this.tick() } catch (e) { console.warn('[matches] refresh failed: ' + e.message) }
      // while there is something to join and we are not in a match, look again quickly (a round ends every minute or so)
      const quick = this.auto && !this.current && (this.following || this.list.some(m => this.joinable(m)))
      if (this.polling) this._pollTimer = setTimeout(loop, quick ? Math.min(this.pollMs, 5000) : this.pollMs)
    }
    this._pollTimer = setTimeout(loop, 0)
    return `polling every ${this.pollMs / 1000}s`
  }

  // Start polling `delayMs` after entering a server (gives a manual /server or the flow time to finish).
  pollSoon (delayMs) {
    clearTimeout(this._soon)
    this._soon = setTimeout(() => { if (!this.polling) this.setPolling(true) }, delayMs)
  }
}

module.exports = { Matches, sleep }
