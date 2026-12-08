'use strict'
// Usage: node tools/addpack.js file.mcpr <sha1> [requestId=0]
// Puts a cached server resource pack (.cache/packs/<sha1>.zip) into a recording that lacks it (e.g. one recovered
// from an unsealed run, where the pack list was not known). The file is rewritten in place via a temp file.
const fs = require('fs')
const path = require('path')
const AdmZip = require('adm-zip')
const { writeZip } = require('../src/mcpr')

const [file, sha1, requestId = '0'] = process.argv.slice(2)
if (!file || !/^[0-9a-f]{40}$/.test(sha1 || '')) { console.error('usage: node tools/addpack.js file.mcpr <sha1> [requestId]'); process.exit(1) }
const pack = path.join(__dirname, '..', '.cache', 'packs', sha1 + '.zip')
if (!fs.existsSync(pack)) { console.error('not cached: ' + pack); process.exit(1) }
const z = new AdmZip(file)
const tmcpr = z.readFile('recording.tmcpr')
const crc = Number(z.readAsText('recording.tmcpr.crc32').trim())
const meta = JSON.parse(z.readAsText('metaData.json'))
const markers = z.getEntry('markers.json') ? JSON.parse(z.readAsText('markers.json')) : []
const idx = z.getEntry('resourcepack/index.json') ? JSON.parse(z.readAsText('resourcepack/index.json')) : {}
idx[requestId] = sha1
const packs = Object.values(idx).map(s => ({ name: `resourcepack/${s}.zip`, file: path.join(__dirname, '..', '.cache', 'packs', s + '.zip') }))
writeZip(file, { tmcpr, crc, meta, markers, packIndex: idx, packs }).then(() => console.log(`added ${sha1} as replay://${requestId} to ${file}`), (e) => { console.error(e.message); process.exit(1) })
