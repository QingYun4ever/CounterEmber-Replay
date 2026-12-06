'use strict'
// Download a server resource pack (cached by URL) and return its sha1 + local path.
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { Readable } = require('stream')
const { pipeline } = require('stream/promises')

const MAX_BYTES = 300 * 1024 * 1024
const inflight = new Map()

function urlKey (url) { return crypto.createHash('sha1').update(url).digest('hex') }

function downloadPack (url, cacheDir) {
  if (!/^https?:\/\//i.test(url)) return Promise.reject(new Error('unsupported url scheme'))
  if (inflight.has(url)) return inflight.get(url)
  const p = (async () => {
    fs.mkdirSync(cacheDir, { recursive: true })
    const key = urlKey(url)
    const meta = path.join(cacheDir, key + '.json')
    if (fs.existsSync(meta)) {
      const m = JSON.parse(fs.readFileSync(meta, 'utf8'))
      if (fs.existsSync(m.file)) return m
    }
    const tmp = path.join(cacheDir, key + '.part')
    const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(180000) })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const hash = crypto.createHash('sha1')
    let size = 0
    const body = Readable.fromWeb(res.body)
    body.on('data', (c) => { size += c.length; hash.update(c); if (size > MAX_BYTES) body.destroy(new Error('pack too large')) })
    await pipeline(body, fs.createWriteStream(tmp))
    const sha1 = hash.digest('hex')
    const file = path.join(cacheDir, sha1 + '.zip')
    fs.renameSync(tmp, file)
    const m = { url, sha1, file, size }
    fs.writeFileSync(meta, JSON.stringify(m))
    return m
  })()
  inflight.set(url, p)
  p.finally(() => inflight.delete(url)).catch(() => {})
  return p
}

module.exports = { downloadPack }
