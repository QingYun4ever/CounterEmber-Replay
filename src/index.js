'use strict'
require('./time') // TZ=Asia/Shanghai before anything formats a date
const fs = require('fs')
const mineflayer = require('mineflayer')
const { Recorder } = require('./recorder')
const { Flow } = require('./flow')
const { startControl } = require('./control')
const { Camera } = require('./camera')
const { Matches } = require('./matches')
const { Idle, isRealPlayer } = require('./idle')
const { startWebUI } = require('./webui')
const logger = require('./logger')

const cfg = JSON.parse(fs.readFileSync(process.argv[2] || 'config.json', 'utf8'))
// From here on every console.log is stored in logs/*.log; the terminal hides debug unless logLevel says otherwise.
logger.install({ dir: cfg.logsDir || './logs', consoleLevel: cfg.logLevel || 'info' })
console.log(`[log] writing ${logger.file} (terminal shows ${cfg.logLevel || 'info'}+)`)

const bot = mineflayer.createBot({
  host: cfg.host, port: cfg.port, version: cfg.version, username: cfg.username,
  auth: 'microsoft', profilesFolder: cfg.profilesFolder,
  onMsaCode: (c) => console.log(`[auth] open ${c.verification_uri} and enter code ${c.user_code}`),
  brand: 'vanilla', viewDistance: cfg.viewDistance || 32, connectTimeout: 20000, checkTimeoutInterval: 120000, hideErrors: false,
  maxCatchupTicks: 1 // after a stall mineflayer sent up to 4 movement packets at once: the anticheat's timer check flagged it
})
// All chat goes through one queue (3 s server rule, per-minute cap, mute detection); commands pass straight through.
// bot.chat(text, prio): console 3 > LLM reply 2 > greeting / result 1 > emoticon 0
let rawChat = null
const chatq = new (require('./chatq').ChatQueue)(bot, (t) => rawChat(t), cfg.chat || {})
// mineflayer defines bot.chat while loading its plugins on 'inject_allowed' (a listener added before this one)
bot.once('inject_allowed', () => {
  rawChat = bot.chat.bind(bot)
  bot.chat = (text, prio = 0) => {
    const t = String(text)
    if (new RegExp('^/server\\s+' + where.server + '\\b').test(t)) where.expectSwitch() // flow, console or Where itself
    // commands only where they exist: on the proxy's hub every /ce, /bellyflop ... is "Unknown command"
    else if (t.startsWith('/') && !t.startsWith('/server') && !where.onCE) { console.log(`[where] not on ${where.server}: dropped ${t.split(' ').slice(0, 3).join(' ')}`); return }
    return chatq.say(text, prio)
  }
})
const where = new (require('./where').Where)(bot, { server: cfg.ceServer || 'ce-1' })
// Attach immediately (sync) so no configuration packet is missed.
const rec = new Recorder(bot._client, {
  dir: cfg.recordingsDir, serverName: cfg.serverName, version: cfg.version,
  protocol: require('minecraft-data')(cfg.version).version.version, autoRecord: cfg.recordLobby === true, keepChunks: cfg.keepChunks !== false,
  maxBytes: cfg.recordingsMaxGB ? cfg.recordingsMaxGB * 1e9 : 0 // off unless set: delete the oldest recordings above this total
})
const camera = new Camera(bot)
const mcfg = cfg.matches || {}
const matches = new Matches(bot, { pollMs: mcfg.pollMs || 15000, auto: mcfg.autoJoin !== false, modes: mcfg.modes, where, site: mcfg.siteList !== false, maxJoinRound: mcfg.maxJoinRound })
let autoTour = mcfg.autoTour !== false
const matchlog = new (require('./matchlog').MatchLog)({ bot, camera, rec, matches })
// Leftovers of earlier runs. A game the last run stopped in the middle of (restart, disconnect, crash; also a hard
// kill, from its 10-s resume info) is continued in the same file when we are back in that game within
// matches.resumeWithinMin (10) minutes. Everything else is rebuilt into a normal .mcpr (confirmed games and manual
// recordings; unconfirmed temporaries are dropped). Half-written zips are removed (their .part is still there).
;(async () => {
  const path = require('path')
  const dir = cfg.recordingsDir || './recordings'
  let files = []
  try { files = fs.readdirSync(dir) } catch (_) { return }
  const { recoverPart } = require('./mcpr')
  for (const f of files.filter(f => f.endsWith('.zipping'))) fs.unlinkSync(path.join(dir, f))
  const parts = files.filter(f => f.endsWith('.tmcpr.part')).map(f => {
    let st = null
    try { st = JSON.parse(fs.readFileSync(path.join(dir, f + '.json'), 'utf8')) } catch (_) {}
    return { f, st }
  })
  const within = (mcfg.resumeWithinMin || 10) * 60000
  const fresh = parts.filter(p => p.st && p.st.keep && p.st.resume && p.st.resume.matchId && Date.now() - p.st.resume.savedAt < within)
    .sort((a, b) => b.st.resume.savedAt - a.st.resume.savedAt)[0]
  if (fresh) {
    try {
      if (rec.adopt(path.join(dir, fresh.f), fresh.st)) {
        matches.following = fresh.st.resume.matchId // go back into it; ends it if it is gone from the list
        if (matchlog.restore(fresh.st.file)) console.log('[rec] match log restored')
      } else fresh.f = null
    } catch (e) { console.error(`[rec] cannot continue ${fresh.f}: ${e.message}; recovering it instead`); fresh.f = null }
  }
  for (const { f, st } of parts) {
    if (fresh && f === fresh.f) continue
    try {
      const r = await recoverPart(path.join(dir, f), { version: cfg.version, protocol: require('minecraft-data')(cfg.version).version.version, serverName: cfg.serverName })
      if (st && st.file) try { fs.unlinkSync(st.file + '.live.json') } catch (_) {}
      if (r.file) { console.log(`[rec] recovered ${path.basename(r.file)} from an unsealed run (${r.packets} packets, ${(r.durationMs / 1000).toFixed(0)}s${r.hadState ? '' : ', no state file: resource pack not included'})`); rec._check(r.file) } else console.log('[rec] dropped unconfirmed leftover ' + r.discarded)
    } catch (e) { console.error(`[rec] could not recover ${f}: ${e.message}`) }
  }
  rec.checkMissing()
})()
const idle = new Idle(bot, cfg.idle || {})
const lobbyTalk = new (require('./lobbytalk').LobbyTalk)(bot, cfg.lobbyTalk || {}, { location: () => matches.location, followList: () => idle.follow })
const llm = new (require('./llm').LLMChat)(bot, { ...cfg.llm, tools: cfg.llm?.tools === false ? null : require('./llmtools').makeTools({ matches, matchlog, rec }), onSay: () => { idle.nextChatAt = Math.max(idle.nextChatAt, Date.now() + 60000) } }, { // no random emoticon right after a reply
  authDir: cfg.profilesFolder || './.auth',
  state: () => ({
    location: matches.location,
    following: idle.following,
    nearby: bot.entity ? Object.values(bot.entities).filter(e => isRealPlayer(bot, e) && e.position.distanceTo(bot.entity.position) < 24).map(e => e.username) : []
  })
})
const flow = new Flow(bot, console.log, { ready: () => Date.now() > idle.readyAt })
idle.start()
let tourDwell = mcfg.tourDwellMs || 1200
const startedAt = Date.now()
require('./confphase').install(bot._client, { brand: 'vanilla', log: console.log })
require('./verify').install(bot._client)

// --- connection diagnostics ---
console.log(`[net] connecting ${cfg.host}:${cfg.port || 25565} as ${cfg.username} (v${cfg.version})`)
const c = bot._client
let pkts = 0
c.on('connect', () => console.log('[net] TCP connected'))
c.on('state', (n, o) => console.log(`[net] state ${o} -> ${n}`))
c.on('login', (d) => console.log('[net] join: server view distance', d.viewDistance, 'simulation', d.simulationDistance, '(requested', cfg.viewDistance || 32 + ')'))
c.on('update_view_distance', (d) => console.log('[net] server set view distance ->', d.viewDistance))
c.on('session', () => console.log('[net] session ok (auth done)'))
let cmdNodes = null
c.on('packet', (d, m) => {
  pkts++
  if (m.state === 'play' && !/^(entity_|rel_entity|map_chunk|update_light|block_|sync_entity|bundle|spawn_entity|chunk_|update_time|world_)/.test(m.name)) { ring.push(Date.now() % 100000 + ' ' + m.name); if (ring.length > 40) ring.shift() }
  if (m.name === 'declare_commands' && m.state === 'play') cmdNodes = d.nodes
  if (m.state === 'configuration' && m.name !== 'registry_data') {
    const brief = JSON.stringify(d, (k, v) => (typeof v === 'string' && v.length > 120 ? v.slice(0, 120) + '...' : v))
    console.log(`[cfg<-] ${m.name} ${brief.length > 300 ? brief.slice(0, 300) + '...' : brief}`)
  }
})
const ring = [] // last play packets, to see what the server did right before it threw us out of a match
const origWrite = c.write.bind(c)
c.write = (name, params) => { if (c.state === 'configuration') console.log(`[cfg->] ${name} ${JSON.stringify(params)}`); return origWrite(name, params) }
require('./guard').install(c, cfg.version) // outermost wrapper: nothing invalid for the current state reaches the wire
{ const w = c.write.bind(c); c.write = (name, params) => { if (c.state === 'play' && !/^(position|position_look|look|flying|keep_alive|pong|entity_action)$/.test(name) || name === 'spectate') ring.push(Date.now() % 100000 + ' OUT ' + name); return w(name, params) } } // diagnostics: what we sent before the server threw us out
bot.on('resourcePack', (...a) => console.log('[resourcePack]', a.map(String).join(' | ')))
c.on('end', (r) => console.log('[net] client end:', r))
c.on('error', (e) => console.log('[net] client error:', e && e.message))
const wd = setInterval(() => console.log(`[net] still waiting... state=${c.state} packets=${pkts}`), 10000)
bot.once('end', () => clearInterval(wd))

bot.on('login', () => console.log('[bot] login'))
// mineflayer does not know spectator mode and would apply gravity to us.
const syncPhysics = () => { const spec = bot.game && bot.game.gameMode === 'spectator'; if (bot.physicsEnabled === spec) { bot.physicsEnabled = !spec; console.log('[bot] gamemode', bot.game.gameMode, '-> physics', bot.physicsEnabled ? 'on' : 'off') } }
bot.on('game', syncPhysics); bot.on('spawn', syncPhysics)
// match list polling / auto join / auto tour
bot.once('login', () => { if (cfg.autoFlow === true && cfg.flow && cfg.flow.length) flow.run(cfg.flow).catch(e => console.warn('[flow] ' + e.message)) })
bot.on('login', () => { if (mcfg.autoPoll !== false) matches.pollSoon(mcfg.pollDelayMs || 20000) })
matches.on('joined', (id) => {
  const m = matches.list.find(x => x.id === id) || {}
  matchlog.join(id)
  rec.followMatch(id, `${m.map || 'match'}_${id.slice(0, 8)}`) // the file starts at the respawn into the match world
  camera.resetCooldowns()
  // keep the recording only once we really are spectating (a join can fail, or we can be sent back within seconds)
  setTimeout(() => {
    if (matches.current !== id || matches.location !== 'match') return
    rec.confirm() // the recorder also confirms by itself after 7 s in the match world
    matchlog.bind()
  }, 7000)
  // the camera: a station above the map (default), or the old player-to-player tour (shows opponents where players are)
  if (autoTour && mcfg.camera === 'tour') setTimeout(() => { if (matches.current === id && matches.location === 'match' && !camera.tourInfo.running) camera.tour({ dwellMs: tourDwell, teamPrefix: mcfg.tourTeamPrefix ?? 'ember_' }) }, 8000)
  else if (autoTour) setTimeout(() => { if (matches.current === id && matches.location === 'match' && !camera.tourInfo.running) camera.station(matchlog.cur ? matchlog.cur.map : m.map) }, 3000)
})
matches.on('left', (why) => {
  camera.stopTour()
  if (/^back in lobby/.test(why)) { const n = camera.blameLastTp(); if (n) console.warn(`[camera] thrown out right after teleporting to ${n}: not teleporting to them for 10 min`) }
  console.log('[net] before leaving: ' + ring.slice(-25).join(' | '))
  matchlog.leave(why)
  if (rec.recording && rec.matchId) rec.mark('left: ' + why)
})
// the whole game is over (or abandoned): one file per game
matches.on('ended', async (id, why) => {
  const entry = matchlog.cur
  matchlog.finish(why)
  matchlog.fillFromOfficial(entry).catch(() => {})
  lobbyTalk.report(entry, why).catch(e => console.warn('[lobby] report: ' + e.message))
  const f = await rec.endMatch()
  if (f) console.log(`[rec] match ${id.slice(0, 8)} saved: ${f}`)
})
// sent to the lobby and never let back in: give up on the match after a while
setInterval(() => {
  const i = rec.info()
  if (i.paused && rec.paused && Date.now() - rec.paused.at > (mcfg.maxLobbyGapMs || 10 * 60000)) { console.log('[rec] out of the match for too long'); matches._ended('could not get back in') }
}, 15000).unref()
bot.on('spawn', () => console.log('[bot] spawn at', bot.entity.position, 'gm', bot.game.gameMode))
// player chat: this server's chat type only renders the content, so the sender is added from the tab list
const senderName = (uuid) => { const p = Object.values(bot.players).find(x => x.uuid === uuid); return p ? p.username : (uuid ? uuid.slice(0, 8) : '?') }
bot.on('message', (m, pos, sender) => {
  if (pos === 'chat') { const who = senderName(sender); console.log(`[chat] <${who}> ${m.toString()}`); llm.onChat(who, m.toString()) }
  else if (pos === 'game_info') console.log('[actionbar] ' + m.toString())
  else console.log('[server] ' + m.toString())
})
bot.on('kicked', (r) => {
  console.log('[kicked]', JSON.stringify(r))
  // banned: tell the supervisor when it may try again (reconnecting every few minutes during a ban looks like a bot too)
  const text = (JSON.stringify(r).match(/"value":"[^"]*"/g) || []).map(x => x.slice(9, -1)).join('')
  const ban = text.match(/禁止访问至\D{0,40}?(\d{4}-\d{2}-\d{2} \d{2}:\d{2})/) // the colour names ("gray") sit in between
  if (/禁令|禁止访问/.test(text)) {
    const until = ban ? Date.parse(ban[1].replace(' ', 'T') + ':00+08:00') : Date.now() + 3600000
    const id = (text.match(/#(\d+)/) || [])[1] || null
    const reason = /疑似机器人/.test(text) ? '疑似机器人' : null
    console.error(`[ban] the account is banned until ${ban ? ban[1] + ' (UTC+8)' : '?'}${reason ? ' (' + reason + ')' : ''}${id ? ' #' + id : ''}`)
    try { fs.writeFileSync(require('path').join(cfg.logsDir || './logs', 'ban.json'), JSON.stringify({ until, id, reason, at: Date.now() })) } catch (_) {}
    banned = true
  }
})
let banned = false
let everLoggedIn = false
bot.on('login', () => { everLoggedIn = true })
bot.on('error', (e) => {
  console.log('[error]', e.message)
  // auth/connect failures never emit 'end': leave so the supervisor retries (with backoff)
  if (!everLoggedIn) setTimeout(() => process.exit(1), 1000)
})
let quitting = false
// Every way out seals the recording first (a file that is never sealed is only recovered at the next start).
let exiting = false
// final: no next run is coming soon (SIGINT, also what the supervisor sends when it stops), so seal everything.
// Otherwise (SIGTERM = restart, disconnect, crash: the supervisor starts a new run) a game in progress is left open
// and continued in the same file by the next run.
async function shutdown (why, code, final = false) {
  if (exiting) return
  exiting = true
  console.log(`[bot] ${why}: saving the recording before exit`)
  setTimeout(() => { console.error('[bot] saving took too long; exiting (the .part is recovered at the next start)'); process.exit(code) }, 25000).unref()
  try {
    if (quitting) { matchlog.flush(); await rec.stop({ keepAll: true }) } else if (final) { matchlog.flush(); await rec.stop({ keepAll: false }) } else {
      // in the middle of a game: leave it open for the next run (same file); anything else is sealed
      if (rec.recording && rec.matchId && rec.keep) matchlog.suspend(); else matchlog.flush()
      await rec.suspend()
    }
  } catch (e) { console.error('[rec] stop failed: ' + e.message) }
  process.exit(code)
}
bot.on('end', (r) => { console.log('[end]', r); shutdown('disconnected', quitting ? 0 : banned ? 3 : 1) }) // non-zero: src/supervisor.js reconnects (3: banned, waits for logs/ban.json's time)
process.on('SIGTERM', () => shutdown('SIGTERM', 143)) // the supervisor restarts on any non-zero code
process.on('SIGINT', () => shutdown('SIGINT', 130, true))
process.on('uncaughtException', (e) => { console.error('[crash] ' + (e && e.stack ? e.stack : e)); shutdown('crash', 1) })
process.on('unhandledRejection', (e) => { console.error('[crash] unhandled rejection: ' + (e && e.stack ? e.stack : e)) }) // logged, not fatal
rec.on('confirmed', () => matchlog.bind())

const commands = {
  say: (a) => { matches.noteChat(a); return bot.chat(a, 3) ? (a.startsWith('/') ? 'sent' : 'queued') : 'not sent (chat paused or queue full)' },
  flow: () => flow.run(cfg.flow || []),
  'rec start': (a) => rec.begin(a || 'rec'),
  'rec stop': async () => (matchlog.flush(), await rec.stop()) || 'not recording',
  'rec mark': (a) => rec.mark(a),
  status: () => ({
    location: matches.location, match: matches.current, where: where.info(), listFrom: matches.source,
    pos: bot.entity?.position, gm: bot.game?.gameMode, dim: bot.game?.dimension,
    recording: rec.recording, kept: rec.keep, players: Object.keys(bot.players),
    chunksCached: rec.epoch.chunks.size, configPkts: rec.epoch.config.length
  }),
  matches: () => matches.list.map((m, i) => ({ n: i, ...m })),
  'matches refresh': async () => (await matches.refresh()).map((m, i) => ({ n: i, ...m })),
  join: (a) => matches.join(a === '' ? '0' : a),
  hub: () => { bot.chat('/ce hub'); return 'sent /ce hub (back to the lobby)' },
  leave: () => { matches.current = null; return 'forgot current match (the bot stays where it is)' },
  poll: (a) => { const [w, ms] = a.split(/\s+/); return matches.setPolling(w !== 'off', Number(ms) * 1000 || 0) },
  auto: (a) => { matches.auto = a !== 'off'; return `auto-join first match: ${matches.auto}` },
  idle: (a) => { idle.enabled = a !== 'off'; if (!idle.enabled) bot.clearControlStates(); return `lobby wandering: ${idle.enabled}` },
  follow: (a) => {
    if (a === 'off' || a === 'none') idle.follow = []
    else if (a) idle.follow = a.split(/[\s,]+/).filter(Boolean).map(n => n.toLowerCase())
    return `follow in the lobby: ${idle.follow.join(', ') || '(nobody)'}${idle.following ? ' | now following ' + idle.following : ''}`
  },
  // LLM chat: llm on|off, llm all|mention (answer every line or only mentions), llm ask <text> (answer in chat),
  // llm try <text> (answer here only), llm ctx (context), llm clear
  llm: (a) => {
    const [w, ...rest] = a.split(/\s+/); const text = rest.join(' ')
    if (w === 'on' || w === 'off') llm.enabled = w === 'on'
    else if (w === 'all' || w === 'mention') llm.replyAll = w === 'all'
    else if (w === 'ask') return llm.ask(text)
    else if (w === 'try') return llm.ask(text, { dry: true })
    else if (w === 'ctx') return llm.ctx.map(m => ({ who: m.role === 'assistant' ? '(me)' : m.name, text: m.text }))
    else if (w === 'clear') { llm.ctx = []; return 'context cleared' }
    return llm.info()
  },
  // lobby talk: greet on|off|all|list|<names,...> ; report on|off ; chatq (queue state)
  greet: (a) => {
    if (a === 'on' || a === 'off') lobbyTalk.greet = a === 'on'
    else if (a === 'all') lobbyTalk.greetEveryone = true
    else if (a === 'list') lobbyTalk.greetEveryone = false
    else if (a === 'none') lobbyTalk.greetNames = []
    else if (a) lobbyTalk.greetNames = a.split(/[\s,]+/).filter(Boolean).map(n => n.toLowerCase())
    return lobbyTalk.info()
  },
  report: (a) => { if (a) lobbyTalk.results = a !== 'off'; return `report results in the lobby: ${lobbyTalk.results}` },
  chatq: () => chatq.info(),
  emote: (a) => {
    if (a === 'now') { idle.nextChatAt = 1; return 'saying one now (if in the lobby)' }
    if (a) idle.chat = a !== 'off'
    return `lobby emotes: ${idle.chat} (every ${idle.chatEvery[0]}-${idle.chatEvery[1]} s; ${idle.emotes.join(' ')})`
  },
  // lying down (GSit): pose on|off|now|stand|bellyflop|crawl [seconds]
  pose: (a) => {
    const [w, sec] = (a || '').split(/\s+/)
    if (w === 'on' || w === 'off') { idle.poses = w === 'on'; if (!idle.poses) idle.standUp('turned off') }
    else if (w === 'stand') idle.standUp('asked')
    else if (w) return idle.startPose(w === 'now' ? null : w, sec ? +sec * 1000 : 0)
    return idle.info()
  },
  scare: (a) => { idle.scare = a !== 'off'; return `scare players (approach and stare): ${idle.scare}` },
  autotour: (a) => { autoTour = a !== 'off'; return `auto tour: ${autoTour}` },
  // Brigadier tree the server sent: `cmds ce game` lists what can follow /ce game (the server does not answer tab-complete)
  cmds: (a) => {
    if (!cmdNodes) return 'no command tree received yet'
    const nm = (i) => cmdNodes[i].extraNodeData && cmdNodes[i].extraNodeData.name
    let cur = 0
    for (const w of a.split(/\s+/).filter(Boolean)) {
      const nx = cmdNodes[cur].children.find(i => nm(i) === w) ?? cmdNodes[cur].children.find(i => cmdNodes[i].flags.command_node_type === 2)
      if (nx === undefined) return `no such branch '${w}'`
      cur = nx
    }
    const red = cmdNodes[cur].redirectNode
    const kids = (red !== undefined && !cmdNodes[cur].children.length ? cmdNodes[red] : cmdNodes[cur]).children
    return kids.map(i => (cmdNodes[i].flags.command_node_type === 2 ? '<' + nm(i) + '>' : nm(i)))
  },
  tab: async (a) => { const r = await bot.tabComplete(a, true, false, 4000); return r.map(x => typeof x === 'string' ? x : (x.match ?? x.text ?? x)) },
  roster: () => camera.roster(),
  // player entities with their uuid vs the tab list's: fakes (NPCs wearing a real player's name) do not match
  ents: (a) => Object.values(bot.entities).filter(e => e.type === 'player' && e !== bot.entity && (!a || (e.username || '').toLowerCase() === a.toLowerCase()))
    .map(e => { const p = bot.players[e.username]; return { name: e.username, id: e.id, uuid: e.uuid, tabUuid: p ? p.uuid : null, real: isRealPlayer(bot, e), pos: [e.position.x, e.position.y, e.position.z].map(v => Math.round(v * 10) / 10), d: bot.entity ? Math.round(e.position.distanceTo(bot.entity.position)) : null } }),
  entities: () => Object.values(bot.entities).filter(e => e.type === 'player' || e.type === 'other').map(e => ({ id: e.id, type: e.type, name: e.username || e.name, d: Math.round(e.position.distanceTo(bot.entity.position)) })),
  tp: (a) => {
    const p = camera.find(a)
    if (!p) return `no player '${a}' in the tab list (the bot itself is '${bot.username}'). Try: roster`
    return camera.tp(p).then(ok => ok ? `teleported next to ${p.name}` : `sent spectate to ${p.name} but the server did not move us (other world, or the plugin blocks it)`)
  },
  fly: (a) => { const [x, y, z, s] = a.split(/\s+/).map(Number); return camera.fly(x, y, z, s || 40) },
  tour: (a) => { if (a === 'stop') return camera.stopTour(); tourDwell = Number(a) || tourDwell; return camera.tour({ dwellMs: tourDwell, teamPrefix: mcfg.tourTeamPrefix ?? 'ember_' }) },
  'camera stats': () => camera.stats,
  players: () => Object.values(bot.players).map(p => ({ name: p.username, gm: p.gamemode, ent: !!p.entity })),
  inv: () => bot.currentWindow ? bot.currentWindow.slots.map((s, i) => s && { i, n: s.name, c: s.count, label: s.displayName }).filter(Boolean)
    : bot.inventory.items().map(s => ({ n: s.name, c: s.count })),
  click: (a) => { const [slot, btn = 0] = a.split(/\s+/).map(Number); return bot.clickWindow(slot, btn, 0) },
  quit: async () => { quitting = true; matchlog.flush(); await rec.stop(); bot.quit() }
}

const handle = async (line) => {
  const two = line.split(/\s+/).slice(0, 2).join(' ')
  const key = commands[two] ? two : line.split(/\s+/)[0]
  if (!commands[key]) throw new Error('unknown: ' + line + ' | ' + Object.keys(commands).join(', '))
  return commands[key](line.slice(key.length).trim())
}
startControl({ port: cfg.control?.wsPort, handle })

const getState = () => ({
  now: Date.now(), uptimeMs: Date.now() - startedAt, host: cfg.host, username: bot.username,
  bot: { state: bot._client.state, gm: bot.game?.gameMode || null, dim: bot.game?.dimension || null, pos: bot.entity ? [bot.entity.position.x, bot.entity.position.y, bot.entity.position.z].map(v => Math.round(v)) : null, players: Object.keys(bot.players).length },
  rec: rec.info(),
  disk: rec.disk(),
  where: where.info(),
  matchlog: matchlog.info(),
  matches: { following: matches.following, location: matches.location, modes: matches.modes, list: matches.list.map(m => ({ ...m, wanted: matches.wanted(m) })), current: matches.current, polling: matches.polling, pollMs: matches.pollMs, auto: matches.auto, autoTour, lastRefresh: matches.lastRefresh, waiting: matches.waiting, maxJoinRound: matches.maxJoinRound },
  idle: idle.info(),
  llm: llm.info(),
  chat: chatq.info(),
  lobbyTalk: lobbyTalk.info(),
  camera: { tour: camera.tourInfo, dwellMs: tourDwell, stats: camera.stats, roster: camera.roster() },
  logFile: logger.file
})
if (cfg.webui?.enabled !== false) startWebUI({ port: cfg.webui?.port || 8780, host: cfg.webui?.host || '127.0.0.1', token: cfg.webui?.token, tokenFile: require('path').join(cfg.profilesFolder || './.auth', 'webui-token'), getState, handle, commands: () => Object.keys(commands), logger, recordingsDir: cfg.recordingsDir })
