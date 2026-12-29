// Signed session tokens: base64url(payload) + "." + base64url(HMAC-SHA256(payload)).
// The token is issued over HTTP before the WebSocket opens, so the socket itself is
// authenticated and a stranger cannot take a player slot by guessing a room code.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const enc = (buf) => Buffer.from(buf).toString('base64url');

export function createAuth({ secret, ttlSeconds }) {
  const key = secret && secret.length >= 16 ? secret : randomBytes(32).toString('hex');
  const ephemeral = !(secret && secret.length >= 16);

  function sign(payloadObj) {
    const payload = enc(JSON.stringify(payloadObj));
    const mac = createHmac('sha256', key).update(payload).digest('base64url');
    return `${payload}.${mac}`;
  }

  function issue({ name }) {
    const now = Math.floor(Date.now() / 1000);
    return {
      token: sign({ n: name, iat: now, exp: now + ttlSeconds, j: randomBytes(8).toString('hex') }),
      expiresAt: (now + ttlSeconds) * 1000,
    };
  }

  function verify(token) {
    if (typeof token !== 'string' || token.length > 2048) return { ok: false, reason: 'bad_token' };
    const dot = token.lastIndexOf('.');
    if (dot <= 0) return { ok: false, reason: 'bad_token' };
    const payload = token.slice(0, dot);
    const mac = token.slice(dot + 1);
    const expected = createHmac('sha256', key).update(payload).digest('base64url');
    const a = Buffer.from(mac);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: 'bad_signature' };
    let body;
    try {
      body = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      return { ok: false, reason: 'bad_payload' };
    }
    if (!body || typeof body.exp !== 'number') return { ok: false, reason: 'bad_payload' };
    if (body.exp * 1000 < Date.now()) return { ok: false, reason: 'expired' };
    const name = typeof body.n === 'string' ? body.n.slice(0, 24) : 'player';
    return { ok: true, name, issuedAt: body.iat * 1000 };
  }

  return { issue, verify, ephemeral, key };
}
