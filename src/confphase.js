'use strict'
// Make the configuration phase look like a vanilla client:
//  * reply with minecraft:brand
//  * answer resource packs ACCEPTED -> DOWNLOADED -> SUCCESSFULLY_LOADED with realistic delays
//    (mineflayer sends ACCEPTED+LOADED instantly and skips DOWNLOADED; we suppress that).
const S = { LOADED: 0, DECLINED: 1, FAILED_DOWNLOAD: 2, ACCEPTED: 3, DOWNLOADED: 4 }

function varintString (s) {
  const b = Buffer.from(s, 'utf8')
  return Buffer.concat([Buffer.from([b.length]), b]) // length < 128
}

function install (client, { brand = 'vanilla', downloadMs = [600, 1500], loadMs = [300, 900], log = () => {} } = {}) {
  const rawWrite = client.write.bind(client)
  const rnd = ([a, b]) => a + Math.random() * (b - a)

  // Drop mineflayer's own (instant) resource pack replies; ours are marked.
  client.write = (name, params, ...rest) => {
    if (name === 'resource_pack_receive' && !(params && params.__own)) return
    if (params && params.__own) { params = { ...params }; delete params.__own }
    return rawWrite(name, params, ...rest)
  }
  const send = (uuid, result) => {
    log(`[pack->] ${uuid} status ${result}`)
    try { rawWrite('resource_pack_receive', { uuid, result }) } catch (e) { log('[pack] write failed: ' + e.message) }
  }

  client.on('state', (n) => {
    if (n === 'configuration') {
      try { rawWrite('custom_payload', { channel: 'minecraft:brand', data: varintString(brand) }); log('[cfg->] brand ' + brand) } catch (e) { log('[brand] ' + e.message) }
    }
  })

  client.on('add_resource_pack', (d) => {
    const u = d.uuid
    send(u, S.ACCEPTED)
    setTimeout(() => {
      send(u, S.DOWNLOADED)
      setTimeout(() => send(u, S.LOADED), rnd(loadMs))
    }, rnd(downloadMs))
  })
}

module.exports = { install }
