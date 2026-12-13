'use strict'
// Public, read-only download site for the recordings. Runs on the VPS, no dependencies, no write access to the data:
// src/publish.js at home pushes finished recordings through site/recv.js (a forced ssh command).
// DATA/meta/<name>.json   what the pages show + `parts`, how to put the file together
// DATA/body/<name>        the .mcpr without its resource packs (missing = expired, pruned by recv.js)
// DATA/packs/<sha1>.zip   each resource pack once (they are stored uncompressed in the .mcpr, so a file is a plain
//                         concatenation of byte ranges; 60% of all bytes were copies of the same few packs)
const http = require('http')
const fs = require('fs')
const path = require('path')

const DATA = process.env.DATA || '/var/lib/replay-site'
const PORT = Number(process.env.PORT) || 8880
const HOST = process.env.HOST || '0.0.0.0'
const RATE = (Number(process.env.MAX_MBPS) || 14) * 125000 // bytes/s for all downloads together: other sites share this machine's line
const MAX_DL = 40; const MAX_DL_IP = 4
const PUB = path.join(__dirname, 'public')
const NAME = /^[A-Za-z0-9_+-][A-Za-z0-9_.+-]*\.mcpr$/
const TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.woff2': 'font/woff2' }
const HEAD = {
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'"
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const drained = (res) => new Promise(r => { const f = () => { res.off('drain', f); res.off('close', f); r() }; res.on('drain', f); res.on('close', f) })

// index, re-read when recv.js changed something
let items = new Map(); let listJson = '[]'; let stamp = ''; let checked = 0
function index () {
  if (Date.now() - checked < 2000) return items
  checked = Date.now()
  const s = ['meta', 'body'].map(d => fs.statSync(path.join(DATA, d)).mtimeMs).join()
  if (s === stamp) return items
  const have = new Set(fs.readdirSync(path.join(DATA, 'body')))
  const next = new Map()
  for (const f of fs.readdirSync(path.join(DATA, 'meta'))) {
    const name = f.slice(0, -5)
    if (!f.endsWith('.json') || !NAME.test(name)) continue
    try { const m = JSON.parse(fs.readFileSync(path.join(DATA, 'meta', f), 'utf8')); next.set(name, { ...m, name, available: have.has(name) }) } catch (e) { console.warn('[site] bad meta', f, e.message) }
  }
  items = next; stamp = s
  listJson = JSON.stringify([...items.values()].sort((a, b) => a.name < b.name ? 1 : -1).map(m => ({
    name: m.name, size: m.size, available: m.available, r2: m.r2, recMs: m.recMs, map: m.map, mode: m.mode, start: m.start, end: m.end,
    winner: m.winner, score: m.score, aborted: m.aborted, rounds: m.rounds.map(r => r.w), players: m.players
  })))
  return items
}

let next = 0 // when the line is free again
async function take (n) { const now = Date.now(); const t = Math.max(now, next); next = t + n / RATE * 1000; if (t - now > 1) await sleep(t - now) }

const active = new Map(); let total = 0
async function download (req, res, m) {
  let from = 0; let to = m.size - 1; let code = 200
  const etag = `"${m.sha256.slice(0, 32)}"`
  const r = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '')
  if (r && (r[1] || r[2]) && (!req.headers['if-range'] || req.headers['if-range'] === etag)) {
    if (r[1]) { from = +r[1]; if (r[2]) to = Math.min(to, +r[2]) } else from = Math.max(0, m.size - +r[2])
    if (from > to) { res.writeHead(416, { ...HEAD, 'content-range': `bytes */${m.size}` }); return res.end() }
    code = 206
  }
  const h = { ...HEAD, 'content-type': 'application/octet-stream', 'content-length': to - from + 1, 'content-disposition': `attachment; filename="${m.name}"`, 'accept-ranges': 'bytes', etag, 'cache-control': 'public, max-age=86400' }
  if (code === 206) h['content-range'] = `bytes ${from}-${to}/${m.size}`
  if (req.method === 'HEAD') { res.writeHead(code, h); return res.end() }
  const ip = req.headers['cf-connecting-ip'] || req.headers['x-real-ip'] || req.socket.remoteAddress
  if (total >= MAX_DL || (active.get(ip) || 0) >= MAX_DL_IP) { res.writeHead(429, { ...HEAD, 'content-type': 'text/plain; charset=utf-8', 'retry-after': '30' }); return res.end('同时下载的人太多了，请稍后再试') }
  total++; active.set(ip, (active.get(ip) || 0) + 1)
  const fds = new Map()
  try {
    const open = async (f) => { if (!fds.has(f)) fds.set(f, await fs.promises.open(f, 'r')); return fds.get(f) }
    // open everything first: a file pruned meanwhile is a clean 404 and stays readable once open
    for (const p of m.parts) await open(p.p ? path.join(DATA, 'packs', p.p + '.zip') : path.join(DATA, 'body', m.name))
    res.writeHead(code, h)
    res.setTimeout(60000, () => res.destroy()) // a stalled reader must not hold a slot
    let at = 0; let bodyAt = 0
    for (const p of m.parts) {
      const base = p.p ? 0 : bodyAt
      const fh = await open(p.p ? path.join(DATA, 'packs', p.p + '.zip') : path.join(DATA, 'body', m.name))
      let a = Math.max(from - at, 0); const b = Math.min(to - at + 1, p.n)
      while (a < b) {
        const buf = Buffer.allocUnsafe(Math.min(65536, b - a))
        const { bytesRead } = await fh.read(buf, 0, buf.length, base + a)
        if (!bytesRead) throw new Error('short file ' + m.name)
        await take(bytesRead)
        if (res.destroyed) return
        if (!res.write(buf.subarray(0, bytesRead))) await drained(res)
        if (res.destroyed) return
        a += bytesRead
      }
      at += p.n; if (!p.p) bodyAt += p.n
    }
    res.end()
  } catch (e) {
    console.warn('[site] download failed:', e.message)
    if (res.headersSent) res.destroy(); else { res.writeHead(e.code === 'ENOENT' ? 404 : 500, HEAD); res.end('not available') }
  } finally {
    total--; const n = active.get(ip) - 1; if (n) active.set(ip, n); else active.delete(ip)
    for (const f of fds.values()) f.close().catch(() => {})
  }
}

const send = (res, code, type, body, cache = 'no-cache') => { res.writeHead(code, { ...HEAD, 'content-type': type, 'cache-control': cache }); res.end(body) }
const server = http.createServer((req, res) => {
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'text/plain', 'method not allowed')
    let p; try { p = decodeURIComponent(req.url.split('?')[0]) } catch (_) { return send(res, 400, 'text/plain', 'bad request') }
    const file = p === '/' ? 'index.html' : /^\/r\/[^/]+$/.test(p) ? 'detail.html' : (p.match(/^\/static\/([a-z0-9_-]+\.(?:css|js|woff2))$/) || [])[1]
    if (file) {
      const f = path.join(PUB, file)
      if (!fs.existsSync(f)) return send(res, 404, 'text/plain', 'not found')
      return send(res, 200, TYPES[path.extname(f)], fs.readFileSync(f), file.endsWith('.woff2') ? 'public, max-age=2592000' : 'no-cache')
    }
    if (p === '/robots.txt') return send(res, 200, 'text/plain', 'User-agent: *\nDisallow: /dl/\n')
    if (p === '/api/list') { index(); return send(res, 200, 'application/json; charset=utf-8', listJson) }
    const m = /^\/(api\/r|dl)\/([^/]+)$/.exec(p)
    const it = m && NAME.test(m[2]) && index().get(m[2])
    if (!it) return send(res, 404, 'text/plain', 'not found')
    if (m[1] === 'api/r') { const { parts, ...pub } = it; return send(res, 200, 'application/json; charset=utf-8', JSON.stringify(pub)) }
    if (!it.available) return send(res, 410, 'text/plain; charset=utf-8', '这个录像已过期，文件已删除')
    download(req, res, it).catch(e => { console.warn('[site]', e.message); res.destroy() })
  } catch (e) { console.warn('[site]', e.message); if (!res.headersSent) send(res, 500, 'text/plain', 'error'); else res.destroy() }
})
server.listen(PORT, HOST, () => console.log(`[site] http://${HOST}:${PORT}/ data ${DATA}, downloads up to ${RATE / 125000} Mbps in total`))
