# Putting multiplayer inside the APK

The game keeps its single-player mode untouched. Multiplayer is one extra script that
adds a **Play online** button and, during an online match, lets the server drive the
ball, the players and the score while the game renders and animates them.

## What goes into `assets/`

| File | Why |
| --- | --- |
| `net.js` | the bridge: menu button, lobby, match takeover |
| `net-client.global.js` | the client SDK as a classic script (generated from `net-client.js`) |

## One line in `index.html`

Immediately before `</body>`, after every other script:

```html
<script src="net.js"></script>
```

That is the only change to his file. The bridge hooks the game the same way the
game's own patch files do (`tick`, `me`, `press`, `jump` are reassigned, nothing is
rewritten), so removing that line removes multiplayer completely.

## Manifest

The WebView needs the network permission. Without it the socket silently fails:

```xml
<uses-permission android:name="android.permission.INTERNET"/>
<uses-permission android:name="android.permission.ACCESS_NETWORK_STATE"/>
```

`ACCESS_NETWORK_STATE` is only used by the client to tell "no internet" apart from
"server asleep"; `INTERNET` is required.

## Point it at the server

In `net.js`, the first constant:

```js
var DEFAULT_SERVER = (window.SS_SERVER || 'wss://volley-mp.onrender.com/ws');
```

It is already pinned to the deployed host, wss://volley-mp.onrender.com/ws. Set that to another host only if the service moves. When the page is served over http/https the bridge uses
the same origin automatically, which is why the browser test client needs no config.

## What a match does

- `tick` is replaced by a version that reads the latest server state, writes ball and
  player transforms into the game's own objects, and calls the game's `animateAll` so
  the existing run/jump/swing/block animation still plays.
- `me()` points at the avatar for the local player's team and slot, so the camera,
  HUD and controls keep working.
- Score, serving and phase come from the server. The client never decides a point.
- Unused avatars (a 1v1 or 2v2 room inside a 4v4 court) are hidden.
- The game's own TEAM A / TEAM B strip is hidden online, so the only score on screen
  is the one in his match HUD.
- Your own movement is predicted locally with the server's own constants and soft
  reconciled, so the stick answers immediately while the server stays authoritative.
- Ball position is interpolated ~110 ms in the past, which is what makes a 20 Hz
  snapshot look smooth.
- Dropping out: the client reconnects by itself, the server holds the slot for 90 s,
  and the match keeps going without you.

## Not in this pass

- Replays and the cinematic spike camera still work, but they replay the local
  render, not a server recording.
- Power charge (`focus`) is cosmetic online: the server decides the shot from the
  action kind, not from the charge meter.
- Bots on the server are simple: they chase the landing point and pick bump/set/spike
  by touch count. They are not the single-player AI.
- Team switching is lobby-only; once a match starts the teams are locked.
- The start sequence needs nothing from the client. After both players are ready the
  room sits in phase `countdown` for three seconds, then the server tosses a coin and
  the winning side serves. `net-client`'s view already carries `phase`,
  `countdown`, `countdownEndsAt` and the snapshot field `ct` (coin toss winner, `-1`
  before it), so a 3-2-1 or a "you serve first" line is a render of fields you
  already have. Events `countdown`, `countdown_end`, `coin_toss` and `toss` arrive in
  the normal event stream if a sound or animation wants them.
- The serve toss is simulated on the server: the ball rises and falls in the same
  snapshots as everything else, so both devices see it without any client physics.
  Pressing serve launches it from wherever it is; if the server player does nothing,
  the server serves on its own when the ball comes down.
- Prediction is paused while the countdown runs, so the local player will not drift.
- `net.setTeam(team, slot)` takes an optional slot number (0..teamSize-1). Leave it
  out and the server picks the first free slot on that side. The server answers
  `slot_taken` if another player holds it and `bad_slot` if the room has no such
  slot, so a slot grid should disable taken slots and re-render from room state.

## Testing before shipping

1. `node server.js` on a laptop, open `http://<laptop-ip>:8080/` on two phones to
   confirm the network path, the room codes and the quality pill.
2. Build the APK with `net.js` and `net-client.global.js` in `assets/` and the two
   permissions in the manifest.
3. Install on two phones, menu → **Play online**, one creates, the other joins with
   the code, both Ready.
4. Watch the quality pill: 4 bars and under 100 ms on the same Wi-Fi, 2-3 bars over
   mobile data from India to Singapore.
