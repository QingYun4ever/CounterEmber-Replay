'use strict'
// Spectator "director": teleport the recording bot next to players so their entities stream in,
// and cycle so every player gets refreshed regularly.
// The tab list holds everyone on ce-1 (lobby and other matches too), and a spectator teleport to a player in another
// world takes us into that world: teleporting to a lobby player put us in the lobby, where the server made us survival
// and the match was lost (several times a round, 2026-12). So we only teleport to players whose entity spawned in our
// current world since we arrived (`here`). Entities from the previous world stay in bot.entities after a respawn and
// do not count.
const { ABORTED } = require('./hud')
class Camera {
  constructor (bot, log = console.log) {
    this.bot = bot
    this.log = log
    this.timer = null
    this.stats = { tp: 0, ok: 0, fail: 0 }
    this.seen = new Map() // name -> last time we were close enough to see the entity
    this.cool = new Map()
    this.poison = new Map() // name -> do not retry before (players the server would not teleport us to)
    this.tourInfo = { running: false, dwellMs: 1200, target: null }
    this.here = new Map() // player name -> when their entity spawned in our current world
    this.world = null
    // a respawn into the same world (the server re-sending our game mode) keeps the entities: only a new world resets
    const onWorld = (pk) => {
      const w = (pk.worldState || pk).name || (pk.worldState || pk).worldName || null
      if (w && w === this.world) return
      this.world = w
      this.here.clear()
    }
    bot._client.on('respawn', onWorld)
    bot._client.on('login', onWorld)
    bot.on('entitySpawn', (e) => { if (e.type === 'player' && e.username && e.username !== bot.username) this.here.set(e.username, Date.now()) })
    // someone leaving the match for the lobby keeps their name in our tab list
    bot.on('message', (m, pos) => {
      if (pos === 'chat') return
      const t = m.toString()
      const j = t.match(/^\|?\s*(\S+) 加入了大厅/)
      if (j) this.here.delete(j[1])
      if (/^(回合结束|比赛结束)！/.test(t) || ABORTED.test(t)) this.roundEndAt = Date.now()
    })
  }

  // Everything we know about players: tab list + whether we currently see the entity.
  roster () {
    const me = this.bot.username
    const pos = this.bot.entity && this.bot.entity.position
    return Object.values(this.bot.players).filter(p => p.username !== me && !/^CEBody/.test(p.username)).map(p => { // CEBody* = corpses (fake players)
      const e = p.entity
      const team = this.bot.teamMap && this.bot.teamMap[p.username]
      return {
        name: p.username, uuid: p.uuid, gm: p.gamemode,
        team: team ? team.team : null,
        visible: !!e && this.here.has(p.username), // (an entity left over from the previous world is not visible)
        here: this.here.has(p.username),
        unreachable: (this.cool.get(p.username) || 0) > Date.now(),
        dist: e && pos ? Math.round(e.position.distanceTo(pos)) : null,
        pos: e ? [e.position.x, e.position.y, e.position.z].map(v => Math.round(v)) : null
      }
    })
  }

  find (q) {
    const l = String(q).toLowerCase()
    return this.roster().find(p => p.name.toLowerCase() === l || p.uuid === q) ||
           this.roster().find(p => p.name.toLowerCase().startsWith(l))
  }

  // Ask the server to teleport us to a player (vanilla spectator menu does exactly this).
  // Resolves true if the server moved us (position packet arrived), false otherwise.
  tp (target, waitMs = 700) {
    const p = typeof target === 'string' ? this.find(target) : target
    if (!p) return Promise.resolve(false)
    this.stats.tp++
    return new Promise((resolve) => {
      let done = false
      const fin = (ok) => { if (done) return; done = true; clearTimeout(t); this.bot.removeListener('forcedMove', on); ok ? this.stats.ok++ : this.stats.fail++; resolve(ok) }
      const on = () => fin(true)
      const t = setTimeout(() => fin(false), waitMs)
      this.bot.once('forcedMove', on)
      this.lastTp = { name: p.name, at: Date.now() }
      this.bot._client.write('spectate', { target: p.uuid })
    })
  }

  // Move in a straight line with raw position packets (spectators are not movement-checked in vanilla;
  // plugins may differ, so speed is configurable). bps = blocks per second.
  async fly (x, y, z, bps = 40) {
    const bot = this.bot
    const step = bps / 20
    const p = bot.entity.position
    for (;;) {
      const dx = x - p.x; const dy = y - p.y; const dz = z - p.z
      const d = Math.hypot(dx, dy, dz)
      if (d < 0.01) return
      const k = Math.min(1, step / d)
      p.set(p.x + dx * k, p.y + dy * k, p.z + dz * k)
      bot._client.write('position', { x: p.x, y: p.y, z: p.z, flags: { onGround: false, hasHorizontalCollision: false } })
      await new Promise(r => setTimeout(r, 50))
    }
  }

  // Forget which players were unreachable (call when entering another match).
  resetCooldowns () { this.cool.clear() }

  // The server threw us out of the match right after teleporting to this player: leave them alone for a while.
  blameLastTp (windowMs = 3000, forMs = 10 * 60000) {
    const t = this.lastTp
    if (!t || Date.now() - t.at > windowMs) return null
    if (Date.now() - (this.roundEndAt || 0) < 6000) return null // a round/game just ended: the server's doing, not the teleport
    this.poison.set(t.name, Date.now() + forMs)
    this.here.delete(t.name)
    return t.name
  }

  // Cycle through players. dwellMs: time spent next to each one. A player the server will not teleport us to
  // (other world / other match) is skipped for cooldownMs. Only runs while we are spectators.
  tour ({ dwellMs = 1200, includeSpectators = false, only = null, cooldownMs = 20000, teamPrefix = 'ember_' } = {}) {
    this.stopTour()
    let i = 0; let running = true
    const sleep = (ms) => new Promise(r => setTimeout(r, ms))
    this.tourInfo = { running: true, dwellMs, target: null }
    const loop = async () => {
      while (running) {
        if (!this.bot.game || this.bot.game.gameMode !== 'spectator') { await sleep(1000); continue }
        const now = Date.now()
        const known = this.roster().filter(p => p.here && (includeSpectators || p.gm !== 3) && (!teamPrefix || (p.team || '').startsWith(teamPrefix)) && (!only || only.includes(p.name)) && !((this.cool.get(p.name) || 0) > now) && !((this.poison.get(p.name) || 0) > now))
        // Someone we saw earlier and no longer see may have gone back to the lobby (nothing tells us), and following them
        // there throws us out: only go to players in sight, each hop brings the ones around them into sight.
        const list = known.filter(p => p.visible)
        if (!list.length) { await sleep(1000); continue }
        const p = list[i++ % list.length]
        const ok = await this.tp(p)
        console.log(`[net] camera tp ${p.name} (${p.team || '-'}) -> ${ok ? 'ok' : 'FAILED'}`)
        if (!running) break
        if (ok) { this.seen.set(p.name, Date.now()); this.tourInfo.target = p.name; await sleep(list.length === 1 ? Math.max(dwellMs, 5000) : dwellMs) } // a lone target does not need re-teleporting every second
        else this.cool.set(p.name, Date.now() + cooldownMs)
      }
    }
    loop().catch(e => this.log('[camera] tour error: ' + e.message))
    this.timer = { stop: () => { running = false; this.tourInfo.running = false; this.tourInfo.target = null } }
    return 'tour started'
  }

  stopTour () { if (this.timer) { this.timer.stop(); this.timer = null; return 'tour stopped' } return 'no tour running' }
}

module.exports = { Camera }
