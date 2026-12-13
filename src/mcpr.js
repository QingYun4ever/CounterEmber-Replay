'use strict'
// markers.json, as ReplayMod reads it (replaystudio AbstractReplayFile.getMarkers): [{realTimestamp, value: {name, position:
// {x,y,z,yaw,pitch,roll}}}]; a missing or null number there is an exception and the replay does not open. Clicking a marker
// also moves the camera to its position (GuiMarkerTimeline), so only markers with a real position are written.
const markerJson = (list) => {
  const ok = (list || []).filter(m => m.pos && [m.t, m.pos.x, m.pos.y, m.pos.z, m.pos.yaw, m.pos.pitch].every(Number.isFinite))
  const json = JSON.stringify(ok.map(m => ({ realTimestamp: Math.max(0, Math.round(m.t)), value: { name: String(m.name), position: { x: m.pos.x, y: m.pos.y, z: m.pos.z, yaw: m.pos.yaw, pitch: m.pos.pitch, roll: 0 } } })))
  return json.replace(/[\u0080-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) // read with the platform's default charset
}
// ReplayMod .mcpr writer: zip { recording.tmcpr, metaData.json, ... }
// recording.tmcpr = repeated [int32BE timeMs][int32BE len][packetId varint + payload]
//
// Crash safety: packets stream into `<file>.tmcpr.part`, and `<file>.tmcpr.part.json` (state) records the metadata,
// whether the file is to be kept and the resource packs. If the process dies before finish(), recoverPart() turns
// the leftovers into a normal .mcpr on the next start. finish() writes the zip to `<file>.zipping` and renames it,
// so a half-written zip (no central directory = "corrupt") never carries the .mcpr name.
//
// Resuming: when the bot stops in the middle of a game (restart, disconnect, crash), the recorder leaves the .part
// open-ended with `resume` info in the state file; the next run reopens it (scanPart + McprWriter with `resume`) and
// keeps appending when it is back in the same game, so a game stays one file.
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const yazl = require('yazl')

class McprWriter {
  // resume: { size, count, lastTime, crc, packs } of an existing .part (from scanPart) to append to
  constructor (file, meta, resume = null) {
    this.file = file
    this.tmp = file + '.tmcpr.part'
    this.stateFile = this.tmp + '.json'
    this.meta = meta
    fs.mkdirSync(path.dirname(file), { recursive: true })
    if (resume) fs.truncateSync(this.tmp, resume.size) // drop a record cut short by a hard kill
    this.out = fs.createWriteStream(this.tmp, { flags: resume ? 'a' : 'w' })
    this.error = null
    this.out.on('error', (e) => { this.error = e; console.error(`[rec] WRITE ERROR ${path.basename(this.tmp)}: ${e.message}`) })
    this.lastTime = resume ? resume.lastTime : 0
    this.count = resume ? resume.count : 0
    this.crc = resume ? resume.crc : 0
    this.files = [] // extra { name, file } entries (resource packs)
    this.packIndex = {}
    for (const p of (resume && resume.packs) || []) { this.packIndex[p.requestId] = p.sha1; if (p.file) this.files.push({ name: `resourcepack/${p.sha1}.zip`, file: p.file }) }
    this.markers = [] // [{ t (ms), name, pos }] (without pos: only in our own logs)
    this.keep = !!resume // a resumed file is a confirmed game
    this.resume = null // set by the recorder: what the next run needs to continue this file
    this.saveState()
  }

  // small, rewritten on every change that matters for recovery (start, keep, packs, resume info)
  saveState () {
    const st = { file: this.file, meta: this.meta, keep: this.keep, resume: this.resume, packs: Object.entries(this.packIndex).map(([requestId, sha1]) => ({ requestId, sha1, file: (this.files.find(f => f.name === `resourcepack/${sha1}.zip`) || {}).file })) }
    try { fs.writeFileSync(this.stateFile, JSON.stringify(st)) } catch (e) { console.warn('[rec] cannot write recovery state: ' + e.message) }
  }

  setKeep (v) { if (this.keep !== !!v) { this.keep = !!v; this.saveState() } }

  setResume (r) { this.resume = r; this.saveState() }

  // stop writing but leave the .part and its state for the next run to continue (no zip)
  close () {
    return new Promise((resolve, reject) => this.out.end(() => this.error ? reject(this.error) : resolve(this.tmp)))
  }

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
        writeZip(this.file, { tmcpr: this.tmp, crc: this.crc, meta, markers: this.markers, packIndex: this.packIndex, packs: this.files })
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
    zip.addBuffer(Buffer.from(markerJson(markers)), 'markers.json')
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

// Complete records of a .part without loading it: valid size, record count, last timestamp and crc32 of the valid bytes.
function scanPart (part) {
  const fd = fs.openSync(part, 'r')
  try {
    const total = fs.fstatSync(fd).size
    const h = Buffer.alloc(8)
    let pos = 0; let n = 0; let last = 0
    while (pos + 8 <= total) {
      if (fs.readSync(fd, h, 0, 8, pos) < 8) break
      const t = h.readInt32BE(0); const l = h.readInt32BE(4)
      if (l <= 0 || pos + 8 + l > total) break
      last = Math.max(last, t); pos += 8 + l; n++
    }
    let crc = 0
    const buf = Buffer.allocUnsafe(8 << 20)
    for (let o = 0; o < pos;) {
      const k = fs.readSync(fd, buf, 0, Math.min(buf.length, pos - o), o)
      if (k <= 0) break
      crc = zlib.crc32(buf.subarray(0, k), crc); o += k
    }
    return { size: pos, count: n, lastTime: last, crc, cut: total - pos }
  } finally { fs.closeSync(fd) }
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
  await writeZip(file, { tmcpr: data, crc: zlib.crc32(data), meta: { ...meta, duration: last }, markers: (st && st.resume && st.resume.markers) || [], packIndex, packs })
  fs.unlinkSync(part); try { fs.unlinkSync(part + '.json') } catch (_) {}
  return { file, packets: n, durationMs: last, cut: buf.length - i, packs: packs.length, hadState: !!st }
}

module.exports = { McprWriter, recoverPart, writeZip, scanPart, markerJson }
