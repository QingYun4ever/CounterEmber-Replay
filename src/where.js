'use strict'
// Are we on the CounterEmber sub-server (ce-1)? The proxy drops us on its hub after a login and when ce-1 restarts
// ("You were kicked from ce-1: Server closed"). On the hub every /ce command answers "Unknown command"; on 2026-12-10
// the bot stayed there for 14 hours sending `/ce game list` every 18 s (2767 errors) and the account was banned.
// So commands are only sent while `onCE`, and getting back is one `/server ce-1` at a time, with growing pauses
// (1, 2, 4 ... 10 min) while it does not work.
const EventEmitter = require('events')

class Where extends EventEmitter {
  constructor (bot, opts = {}) {
    super()
    this.bot = bot
    this.server = opts.server || 'ce-1'
    this.onCE = false
    this.since = Date.now()
    this.expectSwitchUntil = 0 // we asked for /server ce-1 (flow or us): the next configuration phase brings us there
    this.switching = false
    this.tries = 0
    this.nextTryAt = 0
    this.lastWhy = 'not connected yet'
    bot._client.on('state', (n) => {
      if (n !== 'configuration') return
      this.switching = Date.now() < this.expectSwitchUntil
      if (!this.switching) this._set(false, 'moved to another server')
    })
    bot.on('login', () => {
      if (this.switching) { this.switching = false; this.expectSwitchUntil = 0; this.tries = 0; this._set(true, 'joined ' + this.server) }
    })
    bot.on('message', (m, pos) => {
      if (pos === 'chat') return
      const t = m.toString()
      const k = t.match(/You were kicked from (\S+?):\s*(.*)/)
      if (k && k[1] === this.server) { this._set(false, `kicked from ${this.server}: ${k[2]}`); this.nextTryAt = Math.max(this.nextTryAt, Date.now() + 60000) } // it is restarting: give it a minute
      else if (/^Unknown command/i.test(t) && this.onCE) this._set(false, 'server does not know /ce (not on ' + this.server + ')')
      else if (/already connected/i.test(t) && Date.now() < this.expectSwitchUntil) { this.tries = 0; this._set(true, 'already on ' + this.server) }
    })
    this.timer = setInterval(() => this._tick(), 5000)
    this.timer.unref()
  }

  // the flow (or anyone) is about to send /server <ce>
  expectSwitch (ms = 30000) { this.expectSwitchUntil = Date.now() + ms }

  _set (on, why) {
    if (this.onCE === on) return
    this.onCE = on; this.since = Date.now(); this.lastWhy = why
    console.log(`[where] ${on ? 'on' : 'NOT on'} ${this.server}: ${why}`)
    this.emit(on ? 'enter' : 'leave', why)
  }

  _tick () {
    const b = this.bot
    if (this.onCE || b._client.state !== 'play' || !b.entity) return
    const now = Date.now()
    if (now - this.since < 90000 || now < this.nextTryAt) return // the flow handles the first switch after a login (after the verification)
    this.tries++
    const wait = Math.min(10, 2 ** (this.tries - 1)) * 60000
    this.nextTryAt = now + wait
    console.log(`[where] trying to get back to ${this.server} (try ${this.tries}; next in ${wait / 60000} min if this fails)`)
    this.expectSwitch()
    b.chat('/server ' + this.server)
  }

  info () { return { onCE: this.onCE, server: this.server, why: this.lastWhy, sinceSec: Math.round((Date.now() - this.since) / 1000), tries: this.tries } }
}

module.exports = { Where }
