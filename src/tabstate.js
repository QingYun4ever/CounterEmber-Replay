'use strict'
// Tab list + teams, tracked so a file that starts mid-stream (one file per match) can begin with the state a viewer needs:
// vanilla ignores a player entity whose player_info it never saw, so without this the players would be invisible.
const { createSerializer } = require('minecraft-protocol/src/transforms/serializer')
const serializers = {}
const serializer = (v) => serializers[v] || (serializers[v] = createSerializer({ state: 'play', isServer: true, version: v }))

class TabState {
  constructor (version) { this.version = version; this.players = new Map(); this.teams = new Map() }

  clear () { this.players.clear(); this.teams.clear() }

  apply (name, d) {
    if (name === 'player_info') {
      const a = d.action || {}
      for (const x of d.data || []) {
        let p = this.players.get(x.uuid)
        if (a.add_player && x.player) { p = { player: x.player }; this.players.set(x.uuid, p) }
        if (!p) continue // update for a player we never saw added
        if (a.update_game_mode) p.gamemode = x.gamemode
        if (a.update_listed) p.listed = x.listed
        if (a.update_latency) p.latency = x.latency
        if (a.update_display_name) p.displayName = x.displayName
        if (a.update_list_order) p.listPriority = x.listPriority
        if (a.update_hat) p.showHat = x.showHat
      }
    } else if (name === 'player_remove') {
      for (const u of d.players || []) this.players.delete(u)
    } else if (name === 'teams') {
      const t = this.teams.get(d.team)
      if (d.mode === 0) this.teams.set(d.team, { ...d, players: new Set(d.players || []) })
      else if (d.mode === 1) this.teams.delete(d.team)
      else if (!t) return
      else if (d.mode === 2) Object.assign(t, { name: d.name, friendlyFire: d.friendlyFire, nameTagVisibility: d.nameTagVisibility, collisionRule: d.collisionRule, formatting: d.formatting, prefix: d.prefix, suffix: d.suffix })
      else if (d.mode === 3) for (const p of d.players || []) t.players.add(p)
      else if (d.mode === 4) for (const p of d.players || []) t.players.delete(p)
    }
  }

  // Packets that recreate the current tab list and teams.
  snapshot () {
    const ser = serializer(this.version)
    const out = []
    for (const [uuid, p] of this.players) {
      const action = { add_player: true, initialize_chat: false, update_game_mode: p.gamemode !== undefined, update_listed: p.listed !== undefined, update_latency: p.latency !== undefined, update_display_name: p.displayName !== undefined, update_hat: p.showHat !== undefined, update_list_order: p.listPriority !== undefined }
      try { out.push(ser.createPacketBuffer({ name: 'player_info', params: { action, data: [{ uuid, player: p.player, gamemode: p.gamemode, listed: p.listed, latency: p.latency, displayName: p.displayName, listPriority: p.listPriority, showHat: p.showHat }] } })) } catch (e) { /* skip a player we cannot encode */ }
    }
    for (const t of this.teams.values()) {
      try { out.push(ser.createPacketBuffer({ name: 'teams', params: { team: t.team, mode: 0, name: t.name, friendlyFire: t.friendlyFire, nameTagVisibility: t.nameTagVisibility, collisionRule: t.collisionRule, formatting: t.formatting, prefix: t.prefix, suffix: t.suffix, players: [...t.players] } })) } catch (e) { /* ignore */ }
    }
    return out
  }
}
module.exports = { TabState }
