/* =====================================================================
   Skyline Spike — multiplayer bridge (net.js)

   Load this AFTER every other script in index.html:
     <script src="net.js"></script>

   It adds a MULTIPLAYER button to the menu, connects to the dedicated
   server, and when a match starts it takes over the frame loop: the
   server owns the ball, the players and the score, this file only
   renders them and forwards your stick and buttons.

   Nothing in the single-player game changes. If the connection drops
   for good, the menu comes back exactly as it was.
   ===================================================================== */
(function () {
  'use strict';

  // ---------------------------------------------------------------- settings

  // The deployed server. Change this one line to move hosts.
  var DEFAULT_SERVER = (window.SS_SERVER || 'wss://volley-mp.onrender.com/ws');
  if (location.protocol === 'http:' || location.protocol === 'https:') {
    // When the page is served by the server itself, same-origin always works.
    DEFAULT_SERVER = location.origin.replace(/^http/, 'ws') + '/ws';
  }

  var NET = {
    active: false,
    client: null,
    room: null,
    you: null,
    teamSize: 2,
    localSlot: -1,
    server: DEFAULT_SERVER,
    name: '',
    view: null,
    lastPos: {},
    lastViewTs: 0,
    auto: false,
    quality: { rtt: 0, loss: 0, bars: 4 },
    endedAt: 0,
  };
  window.SSNET = NET;

  var params = new URLSearchParams(location.search);
  NET.auto = params.get('auto') === '1';
  if (params.get('net')) NET.server = params.get('net');

  var $ = function (id) { return document.getElementById(id); };

  // ---------------------------------------------------------------- ui

  var css = document.createElement('style');
  css.textContent = [
    '#mpBtn{background:#19b8a8;border-color:#19b8a8;color:#04211e}',
    '#mp{position:fixed;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;background:#0b1220f2;padding:16px}',
    '#mp.hide{display:none}',
    '#mp .card{width:min(420px,100%);background:#101c2e;border:1px solid #ffffff2e;border-radius:12px;padding:16px;display:flex;flex-direction:column;gap:9px;font-family:system-ui,sans-serif;color:#fff}',
    '#mp h2{margin:0 0 4px;font:italic 800 26px/1 Impact,system-ui;text-transform:uppercase;letter-spacing:.02em}',
    '#mp label{font:600 11px system-ui;letter-spacing:.16em;text-transform:uppercase;color:#9fb0c6}',
    '#mp input,#mp select{font:600 17px system-ui;padding:11px;border-radius:8px;border:1px solid #ffffff2e;background:#0f1a2c;color:#fff;width:100%}',
    '#mp button{font:700 15px system-ui;letter-spacing:.04em;text-transform:uppercase;color:#fff;background:#16233a;border:1px solid #ffffff2e;border-radius:9px;padding:12px;cursor:pointer}',
    '#mp button.pri{background:#e8404f;border-color:#e8404f}',
    '#mp button.ok{background:#19b8a8;border-color:#19b8a8;color:#04211e}',
    '#mp .row{display:flex;gap:8px}#mp .row>*{flex:1}',
    '#mp .code{font:800 36px/1 ui-monospace,monospace;letter-spacing:.18em;text-align:center;color:#ffcf3f}',
    '#mp small{color:#9fb0c6;font-size:12px;line-height:1.4}',
    '#mp .plist{display:flex;flex-direction:column;gap:5px;font-size:14px}',
    '#mp .plist div{display:flex;gap:8px;align-items:center;background:#0f1a2c;border:1px solid #ffffff1e;border-radius:7px;padding:7px 9px}',
    '#mp .plist i{width:9px;height:9px;border-radius:50%;background:#4a5a70}#mp .plist i.on{background:#19b8a8}',
    '#mp .plist span{margin-left:auto;font-size:11px;color:#9fb0c6;text-transform:uppercase;letter-spacing:.1em}',
    '#mpQ{position:fixed;top:calc(84px + env(safe-area-inset-top,0px));right:calc(8px + env(safe-area-inset-right,0px));z-index:50;display:none;align-items:center;gap:6px;background:#0b1220d9;border:1px solid #ffffff2e;border-radius:8px;padding:5px 9px;font:600 11px system-ui;color:#cdd9ea}',
    '#mpQ.on{display:flex}',
    '#mpQ b{display:inline-block;width:3px;background:#3d4d63;border-radius:1px}#mpQ b.on{background:#19b8a8}',
  ].join('\n');
  document.head.appendChild(css);

  var panel = document.createElement('div');
  panel.id = 'mp';
  panel.className = 'hide';
  document.body.appendChild(panel);

  var badge = document.createElement('div');
  badge.id = 'mpQ';
  badge.innerHTML = '<b></b><b></b><b></b><b></b><em style="font-style:normal" id="mpQt">--</em>';
  document.body.appendChild(badge);

  function setPanel(html) { panel.innerHTML = '<div class="card">' + html + '</div>'; }
  function showPanel() { panel.classList.remove('hide'); }
  function hidePanel() { panel.classList.add('hide'); }

  function lobbyPanel(msg) {
    var saved = localStorage.getItem('ss-mp-name') || '';
    setPanel(
      '<h2>Play online</h2>' +
      '<label>Your name</label><input id="mpName" maxlength="24" value="' + esc(saved) + '" placeholder="Player">' +
      '<label>Server</label><input id="mpServer" spellcheck="false" value="' + esc(NET.server) + '">' +
      '<div class="row"><select id="mpSize"><option value="1">1 v 1</option><option value="2" selected>2 v 2</option><option value="3">3 v 3</option><option value="4">4 v 4</option></select></div>' +
      '<div class="row"><button class="pri" id="mpCreate">Create room</button></div>' +
      '<div class="row"><input id="mpCode" maxlength="6" placeholder="ROOM CODE" style="text-transform:uppercase;letter-spacing:.14em"><button class="ok" id="mpJoin" style="flex:0 0 92px">Join</button></div>' +
      '<small id="mpMsg">' + esc(msg || 'Create a room and share the 6-character code, or join one.') + '</small>' +
      '<div class="row"><button id="mpClose">Back</button></div>'
    );
    showPanel();
    $('mpClose').onclick = function () { hidePanel(); };
    $('mpCreate').onclick = function () {
      saveName();
      $('mpMsg').textContent = 'Connecting…';
      connect({ create: true, teamSize: Number($('mpSize').value) });
    };
    $('mpJoin').onclick = function () {
      var code = ($('mpCode').value || '').toUpperCase().trim();
      if (code.length !== 6) { $('mpMsg').textContent = 'Room codes are 6 characters.'; return; }
      saveName();
      $('mpMsg').textContent = 'Joining ' + code + '…';
      connect({ room: code });
    };
    $('mpCode').oninput = function () { $('mpCode').value = $('mpCode').value.toUpperCase().replace(/[^A-Z0-9]/g, ''); };
  }

  function roomPanel() {
    setPanel(
      '<h2>Room</h2>' +
      '<div class="code" id="mpRoomCode">' + esc(NET.room || '------') + '</div>' +
      '<div class="plist" id="mpPlayers"></div>' +
      '<div class="row"><button id="mpSwitch">Switch team</button><button class="pri" id="mpReady">Ready</button></div>' +
      '<div class="row"><button id="mpLeave">Leave</button></div>' +
      '<small id="mpRoomMsg">Everyone presses Ready. The match starts when both sides have a player.</small>'
    );
    showPanel();
    $('mpSwitch').onclick = function () { NET.client.send({ t: 'team', team: NET.you && NET.you.team === 0 ? 1 : 0 }); };
    $('mpReady').onclick = function () { NET.client.ready($('mpReady').textContent !== 'NOT READY'); };
    $('mpLeave').onclick = function () { leave(); };
  }

  function renderRoom(m) {
    if (!m || !m.players) return;
    // Remember each player's team and slot: the snapshot carries team but not slot.
    NET.slots = NET.slots || {};
    m.players.forEach(function (p) { NET.slots[p.id] = { team: p.team, slot: p.slot }; });
    var list = $('mpPlayers');
    if (!list) return;
    list.innerHTML = '';
    m.players.forEach(function (p) {
      var row = document.createElement('div');
      var me = NET.you && p.id === NET.you.id;
      row.innerHTML = '<i class="' + (p.connected ? 'on' : '') + '"></i>' + esc(p.name) +
        '<span>' + (p.team === 0 ? 'Team A' : 'Team B') + (p.ready ? ' · ready' : '') + (me ? ' · you' : '') + '</span>';
      list.appendChild(row);
    });
    var mine = m.players.filter(function (p) { return NET.you && p.id === NET.you.id; })[0];
    if (mine && $('mpReady')) $('mpReady').textContent = mine.ready ? 'NOT READY' : 'READY';
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function saveName() {
    NET.name = ($('mpName').value || 'Player').slice(0, 24);
    localStorage.setItem('ss-mp-name', NET.name);
    if ($('mpServer').value) {
      NET.server = $('mpServer').value.trim();
      localStorage.setItem('ss-mp-server', NET.server);
    }
  }

  function addMenuButton() {
    var menu = $('menu');
    if (!menu || $('mpBtn')) return;
    var panelEl = menu.querySelector('.panel') || menu;
    var b = document.createElement('button');
    b.id = 'mpBtn';
    b.textContent = 'Play online';
    b.onclick = function () {
      NET.name = localStorage.getItem('ss-mp-name') || '';
      NET.server = localStorage.getItem('ss-mp-server') || NET.server;
      lobbyPanel();
    };
    panelEl.insertBefore(b, panelEl.firstChild);
  }
  addMenuButton();
  var menuWatch = setInterval(addMenuButton, 1000);

  // ---------------------------------------------------------------- client

  function loadClient() {
    if (window.SSNetClient) return Promise.resolve(window.SSNetClient);
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = 'net-client.global.js';
      s.onload = function () { resolve(window.SSNetClient); };
      s.onerror = function () { reject(new Error('net-client.js not found next to net.js')); };
      document.head.appendChild(s);
    });
  }

  function connect(opts) {
    loadClient().then(function (Ctor) {
      if (NET.client) { try { NET.client.close(); } catch (e) {} }
      NET.client = new Ctor({
        url: NET.server,
        name: NET.name || 'Player',
        onStatus: onStatus,
        onRoom: onRoom,
        onEvent: onEvent,
        onQuality: onQuality,
        onError: function (e) { setMsg(e.code === 'rate_limited' ? 'Slow down a little.' : (e.message || e.code)); },
      });
      NET.client.connect().then(function () {
        if (opts.create) NET.client.createRoom({ teamSize: opts.teamSize || 2, bots: params.get('bots') === '1' });
        else NET.client.joinRoom(opts.room);
        if (NET.auto) setTimeout(function () { NET.client.ready(true); }, 700);
      }).catch(function (err) {
        setMsg('Cannot reach the server. If it was asleep it needs about a minute to wake, then try again. (' + (err.message || err) + ')');
      });
    }).catch(function (err) { setMsg(String(err.message || err)); });
  }

  function setMsg(text) {
    var el = $('mpMsg') || $('mpRoomMsg');
    if (el) el.textContent = text;
  }

  function onStatus(s) {
    if (s.status === 'connecting' || s.status === 'authenticating') setMsg('Connecting…');
    else if (s.status === 'reconnecting') setMsg('Connection lost. Reconnecting' + (s.inMs ? ' in ' + Math.round(s.inMs / 1000) + 's' : '') + '. Your slot is held for 90 seconds.');
    else if (s.status === 'ready') { if (!NET.room) setMsg('Connected.'); }
    else if (s.status === 'closed') { setMsg('Disconnected.'); exitMatch(); }
  }

  function onRoom(m) {
    if (m.type === 'joined' || m.type === 'resumed') {
      NET.room = m.code;
      NET.you = m.you;
      NET.teamSize = m.teamSize || NET.teamSize;
      roomPanel();
    } else if (m.type === 'state') {
      renderRoom(m);
      if (m.phase && m.phase !== 'lobby') enterMatch();
    } else if (m.type === 'left') {
      NET.room = null;
      NET.you = null;
      exitMatch();
      hidePanel();
    }
  }

  function onQuality(q) {
    NET.quality = q;
    badge.classList.add('on');
    var bars = badge.querySelectorAll('b');
    for (var i = 0; i < bars.length; i++) bars[i].className = i < q.bars ? 'on' : '';
    var t = $('mpQt');
    if (t) t.textContent = q.rtt + ' ms · ' + q.loss.toFixed(1) + '%';
  }

  function onEvent(e) {
    if (!e || !e.ev) return;
    if (e.ev === 'match_start') { enterMatch(); }
    if (e.ev === 'point' && typeof say === 'function') {
      var mine = NET.you && e.team === NET.you.team;
      say((mine ? 'Your point. ' : 'Their point. ') + e.score[0] + '-' + e.score[1], 1.6);
    }
    if (e.ev === 'match_end') {
      if (typeof say === 'function') {
        say((NET.you && e.winner === NET.you.team ? 'You win the match! ' : 'Match lost. ') + e.score[0] + '-' + e.score[1], 4);
      }
      NET.endedAt = performance.now();
      setTimeout(function () { exitMatch(); roomPanel(); }, 2600);
    }
    if (e.ev === 'peer_joined' && typeof say === 'function') say(e.name + ' joined', 1.2);
    if (e.ev === 'peer_left' && typeof say === 'function') say(e.name + (e.temporary ? ' dropped, slot held' : ' left'), 1.2);
  }

  function leave() {
    if (NET.client) NET.client.leave();
    NET.room = null;
    NET.you = null;
    exitMatch();
    hidePanel();
  }

  // ---------------------------------------------------------------- match takeover

  var saved = { tick: null, me: null };

  function enterMatch() {
    if (NET.active || !NET.you) return;
    NET.active = true;
    hidePanel();
    badge.classList.add('on');

    // Take the game into a running state without starting the local simulation.
    try { if (typeof Snd !== 'undefined' && Snd.init) Snd.init(); } catch (e) {}
    on = true;
    score = [0, 0];
    phase = 'serve';
    taker = null;
    try { PH.at.length = 0; } catch (e) {}
    if ($('menu')) $('menu').classList.add('hide');
    if ($('hud')) $('hud').className = '';
    if (typeof say === 'function') say('', 0);

    // Slot the local player's avatar onto the server's slot for this player.
    NET.localSlot = NET.you.team * 4 + NET.you.slot;
    if (!saved.me) saved.me = me;
    me = function () { return players[NET.localSlot]; };

    // Hide the avatars that this match does not use (2v2 uses 4 of the 8).
    for (var i = 0; i < players.length; i++) {
      var team = Math.floor(i / 4);
      var slot = i % 4;
      players[i].g.visible = slot < NET.teamSize;
      void team;
    }

    // The client SDK is already running its own 20 Hz input loop; point it at
    // whatever the game's stick and buttons are producing.
    if (!saved.tick) saved.tick = tick;
    tick = netTick;
  }

  function exitMatch() {
    if (!NET.active) return;
    NET.active = false;
    badge.classList.remove('on');
    if (saved.tick) { tick = saved.tick; }
    if (saved.me) { me = saved.me; }
    for (var i = 0; i < players.length; i++) players[i].g.visible = true;
    if (typeof menu === 'function') menu();
    NET.view = null;
  }

  // Per-frame: push server state into the game, then let the game animate.
  var lastHud = '';
  function netTick(dt) {
    var client = NET.client;
    if (!client) return;
    var view = client.view(dt);
    NET.view = view;
    now += dt; // keep the game's own clock moving for its effects
    if (view) applyState(view, dt);
    if (typeof animateAll === 'function') animateAll(dt);
    feedInput(dt);
    var stamp = score[0] + ':' + score[1] + ':' + serving + ':' + phase;
    if (typeof hud === 'function' && stamp !== lastHud) { lastHud = stamp; hud(); }
  }

  var POSE_MAP = { idle: 'idle', run: 'idle', jump: 'jump', swing: 'swing', block: 'block', dive: 'dive' };

  function applyState(view, dt) {
    // Score and serving come from the server, never from the client.
    score[0] = view.score[0];
    score[1] = view.score[1];
    serving = view.serving;

    // Phase, mapped onto the phases the camera and HUD already understand.
    if (view.phase === 'rally') phase = 'rally';
    else if (view.phase === 'serve') phase = 'serve';
    else if (view.phase === 'point') phase = 'point';
    else if (view.phase === 'ended') phase = 'end';
    else phase = 'point';

    // Ball: position from the server, velocity so the trail, shadow and spin behave.
    var b = view.ball;
    p.set(b.x, b.y, b.z);
    v.set(b.vx || 0, b.vy || 0, b.vz || 0);

    // Players.
    for (var i = 0; i < view.players.length; i++) {
      var sp = view.players[i];
      var known = (NET.slots && NET.slots[sp.id]) || { team: sp.team, slot: 0 };
      var idx = known.team * 4 + known.slot;
      var q = players[idx];
      if (!q) continue;
      var prev = NET.lastPos[sp.id] || { x: sp.x, z: sp.z };
      var speed = dt > 0 ? Math.hypot(sp.x - prev.x, sp.z - prev.z) / dt : 0;
      NET.lastPos[sp.id] = { x: sp.x, z: sp.z };
      q.g.position.set(sp.x, sp.y, sp.z);
      q.speed = speed > 0.6 ? speed : 0;
      q.pose = POSE_MAP[sp.pose] || 'idle';
      q.jt = sp.pose === 'jump' ? 0.2 : -1;
      q.t = sp.team;
      if (speed > 0.4) q.g.rotation.y = sp.team === 0 ? Math.PI : 0;
    }
  }

  // Push the game's own controls to the server: stick, jump, action buttons.
  var lastSent = { mx: 0, mz: 0, jump: false };
  function feedInput(dt) {
    void dt;
    var client = NET.client;
    if (!client) return;
    var team = NET.you ? NET.you.team : 0;
    var sign = team === 0 ? 1 : -1;
    var mx = typeof jx === 'number' ? jx : 0;
    var mz = (typeof jy === 'number' ? jy : 0) * sign;
    void lastSent;
    client.setMove(mx, mz, false);
  }

  // The game's action button and jump button, forwarded as one-shot actions.
  function hookButtons() {
    if (typeof press === 'function' && !press.__net) {
      var origPress = press;
      press = function (alt) {
        if (!NET.active) return origPress(alt);
        if (alt === 1) {
          // Jump button: hold the server-side jump for a moment.
          NET.client.setMove(lastSent.mx, lastSent.mz, true);
          setTimeout(function () { NET.client.setMove(lastSent.mx, lastSent.mz, false); }, 180);
          return;
        }
        var q = players[NET.localSlot];
        var ballY = p.y;
        var act = 'bump';
        if (NET.view && NET.view.phase === 'serve' && NET.view.server === NET.you.id) act = 'serve';
        else if (ballY > 1.9 && q && q.y > 0.15) act = 'spike';
        else if (NET.view && NET.view.touches && NET.view.touches[NET.you.team] === 1) act = 'set';
        NET.client.act(act);
      };
      press.__net = true;
    }
    if (typeof jump === 'function' && !jump.__net) {
      var origJump = jump;
      jump = function (q) {
        if (!NET.active) return origJump(q);
        NET.client.setMove(lastSent.mx, lastSent.mz, true);
        setTimeout(function () { NET.client.setMove(lastSent.mx, lastSent.mz, false); }, 180);
      };
      jump.__net = true;
    }
  }
  hookButtons();
  setInterval(hookButtons, 1000);

  // ---------------------------------------------------------------- autoplay (testing)

  if (NET.auto) {
    setInterval(function () {
      if (!NET.active || !NET.view) return;
      var v = NET.view;
      var mine = null;
      for (var i = 0; i < v.players.length; i++) if (v.players[i].id === NET.you.id) mine = v.players[i];
      if (!mine) return;
      if (v.phase === 'serve' && v.server === NET.you.id) { NET.client.act('serve'); return; }
      if (v.phase !== 'rally') { NET.client.setMove(0, 0, false); return; }
      var dx = v.ball.x - mine.x;
      var dz = v.ball.z - mine.z;
      var d = Math.hypot(dx, dz);
      var sign = NET.you.team === 0 ? 1 : -1;
      NET.client.setMove(d > 0.7 ? dx / d : 0, d > 0.7 ? (dz / d) * sign : 0, v.ball.y > 1.9 && d < 2.2);
      if (d < 1.1 && v.ball.y < 2.6) {
        var t = v.touches ? v.touches[NET.you.team] : 0;
        NET.client.act(t === 0 ? 'bump' : t === 1 ? 'set' : 'spike');
      }
    }, 50);
  }

  // Auto connect for the automated browser test and for quick device testing:
  // index.html?auto=1&room=ABC123&net=ws://192.168.1.5:8080/ws
  if (NET.auto) {
    NET.name = params.get('name') || 'Auto' + Math.floor(Math.random() * 900 + 100);
    NET.server = params.get('net') || NET.server;
    var tryAuto = setInterval(function () {
      if (!$('menu')) return;
      clearInterval(tryAuto);
      connect({ room: params.get('room'), create: !params.get('room'), teamSize: Number(params.get('teamSize') || 1) });
    }, 300);
  }
})();
