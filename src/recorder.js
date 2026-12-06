'use strict'
const path = require('path')
const { McprWriter } = require('./mcpr')

// Packets ReplayMod does not want in a replay.
const DROP = new Set([
  'keep_alive', 'ping', 'ping_response', 'disconnect', 'resource_pack_send', 'add_resource_pack',
  'remove_resource_pack', 'cookie_request', 'store_cookie', 'transfer', 'custom_report_details',
  'server_links', 'login_play', 'common_ping'
])
// 'login' in play state IS needed (join game) -- do not drop. (login_play above is a no-op alias guard.)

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
    client.on('packet', (data, meta, buf) => this._onPacket(data, meta, buf))
    client.on('state', (n) => { if (n === 'configuration') this._onConfigStart() })
  }

  _freshEpoch () {
    return { config: [], login: null, chunks: new Map(), extra: [] }
  }

  _onConfigStart () {
    // New server / transfer: stale world state must not be replayed as a prefix.
    this.epoch = this._freshEpoch()
    // Server switch: seal the current file; if recording is wanted, continue in a new file.
    if (this.writer) this._seal().catch(console.error)
    if (this.want || this.opts.autoRecord) this._pendingAuto = true
  }

  get recording () { return !!this.writer }

  _onPacket (data, meta, buf) {
    // ReplayMod needs LoginSuccess as the first packet of every file: it switches its decoder
    // login -> configuration on it. Keep the connection's one and prepend it to each file.
    if (meta.state === 'login' && meta.name === 'success') { this.loginSuccess = buf; return }
    if (meta.state !== 'configuration' && meta.state !== 'play') return
    if (DROP.has(meta.name)) return
    const e = this.epoch
    if (meta.state === 'configuration') {
      e.config.push(buf)
      if (this._pendingAuto) { this._pendingAuto = false; this.start(this.label, true); return }
    } else {
      switch (meta.name) {
        case 'login': e.login = buf; e.chunks.clear(); break
        case 'respawn': e.chunks.clear(); e.extra = [buf]; break
        case 'map_chunk': e.chunks.set(data.x + ',' + data.z, buf); break
        case 'unload_chunk': e.chunks.delete(data.chunkX + ',' + data.chunkZ); break
      }
    }
    if (this.writer) this.writer.write(Date.now() - this.t0, buf)
  }

  // withLiveConfig=true: config packets are arriving right now, so they are written live, not as prefix.
  start (label = 'rec', live = false) {
    this.want = true
    this.label = label
    if (this.writer) return null
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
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
      for (const b of e.chunks.values()) this.writer.write(0, b)
    } else {
      // config packet that triggered us was already pushed to epoch.config; write it.
      for (const b of this.epoch.config) this.writer.write(0, b)
    }
    this.markers = []
    console.log('[rec] start ->', file)
    return file
  }

  mark (name) { this.markers.push({ t: Date.now() - this.t0, name }); return this.markers.length }

  async stop () {
    this.want = false
    this._pendingAuto = false
    return this._seal()
  }

  async _seal () {
    if (!this.writer) return null
    this.part++
    const w = this.writer
    this.writer = null
    const f = await w.finish()
    console.log('[rec] saved', f, `(${w.count} packets, ${(w.lastTime / 1000).toFixed(1)}s)`)
    return f
  }
}

module.exports = { Recorder }
