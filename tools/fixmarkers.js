'use strict'
// node tools/fixmarkers.js in.mcpr [out.mcpr]   (in place when out is omitted)
// Rewrites markers.json of recordings made before the format was corrected (ReplayMod threw an NPE in getMarkers).
const fs = require('fs')
const AdmZip = require('adm-zip')
const yazl = require('yazl')
const [inFile, outArg] = process.argv.slice(2).filter(a => !a.startsWith('--'))
if (!inFile) { console.log('usage: node tools/fixmarkers.js in.mcpr [out.mcpr]'); process.exit(1) }
const outFile = outArg || inFile
const zip = new AdmZip(inFile)
const e = zip.getEntry('markers.json')
const old = e ? JSON.parse(zip.readAsText('markers.json')) : []
const fixed = process.argv.includes('--empty') ? [] : old.map(m => m.value ? m : { realTimestamp: m.time ?? m.realTimestamp ?? 0, value: { name: m.name, position: { x: m.x || 0, y: m.y || 0, z: m.z || 0, yaw: m.yaw || 0, pitch: m.pitch || 0, roll: m.roll || 0 } } })
const z = new yazl.ZipFile()
for (const en of zip.getEntries()) {
  if (en.entryName === 'markers.json') continue
  z.addBuffer(en.getData(), en.entryName, { compress: !en.entryName.endsWith('.zip') })
}
z.addBuffer(Buffer.from(JSON.stringify(fixed)), 'markers.json')
const tmp = outFile + '.tmp'
z.outputStream.pipe(fs.createWriteStream(tmp)).on('close', () => { fs.renameSync(tmp, outFile); console.log(`${outFile}: ${fixed.length} marker(s) rewritten`) })
z.end()
