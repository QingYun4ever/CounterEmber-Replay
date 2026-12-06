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
