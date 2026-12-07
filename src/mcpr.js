'use strict'
// markers.json stays [] (the only form verified to open in ReplayMod); REPLAY_MARKERS=1 enables the unverified format below.
// ReplayMod (replaystudio AbstractReplayFile.getMarkers) wants {realTimestamp, value:{name, position:{x,y,z,yaw,pitch,roll}}}
const markerJson = (name, t) => ({ realTimestamp: t, value: { name, position: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, roll: 0 } } })
// ReplayMod .mcpr writer: zip { recording.tmcpr, metaData.json }
// recording.tmcpr = repeated [int32BE timeMs][int32BE len][packetId varint + payload]
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const yazl = require('yazl')

class McprWriter {
  constructor (file, meta) {
    this.file = file
    this.tmp = file + '.tmcpr.part'
    this.meta = meta
    fs.mkdirSync(path.dirname(file), { recursive: true })
    this.out = fs.createWriteStream(this.tmp)
    this.lastTime = 0
    this.count = 0
    this.crc = 0
    this.files = [] // extra { name, file } entries (resource packs)
    this.packIndex = {}
    this.markers = [] // [{ t (ms), name }]
  }

  addResourcePack (requestId, sha1, file) {
    this.packIndex[requestId] = sha1
    if (!this.files.some(f => f.name === `resourcepack/${sha1}.zip`)) this.files.push({ name: `resourcepack/${sha1}.zip`, file })
  }

  write (timeMs, buf) {
    if (timeMs < this.lastTime) timeMs = this.lastTime // keep monotonic
    this.lastTime = timeMs
    const h = Buffer.allocUnsafe(8)
    h.writeInt32BE(timeMs, 0)
    h.writeInt32BE(buf.length, 4)
    this.out.write(h)
    this.out.write(buf)
    this.crc = zlib.crc32(buf, zlib.crc32(h, this.crc))
    this.count++
  }

  finish () {
    return new Promise((resolve, reject) => {
      this.out.end(() => {
        const meta = { ...this.meta, duration: this.lastTime }
        const zip = new yazl.ZipFile()
        zip.addFile(this.tmp, 'recording.tmcpr')
        zip.addBuffer(Buffer.from(String(this.crc >>> 0)), 'recording.tmcpr.crc32')
        zip.addBuffer(Buffer.from('{"requiredMods":[]}'), 'mods.json')
        zip.addBuffer(Buffer.from(JSON.stringify(process.env.REPLAY_MARKERS === '1' ? this.markers.map(m => markerJson(m.name, m.t)) : [])), 'markers.json')
        if (this.files.length) {
          zip.addBuffer(Buffer.from(JSON.stringify(this.packIndex)), 'resourcepack/index.json')
          for (const f of this.files) zip.addFile(f.file, f.name, { compress: false }) // packs are zips already
        }
        zip.addBuffer(Buffer.from(JSON.stringify(meta)), 'metaData.json')
        fs.mkdirSync(path.dirname(this.file), { recursive: true })
        const w = fs.createWriteStream(this.file)
        zip.outputStream.pipe(w).on('close', () => { fs.unlink(this.tmp, () => resolve(this.file)) }).on('error', reject)
        zip.end()
      })
    })
  }
}

module.exports = { McprWriter }
