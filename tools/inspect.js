'use strict'
// Usage: node tools/inspect.js file.mcpr [version]
// Prints the phase structure of a .mcpr and flags state problems that crash ReplayMod
// (e.g. boss bar update without add, play packets before LoginSuccess).
const AdmZip = require('adm-zip')
const mcData = require('minecraft-data')

const { createDeserializer } = require('minecraft-protocol/src/transforms/serializer')
const file = process.argv[2]
if (!file) { console.error('usage: node tools/inspect.js file.mcpr'); process.exit(1) }
const zip = new AdmZip(file)
const meta = JSON.parse(zip.readAsText('metaData.json'))
const d = mcData(process.argv[3] || meta.mcversion)
const names = (st) => { const m = d.protocol[st].toClient.types.packet[1][0].type[1].mappings; const o = {}; for (const [k, v] of Object.entries(m)) o[Number(k)] = v; return o }
const NAMES = { login: names('login'), configuration: names('configuration'), play: names('play') }
console.log('meta:', JSON.stringify({ mcversion: meta.mcversion, protocol: meta.protocol, duration: meta.duration, generator: meta.generator }))
console.log('entries:', zip.getEntries().map(e => e.entryName).join(', '))
if (!meta.protocol) console.log('PROBLEM: metaData has no protocol')

const buf = zip.readFile('recording.tmcpr')
// Strict check: decode every packet with the real protocol decoder; flag unreadable ones and trailing bytes.
const DES = {}
const deser = (st) => DES[st] || (DES[st] = createDeserializer({ state: st, isServer: false, version: meta.mcversion, noErrorLogging: true }))
let bad = 0
const vi = (b, o) => { let v = 0; let sh = 0; let k = o; for (;;) { const c = b[k++]; v |= (c & 0x7f) << sh; sh += 7; if (!(c & 0x80)) return [v, k] } }
let i = 0; let n = 0; let state = 'login'
const problems = []; const bars = new Set(); const counts = {}
const BAR = ['ADD', 'REMOVE', 'UPDATE_HEALTH', 'UPDATE_TITLE', 'UPDATE_STYLE', 'UPDATE_FLAGS']
const log = (n, t, msg) => console.log(`#${n} t=${t}ms ${msg}`)
while (i < buf.length) {
  const t = buf.readInt32BE(i); const l = buf.readInt32BE(i + 4); const b = buf.subarray(i + 8, i + 8 + l); i += 8 + l; n++
  const [id, k] = vi(b, 0)
  const nm = NAMES[state][id]
  if (n === 1 && !(state === 'login' && nm === 'success')) problems.push('first packet is not LoginSuccess (ReplayMod will mis-decode everything)')
  if (!nm) { problems.push(`#${n} unknown ${state} packet id ${id}`); continue }
  counts[state + '.' + nm] = (counts[state + '.' + nm] || 0) + 1
  try {
    const r = deser(state).parsePacketBuffer(b)
    if (r.metadata.size !== b.length) throw new Error(`decoder read ${r.metadata.size} of ${b.length} bytes (${b.length - r.metadata.size} trailing)`)
  } catch (e) {
    if (++bad <= 10) problems.push(`#${n} t=${t}ms ${state}.${nm} (id ${id}, ${l} bytes) DOES NOT DECODE: ${String(e.message).split('\n')[0].slice(0, 140)}`)
  }
  if (state === 'play' && nm === 'bundle_delimiter' && l !== 1) problems.push(`#${n} bundle_delimiter has ${l} bytes (must be 1)`)
  if (state === 'login' && nm === 'success') { log(n, t, 'LoginSuccess'); state = 'configuration'; continue }
  if (state === 'configuration' && nm === 'finish_configuration') { log(n, t, 'finish_configuration -> play'); state = 'play'; continue }
  if (state === 'play') {
    if (nm === 'start_configuration') { log(n, t, 'start_configuration'); state = 'configuration'; bars.clear(); continue }
    if (nm === 'login') { log(n, t, 'login (join game)'); bars.clear() }
    if (nm === 'boss_bar') {
      const u = b.subarray(k, k + 16).toString('hex'); const [a] = vi(b, k + 16)
      if (a === 0) bars.add(u)
      else if (!bars.has(u)) problems.push(`#${n} t=${t}ms boss_bar ${BAR[a]} for ${u.slice(0, 8)} without ADD  <-- crashes ReplayMod`)
      if (a === 1) bars.delete(u)
    }
  }
}
console.log('undecodable packets:', bad)
console.log('packets:', n, '| final state:', state)
console.log('top:', Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 8).map(e => e.join('=')).join(' '))
const KEY = ['configuration.registry_data', 'configuration.tags', 'configuration.add_resource_pack', 'play.login', 'play.respawn', 'play.map_chunk', 'play.unload_chunk', 'play.update_view_position', 'play.update_view_distance', 'play.game_state_change', 'play.position', 'play.spawn_entity', 'play.named_entity_spawn', 'play.player_info', 'play.entity_metadata', 'play.entity_teleport', 'play.rel_entity_move', 'play.chat', 'play.system_chat']
console.log('key packets:', KEY.map(k => `${k.replace(/^(configuration|play)\./, '')}=${counts[k] || 0}`).join(' '))
const packs = zip.getEntries().filter(e => e.entryName.startsWith('resourcepack/') && e.entryName.endsWith('.zip')).length
console.log('embedded resource packs:', packs, '| index.json:', zip.getEntry('resourcepack/index.json') ? zip.readAsText('resourcepack/index.json') : 'MISSING')
console.log(problems.length ? 'PROBLEMS:\n  ' + problems.slice(0, 20).join('\n  ') : 'no structural problems found')
