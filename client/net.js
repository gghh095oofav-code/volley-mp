/* =====================================================================
   Skyline Spike — multiplayer bridge (net.js)

   Load AFTER mpui.js and net-adapter.js:
     <link rel="stylesheet" href="mpui.css">
     <script src="net-client.global.js"></script>
     <script src="mpui.js"></script>
     <script src="net-adapter.js"></script>
     <script src="net.js"></script>

   mpui.js owns every lobby screen, the friends list and the match HUD.
   This file owns the game: the menu button that opens that UI, and the
   rendering of an authoritative match. Single-player is untouched.
   ===================================================================== */
(function () {
  'use strict';

  var DEFAULT_SERVER = (window.SS_SERVER || 'wss://volley-mp.onrender.com/ws');
  if (typeof location !== 'undefined' && (location.protocol === 'http:' || location.protocol === 'https:')) {
    DEFAULT_SERVER = location.origin.replace(/^http/, 'ws') + '/ws';
  }
  window.SS_SERVER = window.SS_SERVER || DEFAULT_SERVER;

  var NET = {
    active: false, adapter: null, client: null, you: null, teamSize: 2, localSlot: -1,
    slots: {}, view: null, lastPos: {}, auto: false, quality: { rtt: 0, loss: 0, bars: 4 },
  };
  window.SSNET = NET;

  var params = new URLSearchParams(location.search);
  NET.auto = params.get('auto') === '1';
  if (params.get('net')) window.SS_SERVER = params.get('net');

  var $ = function (id) { return document.getElementById(id); };

  function bootUI() {
    if (!window.MPUI || !window.createSSAdapter) return false;
    if (NET.adapter) return true;
    NET.adapter = window.createSSAdapter({ url: window.SS_SERVER, name: localStorage.getItem('ss-mp-name') || 'Player' });
    NET.adapter.on('room', function (r) { NET.room = r && r.code; });
    NET.adapter.on('start', function () { enterMatch(); });
    window.MPUI.init({
      net: NET.adapter,
      onStart: function (cfg) {
        if (cfg && cfg.offline) { if (typeof start === 'function') start(); return; }
        enterMatch();
      },
      onLeave: function () { exitMatch(); },
    });
    return true;
  }

  function addMenuButton() {
    var menu = $('menu');
    if (!menu || $('mpBtn')) return;
    var host = menu.querySelector('.panel') || menu;
    var b = document.createElement('button');
    b.id = 'mpBtn';
    b.textContent = 'Play online';
    b.onclick = function () { if (bootUI()) window.MPUI.open(); };
    host.insertBefore(b, host.firstChild);
  }
  addMenuButton();
  setInterval(addMenuButton, 1000);

  var saved = { tick: null, me: null, drawBoard: null };
  var lastHud = '';
  var POSE_MAP = { idle: 'idle', run: 'idle', jump: 'jump', swing: 'swing', block: 'block', dive: 'dive' };

  function enterMatch() {
    if (NET.active || !NET.adapter) return;
    NET.client = NET.adapter.getClient();
    if (!NET.client || !NET.client.you) return;
    NET.you = NET.client.you;
    NET.active = true;
    try { if (typeof Snd !== 'undefined' && Snd.init) Snd.init(); } catch (e) {}
    on = true; score = [0, 0]; phase = 'serve'; taker = null;
    if ($('menu')) $('menu').classList.add('hide');
    if ($('hud')) $('hud').className = '';
    // One score on screen: his HUD shows BLUE/RED, so the game's own strip goes away
    // and the in-world LED board stops showing TEAM A / TEAM B.
    if ($('score')) $('score').style.display = 'none';
    suppressBoard();
    try { PH.at.length = 0; } catch (e) {}
    NET.localSlot = NET.you.team * 4 + NET.you.slot;
    if (!saved.me) saved.me = me;
    me = function () { return players[NET.localSlot]; };
    if (!saved.tick) saved.tick = tick;
    tick = netTick;
  }

  function exitMatch() {
    if (!NET.active) return;
    NET.active = false;
    if (saved.tick) tick = saved.tick;
    if (saved.me) me = saved.me;
    for (var i = 0; i < players.length; i++) players[i].g.visible = true;
    if ($('score')) $('score').style.display = '';
    restoreBoard();
    if (typeof menu === 'function') menu();
    NET.view = null; NET.client = null; NET.you = null;
  }

  // The stadium board is drawn on a canvas, so hiding the HUD div is not enough.
  // Online it shows the fixture, not a second score.
  function suppressBoard() {
    if (typeof drawBoard !== 'function' || drawBoard.__net) return;
    saved.drawBoard = drawBoard;
    drawBoard = function () {
      try {
        var c = boardCanvas.getContext('2d');
        c.fillStyle = '#07090d';
        c.fillRect(0, 0, 512, 192);
        c.textAlign = 'center';
        c.textBaseline = 'alphabetic';
        c.font = '800 30px Arial';
        c.fillStyle = '#5b626b';
        c.fillText('SKYLINE SPIKE', 256, 60);
        c.font = '900 64px "Courier New",monospace';
        c.fillStyle = '#767d86';
        c.fillText('ONLINE', 256, 140);
        boardTex.needsUpdate = true;
      } catch (e) { /* the board is decoration; never break a frame for it */ }
    };
    drawBoard.__net = true;
  }

  function restoreBoard() {
    if (!saved.drawBoard) return;
    drawBoard = saved.drawBoard;
    saved.drawBoard = null;
    try { drawBoard(score[0], score[1], serving); } catch (e) {}
  }

  function netTick(dt) {
    var client = NET.client;
    if (!client) return;
    var view = client.view(dt);
    NET.view = view;
    now += dt;
    if (view) applyState(view, dt);
    if (typeof animateAll === 'function') animateAll(dt);
    feedInput();
    var stamp = score[0] + ':' + score[1] + ':' + serving + ':' + phase;
    if (typeof hud === 'function' && stamp !== lastHud) { lastHud = stamp; hud(); }
  }

  function applyState(view, dt) {
    score[0] = view.score[0];
    score[1] = view.score[1];
    serving = view.serving;
    if (view.phase === 'rally') phase = 'rally';
    else if (view.phase === 'serve') phase = 'serve';
    else if (view.phase === 'ended') phase = 'end';
    else phase = 'point';

    var b = view.ball;
    p.set(b.x, b.y, b.z);
    v.set(b.vx || 0, b.vy || 0, b.vz || 0);

    var used = {};
    for (var i = 0; i < view.players.length; i++) {
      var sp = view.players[i];
      var known = NET.slots[sp.id] || { team: sp.team, slot: 0 };
      var idx = known.team * 4 + known.slot;
      used[idx] = true;
      var q = players[idx];
      if (!q) continue;
      var prev = NET.lastPos[sp.id] || { x: sp.x, z: sp.z };
      var speed = dt > 0 ? Math.hypot(sp.x - prev.x, sp.z - prev.z) / dt : 0;
      NET.lastPos[sp.id] = { x: sp.x, z: sp.z };
      q.g.position.set(sp.x, sp.y, sp.z);
      q.speed = speed > 0.6 ? speed : 0;
      q.pose = POSE_MAP[sp.pose] || 'idle';
      q.jt = sp.pose === 'jump' ? 0.2 : -1;
      q.g.visible = true;
      if (speed > 0.4) q.g.rotation.y = sp.team === 0 ? Math.PI : 0;
    }
    for (var m = 0; m < players.length; m++) if (!used[m]) players[m].g.visible = false;
  }

  function feedInput() {
    var client = NET.client;
    if (!client || !NET.you) return;
    var sign = NET.you.team === 0 ? 1 : -1;
    var mx = typeof jx === 'number' ? jx : 0;
    var mz = (typeof jy === 'number' ? jy : 0) * sign;
    client.setMove(mx, mz, false);
  }

  function hookButtons() {
    if (typeof press === 'function' && !press.__net) {
      var origPress = press;
      press = function (alt) {
        if (!NET.active || !NET.client) return origPress(alt);
        var sign = NET.you.team === 0 ? 1 : -1;
        if (alt === 1) {
          NET.client.setMove(jx || 0, (jy || 0) * sign, true);
          setTimeout(function () { NET.client.setMove(jx || 0, (jy || 0) * sign, false); }, 180);
          return;
        }
        var q = players[NET.localSlot];
        var act = 'bump';
        if (NET.view && NET.view.phase === 'serve' && NET.view.server === NET.you.id) act = 'serve';
        else if (p.y > 1.9 && q && q.y > 0.15) act = 'spike';
        else if (NET.view && NET.view.touches && NET.view.touches[NET.you.team] === 1) act = 'set';
        NET.client.act(act);
      };
      press.__net = true;
    }
    if (typeof jump === 'function' && !jump.__net) {
      var origJump = jump;
      jump = function (q) {
        if (!NET.active || !NET.client) return origJump(q);
        var sign = NET.you.team === 0 ? 1 : -1;
        NET.client.setMove(jx || 0, (jy || 0) * sign, true);
        setTimeout(function () { NET.client.setMove(jx || 0, (jy || 0) * sign, false); }, 180);
      };
      jump.__net = true;
    }
  }
  hookButtons();
  setInterval(hookButtons, 1000);

  // Team and slot per player id, taken from the room his UI already renders.
  function trackSlots() {
    if (!NET.adapter) return;
    var room = NET.adapter.lastRoom();
    if (!room) return;
    var perTeam = [0, 0];
    for (var i = 0; i < room.players.length; i++) {
      var rp = room.players[i];
      NET.slots[rp.id] = { team: rp.team, slot: perTeam[rp.team]++ };
    }
  }
  setInterval(trackSlots, 500);

  if (NET.auto) {
    setInterval(function () {
      if (!NET.active || !NET.view || !NET.client) return;
      var v = NET.view, mine = null;
      for (var i = 0; i < v.players.length; i++) if (v.players[i].id === NET.you.id) mine = v.players[i];
      if (!mine) return;
      if (v.phase === 'serve' && v.server === NET.you.id) { NET.client.act('serve'); return; }
      if (v.phase !== 'rally') { NET.client.setMove(0, 0, false); return; }
      var dx = v.ball.x - mine.x, dz = v.ball.z - mine.z, d = Math.hypot(dx, dz);
      var sign = NET.you.team === 0 ? 1 : -1;
      NET.client.setMove(d > 0.7 ? dx / d : 0, d > 0.7 ? (dz / d) * sign : 0, v.ball.y > 1.9 && d < 2.2);
      if (d < 1.1 && v.ball.y < 2.6) {
        var t = v.touches ? v.touches[NET.you.team] : 0;
        NET.client.act(t === 0 ? 'bump' : t === 1 ? 'set' : 'spike');
      }
    }, 50);

    var autoStart = setInterval(function () {
      if (!bootUI()) return;
      clearInterval(autoStart);
      var name = params.get('name') || 'Auto' + Math.floor(Math.random() * 900 + 100);
      var pid = localStorage.getItem('ss-pid') || 'autopid' + Math.random().toString(16).slice(2, 12);
      localStorage.setItem('ss-pid', pid);
      NET.adapter.hello(pid, name).then(function () {
        var room = params.get('room');
        return room ? NET.adapter.joinRoom(room) : NET.adapter.createRoom({ size: Number(params.get('teamSize') || 1), bots: params.get('bots') === '1' });
      }).then(function () { return NET.adapter.start(); }).catch(function () {});
    }, 300);
  }
})();
