'use strict'
// Usage: node tools/fix.js in.mcpr [out.mcpr]
// Repairs recordings that started mid-stream: boss bar updates for bars ReplayMod never saw an ADD for
// (its client NPEs and loops "loading terrain"). An ADD is synthesized from the first update; orphan REMOVEs are dropped.
const fs = require('fs')
const zlib = require('zlib')
const AdmZip = require('adm-zip')
const yazl = require('yazl')
const mcData = require('minecraft-data')
const { createDeserializer } = require('minecraft-protocol/src/transforms/serializer')
const { BossBars } = require('../src/bossbar')

const inFile = process.argv[2]
if (!inFile) { console.error('usage: node tools/fix.js in.mcpr [out.mcpr]'); process.exit(1) }
const outFile = process.argv[3] || inFile.replace(/\.mcpr$/, '') + '_fixed.mcpr'
const zip = new AdmZip(inFile)
const meta = JSON.parse(zip.readAsText('metaData.json'))
const d = mcData(meta.mcversion)
const names = (st) => { const o = {}; for (const [k, v] of Object.entries(d.protocol[st].toClient.types.packet[1][0].type[1].mappings)) o[v] = Number(k); return o }
const ID = { login: names('login'), configuration: names('configuration'), play: names('play') }
const des = createDeserializer({ state: 'play', isServer: false, version: meta.mcversion, noErrorLogging: true })
const vi = (b, o) => { let v = 0; let sh = 0; let k = o; for (;;) { const c = b[k++]; v |= (c & 0x7f) << sh; sh += 7; if (!(c & 0x80)) return [v, k] } }

const src = zip.readFile('recording.tmcpr')
const bars = new BossBars(meta.mcversion)
const out = []
let state = 'login'; let crc = 0; let n = 0
const stats = { synthesized: 0, droppedRemoves: 0, unparsable: 0 }
const emit = (t, b) => {
  const h = Buffer.allocUnsafe(8); h.writeInt32BE(t, 0); h.writeInt32BE(b.length, 4)
  out.push(h, b); crc = zlib.crc32(b, zlib.crc32(h, crc)); n++
}
for (let i = 0; i < src.length;) {
  const t = src.readInt32BE(i); const l = src.readInt32BE(i + 4); const b = src.subarray(i + 8, i + 8 + l); i += 8 + l
  const [id] = vi(b, 0)
  if (state === 'login' && id === ID.login.success) state = 'configuration'
  else if (state === 'configuration' && id === ID.configuration.finish_configuration) state = 'play'
  else if (state === 'play' && id === ID.play.start_configuration) { state = 'configuration'; bars.clear() } else if (state === 'play' && id === ID.play.login) bars.clear()
  else if (state === 'play' && id === ID.play.boss_bar) {
    let params
    try { params = des.parsePacketBuffer(b).data.params } catch (e) { stats.unparsable++; continue }
    const r = bars.apply(params)
    if (r === 'created') { emit(t, bars.addPacket(params.entityUUID)); stats.synthesized++; continue } // ADD already carries the update
    if (r === 'orphan-remove') { stats.droppedRemoves++; continue }
  }
  emit(t, b)
}
const tmcpr = Buffer.concat(out)
const z = new yazl.ZipFile()
z.addBuffer(tmcpr, 'recording.tmcpr')
z.addBuffer(Buffer.from(String(crc >>> 0)), 'recording.tmcpr.crc32')
for (const e of zip.getEntries()) {
  if (['recording.tmcpr', 'recording.tmcpr.crc32'].includes(e.entryName) || e.isDirectory) continue
  z.addBuffer(e.getData(), e.entryName, { compress: !e.entryName.endsWith('.zip') })
}
z.outputStream.pipe(fs.createWriteStream(outFile)).on('close', () => console.log(`wrote ${outFile}: ${n} packets, synthesized ${stats.synthesized} boss bar ADD, dropped ${stats.droppedRemoves} orphan REMOVE, ${stats.unparsable} unparsable`))
z.end()
