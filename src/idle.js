'use strict'
// Lobby behaviour so the bot does not just stand there: wander randomly (never off an edge, never far from where it
// started), keep an eye on nearby players (also while walking: strafe so the head can stay on them), sometimes strike a
// lying-down pose for a while (GSit: /bellyflop, or crawling started by a double sneak tap), and optionally "scare" them: walk up close, stare,
// crouch/jump a little, then back off.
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
const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a))
// Lying face down only (the owner does not want sitting or lying on the back): GSit /bellyflop, and crawling, which
// GSit starts when you tap sneak twice quickly (that is how the bot first ended up "lying down").
const POSES = { bellyflop: 1, crawl: 1 }
const pickPose = (w = POSES) => {
  let r = Math.random() * Object.values(w).reduce((a, b) => a + b, 0)
  for (const [k, v] of Object.entries(w)) { if ((r -= v) < 0) return k }
  return 'bellyflop'
}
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
    // GSit poses now and then while standing around (or next to someone we follow who stopped)
    this.poses = opts.poses !== false
    this.poseEvery = opts.poseEverySec || [90, 300]
    this.poseHold = opts.poseHoldSec || [8, 30]
    this.nextPoseAt = 0
    this.pose = null // current pose name
    this.poseUntil = 0
    this.followStill = 0 // since when the followed player stands next to us
    this.watchRange = opts.watchRange || 10 // while walking, turn the head toward players this close
    this.mode = 'idle' // idle | walk | approach | stare | retreat
    this.until = 0
    this.heading = 0
    this.anchor = null
    this.readyAt = Infinity
    this.cooldownUntil = 0
    this.lastPos = null
    this.lastMoveCheck = 0
    this.timer = null
    // Head and feet are steered on every physics tick (50 ms): `gaze` is where the head should point ({e} a player, or
    // {yaw, pitch}); the head turns there smoothly instead of snapping. `move` is the direction to walk in; the WASD
    // keys are picked relative to where the head points right now, so the bot can look one way and walk another.
    this.gaze = null
    this.move = null
    this.glance = null // a short look to the side while walking
    this.nextGazeAt = 0
    bot.on('physicsTick', () => { try { this._steer() } catch (e) {} })
    // our own pose as the server sees it (metadata index 6): 'swimming' = crawling / lying flat
    this.mcPose = 'standing'
    const POSE_NAMES = ['standing', 'fall_flying', 'sleeping', 'swimming', 'spin_attack', 'crouching', 'long_jumping', 'dying']
    bot._client.on('entity_metadata', (p) => {
      if (!bot.entity || p.entityId !== bot.entity.id) return
      const m = (p.metadata || []).find(x => x.key === 6)
      if (!m) return
      const v = typeof m.value === 'number' ? POSE_NAMES[m.value] || String(m.value) : String(m.value)
      if (v !== this.mcPose) { this.mcPose = v; if (v !== 'crouching' && v !== 'standing') console.log(`[idle] server says our pose is ${v}`) }
    })
    // The join check ("do not move") must be over before we start moving.
    bot.on('login', () => { this.readyAt = Date.now() + 12000; this.anchor = null; this.nextChatAt = 0; this.pose = null; this.nextPoseAt = 0 })
    bot.on('message', (m) => {
      const t = m.toString()
      if (/机器人检测已开始/.test(t)) this.readyAt = Date.now() + 20000
      else if (/验证通过/.test(t)) this.readyAt = Date.now() + 3000
      // GSit refused the pose (bad spot, region, mid-air, too soon): forget it and try again elsewhere a bit later
      else if (this.pose && /^\[GSit\].*(can't|cannot|不能|无法)/i.test(t)) {
        console.log(`[idle] /${this.pose} refused: ${t}`)
        this.pose = null; this.poseUntil = 0; this.until = 0
        this.nextPoseAt = Date.now() + 1000 * rnd(20, 40)
      }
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

  // two quick sneak taps: GSit's double-sneak starts crawling
  _doubleSneak () {
    const b = this.bot
    b.setControlState('sneak', true); setTimeout(() => b.setControlState('sneak', false), 150)
    setTimeout(() => { b.setControlState('sneak', true); setTimeout(() => b.setControlState('sneak', false), 150) }, 350)
  }

  _sendPose (name) {
    if (this.pose !== name || !this._inLobby()) return
    if (name === 'crawl') this._doubleSneak(); else this.bot.chat('/' + name)
  }

  // Lie down (GSit) and stay down for a while.
  startPose (name, holdMs) {
    if (!this._inLobby()) return 'not in the lobby'
    const switching = !!this.pose
    if (switching) this.standUp('switch')
    name = name && POSES[name] !== undefined ? name : pickPose()
    this._halt(); this.bot.setControlState('jump', false); this.bot.setControlState('sneak', false)
    this.pose = name
    this.poseUntil = Date.now() + (holdMs || 1000 * rnd(this.poseHold[0], this.poseHold[1]))
    this.nextPoseAt = Date.now() + 1000 * rnd(this.poseEvery[0], this.poseEvery[1])
    // GSit refuses a new pose right after getting up ("You can't pose right now!"): give it a moment
    if (switching) setTimeout(() => this._sendPose(name), 3000); else this._sendPose(name)
    console.log(`[idle] pose ${name} for ${Math.round((this.poseUntil - Date.now()) / 1000)}s`)
    return 'pose ' + name
  }

  // GSit: one sneak press gets you up (bellyflop and crawl); if we are still crawling after that, /crawl toggles it off
  standUp (why = 'done') {
    if (!this.pose) return
    const b = this.bot
    const p = this.pose
    this.pose = null; this.poseUntil = 0
    if (!this._inLobby()) return // teleported away: the pose is gone anyway
    b.setControlState('sneak', true); setTimeout(() => b.setControlState('sneak', false), 300)
    if (p === 'crawl') setTimeout(() => { if (!this.pose && this.mcPose === 'swimming' && this._inLobby()) { console.log('[idle] still crawling -> /crawl'); b.chat('/crawl') } }, 1500)
    console.log(`[idle] stand up from ${p} (${why})`)
  }

  _maybePose (near) {
    if (!this.poses || this.pose || !this.bot.entity.onGround) return false
    const now = Date.now()
    if (!this.nextPoseAt) { this.nextPoseAt = now + 1000 * rnd(30, this.poseEvery[0]); return false }
    if (now < this.nextPoseAt) return false
    // (someone close by or not: lie down where we are)
    this.startPose(null)
    return true
  }

  _holdPose (near) {
    if (Date.now() > this.poseUntil) return this.standUp()
    if (near) this._lookAt(near.e) // the head still turns while lying down
    else this._lookAround(Math.PI)
  }

  // ---- head and feet ----

  _steering () { return this._inLobby() && (this.enabled || this.following || this.pose) }

  _steer () {
    if (!this._steering()) return
    const b = this.bot
    const me = b.entity
    if (this.gaze) {
      let ty, tp
      if (this.gaze.e) {
        const e = this.gaze.e
        if (!e.position || !b.entities[e.id]) { this.gaze = null; return }
        const dx = e.position.x - me.position.x
        const dz = e.position.z - me.position.z
        const dy = e.position.y + (e.height || 1.8) * 0.9 - (me.position.y + 1.62)
        ty = Math.atan2(-dx, -dz); tp = Math.atan2(dy, Math.hypot(dx, dz))
      } else { ty = this.gaze.yaw; tp = this.gaze.pitch }
      if (this.glance && Date.now() < this.glance.until) { ty += this.glance.yaw; tp = this.glance.pitch }
      const dyaw = wrap(ty - me.yaw)
      const dpit = tp - me.pitch
      if (Math.abs(dyaw) > 0.01 || Math.abs(dpit) > 0.01) {
        // ease toward the target: ~20 % of the way each tick, at most ~300 deg/s, like a person turning their head
        const k = this.gaze.e ? 0.22 : 0.14
        const lim = (v, m) => Math.max(-m, Math.min(m, v))
        b.look(me.yaw + lim(dyaw * k, 0.26), lim(me.pitch + lim(dpit * k, 0.12), 1.4), true).catch(() => {})
      }
    }
    if (this.move) {
      // pick the WASD combination closest to the walking direction, relative to where the head points now
      const s = Math.round(wrap(this.move.yaw - me.yaw) / (Math.PI / 4)) // 0 forward, +2 left, -2 right, +-4 back
      b.setControlState('forward', Math.abs(s) <= 1)
      b.setControlState('back', Math.abs(s) >= 3)
      b.setControlState('left', s >= 1 && s <= 3)
      b.setControlState('right', s <= -1 && s >= -3)
      b.setControlState('sprint', !!this.move.sprint && s === 0)
    }
  }

  _face (yaw, pitch = 0) { this.gaze = { yaw, pitch } }
  _lookAt (e) { if (!this.gaze || this.gaze.e !== e) this.gaze = { e } }

  // nobody to look at: a new random direction now and then (around `this.heading`, within +-spread)
  _lookAround (spread = 1.2) {
    const now = Date.now()
    if (this.gaze && !this.gaze.e && now < this.nextGazeAt) return
    this.nextGazeAt = now + rnd(1500, 5000)
    this._face(this.heading + rnd(-spread, spread), rnd(-0.45, 0.25))
  }

  // walking on our own: eyes ahead and a bit down, with a short look to the side every few seconds
  _lookWhereGoing (yaw) {
    const now = Date.now()
    if (!this.gaze || this.gaze.e || Math.abs(wrap(this.gaze.yaw - yaw)) > 0.05) this._face(yaw, rnd(-0.35, -0.05))
    if (!this.glance || now > this.glance.next) {
      const side = Math.random() < 0.5 ? -1 : 1
      this.glance = { yaw: side * rnd(0.35, 0.9), pitch: rnd(-0.3, 0.15), until: now + rnd(500, 1400), next: now + rnd(2500, 6000) }
    }
  }

  _move (yaw, sprint = false) { this.move = { yaw, sprint }; this._moving = true }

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
      // mineflayer keeps entities of the world we just left (the match map): those are hundreds of blocks off, ignore
      const d = e.position.distanceTo(me)
      if (d > 64) continue
      return { e, d }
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
    const now = Date.now()
    if (this.pose) {
      if (t.d <= this.followDist + 2) return this._holdPose(t)
      this.standUp(e.username + ' walked off')
    }
    if (t.d <= this.followDist) {
      this._halt(); b.setControlState('jump', false); this._lookAt(e)
      if (!this.followStill) this.followStill = now
      else if (now - this.followStill > 8000) this._maybePose(t) // they stopped next to us: sit down with them
      return
    }
    this.followStill = 0
    const yaw = Math.atan2(-(e.position.x - me.x), -(e.position.z - me.z))
    if (!this._safe(yaw, 1) && e.position.y < me.y - 3.5) { this._halt(); this._lookAt(e); return } // they dropped down further than we would
    this._lookAt(e)
    this._move(yaw, t.d > 6)
    // a block at foot level ahead (a step) or a player above us: jump
    const ahead = b.blockAt(new Vec3(Math.floor(me.x - Math.sin(yaw) * 0.9), Math.floor(me.y), Math.floor(me.z - Math.cos(yaw) * 0.9)))
    b.setControlState('jump', !!(ahead && ahead.boundingBox === 'block') || (e.position.y > me.y + 0.6 && t.d < 4))
  }

  _stop () {
    this.gaze = null; this.move = null
    if (this.mode !== 'idle' || this._moving) { this.bot.clearControlStates(); this._moving = false; this.mode = 'idle' }
  }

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

  _halt () { this.move = null; for (const c of ['forward', 'back', 'left', 'right', 'sprint']) this.bot.setControlState(c, false); this._moving = false }

  _yawTo (p) { const me = this.bot.entity.position; return Math.atan2(-(p.x - me.x), -(p.z - me.z)) }

  // walk along `heading`; if a player is close and not behind us, keep looking at them while walking (strafing)
  _walkWatching (heading, sprint, near) {
    if (!this._safe(heading, 1)) return false
    // the keys only approximate the heading (8 directions): check the way we are really going too
    const real = this.bot.entity.yaw + Math.round(wrap(heading - this.bot.entity.yaw) / (Math.PI / 4)) * Math.PI / 4
    if (Math.abs(wrap(real - heading)) > 0.05 && !this._safe(real, 1)) return false
    if (near && near.d < this.watchRange && Math.abs(wrap(heading - this._yawTo(near.e.position))) < Math.PI * 0.75) this._lookAt(near.e)
    else this._lookWhereGoing(heading)
    this._move(heading, sprint)
    return true
  }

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
    if (!this._inLobby()) this.pose = null // teleported into a match: GSit already let go
    if (!this._active()) return this._stop()
    const now = Date.now()
    const me = b.entity.position
    if (!this.anchor) this.anchor = me.clone()
    const near = this._nearestPlayer()
    if (this.pose) return this._holdPose(near)

    // stuck while trying to walk? turn around and hop
    if (this._moving && now - this.lastMoveCheck > 1200) {
      if (this.lastPos && this.lastPos.distanceTo(me) < 0.25) { b.setControlState('jump', true); setTimeout(() => b.setControlState('jump', false), 250); this.mode = 'idle'; this.until = 0; this._halt() }
      this.lastPos = me.clone(); this.lastMoveCheck = now
    }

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
    if (this.mode === 'walk') {
      this._halt(); this.mode = 'idle'
      this.until = now + (near && near.d < this.watchRange ? rnd(3000, 8000) : rnd(500, 3500)) // someone around: stop and look a bit longer
      return
    }
    if (this._maybePose(near)) return
    // idle -> walk
    let yaw = rnd(-Math.PI, Math.PI)
    if (me.distanceTo(this.anchor) > this.radius) yaw = Math.atan2(-(this.anchor.x - me.x), -(this.anchor.z - me.z)) // back toward the anchor
    for (let i = 0; i < 6 && !this._safe(yaw, 2); i++) yaw = rnd(-Math.PI, Math.PI)
    if (!this._safe(yaw, 2)) { this.until = now + 1500; if (near) this._lookAt(near.e); else this._lookAround(); return } // boxed in: wait
    this.heading = yaw; this.mode = 'walk'; this.until = now + rnd(1000, 4000); this.sprint = Math.random() < 0.25
    this._walkWatching(yaw, this.sprint, near)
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
        this._lookAt(e)
        if (this._safe(yaw, 1)) this._move(yaw, near.d > 7); else this._halt()
      } else {
        // close: stand still, stare, now and then crouch or hop
        if (this.mode !== 'stare') { this._halt(); this.mode = 'stare'; this.until = Date.now() + rnd(5000, 9000) }
        this._lookAt(e)
        const r = Math.random()
        // flop down in front of them now and then (mostly the double sneak tap -> crawling, like it always did)
        if (r < 0.02 && this.poses) { this.until = 0; this.mode = 'idle'; this.cooldownUntil = Date.now() + rnd(15000, 30000); this.startPose(r < 0.015 ? 'crawl' : 'bellyflop', rnd(6000, 15000)); return }
        else if (r < 0.03) { b.setControlState('jump', true); setTimeout(() => b.setControlState('jump', false), 200) }
      }
    } else if (this.mode === 'retreat') {
      // back off while still looking at them (walking backwards), or run if they are behind a corner
      if (!this._walkWatching(this.heading, !near, near)) this._halt()
    } else if (this.mode === 'walk') {
      if (!this._walkWatching(this.heading, this.sprint, near)) { this._halt(); this.mode = 'idle'; this.until = Date.now() + 800; return }
      if (Math.random() < 0.01) { b.setControlState('jump', true); setTimeout(() => b.setControlState('jump', false), 200) }
    } else if (near) {
      this._lookAt(near.e) // standing around: watch the nearest player
    } else {
      this._lookAround()
    }
  }

  info () { return { enabled: this.enabled, scare: this.scare, mode: this.following ? 'follow' : (this._active() ? this.mode : 'off'), follow: this.follow, following: this.following, chat: this.chat, poses: this.poses, pose: this.pose, mcPose: this.mcPose, nextPoseInSec: this.poses && this.nextPoseAt ? Math.max(0, Math.round((this.nextPoseAt - Date.now()) / 1000)) : null, nextChatInSec: this.nextChatAt ? Math.max(0, Math.round((this.nextChatAt - Date.now()) / 1000)) : null } }
}

module.exports = { Idle, isRealPlayer }
