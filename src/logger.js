'use strict'
// Central log: every console.log/warn/error is captured, classified, written to logs/<stamp>.log and kept in a
// ring buffer for the web UI. The terminal only shows entries at or above `consoleLevel` (default info), so
// connection/protocol chatter ([net], [cfg<-]...) is stored but hidden.
const time = require('./time')
const fs = require('fs')
const path = require('path')
const util = require('util')
const EventEmitter = require('events')

const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 }
const DEBUG_RE = [/^\[(net|cfg<-|cfg->|resourcePack)\]/, /^\[rec\] trimmed/, /^\[bot\] gamemode/, /^\[server\] .*CT:\d+\s+T:\d+\s+旁观:\d+/, /^\[server\] === 活跃对局/, /^\[actionbar\]/, /^\[server\][\s|]*\[喊话\]/, /^\[matches\] poll -> /]

class Logger extends EventEmitter {
  install ({ dir = './logs', consoleLevel = 'info', max = 5000 } = {}) {
    this.consoleMin = LEVELS[consoleLevel] ?? 1
    this.max = max
    this.ring = []
    this.nextId = 1
    this.orig = { log: console.log, warn: console.warn, error: console.error }
    fs.mkdirSync(dir, { recursive: true })
    this.file = path.join(dir, time.stamp() + '.log')
    this.out = fs.createWriteStream(this.file, { flags: 'a' })
    console.log = (...a) => this.add('log', a)
    console.warn = (...a) => this.add('warn', a)
    console.error = (...a) => this.add('error', a)
    process.on('exit', () => { try { this.out.end() } catch (e) { /* ignore */ } })
    return this
  }

  add (kind, args) {
    const msg = util.format(...args)
    let level = kind === 'log' ? 'info' : kind
    if (level === 'info' || level === 'warn') if (DEBUG_RE.some(r => r.test(msg))) level = 'debug'
    const tag = (msg.match(/^\[([^\]]+)\]/) || [])[1] || ''
    const e = { id: this.nextId++, t: Date.now(), level, tag, msg }
    this.ring.push(e)
    if (this.ring.length > this.max) this.ring.shift()
    this.out.write(`${time.fmt(e.t)} ${level.toUpperCase().padEnd(5)} ${msg}\n`)
    if (LEVELS[level] >= this.consoleMin) (this.orig[kind === 'error' ? 'error' : kind === 'warn' ? 'warn' : 'log'])(msg)
    this.emit('entry', e)
  }

  recent ({ after = 0, limit = 500 } = {}) {
    const r = this.ring.filter(e => e.id > after)
    return r.slice(-limit)
  }
}

module.exports = new Logger()
module.exports.LEVELS = LEVELS
