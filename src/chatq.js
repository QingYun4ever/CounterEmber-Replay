'use strict'
// Everything the bot says in chat goes through here, so emoticons, LLM replies, greetings and result reports together
// never break the server's spam rules: at least `gapMs` (3 s rule + margin) between two messages, at most `perMinute`
// a minute, never the same text twice in a row within a minute, stale lines dropped instead of sent late, and a
// pause when the server says we talk too much. Commands (/...) are not chat and go out at once.
class ChatQueue {
  constructor (bot, send, opts = {}) {
    this.bot = bot
    this.send = send
    this.gapMs = opts.gapMs || 3500
    this.perMinute = opts.perMinute || 8
    this.maxAgeMs = opts.maxAgeMs || 20000
    this.q = []           // { text, t, prio }
    this.sent = []        // times of recent messages
    this.last = { text: null, t: 0 }
    this.pausedUntil = 0
    this.dropped = 0
    this.timer = setInterval(() => this._pump(), 250)
    this.timer.unref()
    bot.on('message', (m, pos) => {
      if (pos === 'chat') return
      const t = m.toString()
      // the wording is not known yet: be broad, it only makes us quieter
      if (/(禁言|刷屏|发言(太|过)(快|频繁)|说话太快|消息(太|过)快|请勿重复|重复发送|muted|slow down|too fast)/i.test(t) && !/群\s*\d{6,}/.test(t)) {
        this.pausedUntil = Date.now() + 120000
        this.q = []
        console.warn(`[chatq] server complained about chat ("${t.slice(0, 60)}"): quiet for 2 minutes`)
      }
    })
  }

  // prio: higher first (a reply to a person beats a random emoticon)
  say (text, prio = 0) {
    text = String(text || '').trim()
    if (!text) return false
    if (text.startsWith('/')) { this.send(text); return true }
    if (Date.now() < this.pausedUntil) { this.dropped++; return false }
    if (this.q.length >= 5) { this.dropped++; return false }
    this.q.push({ text, t: Date.now(), prio })
    this.q.sort((a, b) => b.prio - a.prio || a.t - b.t)
    return true
  }

  _pump () {
    const now = Date.now()
    this.q = this.q.filter(m => { const ok = now - m.t < this.maxAgeMs; if (!ok) this.dropped++; return ok })
    if (!this.q.length || now < this.pausedUntil) return
    if (now - this.last.t < this.gapMs) return
    this.sent = this.sent.filter(t => now - t < 60000)
    if (this.sent.length >= this.perMinute) return
    if (this.bot._client.state !== 'play' || !this.bot.entity) return
    const m = this.q.shift()
    if (m.text === this.last.text && now - this.last.t < 60000) { this.dropped++; return }
    this.last = { text: m.text, t: now }
    this.sent.push(now)
    this.send(m.text)
  }

  info () { return { queued: this.q.length, lastMinute: this.sent.filter(t => Date.now() - t < 60000).length, perMinute: this.perMinute, gapMs: this.gapMs, paused: Math.max(0, Math.round((this.pausedUntil - Date.now()) / 1000)), dropped: this.dropped } }
}

module.exports = { ChatQueue }
