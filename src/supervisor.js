'use strict'
// Keeps the bot running: restarts it after a crash, kick or disconnect (exit code != 0). `quit` (exit 0) stops for good.
require('./time')
const { spawn } = require('child_process')
const path = require('path')
const cfg = process.argv[2] || 'config.json'
let logsDir = './logs'
try { logsDir = JSON.parse(require('fs').readFileSync(cfg, 'utf8')).logsDir || logsDir } catch (_) {}
let fails = 0
let child = null
let stopping = false
function run () {
  const started = Date.now()
  child = spawn(process.execPath, [path.join(__dirname, 'index.js'), cfg], { stdio: 'inherit' })
  child.on('exit', (code, sig) => {
    if (stopping) process.exit(0)
    if (code === 0) return console.log('[supervisor] bot quit normally; not restarting')
    if (code === 3) { // banned: wait until the ban is over (+2 min) instead of knocking every few minutes
      let until = Date.now() + 3600000
      try { until = JSON.parse(require('fs').readFileSync(require('path').join(logsDir, 'ban.json'), 'utf8')).until || until } catch (_) {}
      // banned again within minutes of logging in (2026-12-18: 14 bans in 9 h, one per retry): every retry is one more ban
      // on the account. Stop and leave it to a person.
      if (Date.now() - started < 10 * 60000) { console.log('[supervisor] banned again right after logging in: not retrying. Start the service by hand once it is sorted out.'); process.exit(0) }
      const wait = Math.max(15 * 60000, until - Date.now() + 120000)
      console.log(`[supervisor] account banned until ${new Date(until).toISOString()}; next try in ${Math.round(wait / 60000)} min`)
      fails = 0
      return setTimeout(run, wait)
    }
    fails = Date.now() - started > 120000 ? 0 : fails + 1 // a long healthy run resets the backoff
    const wait = Math.min(15000 * 2 ** Math.max(0, fails - 1), 300000)
    console.log(`[supervisor] bot exited (${sig || code}); restarting in ${wait / 1000}s`)
    setTimeout(run, wait)
  })
}
// stopping the supervisor stops the bot too, after it has saved its recording
for (const s of ['SIGINT', 'SIGTERM']) {
  process.on(s, () => {
    stopping = true
    if (!child || child.exitCode !== null || child.signalCode) process.exit(0)
    child.kill('SIGINT') // we are stopping for good: the bot seals its recording (SIGTERM would leave it open for a restart)
    setTimeout(() => process.exit(0), 30000).unref()
  })
}
run()
