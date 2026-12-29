// Minimal RFC 6455 WebSocket server on top of node:http.
// Only what this game needs: text frames, fragmentation, ping/pong, close, payload caps.
// No dependencies, so the whole server runs from a bare node install.

import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP = { CONT: 0x0, TEXT: 0x1, BIN: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };

export function acceptKey(key) {
  return createHash('sha1').update(key + GUID).digest('base64');
}

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

export class WsConnection extends EventEmitter {
  constructor(socket, { maxPayload = 4096, maxBuffered = 262144, remote = '' } = {}) {
    super();
    this.socket = socket;
    this.maxPayload = maxPayload;
    this.maxBuffered = maxBuffered;
    this.remote = remote;
    this.buf = Buffer.alloc(0);
    this.frag = null;
    this.readyState = 'open';
    this.lastSeen = Date.now();
    this.closeSent = false;
    this.closeCode = null;
    this.bytesIn = 0;
    this.bytesOut = 0;
    this.data = {}; // per-connection scratch for the room layer
    socket.setNoDelay(true);
    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('error', () => this.terminate());
    socket.on('close', () => {
      this.readyState = 'closed';
      this.emit('close', this.closeCode);
    });
  }

  #onData(chunk) {
    this.lastSeen = Date.now();
    this.bytesIn += chunk.length;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;

    for (;;) {
      if (this.readyState !== 'open') return;
      if (this.buf.length < 2) return;
      const b0 = this.buf[0];
      const b1 = this.buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;

      if (b0 & 0x70) return this.#fail(1002, 'reserved bits set');
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        const big = this.buf.readBigUInt64BE(2);
        if (big > BigInt(this.maxPayload)) return this.#fail(1009, 'frame too large');
        len = Number(big);
        off = 10;
      }
      if (opcode >= 0x8) {
        if (!fin || len > 125) return this.#fail(1002, 'bad control frame');
      } else if (len > this.maxPayload) {
        return this.#fail(1009, 'payload too large');
      }
      if (!masked) return this.#fail(1002, 'client frame not masked');
      if (this.buf.length < off + 4 + len) return;

      const mask = this.buf.subarray(off, off + 4);
      const payload = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) payload[i] = this.buf[off + 4 + i] ^ mask[i & 3];
      this.buf = this.buf.subarray(off + 4 + len);

      if (opcode === OP.PING) {
        this.#write(OP.PONG, payload);
      } else if (opcode === OP.PONG) {
        this.emit('pong');
      } else if (opcode === OP.CLOSE) {
        this.closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        this.#write(OP.CLOSE, payload.subarray(0, Math.min(2, payload.length)));
        this.socket.end();
        this.readyState = 'closing';
        return;
      } else if (opcode === OP.TEXT || opcode === OP.BIN) {
        if (this.frag) return this.#fail(1002, 'nested fragment');
        if (fin) {
          this.emit('message', payload.toString('utf8'));
        } else {
          this.frag = { chunks: [payload], len: payload.length };
        }
      } else if (opcode === OP.CONT) {
        if (!this.frag) return this.#fail(1002, 'orphan continuation');
        this.frag.chunks.push(payload);
        this.frag.len += payload.length;
        if (this.frag.len > this.maxPayload) return this.#fail(1009, 'message too large');
        if (fin) {
          const text = Buffer.concat(this.frag.chunks).toString('utf8');
          this.frag = null;
          this.emit('message', text);
        }
      } else {
        return this.#fail(1002, 'unknown opcode');
      }
    }
  }

  #write(opcode, payload) {
    if (this.readyState !== 'open' && opcode !== OP.CLOSE) return false;
    const frame = encodeFrame(opcode, payload);
    this.bytesOut += frame.length;
    try {
      this.socket.write(frame);
      return true;
    } catch {
      this.terminate();
      return false;
    }
  }

  #fail(code, reason) {
    this.#close(code, reason);
  }

  #close(code, reason) {
    if (this.readyState !== 'open') return;
    this.closeSent = true;
    const body = Buffer.alloc(2 + Buffer.byteLength(reason || ''));
    body.writeUInt16BE(code, 0);
    if (reason) body.write(reason, 2);
    this.#write(OP.CLOSE, body);
    this.readyState = 'closing';
    this.socket.end();
  }

  // Returns false when the socket is backed up, so the caller can count a dropped frame
  // instead of letting a slow phone build an unbounded queue.
  send(text) {
    if (this.readyState !== 'open') return false;
    if (this.socket.writableLength > this.maxBuffered) return false;
    return this.#write(OP.TEXT, Buffer.from(text, 'utf8'));
  }

  ping() {
    this.#write(OP.PING, Buffer.alloc(0));
  }

  close(code = 1000, reason = '') {
    this.#close(code, reason);
  }

  terminate() {
    this.readyState = 'closed';
    try {
      this.socket.destroy();
    } catch {
      /* already gone */
    }
  }
}

// Attaches to an http.Server: validates the upgrade, writes the 101, hands back a connection.
export function attachWebSocket(server, { path = '/ws', maxPayload = 4096, maxBuffered = 262144, onConnection }) {
  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url, 'http://localhost');
    const key = req.headers['sec-websocket-key'];
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    if (url.pathname !== path || upgrade !== 'websocket' || !key) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (req.headers['sec-websocket-version'] !== '13') {
      socket.write('HTTP/1.1 426 Upgrade Required\r\nSec-WebSocket-Version: 13\r\n\r\n');
      socket.destroy();
      return;
    }
    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(key)}`,
    ];
    socket.write(headers.join('\r\n') + '\r\n\r\n');
    const remote = String(req.headers['x-forwarded-for'] || socket.remoteAddress || '').split(',')[0].trim();
    const conn = new WsConnection(socket, { maxPayload, maxBuffered, remote });
    conn.origin = req.headers.origin || '';
    onConnection(conn, req, url);
  });
}
