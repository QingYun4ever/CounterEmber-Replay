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
  brand: 'vanilla', viewDistance: 'far'
})
// Attach immediately (sync) so no configuration packet is missed.
const rec = new Recorder(bot._client, {
  dir: cfg.recordingsDir, serverName: cfg.serverName, version: cfg.version,
  protocol: bot._client.protocolVersion, autoRecord: cfg.autoRecord
})
const flow = new Flow(bot)

bot.on('login', () => console.log('[bot] login, protocol', bot._client.protocolVersion))
bot.on('spawn', () => console.log('[bot] spawn at', bot.entity.position, 'gm', bot.game.gameMode))
bot.on('message', (m) => console.log('[chat]', m.toString()))
bot.on('kicked', (r) => console.log('[kicked]', JSON.stringify(r)))
bot.on('error', (e) => console.log('[error]', e.message))
bot.on('end', async (r) => { console.log('[end]', r); await rec.stop(); process.exit(0) })

const commands = {
  say: (a) => bot.chat(a),
  flow: () => flow.run(cfg.flow || []),
  'rec start': (a) => rec.start(a || 'rec') || 'already recording',
  'rec stop': () => rec.stop(),
  'rec mark': (a) => rec.mark(a),
  status: () => ({
    pos: bot.entity?.position, gm: bot.game?.gameMode, dim: bot.game?.dimension,
    recording: rec.recording, players: Object.keys(bot.players),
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
