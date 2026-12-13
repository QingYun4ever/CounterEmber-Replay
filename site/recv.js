'use strict'
// Receiving end of src/publish.js: the only thing its ssh key may run (authorized_keys: restrict,command="...").
// index | pack <sha1> <size> | body <name> <size> <sha256> | meta <name> <size> | rm <name>   (content on stdin)
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { pipeline } = require('stream/promises')
const { Transform } = require('stream')

const DATA = process.env.DATA || '/var/lib/replay-site'
const MAX = (Number(process.env.MAX_GB) || 3) * 1e9 // bodies + packs
const MIN_FREE = 2e9 // never fill the disk the other sites live on
const NAME = /^[A-Za-z0-9_+-][A-Za-z0-9_.+-]*\.mcpr$/
const d = (...p) => path.join(DATA, ...p)
const fail = (m) => { console.error(m); process.exit(1) }
const free = () => { const s = fs.statfsSync(DATA); return s.bavail * s.bsize }
const metas = () => fs.readdirSync(d('meta')).filter(f => f.endsWith('.json'))

async function store (dest, size, algo, want) {
  if (!(size > 0 && size < 300e6)) fail('bad size')
  if (free() - size < MIN_FREE / 2) fail('disk almost full')
  const tmp = d('tmp', crypto.randomBytes(8).toString('hex'))
  const h = crypto.createHash(algo); let n = 0
  try {
    await pipeline(process.stdin, new Transform({ transform (c, _, cb) { n += c.length; if (n > size) return cb(new Error('too much data')); h.update(c); cb(null, c) } }), fs.createWriteStream(tmp, { mode: 0o644 }))
    if (n !== size) throw new Error(`got ${n} of ${size} bytes`)
    if (want && h.digest('hex') !== want) throw new Error('checksum mismatch')
    fs.renameSync(tmp, dest)
  } catch (e) { fs.rmSync(tmp, { force: true }); fail(e.message) }
}

// oldest recordings lose their file (the page keeps the result), then packs nobody needs go
function prune () {
  const size = (dir) => fs.readdirSync(d(dir)).map(f => ({ f, n: fs.statSync(d(dir, f)).size }))
  const bodies = size('body').sort((a, b) => a.f < b.f ? -1 : 1)
  let used = [...bodies, ...size('packs')].reduce((a, x) => a + x.n, 0)
  while (bodies.length > 1 && (used > MAX || free() < MIN_FREE)) { const x = bodies.shift(); fs.unlinkSync(d('body', x.f)); used -= x.n; console.error('expired ' + x.f) }
  const have = new Set(bodies.map(x => x.f)); const need = new Set()
  for (const f of metas()) if (have.has(f.slice(0, -5))) for (const p of JSON.parse(fs.readFileSync(d('meta', f), 'utf8')).parts) if (p.p) need.add(p.p + '.zip')
  for (const { f } of size('packs')) if (!need.has(f)) fs.unlinkSync(d('packs', f))
}

async function main () {
  const [cmd, a, b, c] = (process.env.SSH_ORIGINAL_COMMAND || process.argv.slice(2).join(' ')).split(' ')
  for (const x of ['meta', 'body', 'packs', 'tmp']) fs.mkdirSync(d(x), { recursive: true, mode: 0o755 })
  if (cmd === 'index') {
    for (const f of fs.readdirSync(d('tmp'))) if (Date.now() - fs.statSync(d('tmp', f)).mtimeMs > 3600000) fs.unlinkSync(d('tmp', f))
    const meta = {}
    for (const f of metas()) meta[f.slice(0, -5)] = crypto.createHash('sha256').update(fs.readFileSync(d('meta', f))).digest('hex')
    return console.log(JSON.stringify({ meta, packs: fs.readdirSync(d('packs')).map(f => f.slice(0, -4)), free: free() }))
  }
  if (cmd === 'pack') { if (!/^[0-9a-f]{40}$/.test(a)) fail('bad pack'); return store(d('packs', a + '.zip'), +b, 'sha1', a) }
  if (!NAME.test(a || '')) fail('bad name')
  if (cmd === 'body') { if (!/^[0-9a-f]{64}$/.test(c)) fail('bad sum'); return store(d('body', a), +b, 'sha256', c) }
  if (cmd === 'meta') { if (+b > 1e6) fail('bad size'); await store(d('meta', a + '.json'), +b, 'sha256'); return prune() }
  if (cmd === 'rm') { fs.rmSync(d('meta', a + '.json'), { force: true }); fs.rmSync(d('body', a), { force: true }); return prune() }
  fail('unknown command')
}
main().catch(e => fail(e.message))
