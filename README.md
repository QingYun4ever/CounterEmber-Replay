# CounterEmber-Replay

Headless Minecraft 1.21.11 client that records a server match into a ReplayMod `.mcpr` file.

## Use
```
npm install
cp config.example.json config.json   # fill in host / username
npm start                            # first run: Microsoft device-code login
```
Control (stdin or `ws://127.0.0.1:8765`): `flow`, `say <text>`, `rec start|stop|mark`, `status`, `players`, `inv`, `click <slot>`, `quit`.
Output goes to `recordings/*.mcpr`; open with ReplayMod.
