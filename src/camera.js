'use strict'
// Spectator "director": teleport the recording bot next to players so their entities stream in,
// and cycle so every player gets refreshed regularly.
class Camera {
  constructor (bot, log = console.log) {
    this.bot = bot
    this.log = log
    this.timer = null
    this.stats = { tp: 0, ok: 0, fail: 0 }
    this.seen = new Map() // name -> last time we were close enough to see the entity
  }

  // Everything we know about players: tab list + whether we currently see the entity.
  roster () {
    const me = this.bot.username
    const pos = this.bot.entity && this.bot.entity.position
    return Object.values(this.bot.players).filter(p => p.username !== me).map(p => {
      const e = p.entity
      const team = this.bot.teamMap && this.bot.teamMap[p.username]
      return {
        name: p.username, uuid: p.uuid, gm: p.gamemode,
        team: team ? team.team : null,
        visible: !!e,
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

  // Cycle through players. dwellMs: time spent next to each one. Players that cannot be teleported to
  // (other world / not in this match) are skipped without waiting.
  tour ({ dwellMs = 1200, includeSpectators = false, only = null } = {}) {
    this.stopTour()
    let i = 0; let running = true
    const loop = async () => {
      while (running) {
        let list = this.roster().filter(p => (includeSpectators || p.gm !== 3) && (!only || only.includes(p.name)))
        if (!list.length) { await new Promise(r => setTimeout(r, 1000)); continue }
        const p = list[i++ % list.length]
        const ok = await this.tp(p)
        if (ok) { this.seen.set(p.name, Date.now()); await new Promise(r => setTimeout(r, dwellMs)) }
      }
    }
    loop().catch(e => this.log('[camera] tour error: ' + e.message))
    this.timer = { stop: () => { running = false } }
    return 'tour started'
  }

  stopTour () { if (this.timer) { this.timer.stop(); this.timer = null; return 'tour stopped' } return 'no tour running' }
}

module.exports = { Camera }
