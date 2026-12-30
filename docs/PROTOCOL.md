# Wire contract

Everything is JSON text over one WebSocket. Messages are capped at 4096 bytes and
every field is validated; anything malformed is refused and counted.

## Endpoints

| Method | Path | Purpose |
| --- | --- | --- |
| POST | `/auth/session` | body `{"name":"Ravi"}` → `{"token":"<signed>","expiresAt":<ms>,"protocol":1}`. CORS `*`. Tokens live 6 h. |
| GET | `/health` | `{"status","version","uptimeSec","rooms","players","liveMatches","tickHz","snapshotHz","lastTickMs","memoryMb"}` |
| GET | `/metrics` | counters, gauges, timings. `?format=prometheus` for text. |
| GET | `/info` | server limits |
| GET | `/` | browser test client |
| WS | `/ws` | game traffic (`wss://host/ws`) |

No cookies and no token in the URL, so `file://` and `appassets.androidplatform.net`
origins work as well as `https://`.

## Client → server

```json
{"t":"hello","token":"<from /auth/session>","name":"Ravi","pid":"<device id>","protocol":1}
{"t":"create","teamSize":2,"bots":false}
{"t":"join","code":"AB2CD3"}
{"t":"resume","code":"AB2CD3","playerId":"p-1a2b3c4d5e6f","resumeToken":"<32 hex>"}
{"t":"team","team":0}
{"t":"team","team":0,"slot":1}
{"t":"ready","ready":true}
{"t":"i","seq":17,"mx":0.5,"mz":-1,"j":false,"a":"spike","ax":0.3,"az":-0.6}
{"t":"profile","name":"Prince","mode":"touch"}
{"t":"presence","codes":["AB2CD3","XY7Z29"]}
{"t":"invite","code":"AB2CD3"}
{"t":"ping","ts":1735470000000}
{"t":"chat","text":"nice one"}
{"t":"leave"}
```

- `hello` must be first. `pid` is the device's persistent identity; 8-64 chars of
  `A-Za-z0-9_-`. If omitted the server issues one.
- `i` is the only high-frequency message: send it 20 times a second. `mx`/`mz` are
  -1..1, `j` is the jump button held, `a` is one action press per message:
  `serve`, `bump`, `set`, `spike`, `tip`, `block`. `seq` must increase.
- `team` only while the room is in the lobby. `join` is refused with `match_running`
while a match is in `serve` or `rally`; resuming your own slot still works.
- `a` names the action: `serve`, `bump`, `set`, `spike`, `tip`, `block`, `dig`.
  The server rules on it (see "Actions" below) instead of guessing from context.
- `ax` and `az` are the aim axes, both optional, both -1..1: `ax` is lateral (left to
  right), `az` is length (short to deep). Send neither and the action uses the old
  behaviour. A value outside the range is refused with `bad_message bad_aim`.
- `profile` carries the player's display name from the game's profile screen and,
  optionally, the control mode the client is using. Names are trimmed, stripped of
  control characters and capped at 16 characters; an empty name keeps the current
  one and a player with no name at all is `Player`. Modes are `touch`, `tilt`,
  `stick`, `keyboard`; anything else is refused with `bad_message bad_mode`.
- `team` takes an optional `slot`: an integer 0..(`teamSize`-1) picking the exact
  position on that side. Omit it and the server gives you the first free slot, as
  before. `slot` is refused with `slot_taken` when another player holds it, and
  `bad_slot` when the room has no such slot or the value is not an integer.
  `team_full` still applies when the side is already full. Re-sending the team and
  slot you already hold is accepted and returns the room state unchanged.

## Server → client

```json
{"t":"hello_required","protocol":1,"serverTime":1735470000000,"auth":"/auth/session"}
{"t":"welcome","protocol":1,"name":"Ravi","pid":"...","friendCode":"AB2CD3","serverTime":0,
 "tickHz":40,"snapshotHz":20,"teamSize":2,"maxPlayersPerRoom":4,"resumeGraceMs":90000,
 "cfg":{"playerSpeed":5.4,"playerAccel":26,"jumpVelocity":6.9,"playerGravity":18,
        "ballRadius":0.105,"courtHalfWidth":4.5,"courtHalfLength":9,"netHeight":2.43,"reach":1.05}}
{"t":"joined","code":"AB2CD3","you":{"id":"p-...","team":0,"slot":0},"friendCode":"AB2CD3",
 "resumeToken":"<32 hex>","teamSize":2,"bots":false}
{"t":"resumed","code":"AB2CD3","you":{...},"resumeToken":"..."}
{"t":"room","code":"AB2CD3","phase":"lobby","teamSize":2,"bots":false,"score":[0,0],"serving":0,
 "countdown":0,"countdownEndsAt":0,"coinToss":null,
 "players":[{"id":"p-...","name":"Ravi","team":0,"slot":0,"connected":true,"ready":false,"bot":false}]}
{"t":"state","match":{...snapshot...}}
{"t":"s", ...snapshot at 20 Hz...}
{"t":"e","ev":"batch","items":[{...}]}
{"t":"presence","results":[{"code":"AB2CD3","online":true,"name":"Ravi","room":"XY7Z29","inMatch":false}]}
{"t":"invited","code":"AB2CD3","room":"XY7Z29"}
{"t":"pong","ts":1735470000000,"serverTime":1735470000012}
{"t":"error","code":"bad_move","message":"..."}
{"t":"left"}
```

Snapshot:

```json
{"t":"s","tick":812,"ts":1735470000123,"ph":"rally","sc":[4,3],"sv":0,"tc":[1,0],
 "srv":"p-...","b":[0.42,2.13,-1.7],"bv":[1.2,-0.4,-7.8],
 "p":[["p-abc",0.42,0,3.1,0,"idle",1.57,1]],
 "ack":{"p-abc":41}}
```

`ph` is `lobby | serve | rally | point | ended`. `pose` is `idle | run | jump | swing |
block`. Units are metres: the net is at z = 0, team 0 defends z > 0, the court is
|x| ≤ 4.5 and |z| ≤ 9.

Events inside `batch`:

| ev | fields |
| --- | --- |
| `countdown` | `endsAt` (server epoch ms), `seconds` |
| `countdown_end` | `endsAt` |
| `coin_toss` | `serving` (0 or 1), `at` (server epoch ms) |
| `toss` | `by`, `team`, `slot`, `kind` (`SERVE`), `at` |
| `point` | `team`, `score`, `why` (`landed in`, `out`, `stalled rally`) |
| `match_start` | `matchId`, `teams` |
| `match_end` | `winner`, `score`, `reason` (`score`, `cap`, `team left`, `no players`) |
| `hit` | `by`, `team`, `kind` |
| `serve`, `serve_ready`, `net` | `by`, `team`, `server` |
| `peer_joined`, `peer_left` | `id`, `name`, `team`, `slot`, `temporary` |
| `team` | `id`, `team`, `slot` |
| `invite` | `from:{code,name}`, `room` |
| `chat` | `id`, `name`, `text` |

## How a match begins

1. Every connected player is ready. The server moves the room to phase `countdown`
   and publishes `countdownEndsAt`, one wall-clock instant every client counts from.
   Room state carries `phase: "countdown"`, `countdown` (seconds left, 3, 2, 1) and
   `countdownEndsAt`. Snapshots carry the same as `cd` and `cdEndsAt`. The countdown
   never advances the match clock and play is held: players cannot move, and any
   `i` they send is ignored.
2. When the deadline passes the server tosses a coin. The result is server-side
   only: `coin_toss` with `serving: 0|1`, and room state gains
   `coinToss: { winner, at }`. Snapshots carry `ct` (`-1` before the toss, then the
   winning side). That side serves first.
3. Phase becomes `serve` and the winning side's server gets the ball. The ball is
   held at the hand for `tossDelay` (0.4 s), then thrown up (`toss` event, ball
   rising in snapshots). The server player hits it with `{"t":"i","a":"serve"}`,
   which launches from wherever the ball is. If nobody hits it, the serve fires on
   its own when the ball falls back to hand height, so a serve always happens.
   `serveTimeout` still auto-serves for a bot or a disconnected server.

## Actions

The client asks; the server rules. A refused action comes back only to the player who
asked, as `{"t":"error","code":"bad_action","message":"<reason>","action":"set"}`, and it
changes nothing: the ball, the touch count and the cooldown stay as they were.

| Action | Legal when |
| --- | --- |
| `serve` | you are the serving player, during the serve |
| `dig`, `bump` | any touch |
| `set` | second touch of your side only |
| `spike` | third touch, or any touch with the ball above the tape in the front court |
| `block` | at the net (within 2.2 m), the ball above the tape, and the last touch was theirs |
| `tip` | any touch |

A press that cannot reach the ball is not an error: the action simply does not land.
`az` places the same action short or deep: a spike with `az:-1` drops just over the
net, `az:1` sends it deep; a set with `az:1` stays tight to the net.

Errors: `bad_message bad_json bad_move bad_seq bad_action bad_code bad_team bad_pid bad_aim bad_mode bad_profile
bad_codes hello_required auth_failed no_such_room room_full no_capacity rate_limited
match_running team_full not_in_room invite_self invite_offline invite_busy`.

## Codes

Room code and friend code: 6 characters from `A-Z` and `2-9` with `I`, `O`, `0`, `1`
removed (32 symbols). Regex `^[A-Z0-9]{6}$`.

Friend code = HMAC-SHA256(`SERVER_SECRET`, `"friend:" + pid`) mapped to 6 symbols, so
it is stable for the same device and secret without any database.

## Reconnect

1. Keep `code`, `you.id` and `resumeToken` from `joined`.
2. Socket drops → reconnect with backoff, re-fetch a token if it expired, `hello`,
   then `resume`.
3. The server holds the slot for `resumeGraceMs` (90 s). The player stays in the match
   with `connected:false`; ball and score keep running.
4. After that the slot is dropped and `resume` fails with `no_such_player`.

## Quality

`ping` every second → `pong`. `rtt = now - ts` (EWMA 0.3), `jitter = EWMA(|rtt - prev|,
0.2)`, `loss = missed snapshot ticks / (received + missed)` over the last 40 snapshots,
clock offset = `serverTime - (sent + rtt/2)`. Render at `now + offset - 110 ms`,
interpolating between the two snapshots that bracket it. Bars: 4 at ≤80 ms and ≤3 %
loss, 3 at ≤150 ms or ≤3 %, 2 at ≤250 ms or ≤8 %, 1 at ≤400 ms or ≤15 %, else 0.

## Limits

4096-byte messages, 60 inputs/s sustained (burst 90), 20 presence and 10 invite
requests a minute, 12 sockets per IP, 30 join attempts a minute, 200 rooms, 1-4 per
side, 10 protocol errors then close 4002, 30 s silence then terminate.

## Serve, movement and rotation

The serve belongs to one player at a time. The server's id rides in every snapshot as
`sv`, and the player at rotation position 0 on the serving side is that player.

- **Who serves.** The coin toss picks the side (`{"ev":"coin_toss","serving":0}`), and
  the first serve comes from position 0 on that side. After that only a side-out moves
  the serve: the side that wins a point while receiving rotates one position and the
  player who lands on position 0 serves next.
- **Legality.** `serve` is refused with `bad_action` and one of these reasons when it is
  not legal: `only the serving player can serve`, `serve from behind the end line`
  (|z| < half length), `serve from inside the court width` (|x| > half width). The ball
  is only ever struck from behind the line: if the server somehow drifted in, the server
  puts him back at the service spot before the strike.
- **Movement lock.** While the phase is `serve` the serving player's movement input is
  ignored, so nobody can walk in and serve from mid-court. He can still press serve.
- **Auto serve.** If the serving player is a bot, is disconnected, or lets the serve
  timeout run out, the server tosses and serves for him.
- **Formations.** On every serve the serving side stands in its attack shape (the
  non-server inside the attack line, the server behind his end line) and the receiving
  side takes its receive formation (everyone deeper than the 4.5 m attack line, nobody at
  the net). Positions come from rotation position, so they follow a side-out.

### Rotation positions

Every player carries `pos`, his rotation position on his own side, `0 .. teamSize-1`.
It appears in two places:

- room state: `players[].pos`
- snapshots: the tenth field of each player row, so a row is
  `[id, x, y, z, team, pose, yaw, connected, slot, pos]`

```json
{"t":"e","ev":"rotation","team":0,"order":["p-3","p-7"]}
```

`order` is the side's player ids sorted by their new position, so `order[0]` is the
player who serves next. A side-out also emits `{"ev":"point","team":0,...}`, and the room
broadcasts fresh room state on both events, so a client that only renders room state
still sees the score, the serving side and the new positions without waiting for a join.

With empty seats or bots the rotation still moves exactly the players who are on court,
one position each, and no two players ever share a position or a spot.
