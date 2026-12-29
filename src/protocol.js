// Message validation. Every field is type- and range-checked before it reaches the
// simulation, so a malformed or hostile client cannot move the ball or the score.

export const PROTOCOL_VERSION = 1;

const ACTIONS = new Set(['serve', 'bump', 'set', 'spike', 'tip', 'block']);

function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function isAxis(v) {
  return isNum(v) && v >= -1 && v <= 1;
}

export function parseClientMessage(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return { ok: false, error: 'empty' };
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'bad_json' };
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return { ok: false, error: 'bad_shape' };
  const t = msg.t;
  if (typeof t !== 'string' || t.length > 16) return { ok: false, error: 'bad_type' };

  switch (t) {
    case 'hello': {
      if (typeof msg.token !== 'string' || msg.token.length > 2048) return { ok: false, error: 'bad_token' };
      if (msg.protocol !== undefined && msg.protocol !== PROTOCOL_VERSION) return { ok: false, error: 'bad_protocol' };
      const name = typeof msg.name === 'string' ? msg.name.slice(0, 24) : undefined;
      let pid;
      if (msg.pid !== undefined && msg.pid !== null) {
        if (typeof msg.pid !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(msg.pid)) return { ok: false, error: 'bad_pid' };
        pid = msg.pid;
      }
      return { ok: true, msg: { t, token: msg.token, name, pid } };
    }
    case 'create': {
      const teamSize = msg.teamSize === undefined ? undefined : Number(msg.teamSize);
      if (teamSize !== undefined && (!Number.isInteger(teamSize) || teamSize < 1 || teamSize > 4)) {
        return { ok: false, error: 'bad_team_size' };
      }
      return { ok: true, msg: { t, teamSize, bots: msg.bots === true } };
    }
    case 'join': {
      if (typeof msg.code !== 'string' || !/^[A-Z0-9]{6}$/.test(msg.code)) return { ok: false, error: 'bad_code' };
      return { ok: true, msg: { t, code: msg.code } };
    }
    case 'resume': {
      if (typeof msg.code !== 'string' || !/^[A-Z0-9]{6}$/.test(msg.code)) return { ok: false, error: 'bad_code' };
      if (typeof msg.playerId !== 'string' || msg.playerId.length > 40) return { ok: false, error: 'bad_player' };
      if (typeof msg.resumeToken !== 'string' || msg.resumeToken.length > 80) return { ok: false, error: 'bad_token' };
      return { ok: true, msg: { t, code: msg.code, playerId: msg.playerId, resumeToken: msg.resumeToken } };
    }
    case 'presence': {
      if (!Array.isArray(msg.codes) || msg.codes.length > 50) return { ok: false, error: 'bad_codes' };
      const codes = [];
      for (const c of msg.codes) {
        if (typeof c !== 'string' || !/^[A-Z0-9]{6}$/.test(c)) return { ok: false, error: 'bad_codes' };
        codes.push(c);
      }
      return { ok: true, msg: { t, codes } };
    }
    case 'invite': {
      if (typeof msg.code !== 'string' || !/^[A-Z0-9]{6}$/.test(msg.code)) return { ok: false, error: 'bad_code' };
      return { ok: true, msg: { t, code: msg.code } };
    }
    case 'bots': {
      if (typeof msg.on !== 'boolean') return { ok: false, error: 'bad_bots' };
      return { ok: true, msg: { t, on: msg.on } };
    }
    case 'team': {
      const team = Number(msg.team);
      if (team !== 0 && team !== 1) return { ok: false, error: 'bad_team' };
      // Optional: take one specific slot on that side. Omitted = the server picks.
      let slot;
      if (msg.slot !== undefined && msg.slot !== null) {
        const n = Number(msg.slot);
        if (!Number.isInteger(n) || n < 0 || n > 3) return { ok: false, error: 'bad_slot' };
        slot = n;
      }
      return { ok: true, msg: { t, team, slot } };
    }
    case 'ready':
      return { ok: true, msg: { t, ready: msg.ready !== false } };
    case 'i': {
      if (!Number.isInteger(msg.seq) || msg.seq < 0 || msg.seq > 1e9) return { ok: false, error: 'bad_seq' };
      if (!isAxis(msg.mx) || !isAxis(msg.mz)) return { ok: false, error: 'bad_move' };
      const act = msg.a === undefined || msg.a === null ? null : String(msg.a);
      if (act !== null && !ACTIONS.has(act)) return { ok: false, error: 'bad_action' };
      if (msg.j !== undefined && typeof msg.j !== 'boolean') return { ok: false, error: 'bad_jump' };
      return { ok: true, msg: { t, seq: msg.seq, mx: msg.mx, mz: msg.mz, j: msg.j === true, a: act } };
    }
    case 'ping': {
      if (!isNum(msg.ts)) return { ok: false, error: 'bad_ts' };
      return { ok: true, msg: { t, ts: msg.ts } };
    }
    case 'leave':
      return { ok: true, msg: { t } };
    case 'chat': {
      if (typeof msg.text !== 'string' || msg.text.length > 120) return { ok: false, error: 'bad_chat' };
      return { ok: true, msg: { t, text: msg.text.slice(0, 120) } };
    }
    default:
      return { ok: false, error: 'unknown_type' };
  }
}

export function errorMessage(code, message) {
  return JSON.stringify({ t: 'error', code, message });
}
