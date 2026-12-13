'use strict'
// Pushes finished recordings to the public download site (site/, on a VPS) over ssh. Separate process from the bot:
//   node src/publish.js            watch recordings/ and push (service replaybot-publish)
//   node src/publish.js once       one pass
//   node src/publish.js rm <file>  take a recording off the site (and never push it again)
// config.json: "publish": { "host", "user", "key", "knownHosts", "minSec": 60,
//   "r2": { "endpoint": "https://<account>.r2.cloudflarestorage.com", "bucket", "publicBase": "https://<custom domain>" } }
// With r2 every file also goes to the bucket (whole) and stays downloadable there after the VPS dropped its copy. The keys
// are in .auth/r2.json: { "accessKeyId", "secretAccessKey" }. publicBase is the bucket's custom domain, not the S3 API
// address (that one only answers signed requests).
// Only whole, checked games go out, and only what the page needs: no chat, no join/leave log.
require('./time')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { spawn } = require('child_process')
const { R2 } = require('./r2')

const cfg = JSON.parse(fs.readFileSync('config.json', 'utf8'))
const P = { user: 'replaypub', port: 22, key: '.auth/replay-site', knownHosts: '.auth/replay-site.known_hosts', minSec: 60, everySec: 60, ...cfg.publish }
const DIR = cfg.recordingsDir || './recordings'
const HIDDEN = '.auth/publish-hidden.json'
const log = (...a) => console.log('[publish]', ...a)
const readJson = (f, or = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')) } catch (_) { return or } }

const r2Keys = readJson('.auth/r2.json')
const r2 = P.r2 && P.r2.publicBase && r2Keys && r2Keys.accessKeyId && r2Keys.secretAccessKey ? new R2({ ...P.r2, ...r2Keys }) : null
let stored = null // what the bucket has: key -> size

function ssh (command, chunks = []) {
  return new Promise((resolve, reject) => {
    const c = spawn('ssh', ['-T', '-i', P.key, '-p', String(P.port), '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile=' + P.knownHosts,
      '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4', `${P.user}@${P.host}`, command], { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''; let err = ''
    c.stdout.on('data', x => { out += x }); c.stderr.on('data', x => { err += x })
    c.stdin.on('error', () => {}) // the exit code tells
    c.on('error', reject)
    c.on('close', (code) => { if (code) return reject(new Error(`${command.split(' ')[0]}: ${err.trim() || 'ssh exit ' + code}`)); if (err.trim()) log(err.trim().split('\n').join('; ')); resolve(out) })
    for (const x of chunks) c.stdin.write(x)
    c.stdin.end()
  })
}

// Cut a .mcpr into byte ranges: resource packs (stored uncompressed, the same few in every file) and the rest.
function split (buf) {
  let e = buf.length - 22
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--
  if (e < 0) throw new Error('not a zip')
  const packs = []
  for (let i = 0, o = buf.readUInt32LE(e + 16); i < buf.readUInt16LE(e + 10); i++) {
    const n = buf.readUInt16LE(o + 28); const size = buf.readUInt32LE(o + 20); const lh = buf.readUInt32LE(o + 42)
    const name = buf.toString('utf8', o + 46, o + 46 + n)
    if (/^resourcepack\/.+\.zip$/.test(name) && buf.readUInt16LE(o + 10) === 0 && size > 0) packs.push({ at: lh + 30 + buf.readUInt16LE(lh + 26) + buf.readUInt16LE(lh + 28), size })
    o += 46 + n + buf.readUInt16LE(o + 30) + buf.readUInt16LE(o + 32)
  }
  const parts = []; const body = []; const packData = new Map(); let at = 0
  const rest = (to) => { if (to > at) { parts.push({ n: to - at }); body.push(buf.subarray(at, to)) } }
  for (const p of packs.sort((a, b) => a.at - b.at)) {
    rest(p.at)
    const data = buf.subarray(p.at, p.at + p.size); const id = crypto.createHash('sha1').update(data).digest('hex')
    parts.push({ n: p.size, p: id }); packData.set(id, data); at = p.at + p.size
  }
  rest(buf.length)
  return { parts, body, packData }
}

// what the public page gets; null = not (yet) something to publish
function describe (name, hidden) {
  const st = fs.statSync(path.join(DIR, name))
  const side = readJson(path.join(DIR, name + '.json')); const c = readJson(path.join(DIR, name + '.check.json'))
  const m = side && side.match
  if (hidden.includes(name) || !m || !m.end || !c || !c.ok || c.mtime !== st.mtimeMs || c.durationMs < P.minSec * 1000) return null
  const r = m.result || {}
  return { size: st.size, recMs: c.durationMs, id: m.id, mode: m.mode, map: m.map, start: m.start, end: m.end, winner: r.winner || null, score: r.score || null, aborted: r.aborted || undefined,
    rounds: (m.rounds || []).filter(x => x.offsetMs >= 10000).map(x => ({ w: x.winner, r: x.reason, n: x.n })), // (one that ended as we came in is not on the recording)
    players: Object.values(r.teams || {}).flat().map(x => x.name), // (m.players also has people who were only in the lobby)
    teams: Object.fromEntries(Object.entries(r.teams || {}).map(([t, l]) => [t, l.map(({ name, mvp, k, d, a, adr, kast, rating }) => ({ name, mvp, k, d, a, adr, kast, rating }))])) }
}

const split1 = new Map() // name -> { mtime, sha256, parts }: metadata updates need not read the file again
async function pass () {
  const hidden = readJson(HIDDEN, [])
  const todo = fs.readdirSync(DIR).filter(f => f.endsWith('.mcpr')).sort().map(name => ({ name, pub: describe(name, hidden) })).filter(x => x.pub)
  const key = JSON.stringify(todo)
  if (key === pass.done) return
  const remote = JSON.parse(await ssh('index'))
  let sent = 0; let r2Error = null
  if (r2 && !stored) { try { stored = await r2.list() } catch (e) { r2Error = e } }
  for (const { name, pub } of todo) {
    const f = path.join(DIR, name); const mtime = fs.statSync(f).mtimeMs
    let s = split1.get(name); let cut = null
    if (!s || s.mtime !== mtime) {
      const buf = fs.readFileSync(f); cut = split(buf)
      s = { mtime, sha256: crypto.createHash('sha256').update(buf).digest('hex'), parts: cut.parts }
      split1.set(name, s)
    }
    if (stored && !r2Error && stored.get(name) !== pub.size) { // a bucket problem must not stop the VPS copy: noted, retried next pass
      try {
        await r2.put(name, fs.readFileSync(f), { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${name}"`, 'cache-control': 'public, max-age=31536000, immutable' })
        stored.set(name, pub.size); log('R2: ' + name)
      } catch (e) { r2Error = e }
    }
    const url = stored && stored.get(name) === pub.size ? P.r2.publicBase.replace(/\/$/, '') + '/' + encodeURIComponent(name) : undefined
    const meta = Buffer.from(JSON.stringify({ ...pub, sha256: s.sha256, parts: s.parts, r2: url }))
    if (remote.meta[name] === crypto.createHash('sha256').update(meta).digest('hex')) continue
    if (!remote.meta[name]) {
      cut = cut || split(fs.readFileSync(f))
      for (const [id, data] of cut.packData) if (!remote.packs.includes(id)) { await ssh(`pack ${id} ${data.length}`, [data]); remote.packs.push(id) }
      const h = crypto.createHash('sha256'); let n = 0
      for (const b of cut.body) { h.update(b); n += b.length }
      await ssh(`body ${name} ${n} ${h.digest('hex')}`, cut.body)
      sent++
      log(`sent ${name} (${(n / 1e6).toFixed(1)} of ${(pub.size / 1e6).toFixed(1)} MB)`)
    }
    await ssh(`meta ${name} ${meta.length}`, [meta])
    if (remote.packs.length > 1) remote.packs = JSON.parse(await ssh('index')).packs // the server may have dropped unused packs
  }
  if (!r2Error) pass.done = key
  if (sent) log(`${sent} new, ${todo.length} published in total`)
  if (r2Error) throw r2Error
}

async function main () {
  if (!P.host) throw new Error('config.json has no publish.host')
  const [cmd, name] = process.argv.slice(2)
  if (cmd === 'rm') {
    const h = readJson(HIDDEN, []); if (!h.includes(name)) h.push(name)
    fs.writeFileSync(HIDDEN, JSON.stringify(h, null, 1))
    await ssh('rm ' + name)
    if (r2) await r2.del(name)
    return log('removed ' + name)
  }
  if (cmd === 'once') return pass()
  log(`watching ${DIR}`)
  for (let fails = 0; ;) {
    try { await pass(); fails = 0 } catch (e) { fails++; log('failed: ' + e.message) }
    await new Promise(r => setTimeout(r, Math.min(P.everySec * 2 ** Math.min(fails, 4), 900) * 1000))
  }
}
if (require.main === module) main().catch(e => { log(e.message); process.exit(1) })
module.exports = { split }
