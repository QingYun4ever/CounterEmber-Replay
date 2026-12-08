'use strict'
const fs = require('fs')
const EventEmitter = require('events')
const path = require('path')
const { McprWriter } = require('./mcpr')
const { downloadPack } = require('./packs')
const { BossBars } = require('./bossbar')
const { TabState } = require('./tabstate')
const { createDeserializer } = require('minecraft-protocol/src/transforms/serializer')

// Large packets we do not re-validate (decoding them twice is wasteful and they are well-formed).
const SKIP_VALIDATE = new Set(['map_chunk', 'update_light', 'registry_data', 'tags', 'declare_commands'])

// Packets ReplayMod does not want in a replay.
const DROP = new Set([
  'keep_alive', 'ping', 'ping_response', 'disconnect', 'resource_pack_send',
  'remove_resource_pack', 'cookie_request', 'store_cookie', 'transfer', 'custom_report_details',
  'server_links', 'login_play', 'common_ping',
  // ReplayMod's own recordings never contain these (verified against a real 2.6.23 recording):
  'select_known_packs', 'feature_flags',
  // a server switch seals the file and starts a new one; the old file must not end by entering configuration
  'start_configuration'
])
// 'login' in play state IS needed (join game) -- do not drop. (login_play above is a no-op alias guard.)

const LOBBY_WORLD = 'minecraft:overworld'
const worldOf = (d) => { const w = (d && d.worldState) || d || {}; return w.name || String(w.dimension) } // match worlds are minecraft:ce_pool_N, the lobby minecraft:overworld

// Packets that bring a viewer from the state it had when we left (`was`) to the current one (epoch e).
function resync (version, was, e) {
  const ser = require('./bossbar').serializer(version)
  const out = []
  for (const id of was.bars) out.push(ser.createPacketBuffer({ name: 'boss_bar', params: { entityUUID: id, action: 1 } }))
  if (was.players.length) out.push(ser.createPacketBuffer({ name: 'player_remove', params: { players: was.players } }))
  for (const t of was.teams) out.push(ser.createPacketBuffer({ name: 'teams', params: { team: t, mode: 1 } }))
  return out.concat(e.bars.snapshot(), e.tab.snapshot())
}

class Recorder extends EventEmitter {
  constructor (client, opts) {
    super()
    this.client = client
    this.opts = opts
    this.writer = null
    this.t0 = 0
    this.epoch = this._freshEpoch()
    this.markers = []
    this.want = false
    this.part = 0
    this.pausedTotal = 0
    this.paused = null
    this.follow = null
    this.matchId = null
    this.label = 'rec'
    this._keep = false
    this.inMatchSince = 0
    this.file = null
    this._des = {}
    this.trimmed = {}
    client.on('packet', (data, meta, buf, full) => this._onPacket(data, meta, buf, full))
    client.on('state', (n) => { if (n === 'configuration') this._onConfigStart() })
  }

  _freshEpoch () {
    return { config: [], login: null, chunks: new Map(), extra: [], packs: [], bars: new BossBars(this.opts.version), tab: new TabState(this.opts.version), world: null }
  }

  _onConfigStart () {
    // New server / transfer: stale world state must not be replayed as a prefix.
    const old = this.epoch
    this.epoch = this._freshEpoch()
    this.follow = null
    // Server switch: seal the current file (discarded unless kept) and begin a fresh, complete one.
    if (this.writer) this._seal(old.packs).catch(console.error)
    if (this.want || this.opts.autoRecord) this._pendingAuto = true
  }

  get recording () { return !!this.writer }

  // whether the current file is kept when sealed; mirrored into the writer's recovery state
  get keep () { return this._keep }
  set keep (v) { this._keep = !!v; if (this.writer) this.writer.setKeep(this._keep) }

  info () {
    const w = this.writer
    return { recording: !!w, kept: this.keep, paused: !!this.paused, match: this.matchId, file: w ? path.basename(this.file) : null, packets: w ? w.count : 0, durationMs: w ? this._now() - (this.paused ? Date.now() - this.paused.at : 0) : 0, chunks: this.epoch.chunks.size }
  }

  // ReplayMod feeds exactly one packet per decode; trailing bytes make Minecraft's decoder throw
  // ("was larger than I expected") and every later packet is lost. Trim to what the protocol actually reads.
  _sanitize (meta, buf, full) {
    let out = buf
    if (meta.size && full && full.length >= meta.size && buf.length > meta.size) out = full.subarray(0, meta.size)
    else if (meta.size && buf.length > meta.size) out = buf.subarray(0, meta.size)
    if (!SKIP_VALIDATE.has(meta.name)) {
      try {
        const des = this._des[meta.state] || (this._des[meta.state] = createDeserializer({ state: meta.state, isServer: false, version: this.opts.version, noErrorLogging: true }))
        const r = des.parsePacketBuffer(out)
        if (r.metadata.size < out.length) out = out.subarray(0, r.metadata.size)
      } catch (e) { /* undecodable here: leave as received */ }
    }
    if (out.length !== buf.length) {
      const key = meta.state + '.' + meta.name
      this.trimmed[key] = (this.trimmed[key] || 0) + 1
      if (this.trimmed[key] <= 3) console.warn(`[rec] trimmed ${buf.length - out.length} trailing bytes from ${key} (${buf.length} -> ${out.length}; raw ${buf.toString('hex').slice(0, 80)})`)
    }
    return out
  }

  _onPacket (data, meta, buf, full) {
    // ReplayMod needs LoginSuccess as the first packet of every file: it switches its decoder
    // login -> configuration on it. Keep the connection's one and prepend it to each file.
    if (meta.state === 'login' && meta.name === 'success') { this.loginSuccess = buf; return }
    if (meta.state !== 'configuration' && meta.state !== 'play') return
    if (meta.name !== 'add_resource_pack') buf = this._sanitize(meta, buf, full)
    if (meta.name === 'add_resource_pack') buf = this._rewritePack(data, buf)
    if (DROP.has(meta.name)) return
    if (meta.name === 'unload_chunk' && this.opts.keepChunks) return // keep the whole map visible in the replay
    if (meta.name === 'custom_payload' && data && data.channel === 'minecraft:brand') return
    const e = this.epoch
    if (meta.state === 'configuration') {
      e.config.push(buf)
      if (this._pendingAuto) { this._pendingAuto = false; this.start(this.label, true); return }
    } else {
      switch (meta.name) {
        case 'login': e.login = buf; e.chunks.clear(); e.bars.clear(); e.tab.clear(); e.world = worldOf(data); break
        case 'boss_bar': e.bars.apply(data); break
        case 'player_info': case 'player_remove': case 'teams': e.tab.apply(meta.name, data); break
        case 'respawn': {
          e.chunks.clear(); e.extra = [buf]
          const world = worldOf(data)
          const was = e.world
          e.world = world
          if (this.follow && world !== was) { if (this._matchRespawn(world, buf)) return }
          break
        }
        case 'map_chunk': e.chunks.set(data.x + ',' + data.z, buf); break
        case 'unload_chunk': e.chunks.delete(data.chunkX + ',' + data.chunkZ); break
      }
    }
    if (this.writer && !this.paused) {
      this.writer.write(this._now(), buf)
      // spectating the match for 7 s without being sent back: the recording is real, keep it (also when index.js'
      // own check missed it, e.g. after a rejoin)
      if (!this._keep && this.matchId && this.inMatchSince && Date.now() - this.inMatchSince > 7000) this.confirm()
    }
  }

  _now () { return Date.now() - this.t0 - this.pausedTotal }

  // ReplayMod style: point the pack at replay://<requestId> (hash empty) and ship the pack inside the .mcpr.
  _rewritePack (data, buf) {
    const e = this.epoch
    const requestId = e.packs.length
    const rec = { requestId, url: data.url, promise: null }
    rec.promise = downloadPack(data.url, this.opts.packCacheDir || '.cache/packs')
      .then((m) => { rec.result = m; if (data.hash && data.hash.toLowerCase() !== m.sha1) console.warn(`[pack] sha1 differs from server hash (${data.hash} vs ${m.sha1})`); console.log(`[pack] ${requestId} downloaded ${m.sha1} ${(m.size / 1048576).toFixed(1)}MB`); return m })
      .catch((err) => { console.warn(`[pack] ${requestId} download failed: ${err.message}`); return null })
    e.packs.push(rec)
    const vi = (b, o) => { let v = 0; let sh = 0; let k = o; for (;;) { const c = b[k++]; v |= (c & 0x7f) << sh; sh += 7; if (!(c & 0x80)) return [v, k] } }
    const [, afterId] = vi(buf, 0)
    const uuid = buf.subarray(afterId, afterId + 16)
    const [ul, p1] = vi(buf, afterId + 16)
    const [hl, p2] = vi(buf, p1 + ul)
    const rest = buf.subarray(p2 + hl)
    const url = Buffer.from('replay://' + requestId)
    return Buffer.concat([buf.subarray(0, afterId), uuid, Buffer.from([url.length]), url, Buffer.from([0]), rest])
  }

  // withLiveConfig=true: config packets are arriving right now, so they are written live, not as prefix.
  start (label = 'rec', live = false) {
    if (this.writer) return null
    try {
      const st = fs.statfsSync(this.opts.dir)
      const free = st.bavail * st.bsize
      if (free < 2e9) console.warn(`[rec] WARNING: only ${(free / 1e9).toFixed(1)} GB free in ${this.opts.dir}`)
    } catch (_) {}
    const stamp = require('./time').stamp()
    let file = path.join(this.opts.dir, `${stamp}_${label}.mcpr`)
    for (let i = 2; fs.existsSync(file) || fs.existsSync(file + '.tmcpr.part'); i++) file = path.join(this.opts.dir, `${stamp}_${label}-${i}.mcpr`)
    this.writer = new McprWriter(file, {
      singleplayer: false,
      serverName: this.opts.serverName,
      customServerName: this.opts.serverName,
      date: Date.now(),
      mcversion: this.opts.version,
      fileFormat: 'MCPR',
      fileFormatVersion: 14,
      protocol: this.opts.protocol,
      generator: 'mc-replay-bot',
      selfId: -1,
      players: []
    })
    this.keep = this.want
    this.t0 = Date.now()
    this.pausedTotal = 0
    this.paused = null
    this.matchId = null
    this.inMatchSince = 0
    if (this.loginSuccess) this.writer.write(0, this.loginSuccess)
    else console.warn('[rec] WARNING: no LoginSuccess captured; ReplayMod will not decode this file')
    if (!live) {
      // Prefix: everything a viewer needs to reconstruct the current world.
      const e = this.epoch
      for (const b of e.config) this.writer.write(0, b)
      if (e.login) this.writer.write(0, e.login)
      for (const b of e.extra) this.writer.write(0, b)
      for (const b of e.bars.snapshot()) this.writer.write(0, b) // else ReplayMod NPEs on the first boss bar update
      for (const b of e.tab.snapshot()) this.writer.write(0, b) // tab list + teams: vanilla drops players it has no player_info for
      for (const b of e.chunks.values()) this.writer.write(0, b)
    } else {
      // config packet that triggered us was already pushed to epoch.config; write it.
      for (const b of this.epoch.config) this.writer.write(0, b)
    }
    this.markers = []
    this.file = file
    console.log('[rec] start ->', file, this.keep ? '(kept)' : '(temporary until rec start)')
    return file
  }

  mark (name) { this.markers.push({ t: this._now(), name }); return this.markers.length }

  // ---- one file per match (game, not round) ----
  // The server sends spectators back to the lobby now and then during a match (half time, team changes...). The file
  // stays open while we are out: nothing is written, and when we come back the gap is cut out of the timeline and
  // the boss bars / tab list / teams are resynchronised (the viewer still has the state from before we left).

  // index.js: we are about to (re)enter match `id`.
  followMatch (id, label) { this.follow = { id, label } }

  // index.js: the join is real (still spectating a few seconds later): keep the file.
  confirm () {
    if (!this.writer || !this.matchId || this._keep) return
    this.keep = true
    console.log(`[rec] recording match ${this.matchId.slice(0, 8)} -> ${path.basename(this.file)}`)
    this.emit('confirmed', this.file, this.matchId)
  }

  // index.js: the match is over (or we gave up on it). Seals the file (kept if confirmed).
  async endMatch () {
    this.follow = null
    if (!this.writer || !this.matchId) return null
    return this._seal(this.epoch.packs)
  }

  // world change while following a match. Returns true if the respawn was consumed (written as part of a prefix).
  _matchRespawn (world, buf) {
    const inMatch = world !== LOBBY_WORLD
    const e = this.epoch
    if (inMatch) {
      if (this.writer && this.matchId === this.follow.id) {
        if (!this.paused) return false
        // back in the same match: cut the gap, resync what changed while we were away
        this.pausedTotal += Date.now() - this.paused.at
        const gap = Date.now() - this.paused.at
        const was = this.paused
        this.paused = null
        this.inMatchSince = Date.now()
        const t = this._now()
        this.writer.write(t, buf)
        for (const b of resync(this.opts.version, was, e)) this.writer.write(t, b)
        this.mark(`rejoined after ${Math.round(gap / 1000)}s in the lobby`)
        console.log(`[rec] back in the match after ${Math.round(gap / 1000)}s; gap cut out of ${path.basename(this.file)}`)
        return true
      }
      if (this.writer) this._seal(e.packs).catch(console.error) // another match (or a manual recording)
      this.start(this.follow.label, false) // prefix ends with this respawn
      this.keep = false
      this.matchId = this.follow.id
      this.inMatchSince = Date.now()
      return true
    }
    if (this.writer && this.matchId && !this.paused) {
      this.inMatchSince = 0
      this.paused = { at: Date.now(), bars: [...e.bars.bars.keys()], players: [...e.tab.players.keys()], teams: [...e.tab.teams.keys()] }
      console.log('[rec] sent back to the lobby; recording paused until we rejoin the match')
    }
    return false
  }

  // `rec start`: keep the file currently being recorded (it began at the server switch, so it is complete).
  begin (label = 'rec') {
    this.want = true
    this.label = label
    if (this.writer) {
      this.keep = true
      this.mark('start:' + label)
      return `keeping current file (recording since the last server switch): ${this.file}`
    }
    // Server switch in progress: the new file starts with the next config packet; just flag it to be kept.
    if (this._pendingAuto) return 'server switch in progress; the new file will be kept'
    // Not recording yet (autoRecord off): fall back to mid-stream prefix. World state may be incomplete!
    console.warn('[rec] WARNING: starting mid-stream; boss bars/scoreboards/entities from before now are missing -> ReplayMod may crash')
    this.start(label, false)
    this.keep = true
    return this.file
  }

  // `rec stop` (keepAll): save whatever is recording. Shutdown / disconnect (keepAll false): save it if it is a
  // confirmed match or a manual recording, drop an unconfirmed temporary file.
  async stop ({ keepAll = true } = {}) {
    const manual = this.want
    this.want = false
    this._pendingAuto = false
    if (!this.writer) return null
    this.keep = keepAll || this._keep || (manual && !this.matchId)
    return this._seal(this.epoch.packs)
  }

  async _seal (packs = []) {
    if (!this.writer) return null
    this.part++
    const w = this.writer
    this.writer = null
    this.matchId = null
    this.paused = null
    const keep = this.keep
    this.keep = false
    w.markers = this.markers
    for (const rec of packs) {
      const m = await rec.promise
      if (m) w.addResourcePack(rec.requestId, m.sha1, m.file)
    }
    let f
    try { f = await w.finish() } catch (e) {
      console.error(`[rec] SEAL FAILED for ${path.basename(w.file)}: ${e.message}; the .part stays and is recovered at the next start`)
      return null
    }
    if (!keep) { fs.unlink(f, () => {}); console.log('[rec] discarded temporary', path.basename(f)); return null }
    console.log('[rec] saved', f, `(${w.count} packets, ${(w.lastTime / 1000).toFixed(1)}s)`)
    this._check(f)
    return f
  }

  // structural check in a child process (reading a big zip would stall the connection)
  _check (f) {
    require('child_process').execFile(process.execPath, [path.join(__dirname, 'mcprcheck.js'), f], { timeout: 120000 }, (err, out) => {
      let r = null
      try { r = JSON.parse(String(out).trim().split('\n').pop()) } catch (_) {}
      if (r && r.ok) console.log(`[rec] check ok: ${path.basename(f)} (${r.packets} packets, ${(r.durationMs / 1000).toFixed(0)}s, ${r.packs} pack)`)
      else console.error(`[rec] CHECK FAILED: ${path.basename(f)}: ${r ? r.problems.join('; ') : (err && err.message)}`)
      this.emit('checked', f, r)
    })
  }
}

module.exports = { Recorder }
