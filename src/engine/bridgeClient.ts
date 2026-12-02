/**
 * WebSocket-to-TCP Bridge Client for PHANTOM-BOX Real-Device Mode.
 * Works identically in modern browsers and Node.js 22+ (native global WebSocket).
 *
 * Talks to bridge/bridge.mjs (default ws://127.0.0.1:8765) to:
 *  - open and manage a raw TCP connection to any local/LAN protocol device
 *  - send hex frames and receive raw RX bytes + timing + peer-close flags
 *  - reset/reconnect the TCP socket mid-discovery
 *  - recover and resume the WebSocket + TCP session after a dropped connection
 *  - run isolated fresh-connection exchanges for the post-commit Referee
 */

import { bytesToHex } from './crypto';

export type BridgeFramingMode = 'auto' | 'mbap' | 'idle';

export interface BridgeTargetConfig {
  bridgeUrl: string;
  host: string;
  port: number;
  readTimeoutMs: number;
  framing: BridgeFramingMode;
}

export interface BridgeExchangeResult {
  txHex: string;
  rxHex: string;
  rxBytes: number[];
  durationMs: number;
  closedByPeer: boolean;
  reconnected?: boolean;
}

export interface BridgeConnectInfo {
  host: string;
  port: number;
  readTimeoutMs: number;
  framing: BridgeFramingMode;
  latencyMs: number;
}

export class BridgeError extends Error {
  public readonly code:
    | 'BRIDGE_UNREACHABLE'
    | 'BRIDGE_CLOSED'
    | 'BRIDGE_TIMEOUT'
    | 'BRIDGE_PROTOCOL_ERROR'
    | 'TARGET_ERROR';

  constructor(
    code:
      | 'BRIDGE_UNREACHABLE'
      | 'BRIDGE_CLOSED'
      | 'BRIDGE_TIMEOUT'
      | 'BRIDGE_PROTOCOL_ERROR'
      | 'TARGET_ERROR',
    message: string
  ) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
  }
}

export function isRecoverableBridgeError(err: unknown): boolean {
  if (err instanceof BridgeError) {
    return (
      err.code === 'BRIDGE_CLOSED' ||
      err.code === 'BRIDGE_UNREACHABLE' ||
      err.code === 'BRIDGE_TIMEOUT' ||
      (err.code === 'TARGET_ERROR' &&
        /not connected|reset|closed|broken pipe|timed out|ECONNRESET|EPIPE|ECONNREFUSED/i.test(
          err.message
        ))
    );
  }
  if (err instanceof Error) {
    return /not connected|closed|reset|dropped|timed out|ECONNRESET|EPIPE/i.test(err.message);
  }
  return false;
}

interface PendingRequest {
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class BridgeSocketClient {
  private ws: WebSocket | null = null;
  private bridgeUrl = '';
  private nextReqId = 1;
  private pending = new Map<string, PendingRequest>();
  private connectedTarget: { host: string; port: number } | null = null;
  private lastTargetConfig: BridgeTargetConfig | null = null;
  private closedManually = false;

  public isOpen(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  public getConnectedTarget(): { host: string; port: number } | null {
    return this.connectedTarget;
  }

  public getLastTargetConfig(): BridgeTargetConfig | null {
    return this.lastTargetConfig;
  }

  public async connect(bridgeUrl: string, timeoutMs = 5000): Promise<{ sessionId: string }> {
    const cleanUrl = bridgeUrl.trim();
    if (!/^wss?:\/\/.+/i.test(cleanUrl)) {
      throw new BridgeError(
        'BRIDGE_UNREACHABLE',
        `Invalid bridge URL "${bridgeUrl}". Expected ws://127.0.0.1:8765.`
      );
    }

    if (this.ws && this.bridgeUrl === cleanUrl && this.ws.readyState === WebSocket.OPEN) {
      return { sessionId: 'reused' };
    }

    this.close();
    this.bridgeUrl = cleanUrl;
    this.closedManually = false;

    return new Promise<{ sessionId: string }>((resolve, reject) => {
      let settled = false;
      let ws: WebSocket;
      try {
        ws = new WebSocket(cleanUrl);
      } catch (err) {
        reject(
          new BridgeError(
            'BRIDGE_UNREACHABLE',
            err instanceof Error
              ? `Could not open WebSocket to ${cleanUrl}: ${err.message}`
              : `Could not open WebSocket to ${cleanUrl}.`
          )
        );
        return;
      }
      this.ws = ws;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
        this.ws = null;
        reject(
          new BridgeError(
            'BRIDGE_UNREACHABLE',
            `Timed out connecting to local bridge at ${cleanUrl}. Run "node bridge/bridge.mjs" locally first.`
          )
        );
      }, timeoutMs);

      const finishConnect = (sessionId: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ sessionId });
      };

      ws.addEventListener('open', () => {
        setTimeout(() => {
          if (!settled && ws.readyState === WebSocket.OPEN) {
            finishConnect('open');
          }
        }, 150);
      });

      ws.addEventListener('message', (ev) => {
        const raw = typeof ev.data === 'string' ? ev.data : '';
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          return;
        }

        if (msg.type === 'hello') {
          finishConnect(typeof msg.sessionId === 'string' ? msg.sessionId : 'bridge');
          return;
        }

        const id = typeof msg.id === 'string' ? msg.id : null;
        if (id && this.pending.has(id)) {
          const req = this.pending.get(id)!;
          this.pending.delete(id);
          clearTimeout(req.timer);
          if (msg.type === 'error') {
            req.reject(
              new BridgeError(
                'TARGET_ERROR',
                typeof msg.error === 'string' ? msg.error : 'Bridge returned an error.'
              )
            );
          } else {
            req.resolve(msg);
          }
        }
      });

      ws.addEventListener('error', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          if (this.ws === ws) {
            this.ws = null;
          }
          reject(
            new BridgeError(
              'BRIDGE_UNREACHABLE',
              `Cannot reach PHANTOM-BOX bridge at ${cleanUrl}. Start it with: node bridge/bridge.mjs`
            )
          );
        }
      });

      ws.addEventListener('close', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(
            new BridgeError(
              'BRIDGE_CLOSED',
              `Bridge connection to ${cleanUrl} closed before handshake completed.`
            )
          );
        }
        // Ignore stale close events from a previously replaced WebSocket instance
        if (this.ws !== ws) {
          return;
        }
        this.ws = null;
        this.connectedTarget = null;
        const reason = this.closedManually
          ? 'Bridge connection closed.'
          : `Bridge connection to ${cleanUrl} dropped unexpectedly.`;
        for (const [reqId, req] of this.pending.entries()) {
          clearTimeout(req.timer);
          this.pending.delete(reqId);
          req.reject(new BridgeError('BRIDGE_CLOSED', reason));
        }
      });
    });
  }

  private sendCommand(
    payload: Record<string, unknown>,
    timeoutMs = 10_000
  ): Promise<Record<string, unknown>> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        new BridgeError('BRIDGE_CLOSED', 'Bridge WebSocket is not connected.')
      );
    }
    const id = `req_${this.nextReqId++}`;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new BridgeError(
            'BRIDGE_TIMEOUT',
            `Bridge command "${String(payload.type)}" timed out after ${timeoutMs}ms.`
          )
        );
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws!.send(JSON.stringify({ ...payload, id }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(
          new BridgeError(
            'BRIDGE_CLOSED',
            err instanceof Error ? err.message : 'Failed to send command to bridge.'
          )
        );
      }
    });
  }

  public async ping(): Promise<{ latencyMs: number }> {
    const start = Date.now();
    await this.sendCommand({ type: 'ping' }, 4000);
    return { latencyMs: Math.max(1, Date.now() - start) };
  }

  public async connectTarget(cfg: BridgeTargetConfig): Promise<BridgeConnectInfo> {
    this.lastTargetConfig = { ...cfg };
    if (!this.isOpen() || this.bridgeUrl !== cfg.bridgeUrl.trim()) {
      await this.connect(cfg.bridgeUrl);
    }
    const start = Date.now();
    const res = await this.sendCommand(
      {
        type: 'connect',
        host: cfg.host.trim(),
        port: cfg.port,
        readTimeoutMs: cfg.readTimeoutMs,
        framing: cfg.framing,
      },
      8000
    );
    this.connectedTarget = {
      host: String(res.host ?? cfg.host.trim()),
      port: Number(res.port ?? cfg.port),
    };
    return {
      host: this.connectedTarget.host,
      port: this.connectedTarget.port,
      readTimeoutMs: Number(res.readTimeoutMs ?? cfg.readTimeoutMs),
      framing: (res.framing as BridgeFramingMode) ?? cfg.framing,
      latencyMs: Math.max(1, Date.now() - start),
    };
  }

  /**
   * REA-style session resume after a dropped WebSocket or TCP connection.
   * Re-establishes the bridge WS and target TCP socket with bounded backoff
   * without discarding the caller's evidence chain or discovery state.
   */
  public async reconnectTarget(
    cfg?: BridgeTargetConfig,
    maxAttempts = 3,
    backoffBaseMs = 250
  ): Promise<BridgeConnectInfo & { attempts: number }> {
    const targetCfg = cfg ?? this.lastTargetConfig;
    if (!targetCfg) {
      throw new BridgeError(
        'BRIDGE_CLOSED',
        'Cannot resume session: no previous target configuration recorded.'
      );
    }

    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        this.close();
        const info = await this.connectTarget(targetCfg);
        return { ...info, attempts: attempt };
      } catch (err) {
        lastErr = err;
        if (attempt < maxAttempts) {
          const delayMs = backoffBaseMs * Math.pow(2, attempt - 1);
          await new Promise((r) => setTimeout(r, delayMs));
        }
      }
    }

    if (lastErr instanceof BridgeError) {
      throw lastErr;
    }
    throw new BridgeError(
      'BRIDGE_UNREACHABLE',
      `Failed to resume bridge/target session after ${maxAttempts} attempts: ${
        lastErr instanceof Error ? lastErr.message : String(lastErr)
      }`
    );
  }

  public async sendFrame(
    bytesOrHex: number[] | string,
    readTimeoutMs?: number,
    framing?: BridgeFramingMode
  ): Promise<BridgeExchangeResult> {
    const hex = typeof bytesOrHex === 'string' ? bytesOrHex : bytesToHex(bytesOrHex);
    const effectiveTimeout = Math.max(4000, (readTimeoutMs ?? 3000) + 4000);
    const res = await this.sendCommand(
      {
        type: 'send',
        hex,
        ...(readTimeoutMs !== undefined ? { readTimeoutMs } : {}),
        ...(framing !== undefined ? { framing } : {}),
      },
      effectiveTimeout
    );

    const rxBytes = Array.isArray(res.rxBytes)
      ? (res.rxBytes as number[]).map((b) => Number(b) & 0xff)
      : [];

    return {
      txHex: typeof res.txHex === 'string' ? res.txHex : hex,
      rxHex: typeof res.rxHex === 'string' ? res.rxHex : bytesToHex(rxBytes),
      rxBytes,
      durationMs: Number(res.durationMs ?? 0),
      closedByPeer: Boolean(res.closedByPeer),
      reconnected: Boolean(res.reconnected),
    };
  }

  public async resetTarget(): Promise<void> {
    await this.sendCommand({ type: 'reset' }, 8000);
  }

  public async freshExchange(
    host: string,
    port: number,
    framesHex: string[],
    readTimeoutMs = 5000,
    framing: BridgeFramingMode = 'auto'
  ): Promise<BridgeExchangeResult[]> {
    const totalTimeout = Math.max(8000, framesHex.length * (readTimeoutMs + 1500) + 4000);
    const res = await this.sendCommand(
      {
        type: 'fresh_exchange',
        host: host.trim(),
        port,
        frames: framesHex,
        readTimeoutMs,
        framing,
      },
      totalTimeout
    );

    const rawExchanges = Array.isArray(res.exchanges)
      ? (res.exchanges as Array<Record<string, unknown>>)
      : [];

    return rawExchanges.map((ex) => {
      const rxBytes = Array.isArray(ex.rxBytes)
        ? (ex.rxBytes as number[]).map((b) => Number(b) & 0xff)
        : [];
      return {
        txHex: typeof ex.txHex === 'string' ? ex.txHex : '',
        rxHex: typeof ex.rxHex === 'string' ? ex.rxHex : bytesToHex(rxBytes),
        rxBytes,
        durationMs: Number(ex.durationMs ?? 0),
        closedByPeer: Boolean(ex.closedByPeer),
      };
    });
  }

  public close(): void {
    this.closedManually = true;
    for (const [reqId, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      this.pending.delete(reqId);
      req.reject(new BridgeError('BRIDGE_CLOSED', 'Bridge client closed.'));
    }
    if (this.ws) {
      try {
        if (this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ type: 'close' }));
        }
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.connectedTarget = null;
  }
}
