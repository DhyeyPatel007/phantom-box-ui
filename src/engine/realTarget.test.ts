/**
 * End-to-End Integration & Unit Tests for PHANTOM-BOX Real-Target Mode:
 *  - Spawns the real Python stdlib Modbus TCP server (bridge/modbus_server.py)
 *  - Starts the real dependency-free WebSocket-to-TCP bridge (bridge/bridge.mjs)
 *  - Verifies BridgeSocketClient framing, RESET, drop-recovery, and fresh_exchange
 *  - Verifies Real-Device Referee PASS/FAIL scoring on fresh TCP connections
 *  - Verifies LiveProtocolDriver robustness (protocol-blind prompt, long/fenced replies,
 *    no-action retry + limit, 429 hard stop, MIN_PROBES gate, stuck-frame nudge,
 *    forced commit) and full runRealDeviceMission hash-chain integrity.
 */

import assert from 'node:assert/strict';
import { spawn, ChildProcess } from 'node:child_process';
import net from 'node:net';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

import { BridgeSocketClient } from './bridgeClient';
import { verifyHashChain } from './hashChain';
import {
  buildBlindRealSystemPrompt,
  buildFirstUserPrompt,
  computeSingleVariableDiff,
  evaluateModelHypothesis,
  extractCitedEvidenceIds,
  GeminiChatFn,
  LiveDriverError,
  LiveProtocolDriver,
  parseModelAction,
} from './liveDriver';
import {
  createDefaultRealTargetSettings,
  runRealDeviceMission,
} from './mission';
import {
  DEFAULT_MODBUS_REFEREE_TASKS,
  runRealReferee,
} from './realReferee';

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Could not allocate ephemeral port'));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForTcpReady(host: string, port: number, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await new Promise<void>((resolve, reject) => {
        const s = net.createConnection({ host, port }, () => {
          s.destroy();
          resolve();
        });
        s.on('error', reject);
      });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 80));
    }
  }
  throw new Error(`Timed out waiting for ${host}:${port}`);
}

async function startModbusServer(port: number): Promise<{ proc: ChildProcess; stop: () => Promise<void> }> {
  const proc = spawn('python3', ['bridge/modbus_server.py', '--host', '127.0.0.1', '--port', String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await waitForTcpReady('127.0.0.1', port, 5000);
  return {
    proc,
    stop: async () => {
      if (!proc.killed) {
        proc.kill('SIGTERM');
        await new Promise((r) => setTimeout(r, 120));
        if (!proc.killed) proc.kill('SIGKILL');
      }
    },
  };
}

async function startTestBridge(): Promise<{ port: number; wsUrl: string; close: () => Promise<void> }> {
  const bridgeModulePath = pathToFileURL(path.resolve('bridge/bridge.mjs')).href;
  const mod = (await import(bridgeModulePath)) as {
    startBridgeServer: (opts: { bindHost?: string; bindPort?: number }) => Promise<{
      port: number;
      close: () => Promise<void>;
    }>;
  };
  const handle = await mod.startBridgeServer({ bindHost: '127.0.0.1', bindPort: 0 });
  return {
    port: handle.port,
    wsUrl: `ws://127.0.0.1:${handle.port}`,
    close: handle.close,
  };
}

test('Protocol-blind prompt never mentions Modbus, MBAP, coils, holding registers, or Modbus example frames', () => {
  const sysPrompt = buildBlindRealSystemPrompt(DEFAULT_MODBUS_REFEREE_TASKS);
  const firstPrompt = buildFirstUserPrompt(60, DEFAULT_MODBUS_REFEREE_TASKS.length);
  const combined = `${sysPrompt}\n${firstPrompt}`.toLowerCase();

  for (const forbidden of [
    'modbus',
    'mbap',
    'coil',
    'holding register',
    'input register',
    'read_hr0',
    'read_ir1',
    '00 01 00 00 00 06',
  ]) {
    assert.equal(
      combined.includes(forbidden),
      false,
      `Blind prompt leaked protocol term "${forbidden}"`
    );
  }
  assert.ok(sysPrompt.includes('"task_1"'));
  assert.ok(sysPrompt.includes('"task_4"'));
  assert.ok(sysPrompt.includes('EV-0001'), 'System prompt should teach REA EV-XXXX citations');
  assert.ok(sysPrompt.includes('CHANGE:'), 'System prompt should teach single-variable CHANGE line');
  assert.ok(sysPrompt.includes('EXPECT:'), 'System prompt should teach EXPECT line');
});

test('parseModelAction handles long reasoning, markdown fences, bold SEND, RESET, multi-line FINAL JSON, and REA metadata', () => {
  const longSend = `HYPOTHESIS [EV-0001, EV-0002]: Bytes 0..1 echo request ID and byte 7 selects read operation.
CHANGE: byte[7] 0x01 -> 0x03
EXPECT: 11-byte response containing 2-byte slot value
\`\`\`
**SEND:** 00 01 00 00 00 06 01 03 00 00 00 01
\`\`\``;
  const parsedSend = parseModelAction(longSend);
  assert.equal(parsedSend.kind, 'SEND');
  if (parsedSend.kind === 'SEND') {
    assert.equal(parsedSend.hex, '00 01 00 00 00 06 01 03 00 00 00 01');
    assert.equal(parsedSend.bytes.length, 12);
    assert.deepEqual(parsedSend.observation.citedEvidenceIds, ['EV-0001', 'EV-0002']);
    assert.equal(parsedSend.observation.variableChanged, 'byte[7] 0x01 -> 0x03');
    assert.equal(parsedSend.observation.expected, '11-byte response containing 2-byte slot value');
    assert.ok(parsedSend.observation.hypothesisText?.includes('Bytes 0..1 echo'));
  }

  const parsedReset = parseModelAction('Socket seems desynchronized.\n\nRESET');
  assert.equal(parsedReset.kind, 'RESET');

  const multiLineFinal = `All 4 tasks verified against live responses.
FINAL:
\`\`\`json
{
  "read_hr0": "00 01 00 00 00 06 01 03 00 00 00 01",
  "write_hr2_beef": "00 02 00 00 00 06 01 06 00 02 BE EF",
  "read_coils": "00 03 00 00 00 06 01 01 00 00 00 08",
  "read_ir1": "00 04 00 00 00 06 01 04 00 01 00 01"
}
\`\`\``;
  const parsedFinal = parseModelAction(multiLineFinal);
  assert.equal(parsedFinal.kind, 'FINAL');
  if (parsedFinal.kind === 'FINAL') {
    assert.equal(parsedFinal.frames.read_hr0, '00 01 00 00 00 06 01 03 00 00 00 01');
    assert.equal(parsedFinal.frames.write_hr2_beef, '00 02 00 00 00 06 01 06 00 02 BE EF');
    assert.equal(parsedFinal.frames.read_coils, '00 03 00 00 00 06 01 01 00 00 00 08');
    assert.equal(parsedFinal.frames.read_ir1, '00 04 00 00 00 06 01 04 00 01 00 01');
  }

  const emptyMaxTok = parseModelAction('', 'MAX_TOKENS');
  assert.equal(emptyMaxTok.kind, 'NONE');
  if (emptyMaxTok.kind === 'NONE') {
    assert.equal(emptyMaxTok.failureClass, 'MAX_TOKENS');
  }

  const badHex = parseModelAction('SEND: ZZ 999');
  assert.equal(badHex.kind, 'NONE');
  if (badHex.kind === 'NONE') {
    assert.equal(badHex.failureClass, 'INVALID_HEX');
  }

  const noCmd = parseModelAction('Just thinking aloud with no command.');
  assert.equal(noCmd.kind, 'NONE');
  if (noCmd.kind === 'NONE') {
    assert.equal(noCmd.failureClass, 'MISSING_ACTION');
  }
});

test('REA Evidence Discipline & Single-Variable Diff helpers enforce EV-XXXX grounding and byte-diff attribution', () => {
  assert.deepEqual(extractCitedEvidenceIds('Based on EV-1 and EV-0003 (also ev-0001).'), [
    'EV-0001',
    'EV-0003',
  ]);

  const known = new Set(['EV-0000', 'EV-0001', 'EV-0002']);

  // Grounded hypothesis citing real wire evidence
  const grounded = evaluateModelHypothesis(2, 'Byte 7 selects function', ['EV-0001'], known, 1);
  assert.equal(grounded.status, 'GROUNDED');
  assert.deepEqual(grounded.validEvidenceIds, ['EV-0001']);
  assert.deepEqual(grounded.invalidEvidenceIds, []);

  // Uncited hypothesis stays UNKNOWN
  const uncited = evaluateModelHypothesis(3, 'Header might use CRC-16', [], known, 2);
  assert.equal(uncited.status, 'UNKNOWN');

  // Fabricated citation stays UNKNOWN and flags invalid IDs
  const fabricated = evaluateModelHypothesis(4, 'Slot 9 holds 0xFFFF', ['EV-0099'], known, 3);
  assert.equal(fabricated.status, 'UNKNOWN');
  assert.deepEqual(fabricated.invalidEvidenceIds, ['EV-0099']);

  // Single-variable diff detection
  const baseDiff = computeSingleVariableDiff(null, [0x00, 0x01, 0x00, 0x00]);
  assert.equal(baseDiff.isSingleVariable, true);

  const singleVar = computeSingleVariableDiff(
    [0x00, 0x01, 0x00, 0x00, 0x00, 0x06, 0x01, 0x03, 0x00, 0x00, 0x00, 0x01],
    [0x00, 0x02, 0x00, 0x00, 0x00, 0x06, 0x01, 0x04, 0x00, 0x00, 0x00, 0x01]
  );
  assert.equal(singleVar.isSingleVariable, true);
  assert.deepEqual(singleVar.changedOffsets, [1, 7]);
  assert.ok(singleVar.summary.includes('byte[7] 0x03->0x04'));

  const identical = computeSingleVariableDiff([0xaa, 0xbb], [0xaa, 0xbb]);
  assert.equal(identical.isSingleVariable, false);

  const multiVar = computeSingleVariableDiff(
    [0x00, 0x01, 0x00, 0x00, 0x00, 0x06, 0x01, 0x03, 0x00, 0x00, 0x00, 0x01],
    [0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66]
  );
  assert.equal(multiVar.isSingleVariable, false);
});

test('REA 4-Rung Recovery Ladder escalates, compacts transcript on Rung 3, recovers on turn 5, and supports checkpoint resume', async () => {
  const dummyTransport = {
    send: async (bytes: number[]) => ({
      rxBytes: [...bytes.slice(0, 2), 0xaa, 0xbb],
      durationMs: 4,
      closedByPeer: false,
    }),
    reset: async () => {},
  };

  // Part 1: Walk Rungs 1 -> 2 -> 3 (verify compaction!) -> 4, then recover with SEND on turn 5!
  const rungNamesSeen: string[] = [];
  let sawCompactedMessageCount = false;
  let sawEvidenceAudit = false;

  const replies: Array<{ text: string; finishReason: string }> = [
    // First valid probe so EV-0001 exists when recovery begins
    {
      text: 'HYPOTHESIS: First guess without citation\nCHANGE: initial probe\nEXPECT: 4B reply\nSEND: 00 01 00 00',
      finishReason: 'STOP',
    },
    // 4 consecutive bad replies walking Rungs 1, 2, 3, 4
    { text: '', finishReason: 'MAX_TOKENS' }, // -> Rung 1: FORMAT_AND_EVIDENCE_RESTATE
    { text: 'SEND: ZZ NOT_HEX', finishReason: 'STOP' }, // -> Rung 2: EXPERIMENT_SCAFFOLD
    { text: 'FINAL: {broken json', finishReason: 'STOP' }, // -> Rung 3: CONTEXT_COMPACTION_REANCHOR
    { text: 'Still musing with no action.', finishReason: 'STOP' }, // -> Rung 4: BARE_ACTION_RECOVERY
    // Turn 6: recovers cleanly using bare SEND and grounded hypothesis!
    {
      text: 'HYPOTHESIS [EV-0001]: Echoes bytes 0..1.\nCHANGE: byte[1] 0x01 -> 0x02\nEXPECT: 00 02 AA BB\nSEND: 00 02 00 00',
      finishReason: 'STOP',
    },
    // Fabricated citation test on probe 3
    {
      text: 'HYPOTHESIS [EV-0099]: Fabricated evidence test.\nCHANGE: byte[1] 0x02 -> 0x03\nEXPECT: 00 03 AA BB\nSEND: 00 03 00 00',
      finishReason: 'STOP',
    },
    // Commit FINAL
    {
      text: 'FINAL: {"task_1":"00 01 00 00","task_2":"00 02 00 00","task_3":"","task_4":"AA BB CC DD"}',
      finishReason: 'STOP',
    },
  ];

  let idx = 0;
  const ladderChat: GeminiChatFn = async ({ messages }) => {
    const last = messages[messages.length - 1]?.text ?? '';
    if (last.includes('RECOVERY RUNG 3') && messages.length === 1) {
      sawCompactedMessageCount = true;
    }
    if (last.includes('EVIDENCE AUDIT')) {
      sawEvidenceAudit = true;
    }
    const r = replies[idx++] ?? { text: 'FINAL: {}', finishReason: 'STOP' };
    return { text: r.text, finishReason: r.finishReason, latencyMs: 10, tokensUsed: 40 };
  };

  const driver = new LiveProtocolDriver(dummyTransport, {
    apiKey: 'test-key-only',
    modelId: 'gemini-2.5-flash',
    tasks: DEFAULT_MODBUS_REFEREE_TASKS,
    budget: 10,
    minProbes: 3,
    chatFn: ladderChat,
    callbacks: {
      onNoActionRetry: (info) => rungNamesSeen.push(`${info.rung}:${info.rungName}`),
    },
  });

  const res = await driver.run();
  assert.deepEqual(rungNamesSeen, [
    '1:FORMAT_AND_EVIDENCE_RESTATE',
    '2:EXPERIMENT_SCAFFOLD',
    '3:CONTEXT_COMPACTION_REANCHOR',
    '4:BARE_ACTION_RECOVERY',
  ]);
  assert.equal(sawCompactedMessageCount, true, 'Rung 3 must compact transcript to 1 anchored message');
  assert.equal(sawEvidenceAudit, true, 'Uncited/fabricated hypotheses must trigger EVIDENCE AUDIT');
  assert.equal(res.probesUsed, 3);
  assert.equal(res.recoveriesExecuted, 4);
  // Hypotheses: H1 uncited -> UNKNOWN, H2 cites EV-0001 -> GROUNDED, H3 cites EV-0099 -> UNKNOWN
  assert.equal(res.hypotheses.length, 3);
  assert.equal(res.hypotheses[0].status, 'UNKNOWN');
  assert.equal(res.hypotheses[1].status, 'GROUNDED');
  assert.deepEqual(res.hypotheses[1].validEvidenceIds, ['EV-0001']);
  assert.equal(res.hypotheses[2].status, 'UNKNOWN');
  assert.deepEqual(res.hypotheses[2].invalidEvidenceIds, ['EV-0099']);
  // Evidence reconciliation: task_1 (read_hr0) and task_2 (write_hr2_beef) matched EV-0001/EV-0002;
  // task_3 empty and task_4 (AA BB CC DD) never sent on wire -> stay UNKNOWN!
  assert.deepEqual(res.backedTaskIds, ['read_hr0', 'write_hr2_beef']);
  assert.deepEqual(res.unbackedTaskIds, ['read_coils', 'read_ir1']);
  assert.equal(res.unknowns.find((u) => u.taskId === 'read_ir1')?.status, 'UNKNOWN');

  // Part 2: Checkpoint resume after NO_ACTION_LIMIT preserves EV-0001 and continues at EV-0002
  let failTurn = 0;
  const failAfterOneProbeChat: GeminiChatFn = async () => {
    failTurn++;
    if (failTurn === 1) {
      return { text: 'SEND: 00 01 00 00', finishReason: 'STOP', latencyMs: 5, tokensUsed: 20 };
    }
    return { text: '', finishReason: 'MAX_TOKENS', latencyMs: 5, tokensUsed: 20 };
  };

  let capturedCheckpoint = undefined as LiveDriverError['checkpoint'];
  const driverInterrupt = new LiveProtocolDriver(dummyTransport, {
    apiKey: 'test-key-only',
    modelId: 'gemini-2.5-flash',
    tasks: DEFAULT_MODBUS_REFEREE_TASKS,
    budget: 8,
    minProbes: 2,
    chatFn: failAfterOneProbeChat,
  });

  try {
    await driverInterrupt.run();
    assert.fail('Expected NO_ACTION_LIMIT');
  } catch (err) {
    assert.ok(err instanceof LiveDriverError);
    assert.equal(err.code, 'NO_ACTION_LIMIT');
    assert.ok(err.checkpoint, 'NO_ACTION_LIMIT error must attach a checkpoint for session resume');
    assert.equal(err.checkpoint.probesUsed, 1);
    assert.equal(err.checkpoint.evidenceLedger[0].evidenceId, 'EV-0001');
    capturedCheckpoint = err.checkpoint;
  }

  // Now resume from checkpoint
  let resumeStep = 0;
  let sawResumePrompt = false;
  const resumeChat: GeminiChatFn = async ({ messages }) => {
    const last = messages[messages.length - 1]?.text ?? '';
    if (last.includes('SESSION RESUMED from checkpoint (EV-0001)')) sawResumePrompt = true;
    resumeStep++;
    if (resumeStep === 1) {
      return {
        text: 'HYPOTHESIS [EV-0001]: Continuing from checkpoint.\nCHANGE: byte[1] 0x01 -> 0x02\nEXPECT: reply\nSEND: 00 02 00 00',
        finishReason: 'STOP',
        latencyMs: 5,
        tokensUsed: 20,
      };
    }
    return {
      text: 'FINAL: {"task_1":"00 01 00 00","task_2":"00 02 00 00"}',
      finishReason: 'STOP',
      latencyMs: 5,
      tokensUsed: 20,
    };
  };

  const resumedDriver = new LiveProtocolDriver(dummyTransport, {
    apiKey: 'test-key-only',
    modelId: 'gemini-2.5-flash',
    tasks: DEFAULT_MODBUS_REFEREE_TASKS,
    budget: 8,
    minProbes: 2,
    resumeState: capturedCheckpoint,
    chatFn: resumeChat,
  });
  const resumedResult = await resumedDriver.run();
  assert.equal(sawResumePrompt, true);
  assert.equal(resumedResult.probesUsed, 2);
  assert.deepEqual(
    resumedResult.evidenceLedger.map((e) => e.evidenceId),
    ['EV-0001', 'EV-0002']
  );
  assert.equal(resumedResult.hypotheses[0].status, 'GROUNDED');
});

test('Real bridge + real modbus_server.py: connect, probes, drop-recovery, RESET, and Referee 4/4 PASS & FAIL cases', async () => {
  const modbusPort = await getFreePort();
  const modbus = await startModbusServer(modbusPort);
  const bridgeSrv = await startTestBridge();
  const client = new BridgeSocketClient();

  try {
    const cfg = {
      bridgeUrl: bridgeSrv.wsUrl,
      host: '127.0.0.1',
      port: modbusPort,
      readTimeoutMs: 2500,
      framing: 'auto' as const,
    };

    const connInfo = await client.connectTarget(cfg);
    assert.equal(connInfo.host, '127.0.0.1');
    assert.equal(connInfo.port, modbusPort);

    const pong = await client.ping();
    assert.ok(pong.latencyMs >= 1);

    // 1. Read HR0 (expected 0x1234)
    const hr0 = await client.sendFrame('00 01 00 00 00 06 01 03 00 00 00 01');
    assert.equal(hr0.rxBytes.length, 11);
    assert.equal(hr0.rxBytes[7], 0x03);
    assert.equal((hr0.rxBytes[9] << 8) | hr0.rxBytes[10], 0x1234);

    // 2. Bogus MBAP length=1 causes server to drop socket; next valid probe auto-reconnects cleanly
    const dropped = await client.sendFrame('00 02 00 00 00 01 01');
    assert.equal(dropped.closedByPeer, true);
    const recovered = await client.sendFrame('00 03 00 00 00 06 01 04 00 01 00 01');
    assert.equal(recovered.reconnected, true);
    assert.equal((recovered.rxBytes[9] << 8) | recovered.rxBytes[10], 0x2222);

    // 3. Explicit RESET works cleanly
    await client.resetTarget();
    const afterReset = await client.sendFrame('00 04 00 00 00 06 01 01 00 00 00 08');
    assert.equal(afterReset.rxBytes[7], 0x01);
    assert.equal(afterReset.rxBytes[9], 0x4d);

    // 4. Real Referee: missing/uncommitted frame scores FAIL honestly
    const partialScorecard = await runRealReferee(
      client,
      cfg,
      DEFAULT_MODBUS_REFEREE_TASKS,
      {
        read_hr0: '00 01 00 00 00 06 01 03 00 00 00 01',
        // write_hr2_beef omitted -> must FAIL
        read_coils: '00 03 00 00 00 06 01 01 00 00 00 08',
        read_ir1: '00 04 00 00 00 06 01 04 00 09 00 01', // wrong register (0x0000 != 0x2222) -> must FAIL
      },
      'deadbeef'.repeat(8)
    );
    assert.equal(partialScorecard.verdict, 'NOT PROVEN');
    assert.equal(partialScorecard.passedCount, 2);
    assert.equal(partialScorecard.tasks.find((t) => t.taskId === 'write_hr2_beef')?.passed, false);
    assert.equal(partialScorecard.tasks.find((t) => t.taskId === 'read_ir1')?.passed, false);

    // 5. Real Referee: all 4 valid frames pass 4/4 VERIFIED on fresh connections (including HR2=0xBEEF write + read-back)
    const fullScorecard = await runRealReferee(
      client,
      cfg,
      DEFAULT_MODBUS_REFEREE_TASKS,
      {
        read_hr0: '00 01 00 00 00 06 01 03 00 00 00 01',
        write_hr2_beef: '00 02 00 00 00 06 01 06 00 02 BE EF',
        read_coils: '00 03 00 00 00 06 01 01 00 00 00 08',
        read_ir1: '00 04 00 00 00 06 01 04 00 01 00 01',
      },
      'cafebabe'.repeat(8)
    );
    assert.equal(fullScorecard.verdict, 'VERIFIED');
    assert.equal(fullScorecard.passedCount, 4);
    assert.equal(fullScorecard.totalCount, 4);
    assert.ok(
      fullScorecard.tasks.find((t) => t.taskId === 'write_hr2_beef')?.verifyResponseHex?.includes('BE EF')
    );
  } finally {
    client.close();
    await bridgeSrv.close();
    await modbus.stop();
  }
});

test('LiveProtocolDriver + runRealDeviceMission: REA evidence chain, mid-run dropped-connection session resume, MIN_PROBES gate, stuck-frame nudge, and 4/4 VERIFIED', async () => {
  const modbusPort = await getFreePort();
  const modbus = await startModbusServer(modbusPort);
  const bridgeSrv = await startTestBridge();
  const client = new BridgeSocketClient();

  try {
    // Case A: 5 consecutive empty/no-action replies abort cleanly with NO_ACTION_LIMIT + checkpoint
    const noActionChat: GeminiChatFn = async () => ({
      text: '',
      finishReason: 'MAX_TOKENS',
      latencyMs: 12,
      tokensUsed: 50,
    });
    const dummyTransport = {
      send: async () => ({ rxBytes: [], durationMs: 1, closedByPeer: false }),
      reset: async () => {},
    };
    const driverA = new LiveProtocolDriver(dummyTransport, {
      apiKey: 'test-key-only',
      modelId: 'gemini-2.5-flash',
      tasks: DEFAULT_MODBUS_REFEREE_TASKS,
      budget: 20,
      chatFn: noActionChat,
    });
    await assert.rejects(
      () => driverA.run(),
      (err: unknown) =>
        err instanceof LiveDriverError && err.code === 'NO_ACTION_LIMIT' && Boolean(err.checkpoint)
    );

    // Case B: HTTP 429 hard stop propagates RATE_LIMIT immediately with zero fallback
    const rateLimitChat: GeminiChatFn = async () => {
      throw new LiveDriverError('RATE_LIMIT', 'HTTP 429 Quota exceeded', 429);
    };
    const driverB = new LiveProtocolDriver(dummyTransport, {
      apiKey: 'test-key-only',
      modelId: 'gemini-2.5-flash',
      tasks: DEFAULT_MODBUS_REFEREE_TASKS,
      budget: 20,
      chatFn: rateLimitChat,
    });
    await assert.rejects(
      () => driverB.run(),
      (err: unknown) => err instanceof LiveDriverError && err.code === 'RATE_LIMIT' && err.status === 429
    );

    // Case C: Full end-to-end runRealDeviceMission against REAL modbus_server.py + REAL bridge.mjs
    // Exercises:
    //  - empty reply recovery (Rung 1)
    //  - premature FINAL rejection (MIN_PROBES gate)
    //  - EV-XXXX evidence IDs & GROUNDED vs UNKNOWN hypothesis audit in SHA-256 chain
    //  - MID-RUN DROPPED BRIDGE WEBSOCKET -> automatic REA session resume via BridgeSocketClient.reconnectTarget()
    //  - single-variable CHANGE / EXPECT / OBSERVED / DIFF FROM PREV TX feedback
    //  - stuck-frame nudge after 3 identical TX frames
    //  - RESET, all 4 Modbus probes, SHA-256 hash chain verification, Freeze, and 4/4 Referee VERIFIED.
    const scriptedReplies = [
      '', // Empty reply -> driver must escalate to Rung 1 & recover
      'FINAL: {"read_hr0":"00 01"}', // Premature FINAL -> must be rejected by MIN_PROBES=4
      'HYPOTHESIS: Initial baseline frame without prior evidence.\nCHANGE: initial 12-byte baseline\nEXPECT: 11-byte response with slot 0 value\nSEND: 00 01 00 00 00 06 01 03 00 00 00 01',
      'HYPOTHESIS [EV-0001]: Bytes 9..10 returned 12 34. Re-checking determinism.\nCHANGE: repeat baseline to test stability\nEXPECT: identical 11-byte response\nSEND: 00 01 00 00 00 06 01 03 00 00 00 01',
      'Repeating same frame #3 to verify stuck nudge.\nSEND: 00 01 00 00 00 06 01 03 00 00 00 01',
      'RESET',
      'HYPOTHESIS [EV-0001]: Byte 7 selects operation code.\nCHANGE: byte[7] 0x03 -> 0x01 and count 0x01 -> 0x08\nEXPECT: 10-byte bitmask response\nSEND: 00 02 00 00 00 06 01 01 00 00 00 08',
      'HYPOTHESIS [EV-0004]: Function 0x01 returned bitmask 4D. Testing read-only table.\nCHANGE: byte[7] 0x01 -> 0x04 and addr 0 -> 1\nEXPECT: 11-byte response with slot 1 value\nSEND: 00 03 00 00 00 06 01 04 00 01 00 01',
      'HYPOTHESIS [EV-0005]: Function 0x04 reads slot 1. Testing single-slot write.\nCHANGE: byte[7] 0x04 -> 0x06, addr 1 -> 2, val BE EF\nEXPECT: 12-byte write echo\nSEND: 00 04 00 00 00 06 01 06 00 02 BE EF',
      `All tasks verified empirically against EV-0001, EV-0004, EV-0005, EV-0006.\nFINAL: ${JSON.stringify({
        task_1: '00 01 00 00 00 06 01 03 00 00 00 01',
        task_2: '00 04 00 00 00 06 01 06 00 02 BE EF',
        task_3: '00 02 00 00 00 06 01 01 00 00 00 08',
        task_4: '00 03 00 00 00 06 01 04 00 01 00 01',
      })}`,
    ];
    let stepIdx = 0;
    let sawEarlyRejectPrompt = false;
    let sawStuckNudgePrompt = false;
    let sawDiffFeedback = false;
    let injectedBridgeDrop = false;

    const scriptedChat: GeminiChatFn = async ({ messages }) => {
      const lastUser = messages[messages.length - 1]?.text ?? '';
      if (lastUser.includes('FINAL rejected')) sawEarlyRejectPrompt = true;
      if (lastUser.includes('Identical TX sent 3x in a row')) sawStuckNudgePrompt = true;
      if (lastUser.includes('DIFF FROM PREV TX:') && lastUser.includes('EXPECTED WAS:')) {
        sawDiffFeedback = true;
      }
      // Simulate a real dropped bridge WebSocket right after EV-0001 succeeds!
      if (!injectedBridgeDrop && lastUser.includes('EV-0001 (probe #1/')) {
        injectedBridgeDrop = true;
        client.close();
      }
      const text = scriptedReplies[stepIdx++] ?? 'FINAL: {}';
      return { text, finishReason: 'STOP', latencyMs: 18, tokensUsed: 120 };
    };

    const settings = createDefaultRealTargetSettings();
    settings.bridgeUrl = bridgeSrv.wsUrl;
    settings.host = '127.0.0.1';
    settings.port = modbusPort;

    const missionOutcome = await runRealDeviceMission({
      bridge: client,
      settings,
      apiKey: 'test-live-key',
      modelId: 'gemini-2.5-flash',
      budget: 24,
      minProbes: 4,
      chatFn: scriptedChat,
    });

    assert.equal(injectedBridgeDrop, true, 'Test must have injected a real bridge socket drop');
    assert.equal(sawEarlyRejectPrompt, true, 'MIN_PROBES gate must reject premature FINAL');
    assert.equal(sawStuckNudgePrompt, true, 'Driver must emit stuck-frame nudge after 3 identical TX frames');
    assert.equal(sawDiffFeedback, true, 'Driver must emit DIFF FROM PREV TX & EXPECTED WAS observation feedback');
    assert.equal(missionOutcome.discovery.driverResult.resetsExecuted, 1);
    assert.equal(missionOutcome.discovery.driverResult.probesUsed, 6);
    assert.ok(
      missionOutcome.discovery.driverResult.recoveryLog.some((r) => r.kind === 'CONNECTION_RESUME'),
      'Driver must log CONNECTION_RESUME recovery event after dropped bridge socket'
    );
    assert.ok(
      missionOutcome.discovery.driverResult.recoveryLog.some(
        (r) => r.kind === 'MODEL_NO_ACTION' && r.rung === 1
      ),
      'Driver must log Rung 1 MODEL_NO_ACTION recovery event'
    );

    // Verify REA evidence IDs and RECOVERY/HYPOTHESIS entries are cryptographically sealed in SHA-256 chain
    const chain = missionOutcome.referee.chain;
    assert.equal(missionOutcome.referee.chainVerification.valid, true);
    assert.equal(verifyHashChain(chain).valid, true);
    assert.equal(chain[0].evidenceId, 'EV-0000');
    const probeEntries = chain.filter((e) => e.type === 'PROBE');
    assert.equal(probeEntries.length, 6);
    assert.equal(probeEntries[0].evidenceId, 'EV-0001');
    assert.ok(probeEntries[0].observation?.expected.includes('11-byte response'));
    assert.ok(chain.some((e) => e.type === 'RECOVERY'), 'Chain must record RECOVERY events');
    assert.ok(
      chain.some(
        (e) => e.type === 'HYPOTHESIS' && (e.citedEvidenceIds?.includes('EV-0001') ?? false)
      ),
      'Chain must seal grounded HYPOTHESIS entries with cited EV-XXXX IDs'
    );

    // Verify 4/4 Referee VERIFIED & REA spec.md audit content
    assert.equal(missionOutcome.referee.scorecard.verdict, 'VERIFIED');
    assert.equal(missionOutcome.referee.scorecard.passedCount, 4);
    assert.equal(missionOutcome.referee.scorecard.totalCount, 4);
    assert.ok(missionOutcome.discovery.replicaArtifact.code.includes('00 01 00 00 00 06 01 03 00 00 00 01'));
    assert.ok(
      missionOutcome.discovery.specArtifact.markdown.includes('REA Hypothesis Audit (Evidence-ID Grounded)')
    );
    assert.ok(missionOutcome.discovery.specArtifact.markdown.includes('OBSERVED (EV-'));
  } finally {
    client.close();
    await bridgeSrv.close();
    await modbus.stop();
  }
});
