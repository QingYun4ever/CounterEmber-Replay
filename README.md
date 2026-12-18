# CounterEmber-Replay

Headless Minecraft 1.21.4 client that records a server match into a ReplayMod `.mcpr` file.

## Use
```
npm install
cp config.example.json config.json   # fill in host / username
npm start                            # first run: Microsoft device-code login
```
Control (stdin or `ws://127.0.0.1:8765`): `flow`, `say <text>`, `rec start|stop|mark`, `status`, `players`, `inv`, `click <slot>`, `quit`.
Output goes to `recordings/*.mcpr`; open with ReplayMod.

## Checking a recording
`node tools/inspect.js recordings/<file>.mcpr` prints the phase structure and flags state problems
(e.g. boss bar update without add) before you open it in ReplayMod.

## Spectating a match
```
say /ce game list        # prints active matches; the bot remembers them
matches                  # numbered list
join 0                   # = /ce game spectate <uuid of match 0>
roster                   # every player: uuid, gamemode, team, visible?, distance
entities                 # player entities currently streamed to us
tp <name>                # spectator teleport next to a player (vanilla spectator menu packet)
tour [dwellMs]           # cycle through players; `tour stop`
fly x y z [blocksPerSec] # raw position packets (spectator only)
camera stats
```
`keepChunks` (default true) drops `unload_chunk` from the recording so the whole map stays loaded in the replay.

## Web UI, logs, match polling

`npm start` also serves a management page at **http://127.0.0.1:8780** (`webui.port`, loopback only):

- **对局**: the parsed `/ce game list`, a refresh button, a polling toggle (+ interval), and a Join button per match. With
  "自动加入第 0 个" on (default) the bot joins match 0 whenever it is not in one; if you pick a match by hand it stays there
  until that match disappears from two consecutive lists (or you switch servers), then falls back to match 0.
- **摄像机**: by default the camera flies to a fixed station high above the middle of the map (`src/camera.js` STATIONS) and
  stays there: players' clients show the bot's name tag where it is, so a camera that sits on players gave their position away.
  `matches.camera: "tour"` brings back the old behaviour. Manual: start/stop the tour (teleports to one player after another so every player entity keeps streaming into the
  recording), dwell time, "auto tour after joining a match", the roster with per-player `tp`. Players the server will not
  teleport to (other match / other world) are put on a 20 s cooldown and shown greyed out. The tour only goes to players
  whose entity spawned in our current world: the tab list also holds lobby players, and a spectator teleport to one of
  them takes the bot into the lobby (that was the "sent back to the lobby several times a round"). A player we were thrown
  out after anyway is skipped for 10 min.
- **日志**: all output is written to `logs/<time>.log`; the terminal and the page hide `debug` (protocol chatter such as
  `[net]`, `[cfg<-]`, `[rec] trimmed`, the match list echo). Tick "debug" on the page to see it; set `"logLevel": "debug"` to
  print it in the terminal too.
- A command box that accepts every text command (`say …`, `rec start`, `tp …`, `tour stop`, `matches refresh`, `join <n|uuid>`,
  `poll on|off [seconds]`, `auto on|off`, `autotour on|off`).

Config keys (all optional): `webui.port`, `webui.enabled`, `logsDir`, `logLevel`, `autoFlow` (run `flow` at login; off by
default because it sends `/server …` right after spawn), `matches.{pollMs,pollDelayMs,autoJoin,maxJoinRound,autoTour,tourDwellMs}`.

**Which game**: a new game is only joined up to round `matches.maxJoinRound` (3; 0 = any), the earliest one first; otherwise the bot
waits in the lobby for the next one. A game it is already recording is always rejoined.

**Rounds and markers**: round numbers and results come from the score on the HUD (`src/hud.js`) and the "回合结束" line. Each round
gets a marker in the replay (`第 5 回合 · CT 胜（全歼）`, right click in ReplayMod jumps there). `node tools/fillrounds.js` adds round
numbers to the sidecars of older recordings. The download site calls a recording complete (完整) from 90% of the rounds.
Polling starts `pollDelayMs` (20 s) after each login/server switch so a manual `/server ce-1` has time to finish. The list
comes from `api.imc.re/stats/counterember/live` (`matches.siteList: false` to turn off); only when the site does not answer
is `/ce game list` sent in game (at most once a minute). While the site lists no match we are inside, we stay.

Commands are only sent while the bot is on ce-1 (`src/where.js`): the proxy puts it on its hub after a login and when ce-1
restarts, where every `/ce` command is "Unknown command". Off ce-1 it drops commands, shows "不在 ce-1" on the dashboard,
and asks for `/server ce-1` once every 1, 2, 4 ... 10 min. On 2026-12-10 the bot sat on the hub for 14 hours sending
`/ce game list` every 18 s, and the account was banned as "疑似机器人" (suspected bot).

Fix a recording that crashes ReplayMod because of a missing boss bar: `node tools/fix.js in.mcpr [out.mcpr]`.

## Public download site

`src/publish.js` (its own process) pushes finished, checked games to a small read-only site on a VPS (`site/`): list, results,
download. The web UI above must stay private (it controls the bot); the site has no such functions and gets no chat.
- Every `.mcpr` carries a 12 MB resource pack, the same few over and over. The VPS stores each pack once and puts the file back
  together while sending it (byte-identical, ranges work). Limits: 3 GB, oldest files expire first; 14 Mbps for all downloads.
- Install/update: `ssh-keygen -t ed25519 -N '' -f .auth/replay-site`, put the server's host key into
  `.auth/replay-site.known_hosts`, `deploy/site.sh root@host .auth/replay-site.pub`, then `"publish": { "host": "..." }` in
  config.json. The key can only run `site/recv.js`. `deploy/nginx-replay.conf` is the vhost (the site listens on 127.0.0.1:8880).
  Certificate: `certbot certonly --webroot` with `/opt/replay-site/cert-hook.sh` as deploy hook (copies it to openresty, reloads).
- Cloudflare R2 (optional, keeps every file): `publish.r2` as described in `src/publish.js`, keys in `.auth/r2.json`.
- `node src/publish.js rm <file.mcpr>` takes a recording off the site and the bucket for good.

## Keeping it running

On this machine: systemd user services `replaybot` and `replaybot-publish` (`deploy/*.service`, start at boot with linger on).
Recordings on another disk: set `recordingsDir` and add `AssertPathIsMountPoint=/data` under `[Unit]` (the bot then does not start
without that disk instead of filling the system disk). `systemctl --user reload replaybot` restarts only the bot and continues the game in the same file; `restart`/`stop` seal it.


`npm run forever` starts `src/supervisor.js`, which restarts the bot after a kick/disconnect/crash (15 s, backing off to 5 min;
when the kick is a ban (`禁令`), the bot writes `logs/ban.json` and the supervisor waits until the ban is over);
the `quit` command stops it for good. With `"autoFlow": true` the `flow` runs after every login: wait until the join
verification is over (`waitFor: {event: "ready"}`), then `/server ce-1`. Lobby wandering and "scare" (`idle`/`scare` commands,
`idle` config block) run only in a normal game mode; `src/guard.js` drops packets that are invalid for the current protocol state
(mineflayer kept sending play packets during a `/server` switch, which got us kicked with "An internal error occurred").

## Match details, downloads, time zone

- All times (logs, file names, web UI) are Asia/Shanghai (UTC+8), whatever the machine's time zone is (`src/time.js`).
- Only game modes in `matches.modes` (default `bomb_defusal`) are auto-joined; `practice` rooms are skipped. If the server parks the bot in a room it did not choose, the bot sends `/ce hub` first (the server refuses a second spectate).
- Next to every recording `X.mcpr` there is `X.mcpr.json`: for each match in the file the map/mode, start/end time, duration, offsets into the recording, players seen (name, team), all match chat, and the chat around the end of the match (rating/summary lines). The web UI lists them under "录像文件" and offers downloads (`/api/rec/<file>.mcpr` and `.json`).
- The camera tour only teleports to players of the match (team prefix `matches.tourTeamPrefix`, default `ember_`); teleporting to someone in the lobby made the server throw the bot out of the match.

- `webui.token: false` in config.json turns the token off (trusted LAN only). Browsers from other sites are still refused (Origin must match the Host), but anyone who can reach the port can control the bot.

## One file per game

A recording covers one whole game (all rounds), named `<time>_<map>_<match-id>.mcpr`. When the server sends spectators
back to the lobby during a game, the bot rejoins within seconds; the time spent outside is cut out of the file and the
boss bars / tab list / teams are resynchronised. The file is sealed when the game is over (`比赛结束！`) or the match
disappears from `/ce game list`. `<file>.mcpr.json` holds the rounds (`回合结束！… 获胜（…）`), the final scoreboard
(K-D-A, ADR, KAST, Rating, MVP), the official stats link, players (corpses `CEBody*` excluded), chat with senders.

Web UI pages: `/` overview + console (chat, rounds, events, commands; Tab completion, ↑↓ history), `/recordings`,
`/recordings/<file>` (scoreboard, rounds, chat, download), `/logs` (full log).

## Following a player in the lobby

`idle.follow` (config) lists players the bot walks after whenever they are in sight in the lobby (keeps ~2.5 blocks,
sprints when far, hops up steps, stops at drops it would not take). Overrides wandering/scaring. Change it at runtime:
`follow xia_ke,other`, `follow off`, `follow` (show).

While wandering or following in the lobby the bot says a random emoticon (UwU, OvO, QwQ, ...) every 90–240 s
(`idle.chat`, `idle.emotes`, `idle.chatEverySec: [min, max]`). Console: `emote on|off|now`.

Head and eyes: the head turns smoothly toward what it looks at (no snapping). Walking alone it looks ahead and a bit
down with a short glance to the side every few seconds; standing alone it looks around slowly. A player within
`idle.watchRange` (10) blocks gets watched also while walking: the bot strafes or walks backwards so its head stays on
them (not when they are behind it).

Lying down (GSit; no sitting or lying on the back): every `idle.poseEverySec` ([90, 300]) s, while standing around
or when the followed player has stood next to it for 8 s, the bot lies face down for `idle.poseHoldSec` ([8, 30]) s:
`/bellyflop`, or crawling, which GSit starts on a quick double sneak tap. One sneak press gets it up (`/crawl` if it
is still crawling). It also flops down in front of a player it stares at now and then. The server's view of the bot's
pose is logged (`server says our pose is swimming` = crawling).
Console: `pose on|off|now|stand|bellyflop|crawl [seconds]`.

## LLM chat (catgirl PaperNotFound)

Player chat lines go into a rolling context (`llm.contextSize`, default 40); a line that mentions the bot (`paper`,
`PaperNotFound`; not `Paper_Xiang`) gets a short in-character reply from an OpenAI Responses API endpoint. Endpoint,
model and key live in `.auth/llm.json` (`{"baseUrl","model","apiKey"}`, gitignored). Anti-spam rules (config `llm`):
`maxLen` 60 characters, `cooldownSec` 8 between replies, `playerCooldownSec` 20 per player, `maxPerMinute` 4, the same
line from the same player is answered once, only in the lobby (`lobbyOnly`), never a `/command`. A reply also pushes the
next random emoticon back by a minute. Console: `llm on|off`, `llm try <text>` (answer shown only here), `llm ask <text>`
(answer in chat), `llm ctx`, `llm clear`, `llm all|mention`.

LLM tools (function calls, `llm.tools: false` to turn off): `player_stats`, `recent_matches`, `match_detail`,
`leaderboard` (metric rating/kills/kd/adr/kast/hsRate/plants/defuses; period all/today/yesterday), `live_matches`,
`server_overview` from the public IMC.RE stats API (`https://api.imc.re/stats/...`, the same data as
www.imc.re/stats/counterember; cached 30–60 s), and `current_recording` (the match the bot is recording).
"我" in a question means the player who asked.

## Lobby talk and the chat queue

Everything the bot says goes through one queue (`chat.gapMs` 3500 between messages — the server allows one per ~3 s,
`chat.perMinute` 8, the same text never twice within a minute, lines older than 20 s dropped, priority console > LLM >
greeting/result > emoticon). A server line about muting / spam / talking too fast pauses chat for 2 minutes.
`lobbyTalk.results`: after a recorded game ends, the result (official stats, else the parsed scoreboard) is said once
back in the lobby. `lobbyTalk.greet`: players from the follow list and `greetNames` are greeted when "<name> 加入了大厅"
appears (once per `greetCooldownMin`). Console: `greet on|off|all|list|none|<names>`, `report on|off`, `chatq`.

## Recording safety

- Packets stream into `<file>.tmcpr.part` with a small `<file>.tmcpr.part.json` (metadata, kept or temporary, resource
  packs, and for a confirmed game what the next run needs to continue it, refreshed every 10 s).
- One game stays one file across restarts: SIGTERM, a disconnect or a crash in the middle of a confirmed game leaves
  the `.part` open (`[rec] suspended ...`); the supervisor starts a new run, which takes the file over
  (`[rec] continuing ...`), goes back into that game and keeps appending (`back in the match after Ns`): the time away
  is cut out and boss bars / tab list / teams are resynchronised, like after being sent to the lobby. This also works
  after a hard kill (from the 10-s resume info; a record cut short is dropped) and across server switches. If the
  bot is not back in the game within `matches.resumeWithinMin` (10) minutes, or the game is over, the file is sealed.
- SIGINT seals everything (final stop); stopping the supervisor sends SIGINT to the bot and waits for it. Restart
  only the bot (SIGTERM to the child) to keep a game in one file.
- Leftovers that are not continued (too old, unconfirmed) are rebuilt into a normal `.mcpr` at the next start
  (complete records only); unconfirmed temporaries are dropped. Nothing is deleted by size.
- The zip is written to `<file>.zipping` and renamed, so a `.mcpr` is never half-written.
- A match file is kept once the bot has spectated it for 7 s (the recorder checks this itself, also after rejoins).
- Every sealed file is checked in a child process (`node src/mcprcheck.js file.mcpr`): zip, metadata, whole records,
  crc32, LoginSuccess first, configuration finished, join-game before chunks, packs present. `[rec] check ok` /
  `[rec] CHECK FAILED` in the log. The result is kept in `<file>.check.json` and shown on the recordings pages
  (✓ 文件完好 / ✗ 文件有问题); files without a result (older ones, or changed since) are checked in the background at
  startup.
- The manual stop asks first and says what it does (a game stopped midway becomes two files).
- Disk: the top bar warns below 3 GB free; the recordings page shows free space. `recordingsMaxGB` (off by default)
  deletes the oldest recordings above that total.
- `node tools/addpack.js file.mcpr <sha1>` puts a cached resource pack into a recording that lacks it.
