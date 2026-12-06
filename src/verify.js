'use strict'
// Join verification ("机器人检测") helpers.
// Observed from a non-CN IP: the server opens an anvil window with an item carrying a random custom name
// (e.g. "lfd28007"), then closes it a few ms later. A vanilla client's AnvilScreen copies the item name into its
// text field and automatically sends it back (name_item); a headless client never does, and is kicked ("4F2A").
function install (client, { traceSeconds = 25 } = {}) {
  const text = (v) => {
    if (v == null) return ''
    if (typeof v === 'string') return v
    if (v.type === 'string') return String(v.value)
    if (v.type === 'compound' && v.value && v.value.text) return text(v.value.text)
    if (v.value !== undefined) return text(v.value)
    return ''
  }
  const windows = new Map() // windowId -> inventoryType
  let echoed = 0
  client.on('open_window', (d) => { windows.set(d.windowId, d.inventoryType) })
  client.on('close_window', (d) => { windows.delete(d.windowId) })
  client.on('set_slot', (d) => {
    // inventoryType 8 = anvil, slot 0 = the left input slot the text field mirrors
    if (windows.get(d.windowId) !== 8 || d.slot !== 0 || !d.item || !d.item.components) return
    const c = d.item.components.find(x => x.type === 'custom_name')
    if (!c) return
    const name = text(c.data)
    if (!name) return
    client.write('name_item', { name })
    echoed++
    if (echoed === 1) console.log('[verify] anvil challenge seen: answering with name_item like the vanilla client')
    console.log(`[net] verify: anvil name echoed #${echoed} '${name}'`)
  })

  // Debug trace of the whole verification phase (goes to the log file, hidden in the terminal).
  const t0 = Date.now()
  const quiet = new Set(['experience', 'map_chunk', 'update_light', 'keep_alive', 'update_time', 'entity_metadata', 'entity_velocity', 'rel_entity_move', 'entity_move_look', 'entity_look', 'entity_head_rotation', 'entity_teleport'])
  const spamOut = new Set(['position', 'position_look', 'look', 'flying', 'keep_alive', 'ping_request'])
  let outCounts = {}
  const live = () => Date.now() - t0 < traceSeconds * 1000
  client.on('state', (n) => { if (n === 'play') { outCounts = {} } })
  client.on('packet', (d, m) => {
    if (m.state !== 'play' || !live() || quiet.has(m.name)) return
    const s = JSON.stringify(d, (k, v) => typeof v === 'bigint' ? String(v) : (typeof v === 'string' && v.length > 100 ? v.slice(0, 100) + '…' : v)) || ''
    console.log(`[net] <- ${m.name} ${s.length > 260 ? s.slice(0, 260) + '…' : s}`)
  })
  const w = client.write.bind(client)
  client.write = (name, params) => {
    if (client.state === 'play' && live()) {
      if (spamOut.has(name)) outCounts[name] = (outCounts[name] || 0) + 1
      else console.log(`[net] -> ${name} ${(JSON.stringify(params, (k, v) => typeof v === 'bigint' ? String(v) : v) || '').slice(0, 200)}`)
    }
    return w(name, params)
  }
  setTimeout(() => console.log('[net] outgoing movement packets in the first ' + traceSeconds + 's: ' + JSON.stringify(outCounts)), traceSeconds * 1000)
}
module.exports = { install }
