'use strict'
// Text commands from stdin and WebSocket (ws://127.0.0.1:port). One command per line/message.
const readline = require('readline')
const { WebSocketServer } = require('ws')

function startControl ({ port, handle }) {
  const run = async (line) => {
    try { const r = await handle(line.trim()); return r === undefined ? 'ok' : (typeof r === 'string' ? r : JSON.stringify(r)) }
    catch (e) { return 'error: ' + e.message }
  }
  const rl = readline.createInterface({ input: process.stdin })
  rl.on('line', async (l) => { if (l.trim()) console.log(await run(l)) })
  if (port) {
    const wss = new WebSocketServer({ host: '127.0.0.1', port, verifyClient: (i) => !i.origin }) // browsers always send Origin: refuse them (CSRF)
    wss.on('connection', (ws) => ws.on('message', async (m) => ws.send(await run(m.toString()))))
    console.log(`[ctl] ws://127.0.0.1:${port} + stdin`)
  }
}
module.exports = { startControl }
