'use strict'
// Tracks boss bar state so a recording that starts mid-stream (or a damaged one) can be given the
// ADD packets ReplayMod needs: an update for a bar it has never seen crashes its client (NPE).
const { createSerializer } = require('minecraft-protocol/src/transforms/serializer')

const serializers = {}
const serializer = (version) => serializers[version] || (serializers[version] = createSerializer({ state: 'play', isServer: true, version }))

class BossBars {
  constructor (version) {
    this.version = version
    this.bars = new Map()
  }

  clear () { this.bars.clear() }

  has (uuid) { return this.bars.has(uuid) }

  // Feed a parsed boss_bar packet (params). Returns 'add' | 'update' | 'remove' | 'orphan-remove' | 'created'.
  // 'created' = the bar was unknown and has just been created from a partial update (caller must emit an ADD).
  apply (d) {
    const id = d.entityUUID
    if (d.action === 0) {
      this.bars.set(id, { title: d.title, health: d.health, color: d.color, dividers: d.dividers, flags: d.flags })
      return 'add'
    }
    if (d.action === 1) return this.bars.delete(id) ? 'remove' : 'orphan-remove'
    let created = false
    let b = this.bars.get(id)
    if (!b) { b = { title: { type: 'string', value: '' }, health: 1, color: 0, dividers: 0, flags: 0 }; this.bars.set(id, b); created = true }
    if (d.action === 2) b.health = d.health
    else if (d.action === 3) b.title = d.title
    else if (d.action === 4) { b.color = d.color; b.dividers = d.dividers }
    else if (d.action === 5) b.flags = d.flags
    return created ? 'created' : 'update'
  }

  addPacket (id) {
    const b = this.bars.get(id)
    return serializer(this.version).createPacketBuffer({ name: 'boss_bar', params: { entityUUID: id, action: 0, ...b } })
  }

  // ADD packets for every bar currently shown.
  snapshot () { return [...this.bars.keys()].map((id) => this.addPacket(id)) }
}

module.exports = { BossBars, serializer }
