# Skyline Spike — dedicated multiplayer server

Authoritative multiplayer for the volleyball game (`com.volleyballpro.game`).
One Node process, zero npm dependencies. The server owns the ball, the players, the
score and the match; clients send movement and button presses and render what they
are told.

- No peer-to-peer, no player-hosted matches, no local-only mode.
- A match keeps running when a player drops; their slot is held for 90 seconds and
  they resume into the same player.
- Runs on Render's free tier (no credit card). Any Node 20+ host or a phone on the
  same Wi-Fi works the same way.

## Run it locally

```bash
node server.js            # http://localhost:8080
```

- `http://localhost:8080/` — browser test client (create a room, share the code)
- `http://localhost:8080/health` — health check
- `http://localhost:8080/metrics` — counters, gauges, tick timings (`?format=prometheus`)
- `http://localhost:8080/info` — server limits

Two devices on the same Wi-Fi: start the server on a laptop, then open
`http://<laptop-ip>:8080/` on both phones. The page uses the same origin for the
socket, so nothing needs configuring.

## Deploy to Render (free, no card)

1. Push this folder to a GitHub repo.
2. Render dashboard → **New → Blueprint** → pick the repo. `render.yaml` sets the
   plan (free), region (Singapore), health check (`/health`) and a generated
   `SERVER_SECRET`.
3. Deploy. First build takes a few minutes.
4. Note the URL, e.g. `https://volley-mp.onrender.com`. That is the server.
   - Browser clients: open that URL.
   - The APK: `net.js` must point at it (`wss://volley-mp.onrender.com/ws`).

If Render asks for a card at signup, stop: the free tier does not need one.

## What the free tier actually costs you

- The service sleeps after 15 minutes with no traffic and takes about a minute to
  wake. The client shows "waking the server" and retries instead of hanging.
- 750 instance hours a month: one always-on service, so let it sleep between sessions.
- 512 MB RAM, a fraction of a CPU core, and Render may restart the service at any
  time. Match state is in memory, so a restart ends live matches. Clients get a clean
  end and can start a new room.
- Singapore region is roughly 60-90 ms round trip from Delhi. Running the same server
  on a laptop over Wi-Fi is 5-20 ms.
- No database. Rooms, invites and presence are memory-only. Friend codes survive
  restarts because they are derived from `SERVER_SECRET` plus the player's device id.

Nothing here promises zero latency or zero disconnects. It promises that a drop is
recoverable and visible: the connection-quality pill shows RTT and packet loss, the
slot is held, and the client reconnects on its own.

## Testing with two physical devices

Same Wi-Fi (best for a first test):

1. `node server.js` on a computer, note its LAN IP (`ip addr` / `ipconfig`).
2. On both phones open `http://<ip>:8080/`.
3. One taps **Create room**, the other types the 6-character code and taps **Join**.
4. Both tap **Ready**. Play.

Over the internet (what his friends will do):

1. Deploy to Render, open `https://<service>.onrender.com/` on both phones.
2. Same steps. The first connection after a quiet period waits ~1 minute for the
   service to wake.

With the APK: install the build that has `net.js` and `net-client.global.js` in
`assets/` and the `INTERNET` permission in the manifest, then use **Play online** in
the menu.

## Layout

```
server.js              HTTP + WebSocket entry, tick loop, shutdown
src/config.js          environment variables and defaults
src/ws.js              RFC 6455 server (no dependencies)
src/protocol.js        message validation
src/sim.js             authoritative volleyball simulation, bots included
src/rooms.js           rooms, teams, sessions, resume, snapshots, presence, invites
src/auth.js            signed session tokens
src/identity.js        friend codes derived from the device id
src/log.js             JSON-lines logs
src/metrics.js         counters, gauges, Prometheus text
client/net-client.js   client SDK (ES module)
client/net-client.global.js  the same SDK as a classic script (generated)
client/net.js          bridge into the game's own page (adds Play online)
client/play.html       standalone browser client used for testing
test/e2e.js            protocol, rules, reconnect, abuse, friends, bots
test/browser.js        two real browsers through the real server
test/game.js           the real game client rendering an authoritative match
docs/PROTOCOL.md       the wire contract
docs/INTEGRATION.md    how to put this inside the APK
```

## Tests

```bash
node test/e2e.js       # 51 checks: rules, auth, resume, abuse, presence, invites, bots
node test/browser.js   # two Chrome pages, same score on both
node test/game.js      # the real game client, server-driven
node tools/build-global.mjs   # regenerate net-client.global.js after editing the SDK
```

## Maintenance

- Logs are JSON lines on stdout: `{ts, level, service, event, ...fields}`. Errors and
  warnings go to stderr. Render keeps them in the dashboard's log stream.
- `/health` returns rooms, players, live matches, last tick duration and memory. Point
  an uptime checker at it if you want alerts, but remember that a checker also keeps
  the free service awake and eats the 750 hours.
- A slow tick logs `tick_lag`; `metrics.counters.tick_lag_events` counts them.
- Restarting is safe: rooms end, clients reconnect, nothing is corrupted.
- Keep `SERVER_SECRET` unchanged. Regenerating it invalidates open tokens and changes
  every friend code.
