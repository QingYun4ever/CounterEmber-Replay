'use strict'
// Per-match details stored next to the recording: <file>.mcpr.json
// One recording file can contain several matches (we stay connected between them), so the sidecar has a list;
// every entry has offsets (ms) into the recording so a viewer can jump to it.
const fs = require('fs')
const time = require('./time')

const NOISE = [/^=== 活跃对局/, /^[0-9a-f-]{36}\s/, /\[喊话\]/, /»»»/, /^\s*\|?\s*$/, /^Unknown or incomplete command/, /<--\[HERE\]/]
const RATING = /rating|评分|评级|MVP|K\/?D|KDA|ADR|击杀|伤害|爆头|胜利|失败|获胜|比赛结束|对局结束|结算|得分/i
const TAIL_MS = 30000 // the result is printed around the end of a match; keep listening a little after we are moved out
const PRE_MS = 25000

class MatchLog {
  constructor ({ bot, camera, rec, matches }) {
    this.bot = bot; this.camera = camera; this.rec = rec; this.matches = matches
    this.docs = new Map() // recording path -> document
    this.cur = null       // entry currently being filled (in the match or in its tail)
    this.pending = null   // joined, recording not (yet) confirmed
    this.timer = setInterval(() => this._sample(), 5000)
    this.timer.unref()
    bot.on('message', (m) => this._chat(m.toString()))
  }

  // matches 'joined': remember what the list said about it
  start (id) {
    const l = this.matches.list.find(x => x.id === id) || {}
    this.pending = {
      id, mode: l.mode || null, map: l.map || null, phase: l.name || null, initial: { ct: l.ct ?? null, t: l.t ?? null, spec: l.spec ?? null },
      joinedAt: Date.now(), offsetMs: null, leftAt: null, leftOffsetMs: null, durationMs: null, result: null,
      players: {}, peakPlayers: 0, chat: [], summary: [], rating: []
    }
  }

  // the recording is kept now: attach the pending entry to the file
  bind () {
    const e = this.pending
    if (!e || !this.rec.recording || !this.rec.file) return
    this.pending = null
    this._finish(this.cur)
    e.file = this.rec.file
    e.offsetMs = Math.max(0, e.joinedAt - this.rec.t0)
    let d = this.docs.get(e.file)
    if (!d) { d = { file: require('path').basename(e.file), recordingStartedAt: this.rec.t0, recordingStartedAtText: time.fmtSec(this.rec.t0), timezone: 'Asia/Shanghai (UTC+8)', matches: [] }; this.docs.set(e.file, d) }
    d.matches.push(e)
    this.cur = e
    this._sample()
    this._save(e)
  }

  discard () { this.pending = null }

  end (why) {
    const e = this.cur
    if (!e || e.leftAt) return
    e.leftAt = Date.now()
    e.leftAtText = time.fmtSec(e.leftAt)
    e.leftOffsetMs = e.file === this.rec.file && this.rec.recording ? e.leftAt - this.rec.t0 : null
    e.durationMs = e.leftAt - e.joinedAt
    e.result = why
    this._save(e)
    clearTimeout(e._tail)
    e._tail = setTimeout(() => this._finish(e), TAIL_MS)
  }

  _sample () {
    const e = this.cur
    if (!e || e.leftAt) return
    const now = Date.now()
    let n = 0
    for (const p of this.camera.roster()) {
      if (p.gm === 'spectator') continue
      n++
      const r = e.players[p.name] || (e.players[p.name] = { team: p.team, first: now })
      r.team = p.team || r.team
      r.last = now
    }
    e.peakPlayers = Math.max(e.peakPlayers, n)
  }

  _chat (text) {
    const e = this.cur
    if (!e || (e.leftAt && Date.now() > e.leftAt + TAIL_MS)) return
    for (const t of text.split('\n').map(s => s.trim().replace(/^\|\s*/, '')).filter(Boolean)) {
      if (NOISE.some(re => re.test(t))) continue
      if (/^(已加入对局旁观|无法加入该对局)/.test(t)) continue
      e.chat.push({ t: Date.now(), off: e.file === this.rec.file ? Date.now() - this.rec.t0 : null, text: t })
      if (e.chat.length > 600) e.chat.shift()
    }
  }

  _finish (e) {
    if (!e || e.final) return
    e.final = true
    clearTimeout(e._tail)
    const from = (e.leftAt || Date.now()) - PRE_MS
    const win = e.chat.filter(c => c.t >= from)
    e.summary = win.map(c => c.text)
    e.rating = win.filter(c => RATING.test(c.text)).map(c => c.text)
    if (this.cur === e) this.cur = null
    this._save(e)
  }

  // end of the process / rotation
  flush () { if (this.cur) { if (!this.cur.leftAt) this.end('program stopped'); this._finish(this.cur) } }

  _save (e) {
    const d = this.docs.get(e.file)
    if (!d) return
    const players = (x) => Object.entries(x.players).map(([name, v]) => ({ name, team: v.team || null, firstSeen: time.fmtSec(v.first), lastSeen: time.fmtSec(v.last) }))
    const out = {
      ...d,
      matches: d.matches.map(x => ({
        id: x.id, mode: x.mode, map: x.map, phaseAtJoin: x.phase, initial: x.initial,
        joinedAt: x.joinedAt, joinedAtText: time.fmtSec(x.joinedAt), offsetMs: x.offsetMs,
        leftAt: x.leftAt, leftAtText: x.leftAtText || null, leftOffsetMs: x.leftOffsetMs, durationMs: x.durationMs,
        result: x.result, peakPlayers: x.peakPlayers, players: players(x),
        rating: x.rating, summary: x.summary, chat: x.chat.map(c => ({ time: time.fmtSec(c.t), offsetMs: c.off, text: c.text })), final: !!x.final
      }))
    }
    try { fs.writeFileSync(e.file + '.json.tmp', JSON.stringify(out, null, 1)); fs.renameSync(e.file + '.json.tmp', e.file + '.json') } catch (err) { console.warn('[matchlog] ' + err.message) }
  }

  // for the live UI
  info () {
    const e = this.cur
    return e ? { id: e.id, mode: e.mode, map: e.map, players: Object.keys(e.players).length, peakPlayers: e.peakPlayers, since: e.joinedAt, chat: e.chat.length } : null
  }
}
module.exports = { MatchLog }
