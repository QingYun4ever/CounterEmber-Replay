'use strict'
// ReplayMod .mcpr writer: zip { recording.tmcpr, metaData.json }
// recording.tmcpr = repeated [int32BE timeMs][int32BE len][packetId varint + payload]
const fs = require('fs')
const path = require('path')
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
  }

  write (timeMs, buf) {
    if (timeMs < this.lastTime) timeMs = this.lastTime // keep monotonic
    this.lastTime = timeMs
    const h = Buffer.allocUnsafe(8)
    h.writeInt32BE(timeMs, 0)
    h.writeInt32BE(buf.length, 4)
    this.out.write(h)
    this.out.write(buf)
    this.count++
  }

  finish () {
    return new Promise((resolve, reject) => {
      this.out.end(() => {
        const meta = { ...this.meta, duration: this.lastTime }
        const zip = new yazl.ZipFile()
        zip.addFile(this.tmp, 'recording.tmcpr')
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
