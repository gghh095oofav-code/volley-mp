// Player identity and friend codes.
//
// There is no database on the free tier, so a friend code is derived, not stored:
//   friendCode = HMAC-SHA256(SERVER_SECRET, "friend:" + pid) -> 6 characters
// `pid` is a random key the client keeps on the device and sends in hello.
// Same pid + same secret => same code, across reconnects, deploys and restarts.
// If SERVER_SECRET is ever regenerated, every code changes; that is the one thing
// to preserve when moving the service.
import { createHmac, randomBytes } from 'node:crypto';

export const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 symbols, no I O 0 1
const PID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export function newPid() {
  return randomBytes(12).toString('hex');
}

export function validPid(pid) {
  return typeof pid === 'string' && PID_RE.test(pid);
}

export function deriveFriendCode(secret, pid) {
  const mac = createHmac('sha256', secret).update('friend:' + pid).digest();
  let out = '';
  for (let i = 0; i < 6; i++) out += CODE_ALPHABET[mac[i] % CODE_ALPHABET.length];
  return out;
}
