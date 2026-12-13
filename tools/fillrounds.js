'use strict'
// node tools/fillrounds.js [file.mcpr ...]   (all recordings when none is named)
// Older sidecars only have the rounds whose "回合结束" chat line arrived. Adds round numbers, and the rounds only the HUD
// score shows, and marks games that ended early (with the last score), from the recording itself. The .mcpr is not touched.
const fs = require('fs')
const path = require('path')
const AdmZip = require('adm-zip')
const mcp = require('minecraft-protocol')
const hud = require('../src/hud')
const V = '1.21.4'
const dir = path.join(__dirname, '..', 'recordings')
const ids = Object.fromEntries(Object.entries(require('minecraft-data')(V).protocol.play.toClient.types.packet[1][0].type[1].mappings).map(([k, v]) => [v, parseInt(k, 16)]))
const d = mcp.createDeserializer({ state: 'play', isServer: false, version: V, customPackets: {} })
const files = process.argv[2] ? process.argv.slice(2) : fs.readdirSync(dir).filter(f => f.endsWith('.mcpr')).sort().map(f => path.join(dir, f))
for (const f of files) {
  let side
  try { side = JSON.parse(fs.readFileSync(f + '.json', 'utf8')) } catch (_) { continue }
  const m = side.match
  if (!m || !m.end || (m.rounds.some(r => r.n) && m.result && m.result.score)) continue
  const buf = new AdmZip(f).readFile('recording.tmcpr')
  const seen = []; let last = null; let aborted = null
  for (let o = 0; o + 8 <= buf.length;) {
    const t = buf.readInt32BE(o); const n = buf.readInt32BE(o + 4); const b = buf.subarray(o + 8, o + 8 + n); o += 8 + n
    if (b[0] !== ids.boss_bar && b[0] !== ids.respawn && b[0] !== ids.system_chat) continue
    let p; try { p = d.parsePacketBuffer(b).data } catch (_) { continue }
    if (p.name === 'respawn') { last = null; continue } // back from the lobby: rounds that ended meanwhile are not in the file
    if (p.name === 'system_chat') { if (hud.ABORTED.test(hud.strings(p.params.content).join(''))) aborted = last || {}; continue }
    const s = p.name === 'boss_bar' && p.params.title && hud.score(p.params.title)
    if (!s) continue
    if (last && s.ct + s.t === last.ct + last.t + 1) seen.push({ t, n: s.ct + s.t, w: hud.winner(last, s) })
    last = s
  }
  if (aborted && !(m.result && m.result.winner)) m.result = { winner: null, teams: {}, ...m.result, aborted: true, score: aborted.ct != null ? `CT ${aborted.ct} : T ${aborted.t}` : null }
  const before = m.rounds.length
  for (const x of m.rounds.some(r => r.n) ? [] : seen) {
    const r = m.rounds.find(r => !r.n && Math.abs((r.offsetMs ?? 0) - x.t) < 6000)
    if (r) r.n = x.n
    else m.rounds.push({ time: null, offsetMs: x.t, startMs: null, n: x.n, winner: x.w, reason: null })
  }
  m.rounds.sort((a, b) => (a.offsetMs ?? 0) - (b.offsetMs ?? 0))
  // a chat line without a HUD change (just came in): number it from its neighbour
  for (let i = m.rounds.length - 2; i >= 0; i--) if (!m.rounds[i].n && m.rounds[i + 1].n > 1) m.rounds[i].n = m.rounds[i + 1].n - 1
  if (!m.rounds.some(r => r.n)) { console.log(path.basename(f), 'no HUD score found'); continue }
  fs.writeFileSync(f + '.json.tmp', JSON.stringify(side, null, 1)); fs.renameSync(f + '.json.tmp', f + '.json')
  console.log(path.basename(f), `rounds ${before} -> ${m.rounds.length}`, (m.result && m.result.score) || '', aborted ? 'ended early' : '', 'n ' + m.rounds.map(r => r.n ?? '?').join(' '))
}
