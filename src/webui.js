'use strict'
// Management web UI: static page + JSON API + Server-Sent Events. Loopback only, no extra dependencies.
const http = require('http')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const LOCAL = new Set(['127.0.0.1', 'localhost', '[::1]'])

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1'])

// Token for non-loopback binds: config value, else a random one kept in <tokenFile> so the URL survives restarts.
function resolveToken (host, token, tokenFile) {
  if (token === false) return null // webui.token: false -> no authentication (trusted LAN)
  if (token) return String(token)
  if (LOOPBACK.has(host)) return null
  try { const t = fs.readFileSync(tokenFile, 'utf8').trim(); if (t) return t } catch (e) { /* create */ }
  const t = crypto.randomBytes(18).toString('base64url')
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true })
  fs.writeFileSync(tokenFile, t + '\n', { mode: 0o600 })
  return t
}
const same = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y) }

function startWebUI ({ port, host = '127.0.0.1', token, tokenFile = './.auth/webui-token', getState, handle, commands = () => [], logger, recordingsDir }) {
  const open = token === false
  token = resolveToken(host, token, tokenFile)
  const WEB = path.join(__dirname, '..', 'web')
  const FONTS = path.join(path.dirname(require.resolve('@fontsource/jetbrains-mono/package.json')), 'files')
  const PAGES = { '/': 'index.html', '/recordings': 'recordings.html', '/logs': 'logs.html' }
  const TYPES = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' }
  const sendFile = (res, f, cache) => {
    if (!fs.existsSync(f)) { res.writeHead(404); return res.end('not found') }
    res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'text/html; charset=utf-8', 'cache-control': cache ? 'max-age=86400' : 'no-store' })
    fs.createReadStream(f).pipe(res)
  }
  const recDir = () => recordingsDir || './recordings'
  const readCheck = (f) => { try { return JSON.parse(fs.readFileSync(path.join(recDir(), f + '.check.json'), 'utf8')) } catch (e) { return null } }
  const readMeta = (f) => { try { return JSON.parse(fs.readFileSync(path.join(recDir(), f + '.json'), 'utf8')) } catch (e) { return null } }
  const clients = new Set()
  const send = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)

  // A web page in the user's browser must not be able to drive the bot (CSRF / DNS rebinding).
  const trusted = (req) => {
    // With a token the secret is the protection (the Host may be any name/IP); without one only loopback names pass.
    if (!token && !open && !LOCAL.has((req.headers.host || '').replace(/:\d+$/, ''))) return false
    if (req.headers.origin) { try { return new URL(req.headers.origin).host === req.headers.host } catch (e) { return false } }
    return true
  }
  const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)) }
  const body = (req) => new Promise((resolve, reject) => {
    let s = ''
    req.on('data', (c) => { s += c; if (s.length > 1e5) req.destroy() })
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}) } catch (e) { reject(e) } })
  })

  const server = http.createServer(async (req, res) => {
    if (!trusted(req)) { res.writeHead(403); return res.end('forbidden') }
    const url = new URL(req.url, 'http://x')
    if (token) {
      const cookie = ((req.headers.cookie || '').match(/(?:^|;\s*)rb_token=([^;]+)/) || [])[1]
      const given = url.searchParams.get('token') || req.headers['x-token'] || (cookie && decodeURIComponent(cookie))
      if (!given || !same(given, token)) { res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' }); return res.end('401: open the URL with ?token=… (printed at startup, also in the log)') }
      if (url.searchParams.get('token')) { // first visit: remember it in a cookie and drop it from the address bar
        res.writeHead(302, { 'set-cookie': `rb_token=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`, location: url.pathname })
        return res.end()
      }
    }
    try {
      if (req.method === 'GET' && PAGES[url.pathname]) return sendFile(res, path.join(WEB, PAGES[url.pathname]))
      if (req.method === 'GET' && /^\/recordings\/[A-Za-z0-9_.+-]+\.mcpr$/.test(url.pathname)) return sendFile(res, path.join(WEB, 'recording.html'))
      if (req.method === 'GET' && /^\/static\/[a-z0-9_-]+\.(css|js|svg)$/.test(url.pathname)) return sendFile(res, path.join(WEB, url.pathname))
      if (req.method === 'GET' && /^\/fonts\/jetbrains-mono-latin-(400|600)-normal\.woff2$/.test(url.pathname)) return sendFile(res, path.join(FONTS, path.basename(url.pathname)), true)
      if (req.method === 'GET' && url.pathname === '/api/commands') return json(res, 200, commands())
      if (req.method === 'GET' && url.pathname === '/api/recording') {
        const name = url.searchParams.get('name') || ''
        if (!/^[A-Za-z0-9_.+-]+\.mcpr$/.test(name) || !fs.existsSync(path.join(recDir(), name))) return json(res, 404, { error: 'not found' })
        const st = fs.statSync(path.join(recDir(), name))
        const c = readCheck(name)
        return json(res, 200, { name, size: st.size, mtime: st.mtimeMs, meta: readMeta(name), check: c && c.mtime === st.mtimeMs ? c : null })
      }
      if (req.method === 'GET' && url.pathname === '/api/state') return json(res, 200, getState())
      if (req.method === 'GET' && url.pathname === '/api/logs') {
        return json(res, 200, logger.recent({ after: Number(url.searchParams.get('after')) || 0, limit: Number(url.searchParams.get('limit')) || 500 }))
      }
      if (req.method === 'GET' && url.pathname === '/api/logfile') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-disposition': `inline; filename="${path.basename(logger.file)}"` })
        return fs.createReadStream(logger.file).pipe(res)
      }
      if (req.method === 'GET' && url.pathname === '/api/recordings') {
        const dir = recDir()
        const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.endsWith('.mcpr')).map(f => {
          const st = fs.statSync(path.join(dir, f))
          const meta = readMeta(f)
          // the list carries a summary only (no chat), the detail page asks for the rest
          const m = meta && meta.match
          const summary = m ? { id: m.id, mode: m.mode, map: m.map, start: m.start, end: m.end, durationMs: m.durationMs, winner: m.result && m.result.winner, score: m.result && m.result.score, rounds: (m.rounds || []).map(r => r.winner), stays: (m.stays || []).length, players: (m.players || []).length, final: !!m.end } : null
          const c = readCheck(f)
          return { name: f, size: st.size, mtime: st.mtimeMs, match: summary, legacy: !!meta && !m, check: c && c.mtime === st.mtimeMs ? { ok: c.ok, problems: c.problems } : null }
        }).sort((a, b) => b.mtime - a.mtime) : []
        return json(res, 200, files)
      }
      // Downloads: /api/rec/<file>.mcpr and /api/rec/<file>.mcpr.json (plain names only, no paths)
      if (req.method === 'GET' && url.pathname.startsWith('/api/rec/')) {
        const name = decodeURIComponent(url.pathname.slice(9))
        if (!/^[A-Za-z0-9_.+-]+\.mcpr(\.json)?$/.test(name)) { res.writeHead(400); return res.end('bad name') }
        const f = path.join(recordingsDir || './recordings', name)
        if (!fs.existsSync(f)) { res.writeHead(404); return res.end('not found') }
        const json_ = name.endsWith('.json')
        res.writeHead(200, { 'content-type': json_ ? 'application/json; charset=utf-8' : 'application/octet-stream', 'content-length': fs.statSync(f).size, 'content-disposition': `attachment; filename="${name}"` })
        return fs.createReadStream(f).pipe(res)
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
        clients.add(res)
        send(res, 'state', getState())
        req.on('close', () => clients.delete(res))
        return
      }
      if (req.method === 'POST' && url.pathname === '/api/cmd') {
        if (req.headers['x-ui'] !== '1') return json(res, 400, { error: 'missing X-UI header' })
        const { line } = await body(req)
        if (!line || typeof line !== 'string') return json(res, 400, { error: 'no command' })
        console.log(`[ui] > ${line}`)
        try {
          const r = await handle(line.trim())
          const out = r === undefined ? 'ok' : (typeof r === 'string' ? r : JSON.stringify(r))
          console.log(`[ui] < ${out.length > 20000 ? out.slice(0, 20000) + '...' : out}`)
          return json(res, 200, { ok: true, result: r === undefined ? 'ok' : r })
        } catch (e) {
          console.warn(`[ui] error: ${e.message}`)
          return json(res, 200, { ok: false, error: e.message })
        }
      }
      res.writeHead(404); res.end('not found')
    } catch (e) { json(res, 500, { error: e.message }) }
  })

  logger.on('entry', (e) => { for (const c of clients) send(c, 'log', e) })
  setInterval(() => { if (clients.size) { const s = getState(); for (const c of clients) send(c, 'state', s) } }, 1000)
  server.on('error', (e) => console.warn('[webui] ' + e.message))
  server.listen(port, host, () => {
    const shown = host === '0.0.0.0' || host === '::' ? '<this-machine-ip>' : host
    console.log(`[webui] http://${shown}:${port}/${token ? '?token=' + token : ''}${token ? '  (plain http: the token is visible on the network)' : open ? '  (no authentication: anyone who can reach this port controls the bot)' : ''}`)
  })
  return server
}

module.exports = { startWebUI }
