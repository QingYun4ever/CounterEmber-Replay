'use strict'
// Everything this program prints or names uses Asia/Shanghai (UTC+8), whatever the machine's timezone is.
process.env.TZ = 'Asia/Shanghai'
const p = (n, w = 2) => String(n).padStart(w, '0')
const parts = (t) => { const d = new Date(t); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`.concat(' ', `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`, '.', p(d.getMilliseconds(), 3)) }
module.exports = {
  fmt: (t = Date.now()) => parts(t),                                  // 2026-12-07 20:12:00.123
  fmtSec: (t = Date.now()) => parts(t).slice(0, 19),                  // 2026-12-07 20:12:00
  stamp: (t = Date.now()) => parts(t).slice(0, 19).replace(' ', '_').replace(/:/g, '-') // 2026-12-07_20-12-00 (file names)
}
