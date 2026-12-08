'use strict'
// Function tools the chat LLM may call (Responses API format): the public IMC.RE stats and what this bot itself sees.
const stats = require('./imcstats')

const obj = (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: false })
const fn = (name, description, parameters) => ({ type: 'function', name, description, parameters })

function makeTools ({ matches, matchlog, rec }) {
  const defs = [
    fn('player_stats', '查某个玩家在 CounterEmber 的官网生涯数据：场次、胜率、rating、K/D、ADR、KAST、爆头率、排名、最佳记录。名字不确定时也可以试，会返回相似的名字。',
      obj({ name: { type: 'string', description: 'Minecraft 玩家名' } }, ['name'])),
    fn('recent_matches', '官网最近结束的 CounterEmber 对局：地图、比分、胜方、结束时间、rating 前三。',
      obj({ limit: { type: 'integer', description: '几场，1-10，默认 5' } })),
    fn('match_detail', '某一场对局的详细数据（每个玩家的 K/D/A、rating、ADR、MVP）。id 可以是完整 id 或前 8 位。',
      obj({ id: { type: 'string' } }, ['id'])),
    fn('leaderboard', 'CounterEmber 排行榜。',
      obj({
        metric: { type: 'string', enum: stats.METRICS, description: '按什么排，默认 rating' },
        period: { type: 'string', enum: ['all', 'today', 'yesterday'], description: '总榜 / 今天 / 昨天（北京时间），默认 all' },
        limit: { type: 'integer', description: '前几名，1-20，默认 5' }
      })),
    fn('live_matches', '现在服务器上正在进行的对局（/ce game list 和官网直播列表）。', obj()),
    fn('current_recording', '你（bot）现在正在旁观并录像的对局：地图、比分、已录回合、玩家。', obj()),
    fn('server_overview', 'CounterEmber 全服统计：总场次、总玩家数、rating 最高的几个人。', obj())
  ]
  const run = async (name, a) => {
    switch (name) {
      case 'player_stats': return stats.player(String(a.name || '').trim())
      case 'recent_matches': return stats.recentMatches(a.limit || 5)
      case 'match_detail': return stats.match(String(a.id || '').trim())
      case 'leaderboard': return stats.leaderboard(a.metric || 'rating', a.period || 'all', a.limit || 5)
      case 'live_matches': return {
        onServer: matches.list.map(m => ({ id: m.id.slice(0, 8), mode: m.mode, map: m.map, phase: m.name, ct: m.ct, t: m.t, spectators: m.spec })),
        official: await stats.live().catch(e => ({ error: e.message }))
      }
      case 'current_recording': {
        const ml = matchlog.info()
        if (!ml || !matches.following) return { recording: false, note: '现在没有在录对局' }
        return { recording: true, map: ml.map, mode: ml.mode, score: ml.score, roundsRecorded: ml.rounds, lastRound: ml.lastRound, players: ml.players, since: ml.since, file: rec.file }
      }
      case 'server_overview': return stats.overview()
      default: return { error: 'unknown tool ' + name }
    }
  }
  return { defs, run }
}

module.exports = { makeTools }
