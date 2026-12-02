#!/usr/bin/env node
/**
 * PHANTOM-BOX Local WebSocket-to-TCP Bridge (Zero Dependencies — Node.js stdlib only).
 *
 * Listens on ws://127.0.0.1:8765 (configurable via --port / BRIDGE_PORT), accepts a
 * connect request { host, port }, and relays raw hex frames both ways between the
 * PHANTOM-BOX web app and a real TCP protocol device.
 *
 * Features:
 *   - Dependency-free RFC 6455 WebSocket server (handles 7/16/64-bit lengths, masking,
 *     fragmented frames, ping/pong, close).
 *   - Localhost-only bind (127.0.0.1) with host/port validation and frame size caps.
 *   - Supports connect, send, reset (close + reopen TCP), fresh_exchange (isolated
 *     fresh TCP connection for the Referee), and close.
 *   - Logs every TX/RX frame with UTC timestamp to stdout (and optional --log file).
 *   - Health endpoint at GET http://127.0.0.1:8765/health.
 *
 * Usage:
 *   node bridge/bridge.mjs [--port 8765] [--log bridge.jsonl] [--allow-any-host]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import process from 'node:process';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_PAYLOAD_BYTES = 64 * 1024;
const MAX_TCP_FRAME_BYTES = 64 * 1024;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8765;
const DEFAULT_READ_TIMEOUT_MS = 3000;
const DEFAULT_IDLE_MS = 120;

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const opts = {
    bindHost: DEFAULT_HOST,
    bindPort: Number(process.env.BRIDGE_PORT || DEFAULT_PORT),
    logFile: process.env.BRIDGE_LOG_FILE || '',
    allowAnyHost: process.env.BRIDGE_ALLOW_ANY_HOST === '1',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port' && argv[i + 1]) {
      opts.bindPort = Number(argv[++i]);
    } else if (arg === '--log' && argv[i + 1]) {
      opts.logFile = argv[++i];
    } else if (arg === '--allow-any-host') {
      opts.allowAnyHost = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node bridge/bridge.mjs [--port 8765] [--log frames.jsonl] [--allow-any-host]'
      );
      process.exit(0);
    }
  }
  if (!Number.isInteger(opts.bindPort) || opts.bindPort < 1 || opts.bindPort > 65535) {
    throw new Error(`Invalid bind port: ${opts.bindPort}`);
  }
  return opts;
}

// ---------------------------------------------------------------------------
// Logging & Hex Utilities
// ---------------------------------------------------------------------------
function createLogger(logFile) {
  const stream = logFile ? fs.createWriteStream(logFile, { flags: 'a' }) : null;
  return {
    info(event, fields = {}) {
      const entry = { ts: new Date().toISOString(), event, ...fields };
      const summary = Object.entries(fields)
        .map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`)
        .join(' ');
      console.log(`[bridge ${entry.ts}] ${event}${summary ? ' ' + summary : ''}`);
      if (stream) {
        stream.write(JSON.stringify(entry) + '\n');
      }
    },
    close() {
      if (stream) stream.end();
    },
  };
}

function bytesToHex(buf) {
  if (!buf || buf.length === 0) return '';
  const parts = new Array(buf.length);
  for (let i = 0; i < buf.length; i++) {
    parts[i] = buf[i].toString(16).toUpperCase().padStart(2, '0');
  }
  return parts.join(' ');
}

function parseHexInput(input) {
  if (Array.isArray(input)) {
    const out = Buffer.alloc(input.length);
    for (let i = 0; i < input.length; i++) {
      const v = Number(input[i]);
      if (!Number.isInteger(v) || v < 0 || v > 255) {
        throw new Error(`Invalid byte value at index ${i}: ${input[i]}`);
      }
      out[i] = v;
    }
    return out;
  }
  if (typeof input !== 'string') {
    throw new Error('Frame payload must be a hex string or byte array.');
  }
  const cleaned = input.replace(/0x/gi, ' ').trim();
  if (!cleaned) return Buffer.alloc(0);
  const tokens = cleaned.split(/[\s,:-]+/).filter(Boolean);
  const bytes = [];
  for (const tok of tokens) {
    if (!/^[0-9a-fA-F]+$/.test(tok) || tok.length % 2 !== 0) {
      throw new Error(`Invalid hex token "${tok}".`);
    }
    for (let i = 0; i < tok.length; i += 2) {
      bytes.push(parseInt(tok.slice(i, i + 2), 16));
    }
  }
  if (bytes.length > MAX_TCP_FRAME_BYTES) {
    throw new Error(`Frame exceeds ${MAX_TCP_FRAME_BYTES} byte limit.`);
  }
  return Buffer.from(bytes);
}

// ---------------------------------------------------------------------------
// Target Host & Port Validation
// ---------------------------------------------------------------------------
function isLocalOrPrivateHost(host) {
  const h = host.toLowerCase();
  if (h === 'localhost' || h === '::1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  const m172 = /^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(h);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

function validateTarget(host, port, allowAnyHost) {
  if (typeof host !== 'string' || !host.trim() || host.length > 253) {
    throw new Error('Target host must be a non-empty hostname or IP address.');
  }
  const cleanHost = host.trim();
  if (/[\s/\\@#?]/.test(cleanHost)) {
    throw new Error(`Invalid characters in target host "${cleanHost}".`);
  }
  if (!allowAnyHost && !isLocalOrPrivateHost(cleanHost)) {
    throw new Error(
      `Target host "${cleanHost}" blocked by default local/LAN policy. Start bridge with --allow-any-host to override.`
    );
  }
  const numericPort = Number(port);
  if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
    throw new Error(`Target port must be an integer between 1 and 65535 (got ${port}).`);
  }
  return { host: cleanHost, port: numericPort };
}

function clampTimeout(ms, fallback = DEFAULT_READ_TIMEOUT_MS) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(100, Math.min(15000, Math.round(n)));
}

// ---------------------------------------------------------------------------
// Dependency-Free RFC 6455 WebSocket Framer
// ---------------------------------------------------------------------------
function encodeWsFrame(payloadBuf, opcode = 0x01) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

class WsConnection {
  constructor(socket, onMessage, onClose) {
    this.socket = socket;
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.closed = false;

    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._handleClose());
    socket.on('error', () => this._handleClose());
  }

  sendJson(obj) {
    if (this.closed || this.socket.destroyed) return;
    const payload = Buffer.from(JSON.stringify(obj), 'utf8');
    this.socket.write(encodeWsFrame(payload, 0x01));
  }

  close(code = 1000, reason = '') {
    if (this.closed) return;
    this.closed = true;
    try {
      const reasonBuf = Buffer.from(reason, 'utf8');
      const body = Buffer.alloc(2 + reasonBuf.length);
      body.writeUInt16BE(code, 0);
      reasonBuf.copy(body, 2);
      this.socket.write(encodeWsFrame(body, 0x08));
    } catch {
      // ignore write error on closing socket
    }
    this.socket.end();
    this.onClose();
  }

  _handleClose() {
    if (this.closed) return;
    this.closed = true;
    this.onClose();
  }

  _onData(chunk) {
    if (this.closed) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    if (this.buffer.length > MAX_WS_PAYLOAD_BYTES * 2) {
      this.close(1009, 'Frame too large');
      return;
    }

    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_WS_PAYLOAD_BYTES)) {
          this.close(1009, 'Message too big');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_WS_PAYLOAD_BYTES) {
        this.close(1009, 'Message too big');
        return;
      }

      const maskBytes = masked ? 4 : 0;
      const totalFrameLen = offset + maskBytes + payloadLen;
      if (this.buffer.length < totalFrameLen) return;

      let payload = Buffer.from(
        this.buffer.subarray(offset + maskBytes, totalFrameLen)
      );
      if (masked) {
        const mask = this.buffer.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= mask[i & 3];
        }
      }

      this.buffer = this.buffer.subarray(totalFrameLen);

      if (opcode === 0x08) {
        // Close
        this.close(1000, 'Client closed');
        return;
      }
      if (opcode === 0x09) {
        // Ping -> Pong
        if (!this.socket.destroyed) {
          this.socket.write(encodeWsFrame(payload, 0x0a));
        }
        continue;
      }
      if (opcode === 0x0a) {
        // Pong
        continue;
      }

      if (opcode === 0x01 || opcode === 0x02 || opcode === 0x00) {
        this.fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragments);
          this.fragments = [];
          try {
            this.onMessage(full.toString('utf8'));
          } catch (err) {
            this.sendJson({
              type: 'error',
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Raw TCP Target Session with Adaptive Framing & Clean Reset
// ---------------------------------------------------------------------------
function openTcpSocket(host, port, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port });
    sock.setNoDelay(true);
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(new Error(`TCP connect to ${host}:${port} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    sock.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(sock);
    });

    sock.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`TCP connect to ${host}:${port} failed: ${err.message}`));
    });
  });
}

/**
 * Sends one raw frame on an open TCP socket and reads one response frame.
 * Framing modes:
 *   - "mbap": waits for 7-byte MBAP header + (length - 1) PDU bytes (exact Modbus TCP).
 *   - "auto": if response starts with a valid MBAP header (proto=0x0000, length 2..260),
 *             completes immediately at 6+length bytes; otherwise collects bytes until
 *             idleMs quiet window, peer close, or readTimeoutMs deadline.
 *   - "idle": collects bytes until idleMs quiet window, peer close, or deadline.
 */
function exchangeSingleFrame(sock, txBuf, { readTimeoutMs = DEFAULT_READ_TIMEOUT_MS, framing = 'auto', idleMs = DEFAULT_IDLE_MS } = {}) {
  return new Promise((resolve, reject) => {
    if (!sock || sock.destroyed) {
      reject(new Error('TCP socket is not connected.'));
      return;
    }

    const startedAt = Date.now();
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    let closedByPeer = false;
    let idleTimer = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      if (idleTimer) clearTimeout(idleTimer);
      sock.off('data', onData);
      sock.off('close', onClose);
      sock.off('end', onEnd);
      sock.off('error', onError);
      const rxBuf = chunks.length > 0 ? Buffer.concat(chunks, totalBytes) : Buffer.alloc(0);
      resolve({
        rxBuf,
        durationMs: Math.max(0, Date.now() - startedAt),
        closedByPeer,
      });
    };

    const checkFrameComplete = () => {
      if (totalBytes === 0) return false;
      if (totalBytes >= MAX_TCP_FRAME_BYTES) return true;

      if (framing === 'mbap' || framing === 'auto') {
        const combined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
        if (combined.length >= 7) {
          const protoId = combined.readUInt16BE(2);
          const lengthField = combined.readUInt16BE(4);
          if (framing === 'mbap') {
            if (lengthField >= 2 && lengthField <= 260 && combined.length >= 6 + lengthField) {
              return true;
            }
          } else if (protoId === 0x0000 && lengthField >= 2 && lengthField <= 260) {
            if (combined.length >= 6 + lengthField) {
              return true;
            }
            // Wait for remaining length-prefixed bytes before triggering idle timer
            return false;
          }
        } else if (framing === 'mbap') {
          return false;
        }
      }

      // Schedule short idle flush for arbitrary non-MBAP binary protocols
      if (framing !== 'mbap') {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(finish, idleMs);
      }
      return false;
    };

    const onData = (chunk) => {
      chunks.push(chunk);
      totalBytes += chunk.length;
      if (checkFrameComplete()) {
        finish();
      }
    };

    const onEnd = () => {
      closedByPeer = true;
      finish();
    };

    const onClose = () => {
      closedByPeer = true;
      finish();
    };

    const onError = () => {
      closedByPeer = true;
      finish();
    };

    const deadlineTimer = setTimeout(finish, clampTimeout(readTimeoutMs));

    sock.on('data', onData);
    sock.once('end', onEnd);
    sock.once('close', onClose);
    sock.once('error', onError);

    sock.write(txBuf, (err) => {
      if (err) {
        closedByPeer = true;
        finish();
      }
    });
  });
}

class BridgeSession {
  constructor(sessionId, ws, logger, allowAnyHost) {
    this.sessionId = sessionId;
    this.ws = ws;
    this.logger = logger;
    this.allowAnyHost = allowAnyHost;
    this.target = null; // { host, port, readTimeoutMs, framing }
    this.tcp = null;
    this.queue = Promise.resolve();
  }

  enqueue(rawText) {
    this.queue = this.queue
      .then(() => this._handleMessage(rawText))
      .catch((err) => {
        this.ws.sendJson({
          type: 'error',
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  closeTcp() {
    if (this.tcp) {
      try {
        this.tcp.destroy();
      } catch {
        // ignore
      }
      this.tcp = null;
    }
  }

  destroy() {
    this.closeTcp();
  }

  async _handleMessage(rawText) {
    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch {
      this.ws.sendJson({ type: 'error', error: 'Invalid JSON message.' });
      return;
    }

    const id = msg.id ?? null;
    const type = String(msg.type || '');

    try {
      if (type === 'ping') {
        this.ws.sendJson({ type: 'pong', id, ts: new Date().toISOString() });
        return;
      }

      if (type === 'connect') {
        const { host, port } = validateTarget(msg.host, msg.port, this.allowAnyHost);
        const readTimeoutMs = clampTimeout(msg.readTimeoutMs, DEFAULT_READ_TIMEOUT_MS);
        const framing = msg.framing === 'mbap' || msg.framing === 'idle' ? msg.framing : 'auto';
        this.closeTcp();
        this.tcp = await openTcpSocket(host, port, 5000);
        this.tcp.on('close', () => {
          this.tcp = null;
        });
        this.target = { host, port, readTimeoutMs, framing };
        this.logger.info('CONNECT', {
          session: this.sessionId,
          target: `${host}:${port}`,
          framing,
        });
        this.ws.sendJson({
          type: 'connected',
          id,
          host,
          port,
          readTimeoutMs,
          framing,
        });
        return;
      }

      if (type === 'reset') {
        if (!this.target) {
          throw new Error('Cannot reset before connecting to a target device.');
        }
        this.closeTcp();
        this.tcp = await openTcpSocket(this.target.host, this.target.port, 5000);
        this.tcp.on('close', () => {
          this.tcp = null;
        });
        this.logger.info('RESET', {
          session: this.sessionId,
          target: `${this.target.host}:${this.target.port}`,
        });
        this.ws.sendJson({
          type: 'reset_ok',
          id,
          host: this.target.host,
          port: this.target.port,
        });
        return;
      }

      if (type === 'send') {
        if (!this.target) {
          throw new Error('No target connected. Send { type: "connect", host, port } first.');
        }
        const txBuf = parseHexInput(msg.bytes ?? msg.hex ?? '');
        const readTimeoutMs = clampTimeout(msg.readTimeoutMs, this.target.readTimeoutMs);
        const framing =
          msg.framing === 'mbap' || msg.framing === 'idle' || msg.framing === 'auto'
            ? msg.framing
            : this.target.framing;

        // Reconnect transparently if the target previously dropped the socket (matches live_llm_modbus.py)
        let reconnected = false;
        if (!this.tcp || this.tcp.destroyed) {
          this.tcp = await openTcpSocket(this.target.host, this.target.port, 5000);
          this.tcp.on('close', () => {
            this.tcp = null;
          });
          reconnected = true;
        }

        const { rxBuf, durationMs, closedByPeer } = await exchangeSingleFrame(this.tcp, txBuf, {
          readTimeoutMs,
          framing,
        });
        if (closedByPeer) {
          this.closeTcp();
        }

        const txHex = bytesToHex(txBuf);
        const rxHex = bytesToHex(rxBuf);
        this.logger.info('FRAME', {
          session: this.sessionId,
          target: `${this.target.host}:${this.target.port}`,
          tx: txHex || '(empty)',
          rx: rxHex || '(no response)',
          ms: durationMs,
          closedByPeer,
          reconnected,
        });

        this.ws.sendJson({
          type: 'rx',
          id,
          txHex,
          rxHex,
          rxBytes: Array.from(rxBuf),
          durationMs,
          closedByPeer,
          reconnected,
        });
        return;
      }

      if (type === 'fresh_exchange') {
        const hostVal = msg.host ?? this.target?.host;
        const portVal = msg.port ?? this.target?.port;
        const { host, port } = validateTarget(hostVal, portVal, this.allowAnyHost);
        const readTimeoutMs = clampTimeout(msg.readTimeoutMs, 5000);
        const framing =
          msg.framing === 'mbap' || msg.framing === 'idle' || msg.framing === 'auto'
            ? msg.framing
            : this.target?.framing ?? 'auto';
        const rawFrames = Array.isArray(msg.frames) ? msg.frames : [];
        if (rawFrames.length === 0 || rawFrames.length > 16) {
          throw new Error('fresh_exchange requires between 1 and 16 frames.');
        }

        const freshSock = await openTcpSocket(host, port, 5000);
        const exchanges = [];
        try {
          for (const f of rawFrames) {
            const txBuf = parseHexInput(f);
            const { rxBuf, durationMs, closedByPeer } = await exchangeSingleFrame(
              freshSock,
              txBuf,
              { readTimeoutMs, framing }
            );
            const txHex = bytesToHex(txBuf);
            const rxHex = bytesToHex(rxBuf);
            this.logger.info('REFEREE_FRAME', {
              session: this.sessionId,
              target: `${host}:${port}`,
              tx: txHex || '(empty)',
              rx: rxHex || '(no response)',
              ms: durationMs,
              closedByPeer,
            });
            exchanges.push({
              txHex,
              rxHex,
              rxBytes: Array.from(rxBuf),
              durationMs,
              closedByPeer,
            });
            if (closedByPeer) break;
          }
        } finally {
          try {
            freshSock.destroy();
          } catch {
            // ignore
          }
        }

        this.ws.sendJson({
          type: 'fresh_exchange_result',
          id,
          host,
          port,
          exchanges,
        });
        return;
      }

      if (type === 'close') {
        this.closeTcp();
        this.target = null;
        this.ws.sendJson({ type: 'closed', id });
        return;
      }

      throw new Error(`Unknown bridge command "${type}".`);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.info('ERROR', { session: this.sessionId, type, error: message });
      this.ws.sendJson({ type: 'error', id, error: message });
    }
  }
}

// ---------------------------------------------------------------------------
// Server Bootstrap
// ---------------------------------------------------------------------------
export function startBridgeServer(options = {}) {
  const bindHost = options.bindHost || DEFAULT_HOST;
  const bindPort = options.bindPort ?? DEFAULT_PORT;
  const allowAnyHost = Boolean(options.allowAnyHost);
  const logger = createLogger(options.logFile || '');
  const sessions = new Set();
  let nextSessionId = 1;

  const server = http.createServer((req, res) => {
    if (req.url === '/health') {
      const body = JSON.stringify({
        ok: true,
        service: 'phantom-box-bridge',
        wsUrl: `ws://${bindHost}:${bindPort}`,
        activeSessions: sessions.size,
      });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(body);
      return;
    }
    res.writeHead(426, { 'Content-Type': 'text/plain' });
    res.end('PHANTOM-BOX Bridge: connect via WebSocket (ws://127.0.0.1:8765)');
  });

  server.on('upgrade', (req, socket) => {
    const upgradeHeader = String(req.headers.upgrade || '').toLowerCase();
    const wsKey = req.headers['sec-websocket-key'];
    if (upgradeHeader !== 'websocket' || typeof wsKey !== 'string' || !wsKey.trim()) {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = crypto
      .createHash('sha1')
      .update(wsKey.trim() + WS_GUID)
      .digest('base64');

    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n',
      ].join('\r\n')
    );

    const sid = `S${nextSessionId++}`;
    let session = null;
    const ws = new WsConnection(
      socket,
      (text) => session?.enqueue(text),
      () => {
        if (session) {
          session.destroy();
          sessions.delete(session);
          logger.info('WS_CLOSE', { session: sid });
        }
      }
    );
    session = new BridgeSession(sid, ws, logger, allowAnyHost);
    sessions.add(session);
    logger.info('WS_OPEN', { session: sid, origin: req.headers.origin || 'none' });
    ws.sendJson({
      type: 'hello',
      service: 'phantom-box-bridge',
      version: '1.0.0',
      sessionId: sid,
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(bindPort, bindHost, () => {
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : bindPort;
      logger.info('LISTEN', { url: `ws://${bindHost}:${actualPort}` });
      resolve({
        server,
        port: actualPort,
        close: () =>
          new Promise((done) => {
            for (const s of sessions) s.destroy();
            sessions.clear();
            logger.close();
            server.close(() => done());
          }),
      });
    });
  });
}

// Run as CLI entrypoint when invoked directly
const isMain =
  process.argv[1] &&
  (process.argv[1].endsWith('/bridge.mjs') ||
    process.argv[1].endsWith('\\bridge.mjs') ||
    process.argv[1] === 'bridge.mjs');

if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  startBridgeServer(opts)
    .then((handle) => {
      const shutdown = async () => {
        await handle.close();
        process.exit(0);
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error(`[bridge] Fatal error: ${err instanceof Error ? err.message : err}`);
      process.exit(1);
    });
}
