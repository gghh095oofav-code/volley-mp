/* =====================================================================
   net-adapter.js — implements the adapter interface mpui.js expects
   (hello, presence, createRoom, joinRoom, setTeam, setReady, setBots,
   start, rematch, leave, invite, declineInvite, reconnect, on) on top of
   the real SDK in net-client.global.js.

   Load order in index.html:
     <script src="net-client.global.js"></script>
     <script src="mpui.js"></script>
     <script src="net-adapter.js"></script>
     <script src="net.js"></script>

   His UI never talks to the socket; it only talks to this object.
   ===================================================================== */
(function () {
  'use strict';

  // Server error codes -> the codes mpui.js has text for.
  var ERROR_MAP = {
    no_such_room: 'room_not_found',
    no_capacity: 'room_full',
    room_full: 'room_full',
    match_running: 'match_started',
    team_full: 'team_full',
    not_in_room: 'not_in_room',
    invite_self: 'invite_self',
    invite_offline: 'invite_offline',
    invite_busy: 'invite_busy',
  };

  function serverUrl() {
    if (typeof window !== 'undefined' && window.SS_SERVER) return window.SS_SERVER;
    if (typeof location !== 'undefined' && (location.protocol === 'http:' || location.protocol === 'https:')) {
      return location.origin.replace(/^http/, 'ws') + '/ws';
    }
    return 'wss://volley-mp.onrender.com/ws';
  }

  function createSSAdapter(opts) {
    opts = opts || {};
    var Ctor = globalThis.SSNetClient;
    if (!Ctor) throw new Error('net-client.global.js must load before net-adapter.js');

    var listeners = {};
    var client = null;
    var friendCode = null;
    var room = null;
    var started = false;
    var lastPresence = null;
    var waiting = null; // { kinds: [...], resolve, reject, timer }
    var lastScore = [0, 0];

    function emit(event, data) {
      (listeners[event] || []).forEach(function (fn) {
        try { fn(data); } catch (e) { /* one bad listener must not break the rest */ }
      });
    }

    function settle(kind, payload) {
      if (!waiting) return;
      if (waiting.kinds.indexOf(kind) === -1) return;
      var w = waiting;
      waiting = null;
      clearTimeout(w.timer);
      w.resolve(payload);
    }

    function fail(code) {
      if (!waiting) return;
      var w = waiting;
      waiting = null;
      clearTimeout(w.timer);
      var err = new Error(code);
      err.code = ERROR_MAP[code] || code;
      w.reject(err);
    }

    function expect(kinds, ms) {
      return new Promise(function (resolve, reject) {
        waiting = { kinds: kinds, resolve: resolve, reject: reject, timer: setTimeout(function () {
          waiting = null;
          var e = new Error('timeout');
          e.code = 'timeout';
          reject(e);
        }, ms || 12000) };
      });
    }

    // Map a server room message onto the shape mpui.js renders.
    function toRoom(msg) {
      if (!msg || !msg.code) return room;
      var players = (msg.players || []).map(function (p) {
        return {
          id: p.bot ? p.id : (p.code || p.id), // mpui compares ids with the friend code
          name: p.name,
          team: p.team,
          ready: !!p.ready,
          connected: !!p.connected,
          bot: !!p.bot,
        };
      });
      room = {
        code: msg.code,
        size: msg.teamSize || 2,
        bots: !!msg.bots,
        host: msg.host || null,
        inMatch: msg.phase && msg.phase !== 'lobby',
        players: players,
      };
      return room;
    }

    function wire() {
      client = new Ctor({
        url: opts.url || serverUrl(),
        name: opts.name || 'Player',
        pid: opts.pid,
        onWelcome: function (msg) {
          friendCode = msg.friendCode || friendCode;
          settle('hello', { code: friendCode });
        },
        onStatus: function (s) {
          if (s.status === 'reconnecting' || s.status === 'closed') {
            started = false;
            emit('down', s);
          } else if (s.status === 'ready') {
            emit('up', s);
          }
        },
        onRoom: function (m) {
          if (m.type === 'joined' || m.type === 'resumed') {
            if (m.friendCode) friendCode = m.friendCode;
            settle('joined', m);
            return;
          }
          if (m.type === 'state') {
            var before = room && room.code;
            toRoom(m);
            emit('room', room);
            if (before) settle('room', room);
            return;
          }
          if (m.type === 'left') {
            room = null;
            started = false;
          }
        },
        onEvent: function (e) {
          if (!e || !e.ev) return;
          if (e.ev === 'match_start') {
            started = true;
            if (room) room.inMatch = true;
            emit('start', { room: room });
            return;
          }
          if (e.ev === 'point') {
            lastScore = e.score.slice();
            emit('stats', { score: lastScore });
            return;
          }
          if (e.ev === 'match_end') {
            started = false;
            if (room) room.inMatch = false;
            emit('matchEnd', { score: e.score.slice() });
            return;
          }
          if (e.ev === 'invite') {
            emit('invite', { name: (e.from && e.from.name) || e.from.code, room: e.room, code: e.from && e.from.code });
            return;
          }
        },
        onQuality: function (q) {
          emit('stats', { ping: q.rtt, loss: q.loss });
        },
        onPresence: function (results) {
          lastPresence = results;
          settle('presence', results);
        },
        onInvited: function (m) {
          settle('invited', m);
        },
        onError: function (err) {
          var code = err && err.code;
          if (code === 'rate_limited') return; // transient; his UI shows nothing for it
          fail(code || 'unknown');
        },
      });
    }

    function connectIfNeeded() {
      if (client && client.status === 'ready') return Promise.resolve();
      if (!client) wire();
      return client.connect();
    }

    return {
      on: function (event, fn) {
        (listeners[event] = listeners[event] || []).push(fn);
      },

      hello: function (pid, name) {
        opts.pid = pid;
        opts.name = name;
        return connectIfNeeded().then(function () {
          if (friendCode) return { code: friendCode };
          return expect(['hello'], 15000);
        });
      },

      setName: function (name) {
        if (client) client.name = name;
      },

      presence: function (codes) {
        if (!client || client.status !== 'ready') {
          return Promise.resolve((codes || []).map(function (code) { return { code: code, online: false }; }));
        }
        var p = expect(['presence'], 8000);
        client.presence(codes);
        return p.catch(function () { return (codes || []).map(function (code) { return { code: code, online: false }; }); });
      },

      createRoom: function (cfg) {
        var p = expect(['room'], 15000); // the state arrives right after joined
        client.createRoom({ teamSize: cfg && cfg.size ? cfg.size : 2, bots: !!(cfg && cfg.bots) });
        return p.then(function () { return room; });
      },

      joinRoom: function (code) {
        var p = expect(['room'], 15000);
        client.joinRoom(code);
        return p.then(function () { return room; });
      },

      // setTeam(team) keeps the old behaviour; setTeam(team, slot) takes one exact slot.
      setTeam: function (team, slot) {
        var p = expect(['room'], 8000);
        var msg = { t: 'team', team: team };
        if (typeof slot === 'number') msg.slot = slot;
        client.send(msg);
        return p;
      },

      setReady: function (ready) {
        var p = expect(['room'], 8000);
        client.ready(!!ready);
        // The server only re-broadcasts when something changed; fall back to the
        // current room so the UI never sticks.
        return p.catch(function () { return room; });
      },

      setBots: function (on) {
        var p = expect(['room'], 8000);
        client.send({ t: 'bots', on: !!on });
        return p;
      },

      // There is no separate start message on the server: ready is the start.
      start: function () {
        var p = expect(['room'], 8000);
        client.ready(true);
        return p.catch(function () { return room; });
      },

      rematch: function () {
        var p = expect(['room'], 8000);
        client.ready(true);
        return p.catch(function () { return room; });
      },

      leave: function () {
        if (client) client.leave();
        room = null;
        started = false;
      },

      invite: function (code) {
        var p = expect(['invited'], 8000);
        client.invite(code);
        return p.then(function () { return 'delivered'; }, function (err) { return err.code; });
      },

      // Declining is local: the server only routes the invite, it does not track answers.
      declineInvite: function () {},

      reconnect: function () {
        if (!client) return Promise.resolve({ room: null });
        var done = client.status === 'ready' ? Promise.resolve() : client.connect();
        return done.then(function () { return { room: room }; }, function () { return { room: null }; });
      },

      isInMatch: function () { return started; },
      getClient: function () { return client; },
      friendCode: function () { return friendCode; },
      lastRoom: function () { return room; },
      lastPresence: function () { return lastPresence; },
      close: function () { if (client) client.close(); },
    };
  }

  globalThis.createSSAdapter = createSSAdapter;
  if (typeof window !== 'undefined') window.createSSAdapter = createSSAdapter;
})();
