'use strict'
// Details of one match (a whole game, all rounds), saved next to its recording as <file>.mcpr.json:
// times, the stays in the match (the server sometimes sends spectators back to the lobby), round results,
// players, chat, and the final scoreboard the server prints when the game is over.
const fs = require('fs')
const path = require('path')
const time = require('./time')
const hud = require('./hud')

// Lines that are not match chat.
const NOISE = [/^=== 活跃对局/, /^[0-9a-f-]{36}\s/, /\[喊话\]/, /»»»\s*\[/, /^Unknown or incomplete command/, /<--\[HERE\]/, /^(已加入对局旁观|无法加入该对局)/, /^▬+$/]
const CORPSE = /^CEBody/ // corpses are fake players in the tab list
const ROUND = /^回合结束！(.+?)\s*获胜（(.+?)）/
const REASON = { elimination: '全歼', bomb_defused: '拆弹', bomb_exploded: '爆炸', time_up: '时间到', time: '时间到', timeout: '时间到' }
const OVER = /^比赛结束！(?:(.+?)\s*赢得比赛|(双方平局))/
const STATS_URL = /^本局战绩\s*»\s*(\S+)/
const TEAM = /^(恐怖分子|反恐精英)$/
// "★ Aether_nhwj  K-D-A 25-16-10  ADR 136  KAST 77%  Rating 1.63" / "... Rating 暂定 0.78 (2 回合)"
const ROW = /^(★\s*)?(\S+)\s+K-D-A\s+(\d+)-(\d+)-(\d+)\s+ADR\s+(\d+)\s+KAST\s+(\d+)%\s+Rating\s+(暂定\s+)?([\d.]+)(?:\s*\((\d+)\s*回合\))?/

class MatchLog {
  constructor ({ bot, camera, rec, matches }) {
    this.bot = bot; this.camera = camera; this.rec = rec; this.matches = matches
    this.cur = null // the match being followed
    this.lastLeft = 0
    this.timer = setInterval(() => this._sample(), 5000)
    this.timer.unref()
    // player chat gets its sender (the server's chat type shows only the content); only system lines are parsed
    bot.on('message', (m, pos, sender) => {
      if (pos === 'game_info') return
      if (pos === 'chat') { const p = Object.values(bot.players).find(x => x.uuid === sender); this._chat(m.toString(), p ? p.username : '?') } else this._chat(m.toString())
    })
    this.hud = null // last score on the HUD in this stay: { ct, t }
    this._start = null // where the current round began: { ms, pos }
    this._roundAt = 0
    bot._client.on('action_bar', (p) => { if (this.cur) this._countdown(hud.strings(p.text).join('')) }) // (mineflayer has no event for this packet)
    bot._client.on('boss_bar', (p) => { if (p.title && this.cur && this.matches.location === 'match') { const s = hud.score(p.title); if (s) this._hud(s) } })
  }

  // --- rounds: the HUD score and the "回合结束" line report the same end within 2 s, in any order; either may be missing ---

  _pos () {
    const e = this.bot.entity
    if (!e || !e.position) return null
    const deg = (r) => r * 180 / Math.PI
    const yaw = ((180 - deg(e.yaw)) % 360 + 360) % 360 // mineflayer -> vanilla angles
    const r = (v) => Math.round(v * 100) / 100
    return { x: r(e.position.x), y: r(e.position.y), z: r(e.position.z), yaw: r(yaw > 180 ? yaw - 360 : yaw), pitch: r(-deg(e.pitch)) }
  }

  _setStart () {
    const ms = this._off()
    if (ms == null || this.matches.location !== 'match') return
    const start = this._start = { ms, pos: this._pos() }
    // just came in: we are still where the server dropped us, outside the map; take the place of the first player the
    // camera goes to (tour starts after 8 s). The marker shares this pos object, so it is corrected too.
    const e = this.cur; const stay = e.stays[e.stays.length - 1]; const wait = 12000 - (Date.now() - stay.joinedAt)
    if (wait > 0 && start.pos) setTimeout(() => { if (this.cur === e && !stay.leftAt) Object.assign(start.pos, this._pos()) }, wait)
  }

  _countdown (text) {
    const n = hud.countdown(text)
    if (n == null || !this.cur) return
    clearTimeout(this._ct)
    this._ct = setTimeout(() => this._setStart(), n * 1000)
  }

  _hud (s) {
    const was = this.hud
    this.hud = s
    if (!this._start) this._setStart() // just came in
    if (!was) return
    if (s.ct + s.t === was.ct + was.t + 1) this._round({ n: s.ct + s.t, winner: hud.winner(was, s), reason: null })
  }

  _round ({ n, winner, reason }) {
    const e = this.cur; const l = e.rounds[e.rounds.length - 1]
    if (l && Date.now() - this._roundAt < 6000) { // the other report of the same round
      l.n = n ?? l.n; l.winner = l.winner || winner; l.reason = l.reason || reason
    } else {
      this._roundAt = Date.now()
      e.rounds.push({ time: time.fmtSec(), offsetMs: this._off(), startMs: this._start ? this._start.ms : null, n: n ?? (this.hud ? this.hud.ct + this.hud.t + 1 : null), winner, reason })
      this._mk = this._start && this._start.pos ? this.rec.viewerMark(this._start.ms, '', this._start.pos) : null
      this._start = null
      this._setStart() // until the countdown gives the real one
    }
    const r = e.rounds[e.rounds.length - 1]
    if (!r.winner) r.winner = null
    if (this._mk) this._mk.name = `${r.n ? `第 ${r.n} 回合` : '回合'}${r.winner ? ` · ${r.winner === '反恐精英' ? 'CT' : 'T'} 胜` : ''}${REASON[r.reason] ? `（${REASON[r.reason]}）` : ''}`
    const h = this.hud
    if (h && h.ct + h.t === r.n && (Math.max(h.ct, h.t) >= 13 || (h.ct === 12 && h.t === 12))) this._endMark('比赛结束')
    this._save()
  }

  _endMark (text) {
    const e = this.cur; const h = this.hud; const pos = this._pos(); const ms = this._off()
    if (e.endMark || !pos || ms == null) return
    e.endMark = true
    this.rec.viewerMark(ms, text + (h ? ` · CT ${h.ct} : T ${h.t}` : ''), pos)
  }

  // matches 'joined': first join of a match creates the entry, a re-join adds a stay
  join (id) {
    if (this.cur && this.cur.id !== id) this.finish('switched to another match')
    if (!this.cur) {
      const l = this.matches.list.find(x => x.id === id) || {}
      this.cur = {
        id, mode: l.mode || null, map: l.map || null, file: null, t0: null,
        firstJoinAt: Date.now(), endedAt: null, endReason: null,
        stays: [], rounds: [], players: {}, chat: [],
        result: null, statsUrl: `https://www.imc.re/stats/counterember/matches/${id}`
      }
    }
    this.cur.stays.push({ joinedAt: Date.now(), leftAt: null, reason: null })
    this.hud = null; this._start = null; clearTimeout(this._ct)
    // round 1 has no countdown line, and the HUD may not change for a minute: what we came into starts now
    const e = this.cur; const stay = e.stays[e.stays.length - 1]
    setTimeout(() => { if (this.cur === e && !stay.leftAt && !this._start) this._setStart() }, 3000)
  }

  // 7 s later and still spectating: the recording is kept; attach the entry to its file
  bind () {
    const e = this.cur
    if (!e || e.file || !this.rec.recording || this.rec.matchId !== e.id) return
    e.file = this.rec.file
    this._sample()
    this._save()
  }

  leave (why) {
    const s = this.cur && this.cur.stays[this.cur.stays.length - 1]
    if (!s || s.leftAt) return
    s.leftAt = Date.now(); s.reason = why
    this.lastLeft = Date.now()
    this._save()
  }

  // the match is over (or abandoned): final save; an entry that never got a file is dropped
  finish (why) {
    const e = this.cur
    if (!e) return
    this.leave(why)
    e.endedAt = Date.now(); e.endReason = why
    this._save()
    this.cur = null
  }

  flush () { if (this.cur) this.finish('program stopped') }

  // The bot stops in the middle of a game whose recording continues in the next run: save the entry as it is (raw,
  // next to the recording) instead of finishing it; restore() picks it up again.
  suspend () {
    const e = this.cur
    if (!e) return
    if (!e.file) return this.finish('program stopped')
    this.leave('bot restarted')
    this._save()
    try { fs.writeFileSync(e.file + '.live.json', JSON.stringify(e)) } catch (err) { console.warn('[matchlog] ' + err.message) }
    this.cur = null
  }

  restore (file) {
    const f = file + '.live.json'
    try {
      const e = JSON.parse(fs.readFileSync(f, 'utf8'))
      fs.unlinkSync(f)
      if (e && e.id) { this.cur = e; return true }
    } catch (_) {}
    return false
  }

  _off () { return this.cur ? this.rec.offset(this.cur.id) : null }

  _sample () {
    const e = this.cur
    if (!e || this.matches.location !== 'match') return
    const now = Date.now()
    for (const p of this.camera.roster()) {
      if (p.gm === 3 || CORPSE.test(p.name)) continue
      const r = e.players[p.name] || (e.players[p.name] = { team: p.team, first: now })
      r.team = p.team || r.team
      r.last = now
    }
  }

  _chat (text, sender = null) {
    const e = this.cur
    if (!e) return
    // in the match, or just thrown out of it (the scoreboard arrives right before the server sends us back)
    const live = this.matches.location === 'match' || Date.now() - this.lastLeft < 15000
    if (!live) return
    if (sender) { e.chat.push({ time: time.fmtSec(), offsetMs: this._off(), from: sender, text: text.trim() }); this._throttledSave(); return }
    let team = null
    let changed = false
    for (const raw of text.split('\n')) {
      const t = raw.trim().replace(/^\|\s*/, '')
      if (!t || NOISE.some(re => re.test(t))) continue
      let m
      if ((m = t.match(ROUND))) { this._round({ n: null, winner: m[1], reason: m[2] }); continue }
      if (t === '比赛数据统计') { e.result = e.result || { winner: null, teams: {} }; continue }
      if ((m = t.match(TEAM)) && e.result) { team = m[1]; e.result.teams[team] = []; continue }
      if ((m = t.match(ROW)) && e.result && team) {
        e.result.teams[team].push({ name: m[2], mvp: !!m[1], k: +m[3], d: +m[4], a: +m[5], adr: +m[6], kast: +m[7], rating: +m[9], provisional: !!m[8], rounds: m[10] ? +m[10] : null })
        changed = true
        continue
      }
      if ((m = t.match(OVER))) { e.result = e.result || { winner: null, teams: {} }; e.result.winner = m[2] ? '平局' : m[1]; changed = true; continue }
      if (hud.ABORTED.test(t)) { // the official site has no record of such a game: the score is the HUD's
        e.result = { winner: null, teams: {}, ...e.result, aborted: true }
        if (this.hud) e.result.score = `CT ${this.hud.ct} : T ${this.hud.t}`
        this._endMark('比赛提前结束'); changed = true; continue
      }
      if ((m = t.match(STATS_URL))) { e.statsUrl = m[1]; changed = true; continue }
      // anything else is a server broadcast (ads, anti-cheat kicks, account warnings): not match chat
    }
    if (changed) this._save()
  }

  _throttledSave () { if (!this._st) this._st = setTimeout(() => { this._st = null; this._save() }, 5000) }

  // A finished game whose end the bot did not see (sent to the lobby at that moment, restarted, ...): take winner,
  // final score and player stats from the official site (imc.re) and rewrite the entry's sidecar.
  async fillFromOfficial (e) {
    if (!e || !e.file || (e.result && (e.result.aborted || (e.result.winner && e.result.score)))) return
    const stats = require('./imcstats')
    for (const wait of [10000, 30000, 90000]) {
      await new Promise(r => setTimeout(r, wait))
      let m = null
      try { m = await stats.match(e.id) } catch (_) {}
      if (!m || m.error || m.live) continue
      const T = { CT: '反恐精英', T: '恐怖分子' }
      e.result = e.result || { winner: null, teams: {} }
      if (!e.result.winner) e.result.winner = T[m.winner] || m.winner
      e.result.score = m.score // "CT 7 : T 13"
      e.result.official = true
      if (!Object.keys(e.result.teams || {}).length) {
        e.result.teams = {}
        for (const p of m.players) (e.result.teams[T[p.team] || p.team] = e.result.teams[T[p.team] || p.team] || []).push({ name: p.name, mvp: !!p.mvp, k: p.k, d: p.d, a: p.a, adr: Math.round(p.adr || 0), kast: null, rating: p.rating, provisional: false, rounds: null })
      }
      this._save(e)
      console.log(`[matchlog] ${e.id.slice(0, 8)}: result from imc.re (${e.result.winner}, ${m.score})`)
      return
    }
  }

  _save (e = this.cur) {
    if (!e || !e.file) return
    const out = {
      file: path.basename(e.file), timezone: 'Asia/Shanghai (UTC+8)',
      match: {
        id: e.id, mode: e.mode, map: e.map, statsUrl: e.statsUrl,
        start: time.fmtSec(e.firstJoinAt), end: e.endedAt ? time.fmtSec(e.endedAt) : null, endReason: e.endReason,
        durationMs: (e.endedAt || Date.now()) - e.firstJoinAt,
        stays: e.stays.map(s => ({ joined: time.fmtSec(s.joinedAt), left: s.leftAt ? time.fmtSec(s.leftAt) : null, reason: s.reason })),
        rounds: e.rounds,
        result: e.result,
        players: Object.entries(e.players).map(([name, v]) => ({ name, team: v.team || null, firstSeen: time.fmtSec(v.first), lastSeen: time.fmtSec(v.last) })),
        chat: e.chat
      }
    }
    try { fs.writeFileSync(e.file + '.json.tmp', JSON.stringify(out, null, 1)); fs.renameSync(e.file + '.json.tmp', e.file + '.json') } catch (err) { console.warn('[matchlog] ' + err.message) }
  }

  info () {
    const e = this.cur
    if (!e) return null
    const score = { CT: this.hud ? this.hud.ct : 0, T: this.hud ? this.hud.t : 0 }
    if (!this.hud) for (const r of e.rounds) { if (r.winner === '反恐精英') score.CT++; else if (r.winner === '恐怖分子') score.T++ }
    return { id: e.id, map: e.map, mode: e.mode, rounds: e.rounds.length, score, lastRound: e.rounds[e.rounds.length - 1] || null, stays: e.stays.length, players: Object.keys(e.players).length, since: e.firstJoinAt, file: e.file ? path.basename(e.file) : null }
  }
}
module.exports = { MatchLog, CORPSE }
