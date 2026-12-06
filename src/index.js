'use strict'
const fs = require('fs')
const mineflayer = require('mineflayer')
const { Recorder } = require('./recorder')
const { Flow } = require('./flow')
const { startControl } = require('./control')

const cfg = JSON.parse(fs.readFileSync(process.argv[2] || 'config.json', 'utf8'))

const bot = mineflayer.createBot({
  host: cfg.host, port: cfg.port, version: cfg.version, username: cfg.username,
  auth: 'microsoft', profilesFolder: cfg.profilesFolder,
  onMsaCode: (c) => console.log(`[auth] open ${c.verification_uri} and enter code ${c.user_code}`),
  brand: 'vanilla', viewDistance: cfg.viewDistance || 32, connectTimeout: 20000, hideErrors: false
})
// Attach immediately (sync) so no configuration packet is missed.
const rec = new Recorder(bot._client, {
  dir: cfg.recordingsDir, serverName: cfg.serverName, version: cfg.version,
  protocol: require('minecraft-data')(cfg.version).version.version, autoRecord: true
})
const flow = new Flow(bot)
require('./confphase').install(bot._client, { brand: 'vanilla', log: console.log })

// --- connection diagnostics ---
console.log(`[net] connecting ${cfg.host}:${cfg.port || 25565} as ${cfg.username} (v${cfg.version})`)
const c = bot._client
let pkts = 0
c.on('connect', () => console.log('[net] TCP connected'))
c.on('state', (n, o) => console.log(`[net] state ${o} -> ${n}`))
c.on('login', (d) => console.log('[net] join: server view distance', d.viewDistance, 'simulation', d.simulationDistance, '(requested', cfg.viewDistance || 32 + ')'))
c.on('update_view_distance', (d) => console.log('[net] server set view distance ->', d.viewDistance))
c.on('session', () => console.log('[net] session ok (auth done)'))
c.on('packet', (d, m) => {
  pkts++
  if (m.state === 'configuration' && m.name !== 'registry_data') {
    const brief = JSON.stringify(d, (k, v) => (typeof v === 'string' && v.length > 120 ? v.slice(0, 120) + '...' : v))
    console.log(`[cfg<-] ${m.name} ${brief.length > 300 ? brief.slice(0, 300) + '...' : brief}`)
  }
})
const origWrite = c.write.bind(c)
c.write = (name, params) => { if (c.state === 'configuration') console.log(`[cfg->] ${name} ${JSON.stringify(params)}`); return origWrite(name, params) }
bot.on('resourcePack', (...a) => console.log('[resourcePack]', a.map(String).join(' | ')))
c.on('end', (r) => console.log('[net] client end:', r))
c.on('error', (e) => console.log('[net] client error:', e && e.message))
const wd = setInterval(() => console.log(`[net] still waiting... state=${c.state} packets=${pkts}`), 10000)
bot.once('end', () => clearInterval(wd))

bot.on('login', () => console.log('[bot] login'))
bot.on('spawn', () => console.log('[bot] spawn at', bot.entity.position, 'gm', bot.game.gameMode))
bot.on('message', (m) => console.log('[chat]', m.toString()))
bot.on('kicked', (r) => console.log('[kicked]', JSON.stringify(r)))
bot.on('error', (e) => console.log('[error]', e.message))
bot.on('end', async (r) => { console.log('[end]', r); await rec.stop(); process.exit(0) })

const commands = {
  say: (a) => bot.chat(a),
  flow: () => flow.run(cfg.flow || []),
  'rec start': (a) => rec.begin(a || 'rec'),
  'rec stop': async () => (await rec.stop()) || 'not recording',
  'rec mark': (a) => rec.mark(a),
  status: () => ({
    pos: bot.entity?.position, gm: bot.game?.gameMode, dim: bot.game?.dimension,
    recording: rec.recording, kept: rec.keep, players: Object.keys(bot.players),
    chunksCached: rec.epoch.chunks.size, configPkts: rec.epoch.config.length
  }),
  players: () => Object.values(bot.players).map(p => ({ name: p.username, gm: p.gamemode, ent: !!p.entity })),
  inv: () => bot.currentWindow ? bot.currentWindow.slots.map((s, i) => s && { i, n: s.name, c: s.count, label: s.displayName }).filter(Boolean)
    : bot.inventory.items().map(s => ({ n: s.name, c: s.count })),
  click: (a) => { const [slot, btn = 0] = a.split(/\s+/).map(Number); return bot.clickWindow(slot, btn, 0) },
  quit: async () => { await rec.stop(); bot.quit(); }
}

startControl({
  port: cfg.control?.wsPort,
  handle: async (line) => {
    const two = line.split(/\s+/).slice(0, 2).join(' ')
    const key = commands[two] ? two : line.split(/\s+/)[0]
    if (!commands[key]) throw new Error('unknown: ' + line + ' | ' + Object.keys(commands).join(', '))
    return commands[key](line.slice(key.length).trim())
  }
})
