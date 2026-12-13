'use strict'
// The server draws its HUD as boss bar titles. One of them is "<hp> $<money> <CT score> <T score> <CT alive> <T alive>
// <player> <hp> $<money> ...", with icon glyphs and colours in between: the exact score, also when we came in late or the
// "回合结束" chat line never arrived. Left is always CT; the numbers swap with the sides at half time, their sum does not.
const SKIP = /^(compound|string|list|int|byte|text|emberhud:.*|#.*)$/
function strings (v, out = []) {
  if (typeof v === 'string') { if (!SKIP.test(v) && /[\w$一-鿿]/.test(v)) out.push(v) } else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, out)
  return out
}
// boss bar title (parsed packet) -> { ct, t } or null
function score (title) {
  const m = strings(title).join('|').match(/^(?:.*?\|)?\d+\|\$ ?\d+\|(\d+)\|(\d+)\|(\d+)\|(\d+)(?=\||$)/)
  if (!m || +m[1] > 60 || +m[2] > 60 || +m[3] > 20 || +m[4] > 20) return null
  return { ct: +m[1], t: +m[2] }
}
// who won the round between two scores (null: more than one round, a side swap, or nothing happened)
function winner (a, b) {
  if (!a || !b || b.ct + b.t !== a.ct + a.t + 1) return null
  return b.ct === a.ct + 1 ? '反恐精英' : b.t === a.t + 1 ? '恐怖分子' : null
}
// action bar during the buy phase -> seconds until the round starts, or null
const countdown = (text) => { const m = String(text).match(/战斗将在 (\d+) 秒后开始/); return m ? +m[1] : null }
const ABORTED = /^一方队伍人数不足，比赛已结束/ // too few players left: the game is over without a result
module.exports = { ABORTED, score, winner, countdown, strings }
