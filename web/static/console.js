'use strict'
/* Console: not the full log (that is /logs) but the part worth reading live: chat with senders, round results,
   match/recording events, command echo, warnings. Only a window of lines is in the DOM; scrolling up loads older ones. */
// command results (JSON) as tables: an array of objects -> table, an object -> key/value list
const HIDE = new Set(['uuid'])
function cell (v, k) {
  if (v === null || v === undefined || v === '') return '<span class="nil">—</span>'
  if (v === true) return '<span class="yes">✓</span>'
  if (v === false) return '<span class="nil">✗</span>'
  if (typeof v === 'number') return `<span class="num">${Number.isInteger(v) ? v : v.toFixed(2)}</span>`
  if (Array.isArray(v)) {
    if (v.length && v.length <= 4 && v.every(x => typeof x === 'number')) return `<span class="num">${v.map(x => Math.round(x)).join(' ')}</span>` // position
    if (v.every(x => typeof x !== 'object' || x === null)) return v.length ? v.map(x => `<span class="chip">${esc(x)}</span>`).join('') : '<span class="nil">[]</span>'
    return renderValue(v)
  }
  if (typeof v === 'object') {
    if ('x' in v && 'y' in v && 'z' in v) return `<span class="num">${[v.x, v.y, v.z].map(n => Math.round(n * 10) / 10).join(' ')}</span>`
    return renderValue(v)
  }
  const sv = String(v)
  if (/^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(sv)) return `<span class="id" title="${esc(sv)}">${esc(sv.slice(0, 8))}</span>`
  return esc(sv)
}
function renderValue (v) {
  if (Array.isArray(v)) {
    if (!v.length) return '<span class="nil">（空）</span>'
    if (v.every(x => x && typeof x === 'object' && !Array.isArray(x))) {
      const keys = [...new Set(v.flatMap(Object.keys))].filter(k => !HIDE.has(k))
      const rows = v.slice(0, 60)
      return `<table class="rt"><thead><tr>${keys.map(k => `<th>${esc(k)}</th>`).join('')}</tr></thead><tbody>${rows.map(o => `<tr title="${esc(o.uuid || '')}">${keys.map(k => `<td>${cell(o[k], k)}</td>`).join('')}</tr>`).join('')}</tbody></table>${v.length > rows.length ? `<div class="nil">…还有 ${v.length - rows.length} 条</div>` : ''}<div class="nil">${v.length} 条</div>`
    }
    return v.map(x => `<span class="chip">${esc(typeof x === 'object' ? JSON.stringify(x) : x)}</span>`).join('')
  }
  return `<div class="kv">${Object.entries(v).filter(([k]) => !HIDE.has(k)).map(([k, x]) => `<span class="k">${esc(k)}</span><span>${cell(x, k)}</span>`).join('')}</div>`
}

class Console {
  constructor ({ me = () => '' } = {}) {
    this.me = me
    this.all = []          // rendered-able entries (already classified), oldest first
    this.start = 0         // index in `all` of the first line in the DOM
    this.MAX = 5000
    this.WINDOW = 300
    this.out = $('cs-out')
    this.inp = $('cs-in')
    this.hist = JSON.parse(localStorage.getItem('rb-hist') || '[]')
    this.hi = this.hist.length
    this.commands = []
    this.showSys = localStorage.getItem('rb-sys') === '1'
    $('cs-sys').checked = this.showSys
    $('cs-sys').onchange = (e) => { this.showSys = e.target.checked; localStorage.setItem('rb-sys', this.showSys ? '1' : '0'); this.redraw() }
    $('cs-clear').onclick = () => { this.all = []; this.start = 0; this.out.innerHTML = '' }
    $('cs-new').onclick = () => { this.out.scrollTop = this.out.scrollHeight }
    this.out.addEventListener('scroll', () => this._onScroll())
    this._input()
    fetch('/api/commands').then(r => r.json()).then(c => { this.commands = c.sort() })
    const quick = [['状态', 'status'], ['刷新对局', 'matches refresh'], ['加入 #0', 'join 0'], ['回大厅', 'hub', true], ['巡游', 'tour'], ['停止巡游', 'tour stop'], ['结束录像', 'rec stop'], ['玩家', 'roster']]
    $('cs-quick').innerHTML = quick.map(([t, c, ask]) => `<button data-q="${esc(c)}" data-ask="${ask ? 1 : ''}" title="${esc(c)}">${t}</button>`).join('')
    $('cs-quick').onclick = (e) => { const b = e.target.closest('button'); if (!b) return; if (b.dataset.ask && !confirm(`执行 ${b.dataset.q}？`)) return; this.send(b.dataset.q) }
  }

  // log entry -> { cls, html } or null (not shown in the console)
  classify (e) {
    if (e.level === 'debug') return null
    const m = e.msg
    const ts = `<span class="ts">${fmtClock(e.t)}</span>`
    let r
    if ((r = m.match(/^\[chat\] <([^>]*)> ([\s\S]*)$/))) return { cls: 'chat' + (r[1] === this.me() ? ' me' : ''), html: `${ts}<span class="who" style="color:${this._color(r[1])}">${esc(r[1])}</span>  ${esc(r[2])}` }
    if ((r = m.match(/^\[server\] ([\s\S]*)$/))) {
      const t = r[1].replace(/^[ \t]*\|[ \t]?/gm, '').replace(/\n{2,}/g, '\n').trim()
      if (!t) return null
      if (/^回合结束！|^比赛结束！/.test(t)) return { cls: 'round', html: `${ts}${esc(t)}` }
      return { cls: 'sys', sys: true, html: `${ts}<span class="tg">系统</span>${esc(t).replace(/\n/g, '\n' + ' '.repeat(9) + '<span class="tg"></span>')}` }
    }
    if ((r = m.match(/^\[ui\] > ([\s\S]*)$/))) return { cls: 'cmd', html: `${ts}› ${esc(r[1])}` }
    if ((r = m.match(/^\[ui\] < ([\s\S]*)$/))) {
      let v
      if (/^[[{]/.test(r[1])) try { v = JSON.parse(r[1]) } catch (_) {}
      if (v !== undefined && typeof v === 'object' && v !== null) return { cls: 'res rich', html: `${ts}${renderValue(v)}` }
      return { cls: 'res', html: `${ts}${esc(r[1])}` }
    }
    if ((r = m.match(/^\[ui\] error: ([\s\S]*)$/))) return { cls: 'error', html: `${ts}✕ ${esc(r[1])}` }
    // only events worth reading live; everything else is on the log page
    if (e.level === 'info' && !/^\[(matches|rec|camera|llm|idle|lobby|chatq|kicked|end|error|flow|bot\] login|bot\] spawn at Vec3 \{ x: 0)/.test(m)) return null
    if ((r = m.match(/^\[([a-z]+)\] ([\s\S]*)$/i))) {
      const TAG = { matches: ['对局', 'match'], llm: ['LLM', 'cam'], idle: ['大厅', 'bot'], lobby: ['大厅', 'match'], chatq: ['发言', 'warn'], rec: ['录像', 'rec'], camera: ['镜头', 'cam'], bot: ['bot', 'bot'], flow: ['流程', 'bot'], verify: ['验证', 'bot'], kicked: ['被踢', 'error'], end: ['断开', 'warn'], error: ['错误', 'error'] }
      const [tg, c] = TAG[r[1]] || [r[1], '']
      return { cls: `${c} ${e.level !== 'info' ? e.level : ''}`, html: `${ts}<span class="tg">${esc(tg)}</span>${esc(r[2])}` }
    }
    return { cls: e.level, html: `${ts}${esc(m)}` }
  }

  _color (name) { let h = 0; for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return `hsl(${h % 360} 70% 70%)` }

  _line (x) { return `<div class="ln ${x.cls}">${x.html}</div>` }
  _visible (x) { return this.showSys || !x.sys }

  add (e) {
    if (e.id) { if (e.id <= (this.lastId || 0)) return; this.lastId = e.id }
    const x = this.classify(e)
    if (!x) return
    this.all.push(x)
    if (this.all.length > this.MAX) { this.all.shift(); this.start = Math.max(0, this.start - 1) }
    if (!this._visible(x)) return
    const atBottom = this.out.scrollHeight - this.out.scrollTop - this.out.clientHeight < 40
    this.out.insertAdjacentHTML('beforeend', this._line(x))
    if (atBottom) {
      // keep the DOM small while following the tail
      while (this.out.childElementCount > this.WINDOW * 2) { this.out.firstElementChild.remove(); this.start++ }
      this.out.scrollTop = this.out.scrollHeight
      $('cs-new').style.display = 'none'
    } else $('cs-new').style.display = 'inline-flex'
  }

  redraw () {
    this.start = Math.max(0, this.all.length - this.WINDOW)
    this.out.innerHTML = this.all.slice(this.start).filter(x => this._visible(x)).map(x => this._line(x)).join('')
    this.out.scrollTop = this.out.scrollHeight
  }

  // near the top: put older lines back in front, keeping the view where it was
  _onScroll () {
    if (this.out.scrollHeight - this.out.scrollTop - this.out.clientHeight < 40) $('cs-new').style.display = 'none'
    if (this.out.scrollTop > 60 || this.start === 0) return
    const from = Math.max(0, this.start - 200)
    const h = this.all.slice(from, this.start).filter(x => this._visible(x)).map(x => this._line(x)).join('')
    this.start = from
    const before = this.out.scrollHeight
    this.out.insertAdjacentHTML('afterbegin', h)
    this.out.scrollTop += this.out.scrollHeight - before
  }

  async send (line) {
    line = line.trim()
    if (!line) return
    if (line.startsWith('/')) line = 'say ' + line // a server command
    if (/^rec\s+stop\b/.test(line) && !(await confirmStopRec())) return
    this.hist = this.hist.filter(h => h !== line).concat(line).slice(-100)
    localStorage.setItem('rb-hist', JSON.stringify(this.hist))
    this.hi = this.hist.length
    this.out.scrollTop = this.out.scrollHeight
    await cmd(line) // echo and result come back through the log stream
  }

  _input () {
    const inp = this.inp
    const sug = () => {
      const v = inp.value
      if (!v || v.includes(' ') || v.startsWith('/')) return setHtml('cs-sug', v.startsWith('/') ? '发给服务器（say ' + esc(v) + '）' : '')
      const m = this.commands.filter(c => c.startsWith(v))
      setHtml('cs-sug', m.length ? m.slice(0, 10).map(esc).join('  ·  ') : '没有这个命令；聊天用 say 文字，服务器命令以 / 开头')
    }
    inp.addEventListener('input', sug)
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); const v = inp.value; inp.value = ''; sug(); this.send(v) } else if (e.key === 'ArrowUp') {
        e.preventDefault(); if (this.hi > 0) { this.hi--; inp.value = this.hist[this.hi] || '' }
      } else if (e.key === 'ArrowDown') {
        e.preventDefault(); if (this.hi < this.hist.length) { this.hi++; inp.value = this.hist[this.hi] || '' }
      } else if (e.key === 'Tab') {
        e.preventDefault()
        const m = this.commands.filter(c => c.startsWith(inp.value))
        if (m.length === 1) inp.value = m[0] + ' '
        else if (m.length > 1) { let p = m[0]; for (const c of m) while (!c.startsWith(p)) p = p.slice(0, -1); inp.value = p }
        sug()
      } else if (e.key === 'Escape') { inp.value = ''; sug() }
    })
    document.addEventListener('keydown', (e) => { if (e.key === '/' && !/INPUT|TEXTAREA/.test(document.activeElement.tagName)) { e.preventDefault(); inp.focus(); if (!inp.value) inp.value = '/'; sug() } })
  }
}
