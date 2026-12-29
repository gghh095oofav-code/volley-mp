/* mp-ui.js: multiplayer UI layer + network adapter. Usage:
   MPUI.init({ net, onStart(cfg), onLeave() });  then MPUI.open()
   From the game: MPUI.setNet({ping, loss, score}), MPUI.matchEnd([blue, red]) */
(() => {
'use strict';
const ERR = { room_not_found: 'Room not found. Check the code.', room_full: 'This room is full.',
  match_started: 'That match has already started.', team_full: 'That team is full.',
  not_in_room: 'You are not in a room yet.', invite_self: 'You cannot invite yourself.',
  invite_offline: 'wo abhi online nahi hai', invite_busy: 'wo abhi match me hai', delivered: 'Invite delivered.' };
/* true = a team needs a human even when bots are on. The server must use the same rule. */
const STRICT_HUMANS = false;
const TEAMS = ['BLUE', 'RED'];
const load = (k, d) => { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} };
const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
const clean = s => s.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);

/* ---------- network adapter (STUB: replace method bodies, keep names and shapes) ----------
   room: {code,size,bots,host,inMatch,players:[{id,name,team,ready,connected}]}
   events: room, invite{name,room}, start{room}, stats{ping,loss,score}, matchEnd{score}, down, up */
function stubNet() {
  const on = {}, emit = (e, d) => (on[e] || []).forEach(f => f(d));
  let me = { id: '', name: '' }, room = null;
  const fail = c => Promise.reject(Object.assign(new Error(c), { code: c }));
  const push = () => { emit('room', room); return Promise.resolve(room); };
  const self = () => room.players.find(p => p.id === me.id);
  return {
    on(e, f) { (on[e] = on[e] || []).push(f); },
    hello(pid, name) { me = { id: clean(pid), name }; return Promise.resolve({ code: me.id }); },
    setName(name) { me.name = name; },
    presence(codes) { return Promise.resolve(codes.map((code, i) => ({ code, online: i % 3 !== 2, name: 'Player ' + code.slice(0, 3), room: i % 3 === 1 ? 'DEMO42' : null, inMatch: i % 3 === 1 }))); },
    createRoom({ size, bots }) { room = { code: clean(randomId()), size, bots, host: me.id, inMatch: false, players: [{ ...me, team: 0, ready: false, connected: true }] }; return push(); },
    joinRoom(code) {
      const bad = { AAAAAA: 'room_not_found', FULLLL: 'room_full', STARTD: 'match_started', TEAMFL: 'team_full' }[code];
      if (bad) return fail(bad);
      room = { code, size: 2, bots: true, host: 'HOST01', inMatch: false, players: [{ id: 'HOST01', name: 'Host', team: 0, ready: true, connected: true }, { ...me, team: 1, ready: false, connected: true }] };
      return push();
    },
    setTeam(team) { if (room.players.filter(p => p.team === team).length >= room.size) return fail('team_full'); self().team = team; return push(); },
    setReady(v) { self().ready = v; return push(); },
    setBots(v) { room.bots = v; return push(); },
    start() { room.inMatch = true; emit('start', { room }); emit('stats', { ping: 48, loss: 0, score: [0, 0] }); },
    rematch() { this.start(); },
    leave() { room = null; },
    invite(code) { return Promise.resolve(!room ? 'not_in_room' : code === me.id ? 'invite_self' : 'delivered'); },
    declineInvite() {},
    reconnect() { return Promise.resolve({ room }); },
    debug: { emit }
  };
}

/* ---------- UI ---------- */
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  Object.assign(el, props || {});
  for (const k of kids.flat(Infinity)) if (k !== null && k !== false && k !== undefined) el.append(k);
  return el;
}
const btn = (label, fn, props) => h('button', { textContent: label, onclick: fn, ...props });
const row = (...k) => h('div', { className: 'row' }, k);
const dot = c => h('span', { className: 'dot ' + (c || '') });

let net, opts, root, hud, over, toastEl, myCode = '', name = '', screen = 'lobby', room = null;
let size = 2, bots = true, error = '', invite = null, ended = null, presence = {}, friends = [];
let stats = { ping: 0, loss: 0, score: [0, 0] }, inMatch = false, offline = false, dc = null;
let lastAsk = 0, cursor = 0, toastT = 0, joinDraft = '', friendDraft = '';

function toast(t) { toastEl.textContent = t; toastEl.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => toastEl.hidden = true, 2600); }
function copy(t) {
  const old = () => { const a = h('textarea', { value: t }); document.body.append(a); a.select(); const ok = document.execCommand('copy'); a.remove(); toast(ok ? 'Copied' : 'Could not copy. Code: ' + t); };
  if (navigator.clipboard) navigator.clipboard.writeText(t).then(() => toast('Copied'), old); else old();
}
const go = s => { screen = s; error = ''; render(); askPresence(); };
const run = p => Promise.resolve(p).catch(e => { error = ERR[e.code] || 'Something went wrong. Try again.'; toast(error); render(); });
function join(code) {
  if (code.length !== 6) { error = 'Enter all 6 characters.'; return render(); }
  if (room) { net.leave(); room = null; }
  run(net.joinRoom(code).then(r => { room = r; go('room'); }));
}
function leave() {
  if (!offline) net.leave();
  room = null; ended = null; dc = null; inMatch = false; offline = false;
  over.hidden = hud.hidden = true; root.hidden = false; go('lobby');
  if (opts.onLeave) opts.onLeave();
}

const views = {
  lobby() {
    return [h('h1', { textContent: 'Skyline Spike' }),
      row(h('input', { value: name, maxLength: 14, ariaLabel: 'Your name', onchange: e => { name = e.target.value.trim() || 'Player'; save('ss-name', name); net.setName(name); } })),
      row(h('span', { textContent: 'Friend code' }), h('span', { className: 'code grow', textContent: myCode || '......' }), btn('Copy', () => copy(myCode), { disabled: !myCode })),
      row([2, 4].map(n => btn(n + 'v' + n, () => { size = n; render(); }, { className: size === n ? 'on' : '' }))),
      row(btn('Play vs AI', () => { offline = true; inMatch = true; root.hidden = true; opts.onStart({ offline: true, size, bots: true }); }, { className: 'go' }),
        btn('Play online', () => go(room ? 'room' : 'create')), btn('Enter room code', () => go('join')), btn('Friends', () => go('friends')))];
  },
  create() {
    return [h('h1', { textContent: 'Create room' }),
      row([2, 4].map(n => btn(n + 'v' + n, () => { size = n; render(); }, { className: size === n ? 'on' : '' })),
        btn('Bots: ' + (bots ? 'on' : 'off'), () => { bots = !bots; render(); })),
      row(btn('Create room', () => run(net.createRoom({ size, bots }).then(r => { room = r; go('room'); })), { className: 'go' }), btn('Back', () => go('lobby')))];
  },
  room() {
    if (!room) return views.create();
    const me = room.players.find(p => p.id === myCode), host = room.host === myCode;
    const count = t => room.players.filter(p => p.team === t).length;
    const ready = room.players.every(p => p.ready) && [0, 1].every(t => count(t) > 0 || (room.bots && !STRICT_HUMANS));
    let bot = 0;
    const team = t => {
      const list = room.players.filter(p => p.team === t);
      return h('div', { className: 'team' + (t ? ' red' : '') },
        row(h('span', { className: 'grow', textContent: TEAMS[t] }),
          me && me.team !== t && btn('Join ' + TEAMS[t], () => run(net.setTeam(t)), { disabled: list.length >= room.size || room.inMatch })),
        Array.from({ length: room.size }, (_, i) => {
          const p = list[i];
          if (!p) return row(dot(), h('span', { className: 'grow', textContent: room.bots ? 'Bot ' + (++bot) : 'Open slot' }));
          return row(dot(p.connected ? 'ok' : ''), h('span', { className: 'grow', textContent: p.name + (p.id === room.host ? ' (host)' : '') }),
            p.id === myCode ? btn(p.ready ? 'Ready ✓' : 'Ready', () => run(net.setReady(!p.ready)), { className: p.ready ? 'on' : '' })
              : h('span', { textContent: p.ready ? 'Ready' : 'Not ready' }));
        }));
    };
    return [h('h1', { textContent: room.size + 'v' + room.size + ' room' }),
      row(h('span', { className: 'code grow', textContent: room.code }), btn('Copy', () => copy(room.code)),
        btn('Bots: ' + (room.bots ? 'on' : 'off'), () => run(net.setBots(!room.bots)), { disabled: !host })),
      row(team(0), team(1)),
      row(btn('Start', () => run(net.start()), { className: 'go', disabled: !(host && ready) }), btn('Invite a friend', () => go('friends')),
        btn('Back', () => go('lobby')), btn('Leave room', leave))];
  },
  join() {
    return [h('h1', { textContent: 'Join room' }),
      row(h('input', { value: joinDraft, placeholder: '6-character code', maxLength: 6, oninput: e => e.target.value = joinDraft = clean(e.target.value) }),
        btn('Join', () => join(joinDraft), { className: 'go' })),
      h('div', { className: 'err', textContent: error }), row(btn('Back', () => go('lobby')))];
  },
  friends() {
    return [h('h1', { textContent: 'Friends' }),
      row(h('input', { value: friendDraft, placeholder: 'Friend code', maxLength: 6, oninput: e => e.target.value = friendDraft = clean(e.target.value) }),
        btn('Add friend', () => {
          if (friendDraft.length !== 6 || friendDraft === myCode || friends.some(f => f.code === friendDraft)) return toast('Enter a new 6-character friend code.');
          friends.push({ code: friendDraft, name: '' }); friendDraft = ''; save('ss-friends', friends); render(); askPresence();
        })),
      friends.length ? friends.map(f => {
        const s = presence[f.code] || {};
        const where = s.online ? (s.room ? (s.inMatch ? 'In match ' : 'In room ') + s.room : 'Online') : 'Offline';
        return row(dot(s.online ? (s.inMatch ? 'match' : 'ok') : ''), h('span', { className: 'grow', textContent: (s.name || f.name || f.code) + ' · ' + where }),
          btn('Invite', () => run(net.invite(f.code).then(r => toast(ERR[r] || r)))),
          btn('Remove', () => { friends = friends.filter(x => x !== f); save('ss-friends', friends); render(); }));
      }) : h('p', { textContent: 'No friends yet. Add one with their friend code.' }),
      row(btn('Back', () => go(room ? 'room' : 'lobby')))];
  }
};

function render() {
  if (!inMatch) {
    const typing = root.contains(document.activeElement) && document.activeElement.tagName === 'INPUT';
    if (!typing || root.dataset.screen !== screen) { root.dataset.screen = screen; root.replaceChildren(h('div', { className: 'w' }, views[screen]())); }
  }
  renderOver();
}
function renderHud() {
  hud.hidden = !inMatch || offline || !room;
  if (hud.hidden) return;
  const q = Math.max(0, 100 - stats.ping / 4 - stats.loss * 8);
  let bot = 0;
  const players = [0, 1].flatMap(t => {
    const list = room.players.filter(p => p.team === t);
    return Array.from({ length: room.size }, (_, i) => list[i] ? h('div', null, dot(list[i].connected ? 'ok' : ''), ' ' + TEAMS[t] + ' ' + list[i].name)
      : room.bots && h('div', { textContent: TEAMS[t] + ' Bot ' + (++bot) }));
  });
  const bar = h('i'); bar.style.width = q + '%'; bar.style.background = q > 66 ? '#38d67a' : q > 33 ? '#ffb52e' : '#ff5160';
  hud.replaceChildren(h('div', { className: 'score', textContent: 'BLUE ' + stats.score[0] + ' : ' + stats.score[1] + ' RED' }),
    h('div', { textContent: Math.round(stats.ping) + ' ms, ' + Math.round(stats.loss) + '% loss' }), h('div', { className: 'bar' }, bar), ...players.filter(Boolean));
}
function renderOver() {
  let body = null;
  if (dc) {
    body = dc.left > 0 ? [h('h1', { textContent: 'Connection lost' }), h('p', { textContent: 'Reconnecting: ' + dc.left + ' s left, attempt ' + dc.tries })]
      : [h('h1', { textContent: 'Match ended' }), row(btn('Leave', leave, { className: 'go' }))];
  } else if (invite) {
    const code = invite.room;
    body = [h('h1', { textContent: invite.name + ' invited you' }), h('p', { textContent: 'Room ' + code }),
      row(btn('Accept', () => { invite = null; over.hidden = true; if (inMatch) leave(); join(code); }, { className: 'go' }),
        btn('Decline', () => { net.declineInvite(code); invite = null; render(); }))];
  } else if (ended) {
    body = [h('h1', { textContent: 'Final score' }), h('h1', { textContent: 'BLUE ' + ended[0] + ' : ' + ended[1] + ' RED' }),
      row(btn('Rematch', e => { e.target.disabled = true; e.target.textContent = 'Waiting for others'; if (offline) { ended = null; render(); opts.onStart({ offline: true, size, bots: true }); } else net.rematch(); }, { className: 'go' }), btn('Leave', leave))];
  }
  over.hidden = !body;
  if (body) over.replaceChildren(h('div', { className: 'w' }, body));
}

/* at most one presence request every 3 s, 50 codes per request */
function askPresence() {
  if (screen !== 'friends' || inMatch || dc || !friends.length || Date.now() - lastAsk < 3000) return;
  lastAsk = Date.now();
  if (cursor >= friends.length) cursor = 0;
  const codes = friends.slice(cursor, cursor + 50).map(f => f.code); cursor += 50;
  net.presence(codes).then(list => {
    for (const s of list) { presence[s.code] = s; const f = friends.find(x => x.code === s.code); if (f && s.name) f.name = s.name; }
    save('ss-friends', friends); render();
  }).catch(() => {});
}

function lost() {
  if (dc || offline) return;
  presence = {}; invite = null;
  if (!room) { /* no room or match to lose: retry quietly so Play vs AI stays usable */
    render(); toast('Server unreachable. Retrying.');
    clearTimeout(lost.retry); lost.retry = setTimeout(() => net.hello(load('ss-pid'), name).then(r => { myCode = r.code; save('ss-code', myCode); render(); }, lost), 3000);
    return;
  }
  const d = dc = { until: Date.now() + 90000, left: 90, tries: 0, busy: false, next: 0 };
  d.timer = setInterval(() => {
    if (dc !== d) return clearInterval(d.timer);
    d.left = Math.max(0, Math.ceil((d.until - Date.now()) / 1000));
    if (!d.busy && Date.now() >= d.next) {
      d.busy = true; d.tries++; d.next = Date.now() + 3000;
      net.hello(load('ss-pid'), name).then(() => net.reconnect()).then(r => dc === d && back(r), () => {}).then(() => d.busy = false);
    }
    /* after 90 s the match is over, but keep reconnecting quietly */
    if (!d.left && inMatch) inMatch = 'over';
    renderOver();
  }, 500);
  renderOver();
}
function back(r) {
  const wasOver = inMatch === 'over';
  clearInterval(dc.timer); dc = null; lastAsk = 0;
  if (wasOver || (room && !(r && r.room))) { leave(); toast(wasOver ? 'Reconnected. The match had ended.' : 'The room was closed.'); }
  else { room = r && r.room; render(); askPresence(); }
}

function init(o) {
  opts = Object.assign({ onStart() {}, onLeave() {} }, o);
  net = opts.net || stubNet();
  let pid = load('ss-pid'); if (!pid) save('ss-pid', pid = randomId());
  name = load('ss-name', 'Player'); friends = load('ss-friends', []); myCode = load('ss-code', '');
  root = h('div', { id: 'mp', hidden: true }); hud = h('div', { id: 'mp-hud', hidden: true });
  over = h('div', { id: 'mp-over', hidden: true }); toastEl = h('div', { id: 'mp-toast', hidden: true });
  /* keep menu touches and typing away from the game's own controls */
  for (const el of [root, over]) for (const t of ['pointerdown', 'pointermove', 'pointerup', 'touchstart', 'touchmove', 'touchend', 'mousedown', 'keydown', 'keyup']) el.addEventListener(t, e => e.stopPropagation());
  document.body.append(root, hud, over, toastEl);
  net.on('room', r => { room = r; render(); renderHud(); });
  net.on('invite', i => { invite = i; renderOver(); });
  net.on('start', d => { room = d.room; inMatch = true; offline = false; ended = null; stats.score = [0, 0]; root.hidden = true; render(); renderHud(); opts.onStart({ offline: false, size: room.size, bots: room.bots, room }); });
  net.on('stats', s => { Object.assign(stats, s); renderHud(); });
  net.on('matchEnd', d => matchEnd(d.score));
  net.on('down', lost);
  net.on('up', () => { if (dc) dc.next = 0; });
  setInterval(askPresence, 500);
  net.hello(pid, name).then(r => { myCode = r.code; save('ss-code', myCode); render(); }, lost);
}
function matchEnd(score) { ended = score; renderOver(); }
window.MPUI = { init, stubNet, matchEnd,
  setNet(s) { Object.assign(stats, s); renderHud(); },
  open() { root.hidden = false; inMatch = false; render(); } };
})();
