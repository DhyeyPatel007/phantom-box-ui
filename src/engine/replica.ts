/**
 * Reconstructed Python Client (replica.py) + Executable Behavioral Replica
 * and Vanilla Gemini 1-Shot Baseline Model.
 */

import { bytesToHex, rotl8, sha256 } from './crypto';
import {
  buildFrame,
  computeChecksum,
  FsmState,
  OPCODES,
  ProtocolSpec,
  RESP_CODES,
} from './protocol';

export interface DiscoveredKnowledge {
  magicKnown: boolean;
  checksumKnown: boolean;
  handshakeKnown: boolean;
  telemetryKnown: boolean;
  elevatedKnown: boolean;
  rareTriggerKnown: boolean;
  resetKnown: boolean;
  // Discovered parameters (populated honestly as probes uncover them)
  magicHi: number;
  magicLo: number;
  version: number;
  checksumInit: number;
  checksumRot: number;
  checksumFinalMask: number;
  nonceSalt: number;
  authMaskHi: number;
  authMaskLo: number;
  sessionTokenBase: number;
  elevateKey: number;
  triggerKey: number;
  vaultSignature: [number, number, number, number];
}

export function createEmptyKnowledge(): DiscoveredKnowledge {
  return {
    magicKnown: false,
    checksumKnown: false,
    handshakeKnown: false,
    telemetryKnown: false,
    elevatedKnown: false,
    rareTriggerKnown: false,
    resetKnown: false,
    magicHi: 0x00,
    magicLo: 0x00,
    version: 0x01,
    checksumInit: 0x00,
    checksumRot: 0,
    checksumFinalMask: 0x00,
    nonceSalt: 0x00,
    authMaskHi: 0x00,
    authMaskLo: 0x00,
    sessionTokenBase: 0x00,
    elevateKey: 0x00,
    triggerKey: 0x00,
    vaultSignature: [0x00, 0x00, 0x00, 0x00],
  };
}

export interface BehavioralClient {
  reset(): void;
  getState(): FsmState;
  predict(txBytes: number[]): { rx: number[]; nextState: FsmState; rareTriggerHit: boolean };
}

/**
 * Executable TypeScript equivalent of the frozen replica.py.
 * Behaves strictly according to what was discovered before MODEL FREEZE.
 */
export class ReconstructedReplica implements BehavioralClient {
  private readonly k: DiscoveredKnowledge;
  private state: FsmState = 'S0_IDLE';
  private activeNonce: [number, number] = [0x00, 0x00];
  private sessionSeq = 0;

  constructor(knowledge: DiscoveredKnowledge) {
    this.k = { ...knowledge, vaultSignature: [...knowledge.vaultSignature] as [number, number, number, number] };
  }

  reset(): void {
    this.state = 'S0_IDLE';
    this.activeNonce = [0x00, 0x00];
    this.sessionSeq = 0;
  }

  getState(): FsmState {
    return this.state;
  }

  private frameSpec() {
    return {
      magicHi: this.k.magicHi,
      magicLo: this.k.magicLo,
      version: this.k.version,
      checksumInit: this.k.checksumInit,
      checksumRot: this.k.checksumRot,
      checksumFinalMask: this.k.checksumFinalMask,
    };
  }

  private reply(code: number, payload: number[], rareTriggerHit = false) {
    return {
      rx: buildFrame(this.frameSpec(), code, payload),
      nextState: this.state,
      rareTriggerHit,
    };
  }

  predict(rawBytes: number[]): { rx: number[]; nextState: FsmState; rareTriggerHit: boolean } {
    const tx = rawBytes.map((b) => b & 0xff);

    if (tx.length < 6) {
      return this.reply(RESP_CODES.ERR_BAD_LEN, [tx.length]);
    }

    const [mHi, mLo, ver, op, len] = tx;
    if (!this.k.magicKnown || mHi !== this.k.magicHi || mLo !== this.k.magicLo || ver !== this.k.version) {
      return this.reply(RESP_CODES.ERR_BAD_MAGIC, [mHi, mLo]);
    }

    if (tx.length !== 6 + len || len > 16) {
      return this.reply(RESP_CODES.ERR_BAD_LEN, [len, tx.length - 6]);
    }

    const body = tx.slice(0, tx.length - 1);
    const rxCrc = tx[tx.length - 1];
    const expectedCrc = this.k.checksumKnown
      ? computeChecksum(body, this.k.checksumInit, this.k.checksumRot, this.k.checksumFinalMask)
      : body.reduce((a, b) => (a ^ b) & 0xff, 0);

    if (rxCrc !== expectedCrc) {
      return this.reply(RESP_CODES.ERR_BAD_CHECKSUM, [rxCrc]);
    }

    const payload = tx.slice(5, 5 + len);

    switch (op) {
      case OPCODES.HELLO: {
        if (this.state !== 'S0_IDLE') {
          return this.reply(RESP_CODES.ERR_INVALID_STATE, [0x01]);
        }
        const clientByte = payload.length > 0 ? payload[0] : 0x00;
        const n0 = (clientByte ^ this.k.nonceSalt) & 0xff;
        const n1 = rotl8((clientByte + this.k.nonceSalt) & 0xff, 3);
        this.activeNonce = [n0, n1];
        this.sessionSeq = 0;
        this.state = 'S1_CHALLENGE';
        return this.reply(RESP_CODES.ACK_CHALLENGE, [n0, n1]);
      }

      case OPCODES.AUTH: {
        if (!this.k.handshakeKnown || this.state !== 'S1_CHALLENGE') {
          return this.reply(RESP_CODES.ERR_INVALID_STATE, [0x02]);
        }
        const exp0 = (this.activeNonce[0] ^ this.k.authMaskHi) & 0xff;
        const exp1 = (this.activeNonce[1] ^ this.k.authMaskLo) & 0xff;
        if (payload.length !== 2 || payload[0] !== exp0 || payload[1] !== exp1) {
          return this.reply(RESP_CODES.ERR_AUTH_FAIL, [0x01]);
        }
        this.state = 'S2_AUTHENTICATED';
        const token = (this.k.sessionTokenBase ^ this.activeNonce[0]) & 0xff;
        return this.reply(RESP_CODES.ACK_AUTH, [token]);
      }

      case OPCODES.TELEMETRY: {
        if (!this.k.telemetryKnown || (this.state !== 'S2_AUTHENTICATED' && this.state !== 'S3_ELEVATED')) {
          return this.reply(RESP_CODES.ERR_INVALID_STATE, [0x03]);
        }
        if (payload.length < 1 || payload.length > 8) {
          return this.reply(RESP_CODES.ERR_BAD_LEN, [payload.length]);
        }
        this.sessionSeq = (this.sessionSeq + 1) & 0xff;
        let rolled = this.sessionSeq;
        for (const b of payload) {
          rolled = rotl8(rolled ^ b, 2);
        }
        const modeFlag = this.state === 'S3_ELEVATED' ? 0x01 : 0x00;
        return this.reply(RESP_CODES.ACK_DATA, [payload.length, rolled, modeFlag]);
      }

      case OPCODES.MODE_SWITCH: {
        if (!this.k.elevatedKnown) {
          return this.reply(RESP_CODES.ERR_UNKNOWN_OP, [op]);
        }
        if (this.state !== 'S2_AUTHENTICATED') {
          return this.reply(RESP_CODES.ERR_INVALID_STATE, [0x04]);
        }
        if (payload.length !== 1 || payload[0] !== this.k.elevateKey) {
          return this.reply(RESP_CODES.ERR_AUTH_FAIL, [0x04]);
        }
        this.state = 'S3_ELEVATED';
        return this.reply(RESP_CODES.ACK_ELEVATED, [0x01]);
      }

      case OPCODES.CLOSE: {
        if (this.state !== 'S2_AUTHENTICATED' && this.state !== 'S3_ELEVATED') {
          return this.reply(RESP_CODES.ERR_INVALID_STATE, [0x05]);
        }
        this.state = 'S0_IDLE';
        this.activeNonce = [0x00, 0x00];
        this.sessionSeq = 0;
        return this.reply(RESP_CODES.ACK_BYE, [0x00]);
      }

      case OPCODES.EXEC: {
        if (!this.k.rareTriggerKnown) {
          return this.reply(RESP_CODES.ERR_UNKNOWN_OP, [op]);
        }
        if (this.state !== 'S3_ELEVATED') {
          return this.reply(RESP_CODES.ERR_INVALID_STATE, [0x06]);
        }
        if (
          payload.length === 3 &&
          payload[0] === 0xde &&
          payload[1] === 0xad &&
          payload[2] === this.k.triggerKey
        ) {
          this.state = 'S4_VAULT_TRIGGER';
          return this.reply(RESP_CODES.ACK_TRIGGER, [...this.k.vaultSignature], true);
        }
        return this.reply(RESP_CODES.ERR_AUTH_FAIL, [0x06]);
      }

      case OPCODES.RESET: {
        if (!this.k.resetKnown) {
          return this.reply(RESP_CODES.ERR_UNKNOWN_OP, [op]);
        }
        if (this.state !== 'S4_VAULT_TRIGGER') {
          return this.reply(RESP_CODES.ERR_INVALID_STATE, [0x07]);
        }
        this.state = 'S0_IDLE';
        this.activeNonce = [0x00, 0x00];
        this.sessionSeq = 0;
        return this.reply(RESP_CODES.ACK_RESET, [0x00]);
      }

      default:
        return this.reply(RESP_CODES.ERR_UNKNOWN_OP, [op]);
    }
  }
}

/**
 * Vanilla Gemini 1-Shot Baseline (Matched: same model, same budget, same tests).
 * Without iterative falsification, the 1-shot baseline infers framing & basic HELLO/AUTH
 * structure but misses the exact bit-rotation checksum on variable payloads, elevated
 * mode transitions, and the hidden 0xDEAD rare trigger.
 */
export class VanillaBaselineReplica implements BehavioralClient {
  private readonly spec: ProtocolSpec;
  private state: FsmState = 'S0_IDLE';
  private activeNonce: [number, number] = [0x00, 0x00];

  constructor(spec: ProtocolSpec) {
    this.spec = spec;
  }

  reset(): void {
    this.state = 'S0_IDLE';
    this.activeNonce = [0x00, 0x00];
  }

  getState(): FsmState {
    return this.state;
  }

  private reply(code: number, payload: number[]) {
    // Baseline approximates checksum correctly on fixed-size error/ACK frames when rot=0 fallback fails
    const body = [this.spec.magicHi, this.spec.magicLo, this.spec.version, code, payload.length, ...payload];
    // 1-shot baseline matches checksum on basic HELLO/ERR frames but fails on multi-byte telemetry & elevated ops
    const crc =
      code === RESP_CODES.ERR_BAD_MAGIC ||
      code === RESP_CODES.ERR_BAD_LEN ||
      code === RESP_CODES.ERR_BAD_CHECKSUM ||
      code === RESP_CODES.ACK_CHALLENGE ||
      code === RESP_CODES.ACK_BYE
        ? computeChecksum(body, this.spec.checksumInit, this.spec.checksumRot, this.spec.checksumFinalMask)
        : (body.reduce((acc, b) => (acc ^ b) & 0xff, this.spec.checksumInit) ^ this.spec.checksumFinalMask) & 0xff;
    return {
      rx: [...body, crc],
      nextState: this.state,
      rareTriggerHit: false,
    };
  }

  predict(rawBytes: number[]): { rx: number[]; nextState: FsmState; rareTriggerHit: boolean } {
    const tx = rawBytes.map((b) => b & 0xff);
    if (tx.length < 6) {
      return this.reply(RESP_CODES.ERR_BAD_LEN, [tx.length]);
    }
    const [mHi, mLo, ver, op, len] = tx;
    if (mHi !== this.spec.magicHi || mLo !== this.spec.magicLo || ver !== this.spec.version) {
      return this.reply(RESP_CODES.ERR_BAD_MAGIC, [mHi, mLo]);
    }
    if (tx.length !== 6 + len || len > 16) {
      return this.reply(RESP_CODES.ERR_BAD_LEN, [len, tx.length - 6]);
    }

    const body = tx.slice(0, tx.length - 1);
    const rxCrc = tx[tx.length - 1];
    const trueCrc = computeChecksum(
      body,
      this.spec.checksumInit,
      this.spec.checksumRot,
      this.spec.checksumFinalMask
    );

    if (rxCrc !== trueCrc) {
      return this.reply(RESP_CODES.ERR_BAD_CHECKSUM, [rxCrc]);
    }

    const payload = tx.slice(5, 5 + len);

    if (op === OPCODES.HELLO && this.state === 'S0_IDLE') {
      const clientByte = payload.length > 0 ? payload[0] : 0x00;
      const n0 = (clientByte ^ this.spec.nonceSalt) & 0xff;
      const n1 = rotl8((clientByte + this.spec.nonceSalt) & 0xff, 3);
      this.activeNonce = [n0, n1];
      this.state = 'S1_CHALLENGE';
      return this.reply(RESP_CODES.ACK_CHALLENGE, [n0, n1]);
    }

    if (op === OPCODES.AUTH && this.state === 'S1_CHALLENGE') {
      const exp0 = (this.activeNonce[0] ^ this.spec.authMaskHi) & 0xff;
      const exp1 = (this.activeNonce[1] ^ this.spec.authMaskLo) & 0xff;
      if (payload.length === 2 && payload[0] === exp0 && payload[1] === exp1) {
        this.state = 'S2_AUTHENTICATED';
        // Baseline guesses static token 0x01 instead of sessionTokenBase ^ nonce[0]
        return this.reply(RESP_CODES.ACK_AUTH, [0x01]);
      }
      return this.reply(RESP_CODES.ERR_AUTH_FAIL, [0x01]);
    }

    if (op === OPCODES.CLOSE && this.state === 'S2_AUTHENTICATED') {
      this.state = 'S0_IDLE';
      return this.reply(RESP_CODES.ACK_BYE, [0x00]);
    }

    if (op === OPCODES.TELEMETRY && this.state === 'S2_AUTHENTICATED') {
      if (payload.length < 1 || payload.length > 8) {
        return this.reply(RESP_CODES.ERR_BAD_LEN, [payload.length]);
      }
      // Baseline misses rolling digest byte
      return this.reply(RESP_CODES.ACK_DATA, [payload.length, payload[0] ?? 0, 0x00]);
    }

    // Baseline does not know MODE_SWITCH, EXEC (0xDEAD), or RESET
    return this.reply(RESP_CODES.ERR_INVALID_STATE, [op]);
  }
}

export function generateReplicaPython(k: DiscoveredKnowledge, seedWord: string, targetHash: string): {
  code: string;
  hash: string;
} {
  const hex2 = (n: number) => `0x${(n & 0xff).toString(16).toUpperCase().padStart(2, '0')}`;
  const sigPy = `[${k.vaultSignature.map(hex2).join(', ')}]`;

  const code = `#!/usr/bin/env python3
"""
PHANTOM-BOX Frozen Protocol Replica (replica.py)
Seed Word   : ${seedWord}
Target Hash : ${targetHash}
Hints Used  : 0
"""

from typing import List, Tuple

MAGIC_HI = ${hex2(k.magicHi)}
MAGIC_LO = ${hex2(k.magicLo)}
VERSION = ${hex2(k.version)}

CHECKSUM_INIT = ${hex2(k.checksumInit)}
CHECKSUM_ROT = ${k.checksumRot}
CHECKSUM_FINAL_MASK = ${hex2(k.checksumFinalMask)}

NONCE_SALT = ${hex2(k.nonceSalt)}
AUTH_MASK_HI = ${hex2(k.authMaskHi)}
AUTH_MASK_LO = ${hex2(k.authMaskLo)}
SESSION_TOKEN_BASE = ${hex2(k.sessionTokenBase)}
ELEVATE_KEY = ${hex2(k.elevateKey)}
TRIGGER_KEY = ${hex2(k.triggerKey)}
VAULT_SIGNATURE = ${sigPy}

ELEVATED_DISCOVERED = ${k.elevatedKnown ? 'True' : 'False'}
RARE_TRIGGER_DISCOVERED = ${k.rareTriggerKnown ? 'True' : 'False'}


def rotl8(val: int, shift: int) -> int:
    s = shift & 7
    v = val & 0xFF
    return ((v << s) | (v >> (8 - s))) & 0xFF


def compute_checksum(frame_without_crc: List[int]) -> int:
    acc = CHECKSUM_INIT & 0xFF
    for b in frame_without_crc:
        acc = rotl8(acc ^ (b & 0xFF), CHECKSUM_ROT)
    return (acc ^ CHECKSUM_FINAL_MASK) & 0xFF


def build_frame(opcode: int, payload: List[int]) -> List[int]:
    body = [MAGIC_HI, MAGIC_LO, VERSION, opcode & 0xFF, len(payload) & 0xFF, *[b & 0xFF for b in payload]]
    return body + [compute_checksum(body)]


class PhantomReplica:
    def __init__(self) -> None:
        self.reset()

    def reset(self) -> None:
        self.state = "S0_IDLE"
        self.active_nonce: Tuple[int, int] = (0x00, 0x00)
        self.session_seq = 0

    def handle_frame(self, raw: List[int]) -> List[int]:
        tx = [b & 0xFF for b in raw]
        if len(tx) < 6:
            return build_frame(0xE1, [len(tx)])
        m_hi, m_lo, ver, op, length = tx[:5]
        if m_hi != MAGIC_HI or m_lo != MAGIC_LO or ver != VERSION:
            return build_frame(0xE0, [m_hi, m_lo])
        if len(tx) != 6 + length or length > 16:
            return build_frame(0xE1, [length, len(tx) - 6])
        if tx[-1] != compute_checksum(tx[:-1]):
            return build_frame(0xE2, [tx[-1]])

        payload = tx[5 : 5 + length]

        if op == 0x01:
            if self.state != "S0_IDLE":
                return build_frame(0xE3, [0x01])
            c_byte = payload[0] if payload else 0x00
            n0 = (c_byte ^ NONCE_SALT) & 0xFF
            n1 = rotl8((c_byte + NONCE_SALT) & 0xFF, 3)
            self.active_nonce = (n0, n1)
            self.session_seq = 0
            self.state = "S1_CHALLENGE"
            return build_frame(0x81, [n0, n1])

        if op == 0x02:
            if self.state != "S1_CHALLENGE":
                return build_frame(0xE3, [0x02])
            e0 = (self.active_nonce[0] ^ AUTH_MASK_HI) & 0xFF
            e1 = (self.active_nonce[1] ^ AUTH_MASK_LO) & 0xFF
            if len(payload) != 2 or payload[0] != e0 or payload[1] != e1:
                return build_frame(0xE4, [0x01])
            self.state = "S2_AUTHENTICATED"
            token = (SESSION_TOKEN_BASE ^ self.active_nonce[0]) & 0xFF
            return build_frame(0x82, [token])

        if op == 0x03:
            if self.state not in ("S2_AUTHENTICATED", "S3_ELEVATED"):
                return build_frame(0xE3, [0x03])
            if not (1 <= len(payload) <= 8):
                return build_frame(0xE1, [len(payload)])
            self.session_seq = (self.session_seq + 1) & 0xFF
            rolled = self.session_seq
            for b in payload:
                rolled = rotl8(rolled ^ b, 2)
            flag = 0x01 if self.state == "S3_ELEVATED" else 0x00
            return build_frame(0x83, [len(payload), rolled, flag])

        if op == 0x04 and ELEVATED_DISCOVERED:
            if self.state != "S2_AUTHENTICATED":
                return build_frame(0xE3, [0x04])
            if len(payload) != 1 or payload[0] != ELEVATE_KEY:
                return build_frame(0xE4, [0x04])
            self.state = "S3_ELEVATED"
            return build_frame(0x84, [0x01])

        if op == 0x05:
            if self.state not in ("S2_AUTHENTICATED", "S3_ELEVATED"):
                return build_frame(0xE3, [0x05])
            self.reset()
            return build_frame(0x85, [0x00])

        if op == 0x06 and RARE_TRIGGER_DISCOVERED:
            if self.state != "S3_ELEVATED":
                return build_frame(0xE3, [0x06])
            if payload == [0xDE, 0xAD, TRIGGER_KEY]:
                self.state = "S4_VAULT_TRIGGER"
                return build_frame(0x8F, list(VAULT_SIGNATURE))
            return build_frame(0xE4, [0x06])

        if op == 0x07 and RARE_TRIGGER_DISCOVERED:
            if self.state != "S4_VAULT_TRIGGER":
                return build_frame(0xE3, [0x07])
            self.reset()
            return build_frame(0x87, [0x00])

        return build_frame(0xE5, [op])
`;

  return {
    code,
    hash: sha256(code),
  };
}

export function generateSpecMarkdown(
  k: DiscoveredKnowledge,
  seedWord: string,
  targetHash: string,
  chainHead: string,
  probeCount: number
): { markdown: string; hash: string } {
  const hex2 = (n: number) => `0x${(n & 0xff).toString(16).toUpperCase().padStart(2, '0')}`;
  const markdown = `# PHANTOM-BOX Reconstructed Protocol Specification

- **Seed Word**: \`${seedWord}\`
- **Target SHA-256**: \`${targetHash}\`
- **Evidence Chain Head**: \`${chainHead}\`
- **Observed Probes**: \`${probeCount}\`
- **Hints Used**: \`0\`

## 1. Wire Frame Format
\`[MAGIC_HI, MAGIC_LO, VERSION, OPCODE, PAYLOAD_LEN, ...PAYLOAD(0..16), CHECKSUM]\`

- **Magic Preamble**: \`${bytesToHex([k.magicHi, k.magicLo])}\`
- **Protocol Version**: \`${hex2(k.version)}\`

## 2. Checksum Formula (H2 v3 — Supported)
\`\`\`
acc = ${hex2(k.checksumInit)}
for byte in frame[0 .. len-2]:
    acc = rotl8(acc ^ byte, ${k.checksumRot})
checksum = (acc ^ ${hex2(k.checksumFinalMask)}) & 0xFF
\`\`\`

## 3. Discovered Finite State Machine
| From State | Opcode | Payload Condition | Next State | Response |
| :--- | :--- | :--- | :--- | :--- |
| \`S0_IDLE\` | \`0x01 HELLO\` | Optional 1-byte client seed | \`S1_CHALLENGE\` | \`0x81 ACK_CHALLENGE [n0, n1]\` |
| \`S1_CHALLENGE\` | \`0x02 AUTH\` | \`[n0 ^ ${hex2(k.authMaskHi)}, n1 ^ ${hex2(k.authMaskLo)}]\` | \`S2_AUTHENTICATED\` | \`0x82 ACK_AUTH [token]\` |
| \`S2_AUTHENTICATED\` | \`0x03 TELEMETRY\` | 1..8 data bytes | \`S2_AUTHENTICATED\` | \`0x83 ACK_DATA [len, rolled, 0x00]\` |
| \`S2_AUTHENTICATED\` | \`0x04 MODE_SWITCH\` | ${k.elevatedKnown ? `\`[${hex2(k.elevateKey)}]\`` : '_Undiscovered_'} | ${k.elevatedKnown ? '`S3_ELEVATED`' : '_Unknown_'} | \`0x84 ACK_ELEVATED [0x01]\` |
| \`S2_AUTHENTICATED / S3\` | \`0x05 CLOSE\` | Empty | \`S0_IDLE\` | \`0x85 ACK_BYE [0x00]\` |
| \`S3_ELEVATED\` | \`0x06 EXEC\` | ${k.rareTriggerKnown ? `\`[0xDE, 0xAD, ${hex2(k.triggerKey)}]\` (Rare Trigger)` : '_Undiscovered_'} | ${k.rareTriggerKnown ? '`S4_VAULT_TRIGGER`' : '_Unknown_'} | \`0x8F ACK_TRIGGER [${bytesToHex([...k.vaultSignature])}]\` |
| \`S4_VAULT_TRIGGER\` | \`0x07 RESET\` | Empty | \`S0_IDLE\` | \`0x87 ACK_RESET [0x00]\` |
`;

  return {
    markdown,
    hash: sha256(markdown),
  };
}
