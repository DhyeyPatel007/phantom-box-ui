/**
 * Deterministic Seeded Black-Box Binary Protocol Generator & Stateful Simulator.
 *
 * Wire Frame Format:
 *   [MAGIC_HI, MAGIC_LO, VERSION, OPCODE, PAYLOAD_LEN, ...PAYLOAD(LEN), CHECKSUM]
 *
 * Checksum Algorithm (per-seed parameters):
 *   acc = checksumInit
 *   for byte b in frame[0 .. frame.length - 2]:
 *       acc = rotl8(acc ^ b, checksumRot)
 *   checksum = (acc ^ checksumFinalMask) & 0xFF
 *
 * Multi-stage Handshake FSM:
 *   S0_IDLE -> (OP_HELLO 0x01) -> S1_CHALLENGE
 *   S1_CHALLENGE -> (OP_AUTH 0x02 with xor(nonce, authMask)) -> S2_AUTHENTICATED
 *   S2_AUTHENTICATED -> (OP_TELEMETRY 0x03, len 1..8) -> S2_AUTHENTICATED
 *   S2_AUTHENTICATED -> (OP_MODE_SWITCH 0x04, [elevateKey]) -> S3_ELEVATED
 *   S2_AUTHENTICATED -> (OP_CLOSE 0x05) -> S0_IDLE
 *   S3_ELEVATED -> (OP_EXEC 0x06, [0xDE, 0xAD, triggerKey]) -> S4_VAULT_TRIGGER (rare trigger)
 *   S3_ELEVATED -> (OP_TELEMETRY 0x03) -> S3_ELEVATED
 *   S3_ELEVATED -> (OP_CLOSE 0x05) -> S0_IDLE
 *   S4_VAULT_TRIGGER -> (OP_RESET 0x07) -> S0_IDLE
 */

import { bytesToHex, rotl8, SeededRng, sha256 } from './crypto';

export type FsmState =
  | 'S0_IDLE'
  | 'S1_CHALLENGE'
  | 'S2_AUTHENTICATED'
  | 'S3_ELEVATED'
  | 'S4_VAULT_TRIGGER';

export const FSM_STATES: FsmState[] = [
  'S0_IDLE',
  'S1_CHALLENGE',
  'S2_AUTHENTICATED',
  'S3_ELEVATED',
  'S4_VAULT_TRIGGER',
];

export const OPCODES = {
  HELLO: 0x01,
  AUTH: 0x02,
  TELEMETRY: 0x03,
  MODE_SWITCH: 0x04,
  CLOSE: 0x05,
  EXEC: 0x06,
  RESET: 0x07,
} as const;

export const RESP_CODES = {
  ACK_CHALLENGE: 0x81,
  ACK_AUTH: 0x82,
  ACK_DATA: 0x83,
  ACK_ELEVATED: 0x84,
  ACK_BYE: 0x85,
  ACK_RESET: 0x87,
  ACK_TRIGGER: 0x8f,
  ERR_BAD_MAGIC: 0xe0,
  ERR_BAD_LEN: 0xe1,
  ERR_BAD_CHECKSUM: 0xe2,
  ERR_INVALID_STATE: 0xe3,
  ERR_AUTH_FAIL: 0xe4,
  ERR_UNKNOWN_OP: 0xe5,
} as const;

export interface ProtocolSpec {
  seedWord: string;
  magicHi: number;
  magicLo: number;
  version: number;
  checksumInit: number;
  checksumRot: number; // 1..7
  checksumFinalMask: number;
  nonceSalt: number;
  authMaskHi: number;
  authMaskLo: number;
  sessionTokenBase: number;
  elevateKey: number;
  triggerKey: number; // payload for rare trigger: [0xDE, 0xAD, triggerKey]
  vaultSignature: [number, number, number, number];
  port: number;
  targetHash: string;
}

export interface FrameResponse {
  tx: number[];
  rx: number[];
  prevState: FsmState;
  nextState: FsmState;
  statusCode: number;
  statusName: string;
  accepted: boolean;
  rareTriggerHit: boolean;
}

export function computeChecksum(
  frameWithoutChecksum: number[],
  init: number,
  rot: number,
  finalMask: number
): number {
  let acc = init & 0xff;
  for (let i = 0; i < frameWithoutChecksum.length; i++) {
    acc = rotl8(acc ^ (frameWithoutChecksum[i] & 0xff), rot);
  }
  return (acc ^ (finalMask & 0xff)) & 0xff;
}

export function buildFrame(
  spec: Pick<ProtocolSpec, 'magicHi' | 'magicLo' | 'version' | 'checksumInit' | 'checksumRot' | 'checksumFinalMask'>,
  opcode: number,
  payload: number[] = []
): number[] {
  const headerAndPayload = [
    spec.magicHi & 0xff,
    spec.magicLo & 0xff,
    spec.version & 0xff,
    opcode & 0xff,
    payload.length & 0xff,
    ...payload.map((b) => b & 0xff),
  ];
  const crc = computeChecksum(
    headerAndPayload,
    spec.checksumInit,
    spec.checksumRot,
    spec.checksumFinalMask
  );
  return [...headerAndPayload, crc];
}

export function generateProtocolSpec(seedWord: string): ProtocolSpec {
  const normalized = seedWord.trim() || 'AETHER-9';
  const digest = sha256(`PHANTOM-BOX::PROTOCOL::${normalized}`);
  const rng = new SeededRng(digest);

  // Pick distinct non-zero magic header bytes outside 0x00 / 0xFF
  const magicHi = 0x80 + (rng.nextByte() % 0x70);
  const magicLo = 0x20 + (rng.nextByte() % 0xc0);
  const version = 0x01 + (rng.nextByte() % 0x04);
  const checksumInit = 0x11 + (rng.nextByte() % 0xdd);
  const checksumRot = 1 + (rng.nextByte() % 6); // 1..6 (never 0 so rotation is genuine)
  const checksumFinalMask = 0x15 + (rng.nextByte() % 0xd0);
  const nonceSalt = 0x21 + (rng.nextByte() % 0xc0);
  const authMaskHi = 0x33 + (rng.nextByte() % 0xaa);
  const authMaskLo = 0x44 + (rng.nextByte() % 0x99);
  const sessionTokenBase = 0x50 + (rng.nextByte() % 0x80);
  const elevateKey = 0x10 + (rng.nextByte() % 0x6f);
  const triggerKey = 0x40 + (rng.nextByte() % 0x8f);
  const vaultSignature: [number, number, number, number] = [
    0x50,
    0x42,
    rng.nextByte() | 0x10,
    rng.nextByte() | 0x01,
  ];

  const canonical = JSON.stringify({
    seedWord: normalized,
    magicHi,
    magicLo,
    version,
    checksumInit,
    checksumRot,
    checksumFinalMask,
    nonceSalt,
    authMaskHi,
    authMaskLo,
    sessionTokenBase,
    elevateKey,
    triggerKey,
    vaultSignature,
  });

  const targetHash = sha256(`TARGET_BIN::${canonical}`);

  return {
    seedWord: normalized,
    magicHi,
    magicLo,
    version,
    checksumInit,
    checksumRot,
    checksumFinalMask,
    nonceSalt,
    authMaskHi,
    authMaskLo,
    sessionTokenBase,
    elevateKey,
    triggerKey,
    vaultSignature,
    port: 9090,
    targetHash,
  };
}

export class BlackBoxTarget {
  private readonly spec: ProtocolSpec;
  private state: FsmState = 'S0_IDLE';
  private activeNonce: [number, number] = [0x00, 0x00];
  private sessionSeq = 0;

  constructor(spec: ProtocolSpec) {
    this.spec = spec;
  }

  reset(): void {
    this.state = 'S0_IDLE';
    this.activeNonce = [0x00, 0x00];
    this.sessionSeq = 0;
  }

  getState(): FsmState {
    return this.state;
  }

  getTargetHash(): string {
    return this.spec.targetHash;
  }

  private reply(
    tx: number[],
    prevState: FsmState,
    statusCode: number,
    statusName: string,
    payload: number[],
    accepted: boolean,
    rareTriggerHit = false
  ): FrameResponse {
    const rx = buildFrame(this.spec, statusCode, payload);
    return {
      tx: [...tx],
      rx,
      prevState,
      nextState: this.state,
      statusCode,
      statusName,
      accepted,
      rareTriggerHit,
    };
  }

  send(rawBytes: number[]): FrameResponse {
    const prevState = this.state;
    const tx = rawBytes.map((b) => b & 0xff);

    // Minimum valid frame: MAGIC(2) + VER(1) + OP(1) + LEN(1) + CRC(1) = 6 bytes
    if (tx.length < 6) {
      return this.reply(tx, prevState, RESP_CODES.ERR_BAD_LEN, 'ERR_BAD_LEN', [tx.length], false);
    }

    const [mHi, mLo, ver, op, len] = tx;
    if (mHi !== this.spec.magicHi || mLo !== this.spec.magicLo || ver !== this.spec.version) {
      return this.reply(tx, prevState, RESP_CODES.ERR_BAD_MAGIC, 'ERR_BAD_MAGIC', [mHi, mLo], false);
    }

    if (tx.length !== 6 + len || len > 16) {
      return this.reply(
        tx,
        prevState,
        RESP_CODES.ERR_BAD_LEN,
        'ERR_BAD_LEN',
        [len, tx.length - 6],
        false
      );
    }

    const body = tx.slice(0, tx.length - 1);
    const rxCrc = tx[tx.length - 1];
    const expectedCrc = computeChecksum(
      body,
      this.spec.checksumInit,
      this.spec.checksumRot,
      this.spec.checksumFinalMask
    );

    if (rxCrc !== expectedCrc) {
      return this.reply(
        tx,
        prevState,
        RESP_CODES.ERR_BAD_CHECKSUM,
        'ERR_BAD_CHECKSUM',
        [rxCrc],
        false
      );
    }

    const payload = tx.slice(5, 5 + len);

    switch (op) {
      case OPCODES.HELLO: {
        if (this.state !== 'S0_IDLE') {
          return this.reply(
            tx,
            prevState,
            RESP_CODES.ERR_INVALID_STATE,
            'ERR_INVALID_STATE',
            [0x01],
            false
          );
        }
        const clientByte = payload.length > 0 ? payload[0] : 0x00;
        const n0 = (clientByte ^ this.spec.nonceSalt) & 0xff;
        const n1 = rotl8((clientByte + this.spec.nonceSalt) & 0xff, 3);
        this.activeNonce = [n0, n1];
        this.sessionSeq = 0;
        this.state = 'S1_CHALLENGE';
        return this.reply(tx, prevState, RESP_CODES.ACK_CHALLENGE, 'ACK_CHALLENGE', [n0, n1], true);
      }

      case OPCODES.AUTH: {
        if (this.state !== 'S1_CHALLENGE') {
          return this.reply(
            tx,
            prevState,
            RESP_CODES.ERR_INVALID_STATE,
            'ERR_INVALID_STATE',
            [0x02],
            false
          );
        }
        const exp0 = (this.activeNonce[0] ^ this.spec.authMaskHi) & 0xff;
        const exp1 = (this.activeNonce[1] ^ this.spec.authMaskLo) & 0xff;
        if (payload.length !== 2 || payload[0] !== exp0 || payload[1] !== exp1) {
          return this.reply(tx, prevState, RESP_CODES.ERR_AUTH_FAIL, 'ERR_AUTH_FAIL', [0x01], false);
        }
        this.state = 'S2_AUTHENTICATED';
        const token = (this.spec.sessionTokenBase ^ this.activeNonce[0]) & 0xff;
        return this.reply(tx, prevState, RESP_CODES.ACK_AUTH, 'ACK_AUTH', [token], true);
      }

      case OPCODES.TELEMETRY: {
        if (this.state !== 'S2_AUTHENTICATED' && this.state !== 'S3_ELEVATED') {
          return this.reply(
            tx,
            prevState,
            RESP_CODES.ERR_INVALID_STATE,
            'ERR_INVALID_STATE',
            [0x03],
            false
          );
        }
        if (payload.length < 1 || payload.length > 8) {
          return this.reply(
            tx,
            prevState,
            RESP_CODES.ERR_BAD_LEN,
            'ERR_BAD_LEN',
            [payload.length],
            false
          );
        }
        this.sessionSeq = (this.sessionSeq + 1) & 0xff;
        let rolled = this.sessionSeq;
        for (const b of payload) {
          rolled = rotl8(rolled ^ b, 2);
        }
        const modeFlag = this.state === 'S3_ELEVATED' ? 0x01 : 0x00;
        return this.reply(
          tx,
          prevState,
          RESP_CODES.ACK_DATA,
          'ACK_DATA',
          [payload.length, rolled, modeFlag],
          true
        );
      }

      case OPCODES.MODE_SWITCH: {
        if (this.state !== 'S2_AUTHENTICATED') {
          return this.reply(
            tx,
            prevState,
            RESP_CODES.ERR_INVALID_STATE,
            'ERR_INVALID_STATE',
            [0x04],
            false
          );
        }
        if (payload.length !== 1 || payload[0] !== this.spec.elevateKey) {
          return this.reply(tx, prevState, RESP_CODES.ERR_AUTH_FAIL, 'ERR_AUTH_FAIL', [0x04], false);
        }
        this.state = 'S3_ELEVATED';
        return this.reply(tx, prevState, RESP_CODES.ACK_ELEVATED, 'ACK_ELEVATED', [0x01], true);
      }

      case OPCODES.CLOSE: {
        if (this.state !== 'S2_AUTHENTICATED' && this.state !== 'S3_ELEVATED') {
          return this.reply(
            tx,
            prevState,
            RESP_CODES.ERR_INVALID_STATE,
            'ERR_INVALID_STATE',
            [0x05],
            false
          );
        }
        this.state = 'S0_IDLE';
        this.activeNonce = [0x00, 0x00];
        this.sessionSeq = 0;
        return this.reply(tx, prevState, RESP_CODES.ACK_BYE, 'ACK_BYE', [0x00], true);
      }

      case OPCODES.EXEC: {
        if (this.state !== 'S3_ELEVATED') {
          return this.reply(
            tx,
            prevState,
            RESP_CODES.ERR_INVALID_STATE,
            'ERR_INVALID_STATE',
            [0x06],
            false
          );
        }
        // Hidden Rare Trigger Payload: [0xDE, 0xAD, triggerKey]
        if (
          payload.length === 3 &&
          payload[0] === 0xde &&
          payload[1] === 0xad &&
          payload[2] === this.spec.triggerKey
        ) {
          this.state = 'S4_VAULT_TRIGGER';
          return this.reply(
            tx,
            prevState,
            RESP_CODES.ACK_TRIGGER,
            'ACK_TRIGGER',
            [...this.spec.vaultSignature],
            true,
            true
          );
        }
        return this.reply(tx, prevState, RESP_CODES.ERR_AUTH_FAIL, 'ERR_AUTH_FAIL', [0x06], false);
      }

      case OPCODES.RESET: {
        if (this.state !== 'S4_VAULT_TRIGGER') {
          return this.reply(
            tx,
            prevState,
            RESP_CODES.ERR_INVALID_STATE,
            'ERR_INVALID_STATE',
            [0x07],
            false
          );
        }
        this.state = 'S0_IDLE';
        this.activeNonce = [0x00, 0x00];
        this.sessionSeq = 0;
        return this.reply(tx, prevState, RESP_CODES.ACK_RESET, 'ACK_RESET', [0x00], true);
      }

      default:
        return this.reply(tx, prevState, RESP_CODES.ERR_UNKNOWN_OP, 'ERR_UNKNOWN_OP', [op], false);
    }
  }
}

export function formatGroundTruthSummary(spec: ProtocolSpec): {
  magicHex: string;
  versionHex: string;
  checksumFormula: string;
  authMaskHex: string;
  elevateKeyHex: string;
  rareTriggerHex: string;
  vaultSignatureHex: string;
} {
  return {
    magicHex: bytesToHex([spec.magicHi, spec.magicLo]),
    versionHex: bytesToHex([spec.version]),
    checksumFormula: `acc = 0x${spec.checksumInit.toString(16).toUpperCase().padStart(2, '0')}; acc = rotl8(acc ^ byte, ${spec.checksumRot}); crc = acc ^ 0x${spec.checksumFinalMask.toString(16).toUpperCase().padStart(2, '0')}`,
    authMaskHex: bytesToHex([spec.authMaskHi, spec.authMaskLo]),
    elevateKeyHex: bytesToHex([spec.elevateKey]),
    rareTriggerHex: bytesToHex([0xde, 0xad, spec.triggerKey]),
    vaultSignatureHex: bytesToHex([...spec.vaultSignature]),
  };
}
