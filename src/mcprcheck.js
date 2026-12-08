'use strict'
// Structural check of a finished .mcpr: the things that make ReplayMod refuse a file or show nothing.
// zip readable, metaData with protocol, recording.tmcpr made of whole records, crc32 matches, LoginSuccess first,
// configuration ends, the play 'login' (join game) comes before any chunk, every pack the index names is inside.
const AdmZip = require('adm-zip')
const zlib = require('zlib')
const mcData = require('minecraft-data')

function ids (version) {
  const d = mcData(version)
  const names = (st) => { const o = {}; for (const [k, v] of Object.entries(d.protocol[st].toClient.types.packet[1][0].type[1].mappings)) o[v] = Number(k); return o }
  return { login: names('login'), configuration: names('configuration'), play: names('play') }
}
const vi = (b, o) => { let v = 0; let sh = 0; let k = o; for (;;) { const c = b[k++]; v |= (c & 0x7f) << sh; sh += 7; if (!(c & 0x80)) return [v, k] } }

function checkMcpr (file) {
  const problems = []
  let zip
  try { zip = new AdmZip(file) } catch (e) { return { ok: false, problems: ['zip unreadable: ' + e.message] } }
  const names = zip.getEntries().map(e => e.entryName)
  for (const n of ['recording.tmcpr', 'metaData.json', 'recording.tmcpr.crc32']) if (!names.includes(n)) problems.push('missing ' + n)
  if (problems.length) return { ok: false, problems }
  let meta
  try { meta = JSON.parse(zip.readAsText('metaData.json')) } catch (e) { return { ok: false, problems: ['metaData.json unreadable'] } }
  if (!meta.protocol) problems.push('metaData has no protocol')
  if (!meta.mcversion) return { ok: false, problems: problems.concat('metaData has no mcversion') }
  const buf = zip.readFile('recording.tmcpr')
  const crc = String(zlib.crc32(buf) >>> 0)
  if (crc !== zip.readAsText('recording.tmcpr.crc32').trim()) problems.push('crc32 mismatch')
  const ID = ids(meta.mcversion)
  let i = 0; let n = 0; let last = 0; let state = 'login'; let joined = false; let chunkBeforeJoin = false; let configs = 0; let firstOk = false
  while (i < buf.length) {
    if (i + 8 > buf.length) { problems.push(`trailing ${buf.length - i} bytes`); break }
    const t = buf.readInt32BE(i); const l = buf.readInt32BE(i + 4)
    if (l <= 0 || i + 8 + l > buf.length) { problems.push(`record #${n} cut (len ${l})`); break }
    if (t < last) problems.push(`time goes back at #${n}`)
    last = t
    const [id] = vi(buf, i + 8)
    if (n === 0) firstOk = id === ID.login.success
    if (state === 'login' && id === ID.login.success) state = 'configuration'
    else if (state === 'configuration' && id === ID.configuration.finish_configuration) { state = 'play'; configs++ } else if (state === 'play') {
      if (id === ID.play.login) joined = true
      else if (id === ID.play.map_chunk && !joined) chunkBeforeJoin = true
      else if (id === ID.play.start_configuration) { state = 'configuration'; joined = false }
    }
    i += 8 + l; n++
  }
  if (!firstOk) problems.push('first packet is not LoginSuccess')
  if (!configs) problems.push('configuration never finished')
  if (!joined && state === 'play') problems.push('no join-game (login) packet in play')
  if (chunkBeforeJoin) problems.push('chunks before join-game')
  if (names.includes('resourcepack/index.json')) {
    const idx = JSON.parse(zip.readAsText('resourcepack/index.json'))
    for (const sha of Object.values(idx)) if (!names.includes(`resourcepack/${sha}.zip`)) problems.push('pack missing: ' + sha)
  }
  return { ok: problems.length === 0, problems, packets: n, durationMs: last, metaDuration: meta.duration, packs: names.filter(x => x.startsWith('resourcepack/') && x.endsWith('.zip')).length }
}

module.exports = { checkMcpr }

if (require.main === module) {
  // node src/mcprcheck.js file.mcpr...  (prints one JSON line per file; exit 1 if any is broken)
  let bad = 0
  for (const f of process.argv.slice(2)) { const r = checkMcpr(f); if (!r.ok) bad++; console.log(JSON.stringify({ file: f, ...r })) }
  process.exit(bad ? 1 : 0)
}
