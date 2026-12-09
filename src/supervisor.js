'use strict'
// Keeps the bot running: restarts it after a crash, kick or disconnect (exit code != 0). `quit` (exit 0) stops for good.
require('./time')
const { spawn } = require('child_process')
const path = require('path')
const cfg = process.argv[2] || 'config.json'
let fails = 0
let child = null
let stopping = false
function run () {
  const started = Date.now()
  child = spawn(process.execPath, [path.join(__dirname, 'index.js'), cfg], { stdio: 'inherit' })
  child.on('exit', (code, sig) => {
    if (stopping) process.exit(0)
    if (code === 0) return console.log('[supervisor] bot quit normally; not restarting')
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
