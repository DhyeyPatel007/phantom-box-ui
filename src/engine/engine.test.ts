import test from 'node:test';
import assert from 'node:assert/strict';

import { bytesToHex, parseHexString, sha256 } from './crypto';
import { BlackBoxTarget, buildFrame, generateProtocolSpec, OPCODES, RESP_CODES } from './protocol';
import { appendEvidenceEntry, createGenesisEntry, EvidenceEntry, verifyHashChain } from './hashChain';
import {
  generateReplicaPython,
  generateSpecMarkdown,
  ReconstructedReplica,
} from './replica';
import {
  computePostCommitSeed,
  PostCommitEvaluator,
  TOTAL_EVAL_SESSIONS,
  wilsonConfidence95,
} from './evaluator';
import {
  AdaptiveDiscoveryPlanner,
  HypothesisRecord,
  verifyLoggedProbesReplay,
} from './discoveryPlan';
import {
  auditZeroHallucinationInvariants,
  guardLiveGeminiReading,
} from './grounding';
import { createInitialStageState, reduceStageAnim } from './animationMachine';

/**
 * Helper: runs the full 3-agent adaptive discovery loop headlessly for testing.
 * - Supervisor (SUPERVISOR) assigns probes, skips proven redundancies, decides early-stop & Freeze (never sends a probe).
 * - Employee 1 (PROBER) executes socket probes and logs raw TX/RX evidence.
 * - Employee 2 (ANALYST) updates hypotheses citing real probe sequence numbers and builds discovered-only knowledge.
 */
function runAdaptiveDiscovery(seedWord: string, probeBudget: number) {
  const spec = generateProtocolSpec(seedWord);
  const target = new BlackBoxTarget(spec);
  const planner = new AdaptiveDiscoveryPlanner(spec, probeBudget);

  const genesis = createGenesisEntry(spec.targetHash, spec.seedWord, '2026-01-01T00:00:00.000Z');
  const chain: EvidenceEntry[] = [genesis];
  const hypotheses: HypothesisRecord[] = [];
  const loggedProbes: Array<{ txBytes: number[]; rxBytes: number[]; requiresReset?: boolean }> = [];
  let decisionPointCount = 0;

  while (true) {
    const candidate = planner.assignNextProbe();
    if (!candidate) break;

    if (candidate.draftHypothesis && !hypotheses.some((h) => h.id === candidate.draftHypothesis!.id)) {
      hypotheses.push({ ...candidate.draftHypothesis, supportedByProbeSeqs: [] });
    }

    const nextSeq = chain.length;
    const step = planner.executeAssignedProbe(candidate, target, nextSeq);
    if (step.decisionPoint) decisionPointCount++;

    loggedProbes.push({
      txBytes: step.txBytes,
      rxBytes: step.response.rx,
      requiresReset: step.requiresReset,
    });

    const entry = appendEvidenceEntry(chain, {
      type: step.refuteHypothesis
        ? 'FALSIFICATION'
        : step.discoverState
        ? 'STATE_DISCOVERY'
        : 'PROBE',
      agent: 'PROBER',
      summary: step.summary,
      purposeTag: step.purposeTag,
      verdict: step.verdict,
      txBytes: step.txBytes,
      rxBytes: step.response.rx,
      diffByteIndices: step.diffByteIndices,
      prevState: step.response.prevState,
      nextState: step.response.nextState,
      statusName: step.response.statusName,
      hypothesisId: step.hypothesisId,
      geminiReading: step.groundedReading,
      timestamp: `2026-01-01T00:00:${String(nextSeq).padStart(2, '0')}.000Z`,
    });
    chain.push(entry);

    if (step.refuteHypothesis) {
      const h = hypotheses.find((item) => item.id === step.refuteHypothesis!.id);
      if (h) {
        h.status = 'REFUTED';
        h.refutedByProbeSeq = entry.seq;
        h.refutationReason = step.refuteHypothesis.reason;
      }
    } else if (step.supportHypothesisId) {
      const h = hypotheses.find((item) => item.id === step.supportHypothesisId);
      if (h) {
        h.status = 'SUPPORTED';
        if (!h.supportedByProbeSeqs.includes(entry.seq)) {
          h.supportedByProbeSeqs.push(entry.seq);
        }
        h.supportedCount = h.supportedByProbeSeqs.length;
      }
    }
  }

  return { spec, planner, chain, hypotheses, loggedProbes, decisionPointCount };
}

test('SHA-256 matches standard FIPS 180-4 test vectors', () => {
  assert.equal(
    sha256(''),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
  );
  assert.equal(
    sha256('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  );
});

test('parseHexString parses spaced and compact hex and rejects invalid tokens', () => {
  const ok1 = parseHexString('A7 3C 02 01 00 FF');
  assert.equal(ok1.ok, true);
  if (ok1.ok) {
    assert.deepEqual(ok1.bytes, [0xa7, 0x3c, 0x02, 0x01, 0x00, 0xff]);
    assert.equal(bytesToHex(ok1.bytes), 'A7 3C 02 01 00 FF');
  }
  const bad = parseHexString('ZZ 12');
  assert.equal(bad.ok, false);
});

test('BlackBoxTarget deterministic protocol executes full 5-state FSM + 0xDEAD rare trigger', () => {
  const specA = generateProtocolSpec('KRONOS-7');
  const specB = generateProtocolSpec('KRONOS-7');
  const specC = generateProtocolSpec('HELIOS-4');

  assert.equal(specA.targetHash, specB.targetHash);
  assert.notEqual(specA.targetHash, specC.targetHash);

  const target = new BlackBoxTarget(specA);
  assert.equal(target.getState(), 'S0_IDLE');

  const badMagic = target.send([0x00, 0x00, 0x01, OPCODES.HELLO, 0x00, 0x00]);
  assert.equal(badMagic.statusCode, RESP_CODES.ERR_BAD_MAGIC);

  const helloRes = target.send(buildFrame(specA, OPCODES.HELLO, [0x2a]));
  assert.equal(helloRes.statusCode, RESP_CODES.ACK_CHALLENGE);
  assert.equal(target.getState(), 'S1_CHALLENGE');

  const n0 = helloRes.rx[5];
  const n1 = helloRes.rx[6];

  const authRes = target.send(
    buildFrame(specA, OPCODES.AUTH, [n0 ^ specA.authMaskHi, n1 ^ specA.authMaskLo])
  );
  assert.equal(authRes.statusCode, RESP_CODES.ACK_AUTH);
  assert.equal(target.getState(), 'S2_AUTHENTICATED');

  const elevRes = target.send(buildFrame(specA, OPCODES.MODE_SWITCH, [specA.elevateKey]));
  assert.equal(elevRes.statusCode, RESP_CODES.ACK_ELEVATED);
  assert.equal(target.getState(), 'S3_ELEVATED');

  const trigRes = target.send(buildFrame(specA, OPCODES.EXEC, [0xde, 0xad, specA.triggerKey]));
  assert.equal(trigRes.statusCode, RESP_CODES.ACK_TRIGGER);
  assert.equal(trigRes.rareTriggerHit, true);
  assert.equal(target.getState(), 'S4_VAULT_TRIGGER');

  const rstRes = target.send(buildFrame(specA, OPCODES.RESET, []));
  assert.equal(rstRes.statusCode, RESP_CODES.ACK_RESET);
  assert.equal(target.getState(), 'S0_IDLE');
});

test('SHA-256 hash chain verifies cleanly with 3-agent roles and catches tampering', () => {
  const genesis = createGenesisEntry('abcd1234', 'ALPHA-1', '2026-01-01T00:00:00.000Z');
  const e1 = appendEvidenceEntry([genesis], {
    type: 'PROBE',
    agent: 'PROBER',
    summary: 'Probe 1',
    txBytes: [1, 2, 3],
    rxBytes: [4, 5, 6],
    timestamp: '2026-01-01T00:00:01.000Z',
  });
  const e2 = appendEvidenceEntry([genesis, e1], {
    type: 'FREEZE_COMMIT',
    agent: 'SUPERVISOR',
    summary: 'Supervisor sealed freeze',
    timestamp: '2026-01-01T00:00:02.000Z',
  });

  const valid = verifyHashChain([genesis, e1, e2]);
  assert.equal(valid.valid, true);
  assert.equal(valid.verifiedCount, 3);
  assert.equal(valid.headHash, e2.hash);

  const tampered = [genesis, { ...e1, summary: 'TAMPERED' }, e2];
  const broken = verifyHashChain(tampered);
  assert.equal(broken.valid, false);
  assert.equal(broken.brokenAtSeq, 1);
});

test('60-probe adaptive run stops early, skips redundant probes, enforces zero-hallucination, and reaches VERIFIED', () => {
  const { spec, planner, chain, hypotheses, loggedProbes, decisionPointCount } =
    runAdaptiveDiscovery('VECTOR-42', 60);

  // Adaptive efficiency: stopped early well below 60-probe budget & skipped redundant probes
  assert.equal(planner.stoppedEarly, true);
  assert.equal(planner.stopReason, 'COMPLETE');
  assert.ok(planner.probesExecuted < 60, `Expected < 60 probes, got ${planner.probesExecuted}`);
  assert.ok(planner.probesSkipped >= 1, `Expected >= 1 skipped redundant probe, got ${planner.probesSkipped}`);
  assert.ok(planner.getProbesSaved() >= 25, `Expected >= 25 probes saved, got ${planner.getProbesSaved()}`);

  // Decision-point-only Gemini discipline: max 4 model decision points (never per probe)
  assert.equal(decisionPointCount, 4);

  // Hash chain integrity + Zero-hallucination / Supervisor role isolation audit
  assert.equal(verifyHashChain(chain).valid, true);
  const groundingAudit = auditZeroHallucinationInvariants(chain, hypotheses);
  assert.equal(groundingAudit.valid, true, `Grounding violations: ${groundingAudit.violations.join('; ')}`);

  // Verify every probe was executed strictly by PROBER (0 probes by SUPERVISOR)
  const supervisorProbes = chain.filter(
    (e) =>
      e.agent === 'SUPERVISOR' &&
      (e.type === 'PROBE' || e.type === 'FALSIFICATION' || e.type === 'STATE_DISCOVERY')
  );
  assert.equal(supervisorProbes.length, 0);

  // 100% deterministic replay match on all logged probes
  const replica = new ReconstructedReplica(planner.knowledge);
  const replay = verifyLoggedProbesReplay(spec, replica, loggedProbes);
  assert.equal(replay.matched, loggedProbes.length);
  assert.equal(replay.rate, 100);

  // Freeze artifacts & fast 10,000-session post-commit evaluation
  const py = generateReplicaPython(planner.knowledge, spec.seedWord, spec.targetHash);
  const md = generateSpecMarkdown(
    planner.knowledge,
    spec.seedWord,
    spec.targetHash,
    chain[chain.length - 1].hash,
    loggedProbes.length
  );
  assert.ok(py.code.includes('class PhantomReplica'));
  assert.ok(!py.code.includes('# UNKNOWN'), 'Complete model should not have UNKNOWN fields');
  assert.ok(md.markdown.includes('PHANTOM-BOX Reconstructed Protocol Specification'));

  const postSeed = computePostCommitSeed(py.hash, spec.targetHash, '2026-01-01T00:00:00.000Z');
  const t0 = performance.now();
  const evaluator = new PostCommitEvaluator(spec, planner.knowledge, postSeed);
  while (!evaluator.isComplete()) {
    evaluator.stepBatch(1000);
  }
  const evalMs = performance.now() - t0;

  const summary = evaluator.getSummary();
  assert.equal(summary.completed, TOTAL_EVAL_SESSIONS);
  assert.equal(summary.phantomPassed, TOTAL_EVAL_SESSIONS);
  assert.equal(summary.phantomRate, 100);
  assert.equal(summary.verdict, 'VERIFIED');
  assert.ok(summary.baselineRate < 75, `Expected baseline < 75%, got ${summary.baselineRate}`);
  assert.ok(summary.phantomRareHits > 500, `Expected >500 rare trigger hits, got ${summary.phantomRareHits}`);
  assert.ok(evalMs < 1500, `Expected fast 10,000-session eval (<1500ms), took ${evalMs.toFixed(1)}ms`);

  // Verify inspectCell matches batch determinism
  const inspected = evaluator.inspectCell(8001);
  assert.equal(inspected.passed, true);

  const ci = wilsonConfidence95(10000, 10000);
  assert.ok(ci.lower > 99.9);
});

test('20-probe budget completes coverage-first discovery and honestly reaches VERIFIED', () => {
  const { spec, planner, chain, hypotheses, loggedProbes } = runAdaptiveDiscovery('VECTOR-42', 20);

  assert.equal(planner.probesExecuted, 20);
  assert.equal(planner.stoppedEarly, false);
  assert.equal(planner.stopReason, 'BUDGET_EXHAUSTED');
  // Coverage-first scheduling: the Phase-1 spine locks EVERY replica-visible
  // behaviour (all seven knowledge flags) by probe 16, well inside the budget.
  // The run still ends BUDGET_EXHAUSTED because Phase-2 confirmation facts
  // (e.g. closeKnown) remain unproven at probe 20 — the budget outcome is
  // reported honestly; it is the frozen replica that is now complete.
  assert.equal(planner.knowledge.magicKnown, true);
  assert.equal(planner.knowledge.checksumKnown, true);
  assert.equal(planner.knowledge.handshakeKnown, true);
  assert.equal(planner.knowledge.telemetryKnown, true);
  assert.equal(planner.knowledge.elevatedKnown, true);
  assert.equal(planner.knowledge.rareTriggerKnown, true);
  assert.equal(planner.knowledge.resetKnown, true);

  // Zero-hallucination audit still passes with 0 violations
  assert.equal(verifyHashChain(chain).valid, true);
  const audit = auditZeroHallucinationInvariants(chain, hypotheses);
  assert.equal(audit.valid, true, `Grounding violations: ${audit.violations.join('; ')}`);

  // Replica and Spec must contain NO undiscovered fields — discovery completed
  // inside the budget, so nothing is marked UNKNOWN and nothing is guessed.
  const py = generateReplicaPython(planner.knowledge, spec.seedWord, spec.targetHash);
  const md = generateSpecMarkdown(
    planner.knowledge,
    spec.seedWord,
    spec.targetHash,
    chain[chain.length - 1].hash,
    loggedProbes.length
  );
  assert.ok(!py.code.includes('# UNKNOWN'), 'Budget-20 replica should have no UNKNOWN fields');
  assert.ok(md.markdown.includes('PHANTOM-BOX Reconstructed Protocol Specification'));

  // 100% deterministic replay match on all logged probes
  const replica = new ReconstructedReplica(planner.knowledge);
  const replay = verifyLoggedProbesReplay(spec, replica, loggedProbes);
  assert.equal(replay.matched, loggedProbes.length);
  assert.equal(replay.rate, 100);

  const postSeed = computePostCommitSeed(py.hash, spec.targetHash, '2026-01-01T00:00:00.000Z');
  const evaluator = new PostCommitEvaluator(spec, planner.knowledge, postSeed);
  while (!evaluator.isComplete()) {
    evaluator.stepBatch(2000);
  }
  const summary = evaluator.getSummary();
  assert.equal(summary.verdict, 'VERIFIED');
  assert.ok(
    summary.phantomRate >= 99.0,
    `Expected >= 99% replica agreement at budget 20, got ${summary.phantomRate}`
  );
  assert.ok(summary.phantomRareHits > 500, `Expected >500 rare trigger hits, got ${summary.phantomRareHits}`);
});

test('Zero-hallucination guard rejects invented percentages, confidence claims, and unlogged hex bytes', () => {
  const genesis = createGenesisEntry('abcd', 'SEED-1', '2026-01-01T00:00:00.000Z');
  const e1 = appendEvidenceEntry([genesis], {
    type: 'PROBE',
    agent: 'PROBER',
    summary: 'Observed 0xE0',
    txBytes: [0x00, 0x00, 0x01],
    rxBytes: [0xaa, 0x55, 0x02, 0xe0],
    timestamp: '2026-01-01T00:00:01.000Z',
  });
  const chain = [genesis, e1];
  const fallback = 'Evidence #1: RX 0xE0; checksum=UNKNOWN.';

  // Invented percentage rejected
  const pct = guardLiveGeminiReading('I am 98% sure the header is 0xAA 0x55.', chain, fallback);
  assert.equal(pct.grounded, false);
  assert.equal(pct.text, fallback);

  // Invented confidence word rejected
  const conf = guardLiveGeminiReading('High confidence that magic is 0xAA.', chain, fallback);
  assert.equal(conf.grounded, false);
  assert.equal(conf.text, fallback);

  // Unlogged hex byte rejected
  const unlogged = guardLiveGeminiReading('Observed byte 0xFE in response.', chain, fallback);
  assert.equal(unlogged.grounded, false);
  assert.equal(unlogged.text, fallback);

  // Strictly grounded statement citing only logged bytes accepted
  const valid = guardLiveGeminiReading(
    'Observed RX 0xAA 0x55 status 0xE0; checksum formula is UNKNOWN.',
    chain,
    fallback
  );
  assert.equal(valid.grounded, true);
  assert.equal(valid.text, 'Observed RX 0xAA 0x55 status 0xE0; checksum formula is UNKNOWN.');

  // Invariant audit catches Supervisor illegally sending a probe
  const illegalProbe = appendEvidenceEntry(chain, {
    type: 'PROBE',
    agent: 'SUPERVISOR',
    summary: 'Illegal supervisor probe',
    txBytes: [0x01],
    rxBytes: [0xe1],
    timestamp: '2026-01-01T00:00:02.000Z',
  });
  const badAudit = auditZeroHallucinationInvariants([...chain, illegalProbe], []);
  assert.equal(badAudit.valid, false);
  assert.ok(badAudit.violations.length >= 1);
});

test('3-agent animation state machine has only doom/thor/reed and respects cooldown & vault gate', () => {
  let state = createInitialStageState();
  assert.deepEqual(Object.keys(state.agents).sort(), ['doom', 'reed', 'thor']);
  assert.equal(state.agents.doom.crewTitle, 'SUPERVISOR');
  assert.equal(state.agents.thor.crewTitle, 'PROBER');
  assert.equal(state.agents.reed.crewTitle, 'ANALYST');
  assert.equal(state.agents.thor.animation, 'agent_idle');
  assert.equal(state.vaultWheelReleased, false);

  state = reduceStageAnim(state, { type: 'PROBE_TX_SENT', timestampMs: 1000 });
  assert.equal(state.agents.thor.animation, 'thor_probe_strike');
  assert.equal(state.cableDirection, 'tx');

  state = reduceStageAnim(state, { type: 'HYPOTHESIS_DRAFTED', timestampMs: 2000 });
  assert.equal(state.agents.reed.animation, 'agent_working_hop');
  const keyBefore = state.agents.reed.animationKey;

  state = reduceStageAnim(state, { type: 'LLM_REQUEST_SENT', agent: 'reed', timestampMs: 2500 });
  assert.equal(state.agents.reed.animationKey, keyBefore);

  state = reduceStageAnim(state, { type: 'LLM_REQUEST_SENT', agent: 'reed', timestampMs: 3300 });
  assert.equal(state.agents.reed.animation, 'agent_thinking');

  state = reduceStageAnim(state, { type: 'MODEL_FROZEN', timestampMs: 4000 });
  assert.equal(state.freezeStampActive, true);
  assert.equal(state.agents.doom.animation, 'frozen_locked');
  assert.equal(state.agents.thor.animation, 'frozen_locked');
  assert.equal(state.agents.reed.animation, 'frozen_locked');

  state = reduceStageAnim(state, { type: 'VERDICT_VERIFIED', timestampMs: 5000 });
  assert.equal(state.vaultWheelReleased, true);
  assert.equal(state.agents.thor.animation, 'victory_jump');
  assert.equal(state.agents.reed.animation, 'victory_jump');
  assert.equal(state.agents.doom.animation, 'doom_approving_nod');
});
