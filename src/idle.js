'use strict'
// Lobby behaviour so the bot does not just stand there: wander randomly (never off an edge, never far from where it
// started), look at nearby players, and optionally "scare" them: walk up close, stare, crouch/jump a little, then back off.
// Only active in a normal game mode (the lobby); spectator = in a match = the camera takes over.
const { Vec3 } = require('vec3')

// A real (online-mode) player has a version-4 uuid, the same one the tab list has for that name. NPCs wearing a
// player's name (a fixed "xia_ke" standing in the lobby) have another uuid version and/or no matching tab entry.
function isRealPlayer (bot, e) {
  if (!e || e.type !== 'player' || !e.username || !e.uuid || e === bot.entity) return false
  if (/^CEBody/.test(e.username)) return false
  if (e.uuid[14] !== '4') return false
  const p = bot.players[e.username]
  return !(p && p.uuid && p.uuid !== e.uuid)
}

const rnd = (a, b) => a + Math.random() * (b - a)
const pick = (arr) => arr[Math.floor(Math.random() * arr.length)]

class Idle {
  constructor (bot, opts = {}) {
    this.bot = bot
    this.enabled = opts.enabled !== false
    this.scare = opts.scare !== false
    this.radius = opts.radius || 20 // wander at most this far from the anchor
    this.lookRange = opts.lookRange || 16
    // players to follow around the lobby whenever they are in sight (case-insensitive names)
    this.follow = (opts.follow || []).map(n => n.toLowerCase())
    this.followDist = opts.followDist || 2.5
    this.following = null
    // now and then say an emoticon in the lobby while wandering or following (not too often: servers mute spam)
    this.chat = opts.chat !== false
    this.emotes = opts.emotes || ['UwU', 'OvO', 'QwQ', 'OwO', 'qwq', 'awa', 'TwT', '>w<', '^w^', 'owo', 'Orz', '(=^･ω･^=)', '(｡･ω･｡)', 'ヾ(•ω•`)o', '(￣▽￣)', '(´・ω・`)', '(*/ω＼*)', 'ε=ε=ε=┌(;￣▽￣)┘']
    this.chatEvery = opts.chatEverySec || [90, 240] // seconds between lines, random in this range
    this.nextChatAt = 0
    this.lastEmote = null
    this.mode = 'idle' // idle | walk | approach | stare | retreat
    this.until = 0
    this.heading = 0
    this.anchor = null
    this.readyAt = Infinity
    this.cooldownUntil = 0
    this.lastPos = null
    this.lastMoveCheck = 0
    this.timer = null
    // The join check ("do not move") must be over before we start moving.
    bot.on('login', () => { this.readyAt = Date.now() + 12000; this.anchor = null; this.nextChatAt = 0 })
    bot.on('message', (m) => {
      const t = m.toString()
      if (/机器人检测已开始/.test(t)) this.readyAt = Date.now() + 20000
      else if (/验证通过/.test(t)) this.readyAt = Date.now() + 3000
    })
  }

  start () { if (!this.timer) this.timer = setInterval(() => { try { this._tick() } catch (e) { console.warn('[idle] ' + e.message) } }, 200) }

  _maybeChat (tgt) {
    if (!this.chat || !this.emotes.length || !this._inLobby() || !(tgt || this._active())) return
    const now = Date.now()
    if (!this.nextChatAt) { this.nextChatAt = now + 1000 * rnd(20, this.chatEvery[0]); return }
    if (now < this.nextChatAt) return
    this.nextChatAt = now + 1000 * rnd(this.chatEvery[0], this.chatEvery[1])
    let e = pick(this.emotes)
    for (let i = 0; i < 5 && e === this.lastEmote && this.emotes.length > 1; i++) e = pick(this.emotes)
    this.lastEmote = e
    this.bot.chat(e)
  }

  _inLobby () {
    const b = this.bot
    return b._client.state === 'play' && b.entity && b.game && b.game.gameMode !== 'spectator' && Date.now() > this.readyAt
  }

  _active () { return this.enabled && this._inLobby() }

  _followTarget () {
    if (!this.follow.length) return null
    const me = this.bot.entity.position
    for (const e of Object.values(this.bot.entities)) {
      if (!e.position || !this.follow.includes((e.username || '').toLowerCase()) || !isRealPlayer(this.bot, e)) continue
      return { e, d: e.position.distanceTo(me) }
    }
    return null
  }

  // walk after the target, keep ~followDist away, sprint when far, hop up steps; stop at edges and just watch
  _followStep (t) {
    const b = this.bot
    const me = b.entity.position
    const e = t.e
    if (this.following !== e.username) { console.log(`[idle] following ${e.username} (${Math.round(t.d)} blocks away)`); this.following = e.username }
    this.mode = 'follow'
    if (t.d <= this.followDist) { this._halt(); b.setControlState('jump', false); this._lookAt(e); return }
    const yaw = Math.atan2(-(e.position.x - me.x), -(e.position.z - me.z))
    if (!this._safe(yaw, 1) && e.position.y < me.y - 3.5) { this._halt(); this._lookAt(e); return } // they dropped down further than we would
    b.look(yaw, 0, true).catch(() => {})
    b.setControlState('forward', true)
    b.setControlState('sprint', t.d > 6)
    this._moving = true
    // a block at foot level ahead (a step) or a player above us: jump
    const ahead = b.blockAt(new Vec3(Math.floor(me.x - Math.sin(yaw) * 0.9), Math.floor(me.y), Math.floor(me.z - Math.cos(yaw) * 0.9)))
    b.setControlState('jump', !!(ahead && ahead.boundingBox === 'block') || (e.position.y > me.y + 0.6 && t.d < 4))
  }

  _stop () { if (this.mode !== 'idle' || this._moving) { this.bot.clearControlStates(); this._moving = false; this.mode = 'idle' } }

  // Is there ground to stand on `dist` blocks ahead in direction yaw (mineflayer yaw: 0 = -z... uses -sin/-cos)?
  _safe (yaw, dist = 2) {
    const p = this.bot.entity.position
    for (let d = 1; d <= dist; d++) {
      const x = p.x - Math.sin(yaw) * d; const z = p.z - Math.cos(yaw) * d
      let ground = false
      for (let dy = 0; dy <= 3 && !ground; dy++) {
        const b = this.bot.blockAt(new Vec3(Math.floor(x), Math.floor(p.y) - 1 - dy, Math.floor(z)))
        if (b === null) return false // unloaded chunk: do not go there
        if (b.boundingBox === 'block') ground = true
      }
      if (!ground) return false
      const head = this.bot.blockAt(new Vec3(Math.floor(x), Math.floor(p.y) + 1, Math.floor(z)))
      if (head && head.boundingBox === 'block' && d === 1) return false // wall
    }
    return true
  }

  _nearestPlayer () {
    const me = this.bot.entity.position
    let best = null; let bd = this.lookRange
    for (const e of Object.values(this.bot.entities)) {
      if (!e.position || !isRealPlayer(this.bot, e) || e.username === this.bot.username) continue
      const d = e.position.distanceTo(me)
      if (d < bd) { bd = d; best = e }
    }
    return best ? { e: best, d: bd } : null
  }

  _lookAt (e) {
    const eye = e.position.offset(0, (e.height || 1.8) * 0.9, 0)
    this.bot.lookAt(eye, false).catch(() => {})
  }

  _go (yaw, sprint = false) {
    const b = this.bot
    b.look(yaw, 0, false).catch(() => {})
    b.setControlState('forward', true)
    b.setControlState('sprint', sprint)
    this._moving = true
  }

  _halt () { this.bot.setControlState('forward', false); this.bot.setControlState('sprint', false); this._moving = false }

  _tick () {
    const b = this.bot
    const tgt = this._inLobby() ? this._followTarget() : null
    this._maybeChat(tgt)
    if (tgt) return this._followStep(tgt)
    if (this.following) {
      console.log(`[idle] lost sight of ${this.following}`)
      this.following = null; this._halt(); b.setControlState('jump', false); this.mode = 'idle'; this.until = 0
      if (b.entity) this.anchor = b.entity.position.clone() // wander around where we ended up, not back where we started
    }
    if (!this._active()) return this._stop()
    const now = Date.now()
    const me = b.entity.position
    if (!this.anchor) this.anchor = me.clone()

    // stuck while trying to walk? turn around and hop
    if (this._moving && now - this.lastMoveCheck > 1200) {
      if (this.lastPos && this.lastPos.distanceTo(me) < 0.25) { b.setControlState('jump', true); setTimeout(() => b.setControlState('jump', false), 250); this.mode = 'idle'; this.until = 0; this._halt() }
      this.lastPos = me.clone(); this.lastMoveCheck = now
    }

    const near = this._nearestPlayer()
    if (now < this.until) return this._continue(near)

    // pick the next thing to do
    if (this.scare && near && near.d < 14 && now > this.cooldownUntil && Math.random() < 0.7) {
      this.mode = 'approach'; this.until = now + rnd(4000, 8000)
      return
    }
    if (this.mode === 'approach' || this.mode === 'stare') {
      // finished staring: back off for a while so we do not follow people forever
      this.mode = 'retreat'; this.cooldownUntil = now + rnd(15000, 30000); this.until = now + rnd(1500, 3000)
      this.heading = near ? Math.atan2(-(near.e.position.x - me.x), -(near.e.position.z - me.z)) + Math.PI : this.heading
      return
    }
    if (this.mode === 'walk') { this._halt(); this.mode = 'idle'; this.until = now + rnd(500, 3500); return }
    // idle -> walk
    let yaw = rnd(-Math.PI, Math.PI)
    if (me.distanceTo(this.anchor) > this.radius) yaw = Math.atan2(-(this.anchor.x - me.x), -(this.anchor.z - me.z)) // back toward the anchor
    for (let i = 0; i < 6 && !this._safe(yaw, 2); i++) yaw = rnd(-Math.PI, Math.PI)
    if (!this._safe(yaw, 2)) { this.until = now + 1500; return } // boxed in: wait
    this.heading = yaw; this.mode = 'walk'; this.until = now + rnd(1000, 4000)
    this._go(yaw, Math.random() < 0.25)
  }

  _continue (near) {
    const b = this.bot
    const me = b.entity.position
    if (this.mode === 'approach' || this.mode === 'stare') {
      if (!near) { this.until = 0; this._halt(); return }
      const e = near.e
      const yaw = Math.atan2(-(e.position.x - me.x), -(e.position.z - me.z))
      if (near.d > 2.2) {
        this.mode = 'approach'
        if (this._safe(yaw, 1)) this._go(yaw, near.d > 7)
        else { this._halt(); this._lookAt(e) }
      } else {
        // close: stand still, stare, now and then crouch or hop
        if (this.mode !== 'stare') { this._halt(); this.mode = 'stare'; this.until = Date.now() + rnd(5000, 9000) }
        this._lookAt(e)
        const r = Math.random()
        if (r < 0.02) { b.setControlState('sneak', true); setTimeout(() => b.setControlState('sneak', false), 150); setTimeout(() => { b.setControlState('sneak', true); setTimeout(() => b.setControlState('sneak', false), 150) }, 350) }
        else if (r < 0.03) { b.setControlState('jump', true); setTimeout(() => b.setControlState('jump', false), 200) }
      }
    } else if (this.mode === 'retreat') {
      if (this._safe(this.heading, 1)) this._go(this.heading, true); else this._halt()
    } else if (this.mode === 'walk') {
      if (!this._safe(this.heading, 1)) { this._halt(); this.mode = 'idle'; this.until = Date.now() + 800; return }
      if (Math.random() < 0.01) { b.setControlState('jump', true); setTimeout(() => b.setControlState('jump', false), 200) }
    } else if (near) {
      this._lookAt(near.e) // standing around: watch the nearest player
    } else if (Math.random() < 0.03) {
      b.look(this.heading + rnd(-1, 1), rnd(-0.4, 0.3), false).catch(() => {})
    }
  }

  info () { return { enabled: this.enabled, scare: this.scare, mode: this.following ? 'follow' : (this._active() ? this.mode : 'off'), follow: this.follow, following: this.following, chat: this.chat, nextChatInSec: this.nextChatAt ? Math.max(0, Math.round((this.nextChatAt - Date.now()) / 1000)) : null } }
}

module.exports = { Idle, isRealPlayer }
