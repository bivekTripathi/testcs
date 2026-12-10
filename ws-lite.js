'use strict';
/* Minimal dependency-free WebSocket server (RFC 6455) exposing the subset of the `ws` API used by server.js. */
const crypto = require('crypto');
const { EventEmitter } = require('events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

class Socket extends EventEmitter {
  constructor(sock, maxPayload) {
    super();
    this.sock = sock;
    this.maxPayload = maxPayload;
    this.readyState = 1;
    this.buf = Buffer.alloc(0);
    this.frag = [];
    this.fragLen = 0;
    this.fragOp = 0;
    sock.setNoDelay(true);
    sock.on('data', d => this.onData(d));
    sock.on('close', () => this.finish());
    sock.on('error', () => this.finish());
  }

  finish() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }

  frame(op, payload) {
    const len = payload.length;
    let head;
    if (len < 126) head = Buffer.from([0x80 | op, len]);
    else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(len, 2); }
    else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
    return Buffer.concat([head, payload]);
  }

  write(buf) { if (this.readyState === 1 || this.readyState === 2) this.sock.write(buf); }
  send(data) { if (this.readyState !== 1) return; this.write(this.frame(1, Buffer.from(String(data), 'utf8'))); }
  ping() { if (this.readyState === 1) this.write(this.frame(9, Buffer.alloc(0))); }

  close(code, reason) {
    if (this.readyState !== 1) return;
    const r = Buffer.from(String(reason || ''), 'utf8').slice(0, 100);
    const p = Buffer.alloc(2 + r.length);
    p.writeUInt16BE(code || 1000, 0); r.copy(p, 2);
    this.write(this.frame(8, p));
    this.readyState = 2;
    setTimeout(() => this.sock.destroy(), 1000).unref();
  }

  terminate() { this.readyState = 2; this.sock.destroy(); }

  onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = !!(b[0] & 0x80), op = b[0] & 0x0f, masked = !!(b[1] & 0x80);
      let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; const big = b.readBigUInt64BE(2); if (big > BigInt(this.maxPayload)) return this.fail(1009); len = Number(big); off = 10; }
      if (!masked) return this.fail(1002);
      if (len > this.maxPayload) return this.fail(1009);
      if (b.length < off + 4 + len) return;
      const mask = b.slice(off, off + 4);
      const payload = Buffer.from(b.slice(off + 4, off + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      this.buf = b.slice(off + 4 + len);
      this.handle(fin, op, payload);
      if (this.readyState > 2) return;
    }
  }

  fail(code) { this.close(code); this.buf = Buffer.alloc(0); }

  handle(fin, op, payload) {
    if (op === 8) { this.close(1000); this.sock.end(); return; }
    if (op === 9) { this.write(this.frame(10, payload)); return; }
    if (op === 10) { this.emit('pong'); return; }
    if (op === 1 || op === 2) { this.frag = [payload]; this.fragLen = payload.length; this.fragOp = op; }
    else if (op === 0) {
      this.frag.push(payload); this.fragLen += payload.length;
      if (this.fragLen > this.maxPayload) return this.fail(1009);
    } else return this.fail(1002);
    if (fin) {
      const full = Buffer.concat(this.frag);
      this.frag = []; this.fragLen = 0;
      this.emit('message', full, this.fragOp === 2);
    }
  }
}

class WebSocketServer extends EventEmitter {
  constructor({ server, maxPayload }) {
    super();
    this.clients = new Set();
    this.maxPayload = maxPayload || 1 << 20;
    server.on('upgrade', (req, sock) => {
      const key = req.headers['sec-websocket-key'];
      if (!key || String(req.headers.upgrade).toLowerCase() !== 'websocket') { sock.destroy(); return; }
      const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
      sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
      const ws = new Socket(sock, this.maxPayload);
      this.clients.add(ws);
      ws.on('close', () => this.clients.delete(ws));
      this.emit('connection', ws, req);
    });
  }
}

module.exports = { WebSocketServer };
