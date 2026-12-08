'use strict'
// markers.json stays [] (the only form verified to open in ReplayMod); REPLAY_MARKERS=1 enables the unverified format below.
// ReplayMod (replaystudio AbstractReplayFile.getMarkers) wants {realTimestamp, value:{name, position:{x,y,z,yaw,pitch,roll}}}
const markerJson = (name, t) => ({ realTimestamp: t, value: { name, position: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0 } } })
// ReplayMod .mcpr writer: zip { recording.tmcpr, metaData.json, ... }
// recording.tmcpr = repeated [int32BE timeMs][int32BE len][packetId varint + payload]
//
// Crash safety: packets stream into `<file>.tmcpr.part`, and `<file>.tmcpr.part.json` (state) records the metadata,
// whether the file is to be kept and the resource packs. If the process dies before finish(), recoverPart() turns
// the leftovers into a normal .mcpr on the next start. finish() writes the zip to `<file>.zipping` and renames it,
// so a half-written zip (no central directory = "corrupt") never carries the .mcpr name.
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const yazl = require('yazl')

class McprWriter {
  constructor (file, meta) {
    this.file = file
    this.tmp = file + '.tmcpr.part'
    this.stateFile = this.tmp + '.json'
    this.meta = meta
    fs.mkdirSync(path.dirname(file), { recursive: true })
    this.out = fs.createWriteStream(this.tmp)
    this.error = null
    this.out.on('error', (e) => { this.error = e; console.error(`[rec] WRITE ERROR ${path.basename(this.tmp)}: ${e.message}`) })
    this.lastTime = 0
    this.count = 0
    this.crc = 0
    this.files = [] // extra { name, file } entries (resource packs)
    this.packIndex = {}
    this.markers = [] // [{ t (ms), name }]
    this.keep = false
    this.saveState()
  }

  // small, rewritten on every change that matters for recovery (start, keep, packs)
  saveState () {
    const st = { file: this.file, meta: this.meta, keep: this.keep, packs: Object.entries(this.packIndex).map(([requestId, sha1]) => ({ requestId, sha1, file: (this.files.find(f => f.name === `resourcepack/${sha1}.zip`) || {}).file })) }
    try { fs.writeFileSync(this.stateFile, JSON.stringify(st)) } catch (e) { console.warn('[rec] cannot write recovery state: ' + e.message) }
  }

  setKeep (v) { if (this.keep !== !!v) { this.keep = !!v; this.saveState() } }

  addResourcePack (requestId, sha1, file) {
    this.packIndex[requestId] = sha1
    if (!this.files.some(f => f.name === `resourcepack/${sha1}.zip`)) this.files.push({ name: `resourcepack/${sha1}.zip`, file })
    this.saveState()
  }

  write (timeMs, buf) {
    if (timeMs < this.lastTime) timeMs = this.lastTime // keep monotonic
    this.lastTime = timeMs
    const h = Buffer.allocUnsafe(8)
    h.writeInt32BE(timeMs, 0)
    h.writeInt32BE(buf.length, 4)
    this.out.write(Buffer.concat([h, buf])) // one write per record: a crash can only cut the last record
    this.crc = zlib.crc32(buf, zlib.crc32(h, this.crc))
    this.count++
  }

  finish () {
    return new Promise((resolve, reject) => {
      this.out.end(() => {
        if (this.error) return reject(this.error) // keep the .part for recovery
        const meta = { ...this.meta, duration: this.lastTime }
        const markers = process.env.REPLAY_MARKERS === '1' ? this.markers.map(m => markerJson(m.name, m.t)) : []
        writeZip(this.file, { tmcpr: this.tmp, crc: this.crc, meta, markers, packIndex: this.packIndex, packs: this.files })
          .then(() => { fs.unlink(this.tmp, () => {}); fs.unlink(this.stateFile, () => {}); resolve(this.file) }, reject)
      })
    })
  }
}

// zip -> `<file>.zipping`, then rename to `file` (atomic on the same disk)
function writeZip (file, { tmcpr, crc, meta, markers = [], packIndex = {}, packs = [] }) {
  return new Promise((resolve, reject) => {
    const zip = new yazl.ZipFile()
    if (Buffer.isBuffer(tmcpr)) zip.addBuffer(tmcpr, 'recording.tmcpr'); else zip.addFile(tmcpr, 'recording.tmcpr')
    zip.addBuffer(Buffer.from(String(crc >>> 0)), 'recording.tmcpr.crc32')
    zip.addBuffer(Buffer.from('{"requiredMods":[]}'), 'mods.json')
    zip.addBuffer(Buffer.from(JSON.stringify(markers)), 'markers.json')
    const ok = packs.filter(p => p.file && fs.existsSync(p.file))
    if (ok.length) {
      zip.addBuffer(Buffer.from(JSON.stringify(packIndex)), 'resourcepack/index.json')
      for (const f of ok) zip.addFile(f.file, f.name, { compress: false }) // packs are zips already
    }
    zip.addBuffer(Buffer.from(JSON.stringify(meta)), 'metaData.json')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = file + '.zipping'
    const w = fs.createWriteStream(tmp)
    const fail = (e) => { try { fs.unlinkSync(tmp) } catch (_) {} reject(e) }
    zip.on('error', fail)
    zip.outputStream.on('error', fail)
    w.on('error', fail)
    w.on('close', () => { try { fs.renameSync(tmp, file); resolve(file) } catch (e) { fail(e) } })
    zip.outputStream.pipe(w)
    zip.end()
  })
}

// Leftover `<file>.tmcpr.part` of a run that died: rebuild the .mcpr from it (complete records only).
// Returns { file } when recovered, { discarded } for a temporary (never confirmed) recording, or { skipped } .
async function recoverPart (part, defaults = {}) {
  let st = null
  try { st = JSON.parse(fs.readFileSync(part + '.json', 'utf8')) } catch (_) {}
  if (st && !st.keep) {
    fs.unlinkSync(part); try { fs.unlinkSync(part + '.json') } catch (_) {}
    return { discarded: path.basename(part) }
  }
  const buf = fs.readFileSync(part)
  let i = 0; let last = 0; let n = 0
  while (i + 8 <= buf.length) {
    const t = buf.readInt32BE(i); const l = buf.readInt32BE(i + 4)
    if (l <= 0 || i + 8 + l > buf.length) break // cut short by the crash
    last = Math.max(last, t); i += 8 + l; n++
  }
  if (n < 5) { fs.unlinkSync(part); try { fs.unlinkSync(part + '.json') } catch (_) {} return { discarded: path.basename(part) + ' (empty)' } }
  const data = buf.subarray(0, i)
  let file = (st && st.file) || part.replace(/\.tmcpr\.part$/, '')
  if (fs.existsSync(file)) file = file.replace(/\.mcpr$/, '') + '_recovered.mcpr'
  const meta = (st && st.meta) || { singleplayer: false, serverName: defaults.serverName, customServerName: defaults.serverName, date: fs.statSync(part).mtimeMs - last, mcversion: defaults.version, fileFormat: 'MCPR', fileFormatVersion: 14, protocol: defaults.protocol, generator: 'mc-replay-bot (recovered)', selfId: -1, players: [] }
  const packs = st ? st.packs.map(p => ({ name: `resourcepack/${p.sha1}.zip`, file: p.file })) : []
  const packIndex = st ? Object.fromEntries(st.packs.map(p => [p.requestId, p.sha1])) : {}
  await writeZip(file, { tmcpr: data, crc: zlib.crc32(data), meta: { ...meta, duration: last }, packIndex, packs })
  fs.unlinkSync(part); try { fs.unlinkSync(part + '.json') } catch (_) {}
  return { file, packets: n, durationMs: last, cut: buf.length - i, packs: packs.length, hadState: !!st }
}

module.exports = { McprWriter, recoverPart, writeZip }
