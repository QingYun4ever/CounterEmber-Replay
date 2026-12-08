'use strict'
const fs = require('fs')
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
  'select_known_packs', 'feature_flags'
])
// 'login' in play state IS needed (join game) -- do not drop. (login_play above is a no-op alias guard.)

const worldOf = (d) => { const w = (d && d.worldState) || d || {}; return w.name || String(w.dimension) } // match worlds are minecraft:ce_pool_N, the lobby minecraft:overworld

class Recorder {
  constructor (client, opts) {
    this.client = client
    this.opts = opts
    this.writer = null
    this.t0 = 0
    this.epoch = this._freshEpoch()
    this.markers = []
    this.want = false
    this.part = 0
    this.label = 'rec'
    this.keep = false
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
    // Server switch: seal the current file (discarded unless kept) and begin a fresh, complete one.
    if (this.writer) this._seal(old.packs).catch(console.error)
    if (this.want || this.opts.autoRecord) this._pendingAuto = true
  }

  get recording () { return !!this.writer }

  info () {
    const w = this.writer
    return { recording: !!w, kept: this.keep, file: w ? path.basename(this.file) : null, packets: w ? w.count : 0, durationMs: w ? Date.now() - this.t0 : 0, chunks: this.epoch.chunks.size }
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
          // One file per match: a change of world (lobby <-> ce_pool_N) is the boundary. The old file is sealed (kept only
          // if it was marked), the new one starts with this respawn and the tab list / team state it needs.
          // (The respawn back to the lobby still says gamemode spectator; the switch to survival follows later.)
          if (this.writer && was && world !== was && this.opts.splitByMatch !== false) {
            this._seal(e.packs).catch(console.error)
            this.start(world.startsWith('minecraft:ce_pool') ? this.label : 'lobby', false)
            this.keep = false // kept only once index.js confirms we really are watching a match (rec.begin)
            return // the respawn is already the last packet of the prefix
          }
          break
        }
        case 'map_chunk': e.chunks.set(data.x + ',' + data.z, buf); break
        case 'unload_chunk': e.chunks.delete(data.chunkX + ',' + data.chunkZ); break
      }
    }
    if (this.writer) this.writer.write(Date.now() - this.t0, buf)
  }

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
    this.keep = this.want
    const stamp = require('./time').stamp()
    const file = path.join(this.opts.dir, `${stamp}_${label}${this.part ? '_p' + this.part : ''}.mcpr`)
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
    this.t0 = Date.now()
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

  mark (name) { this.markers.push({ t: Date.now() - this.t0, name }); return this.markers.length }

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

  async stop () {
    if (!this.writer) { this.want = false; return null }
    this.want = false
    this._pendingAuto = false
    this.keep = true
    return this._seal(this.epoch.packs)
  }

  async _seal (packs = []) {
    if (!this.writer) return null
    this.part++
    const w = this.writer
    this.writer = null
    const keep = this.keep
    this.keep = false
    w.markers = this.markers
    for (const rec of packs) {
      const m = await rec.promise
      if (m) w.addResourcePack(rec.requestId, m.sha1, m.file)
    }
    const f = await w.finish()
    if (!keep) { fs.unlink(f, () => {}); console.log('[rec] discarded temporary', path.basename(f)); return null }
    console.log('[rec] saved', f, `(${w.count} packets, ${(w.lastTime / 1000).toFixed(1)}s)`)
    return f
  }
}

module.exports = { Recorder }
