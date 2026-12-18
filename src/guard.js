'use strict'
// Never send a packet that does not exist in the connection's current protocol state. mineflayer's physics loop keeps
// writing play packets (entity_action, position...) while a `/server` switch has already moved us to the configuration
// state; the proxy answers that with "An internal error occurred in your connection." and drops us.
const mcData = require('minecraft-data')

function install (client, version) {
  const d = mcData(version)
  const allowed = {}
  for (const st of ['handshaking', 'status', 'login', 'configuration', 'play']) {
    const p = d.protocol[st] && d.protocol[st].toServer.types.packet
    allowed[st] = p ? new Set(Object.values(p[1][0].type[1].mappings)) : new Set()
  }
  const write = client.write.bind(client)
  let dropped = 0
  const MOVE = new Set(['position', 'position_look', 'look', 'flying'])
  let lastMove = -1e9; let teleportAt = -1e9; let fast = 0
  client.write = (name, params) => {
    const a = allowed[client.state]
    if (a && !a.has(name)) {
      if (++dropped <= 5 || dropped % 100 === 0) console.log(`[net] guard: dropped '${name}' (not valid in state ${client.state}; ${dropped} so far)`)
      return
    }
    // at most one movement packet per tick: more is what the anticheat's timer check flags (an answer to a teleport is exempt)
    if (MOVE.has(name)) {
      const now = performance.now()
      if (now - lastMove < 45 && now - teleportAt > 30) {
        if (++fast <= 5 || fast % 100 === 0) console.log(`[net] guard: held back '${name}' ${Math.round(now - lastMove)} ms after the last one (${fast} so far)`)
        return
      }
      lastMove = now
    } else if (name === 'teleport_confirm') teleportAt = performance.now()
    return write(name, params)
  }
}
module.exports = { install }
