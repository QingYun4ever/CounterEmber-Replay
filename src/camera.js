'use strict'
// Spectator camera. Default: a fixed station high above the middle of the map (`station`). Players' clients show our name
// tag where we are, so a camera that sits on players (the old `tour`) told their opponents where they were (reported
// 2026-12-18, 1v1 games). The server sends players within ~64 blocks (view distance 4); maps are about 90 x 95 around
// the middle, so the middle sees 98-100% of all player positions (measured on recordings; inferno 77-96%).
// `tour` (teleport from player to player) is still there as a manual command.
// The tab list holds everyone on ce-1 (lobby and other matches too), and a spectator teleport to a player in another
// world takes us into that world: teleporting to a lobby player put us in the lobby, where the server made us survival
// and the match was lost (several times a round, 2026-12). So we only teleport to players whose entity spawned in our
// current world since we arrived (`here`). Entities from the previous world stay in bot.entities after a respawn and
// do not count.
const { ABORTED } = require('./hud')
// map -> middle of where players were (1st..99th percentile of positions in our recordings) and a height above it
const STATIONS = {
  anubis: [1, -4, 30], dust2: [-3, 3, 33], infernonew: [0, 0, 16], inferno: [4, 32, 35], vertigo: [0, 10, 24], mirage: [-1, 1, 60],
  nuke: [-17, 0, 31], cache: [5, 10, 60], dust3: [5, 0, 28], swyly: [-22, 13, 44], ygyj: [-3, -1, 30], tuscan: [-10, 0, 44]
}
const DEFAULT_STATION = [0, 0, 40] // a map not seen yet: they are all built around 0,0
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
  async fly (x, y, z, bps = 10) {
    const p = this.bot.entity.position
    for (;;) { // (the physics loop sends the position: writing it here as well doubled the packet rate)
      const dx = x - p.x; const dy = y - p.y; const dz = z - p.z
      const d = Math.hypot(dx, dy, dz)
      if (d < 0.01) return
      const k = Math.min(1, bps / 20 / d)
      p.set(p.x + dx * k, p.y + dy * k, p.z + dz * k)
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

  // Fly to the map's station and stay there (at most `bps` blocks/s; only the position changes, mineflayer's physics loop
  // sends it once per tick). The server may move us (forcedMove): we fly back. Ends with stopTour().
  station (map, bps = 10) {
    this.stopTour()
    const [x, z, y] = STATIONS[map] || DEFAULT_STATION
    const target = { x: x + 0.5, y, z: z + 0.5 }
    const bot = this.bot
    this.tourInfo = { running: true, station: { map, ...target }, target: null }
    const iv = setInterval(() => {
      const e = bot.entity
      if (!bot.game || bot.game.gameMode !== 'spectator' || !e || !e.position) return
      const p = e.position; const dx = target.x - p.x; const dy = target.y - p.y; const dz = target.z - p.z; const d = Math.hypot(dx, dy, dz)
      e.pitch = -1.0; e.yaw = 0 // looking down at the map (mineflayer angles)
      if (d < 0.05) return
      const k = Math.min(1, bps / 20 / d)
      p.set(p.x + dx * k, p.y + dy * k, p.z + dz * k)
    }, 50)
    this.timer = { stop: () => { clearInterval(iv); this.tourInfo.running = false; this.tourInfo.station = null } }
    this.log(`[camera] station ${map || '?'} at ${target.x} ${target.y} ${target.z}`)
    return 'station'
  }

  stopTour () { if (this.timer) { this.timer.stop(); this.timer = null; return 'tour stopped' } return 'no tour running' }
}

module.exports = { Camera, STATIONS }
