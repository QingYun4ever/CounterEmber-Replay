'use strict'
// Declarative step runner. Each step: { name, send?, waitFor?: {event|chat(regex)|delayMs}, timeoutMs? }
// Events: 'spawn' (mineflayer spawn), 'configuration' (server switched), 'chat' with regex.
class Flow {
  constructor (bot, log = console.log, opts = {}) { this.bot = bot; this.log = log; this.running = false; this.opts = opts }

  _wait (w, timeoutMs) {
    const bot = this.bot
    return new Promise((resolve, reject) => {
      const cleanups = []
      const done = (ok, why) => { cleanups.forEach(f => f()); clearTimeout(t); ok ? resolve() : reject(new Error(why)) }
      const t = setTimeout(() => done(false, 'timeout'), timeoutMs || 30000)
      if (w.delayMs) { const d = setTimeout(() => done(true), w.delayMs); cleanups.push(() => clearTimeout(d)); return }
      if (w.event === 'ready') { // join verification finished (see Idle.readyAt)
        const i = setInterval(() => this.opts.ready && this.opts.ready() && done(true), 300); cleanups.push(() => clearInterval(i))
      } else if (w.event === 'spawn') { const f = () => done(true); bot.once('spawn', f); cleanups.push(() => bot.removeListener('spawn', f)) }
      else if (w.event === 'configuration') { const f = (n) => n === 'configuration' && done(true); bot._client.on('state', f); cleanups.push(() => bot._client.removeListener('state', f)) }
      else if (w.chat) {
        const re = new RegExp(w.chat)
        const f = (msg) => re.test(msg.toString()) && done(true)
        bot.on('message', f); cleanups.push(() => bot.removeListener('message', f))
      } else done(true)
    })
  }

  async run (steps) {
    if (this.running) throw new Error('flow already running')
    this.running = true
    try {
      for (const s of steps) {
        this.log(`[flow] ${s.name}`)
        // Arm the wait BEFORE sending, so a fast reply is not missed.
        const waiting = s.waitFor ? this._wait(s.waitFor, s.timeoutMs) : Promise.resolve()
        waiting.catch(() => {})
        if (s.send) this.bot.chat(s.send)
        await waiting
      }
      this.log('[flow] done')
    } finally { this.running = false }
  }
}
module.exports = { Flow }
