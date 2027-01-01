import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  MAX_EVIDENCE_ENTRIES,
  MAX_OBSERVATION_AGE_MS,
  appendEvidence,
  canRequestJev,
  canSendAction,
  createBlankRule,
  createRuleEngineState,
  evaluateRules,
  isObservationBlocked,
  proposalKey,
  sanitizeRuleForSave,
  simulateRules,
  validateRuleForSave,
} from '../src/modules/vision/actions/model.ts';
import {
  clearStoredRules,
  loadRules,
  ruleStorageKey,
  saveRules,
} from '../src/modules/vision/actions/storage.ts';
import {
  ACTION_TTL_MS,
  FrameDecoder,
  MockPicoChannel,
  PROTOCOL_VERSION,
  SerialProtocolSession,
  crc32,
  createAllowlistAction,
  decodeFrame,
  encodeFrame,
  requestWebSerialChannel,
  simulateProtocolSession,
  validateSafeGameAction,
  webSerialSupport,
} from '../src/modules/vision/actions/serial.ts';
import {
  JEV_MAX_FACTS,
  buildJevPreview,
  canCallJev,
  createJevRateLimiter,
  executeJevOnce,
  parseJevDecision,
  simulateJevPreview,
  validateJevInput,
} from '../src/modules/vision/actions/jev.ts';

const CLASSES = [
  'player',
  'enemy',
  'skill_ready',
  'skill_cooldown',
  'scene',
  'text',
  'verification_required',
];

function makeProject(id = 'project-a') {
  return {
    id,
    name: '离线测试项目',
    revision: 1,
    classes: [...CLASSES],
    images: [],
  };
}

function makeDetection(classId, confidence = 0.9) {
  return { classId, x: 0.5, y: 0.5, w: 0.2, h: 0.2, confidence };
}

function makeText(text, confidence = 0.9) {
  return { text, confidence, x: 0.5, y: 0.5, w: 0.2, h: 0.1 };
}

function makeObservation({ detections = [], texts = [], blocked = false } = {}) {
  return { detections, texts, latencyMs: 4, blocked };
}

function makeRule(overrides = {}, project = makeProject()) {
  return {
    ...createBlankRule(project, 1_000),
    id: 'rule_alpha',
    name: '技能就绪时轻触 W',
    classIds: [0, 2],
    textContains: '',
    confidenceThreshold: 0.65,
    consecutiveFrames: 1,
    priority: 10,
    cooldownMs: 1_000,
    expiresAt: null,
    action: { kind: 'keyTap', key: 'KeyW', holdMs: 60 },
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

function memoryStorage() {
  const values = new Map();
  return {
    values,
    getItem(key) {
      return values.has(key) ? values.get(key) : null;
    },
    setItem(key, value) {
      values.set(key, String(value));
    },
    removeItem(key) {
      values.delete(key);
    },
  };
}

test('rules are validated, saved per project, and never store OCR history', () => {
  const project = makeProject('project-a');
  const otherProject = makeProject('project-b');
  const storage = memoryStorage();
  const now = 10_000;

  const safetyRule = makeRule({ classIds: [6] }, project);
  assert.match(validateRuleForSave(safetyRule, project, now).join('|'), /验证|登录|人工暂停/);
  assert.match(validateRuleForSave(makeRule({ classIds: [] }, project), project, now).join('|'), /至少/);
  assert.match(
    validateRuleForSave(makeRule({ expiresAt: now - 1 }, project), project, now).join('|'),
    /晚于当前时间/,
  );
  assert.match(
    validateRuleForSave(
      makeRule({ action: { kind: 'script', source: 'console.log(1)' } }, project),
      project,
      now,
    ).join('|'),
    /受限游戏键|白名单/,
  );

  const ruleA = sanitizeRuleForSave(
    makeRule({ name: '  技能 + 场景  ', textContains: ' 敌人 ', classIds: [0, 2, 2] }, project),
    project,
    now,
  );
  assert.equal(ruleA.name, '技能 + 场景');
  assert.equal(ruleA.textContains, '敌人');
  assert.deepEqual(ruleA.classIds, [0, 2]);
  assert.deepEqual(validateRuleForSave(ruleA, project, now), []);
  const ruleB = makeRule({ id: 'rule_beta', name: '项目 B 规则', classIds: [0] }, otherProject);

  assert.equal(ruleStorageKey(project.id).includes(encodeURIComponent(project.id)), true);
  assert.notEqual(ruleStorageKey(project.id), ruleStorageKey(otherProject.id));
  assert.equal(saveRules(project, [ruleA], storage).ok, true);
  assert.equal(saveRules(otherProject, [ruleB], storage).ok, true);
  assert.deepEqual(loadRules(project, storage).map((rule) => rule.id), ['rule_alpha']);
  assert.deepEqual(loadRules(otherProject, storage).map((rule) => rule.id), ['rule_beta']);

  const sensitiveOcrText = '敌人：识别到的敏感OCR内容-不应写入任何历史';
  const observation = makeObservation({
    detections: [makeDetection(0), makeDetection(2)],
    texts: [makeText(sensitiveOcrText)],
  });
  const evaluation = evaluateRules(
    project,
    [ruleA],
    observation,
    1,
    createRuleEngineState(),
    now,
  );
  assert.equal(evaluation.status, 'proposal');
  const serializedEvidence = JSON.stringify(evaluation.evidence);
  assert.equal(serializedEvidence.includes(sensitiveOcrText), false);
  assert.equal(JSON.stringify([...storage.values.values()]).includes(sensitiveOcrText), false);

  storage.setItem(ruleStorageKey(project.id), '{broken json');
  assert.deepEqual(loadRules(project, storage), []);
  assert.equal(clearStoredRules(project.id, storage), true);
  const unsaved = saveRules(project, [ruleA], null);
  assert.equal(unsaved.ok, false);
  assert.match(unsaved.error, /本机存储/);
});

test('multi-class AND, optional OCR containment, confidence and evidence stay redacted', () => {
  const project = makeProject();
  const rule = makeRule(
    {
      classIds: [0, 1, 4],
      textContains: '准备战斗',
      confidenceThreshold: 0.7,
    },
    project,
  );
  const now = 50_000;
  const rawOcr = '发现敌人，准备战斗！秘密内容';
  const observation = makeObservation({
    detections: [
      makeDetection(0, 0.91),
      makeDetection(1, 0.78),
      makeDetection(4, 0.95),
    ],
    texts: [makeText(rawOcr, 0.82)],
  });
  const result = evaluateRules(
    project,
    [rule],
    observation,
    1,
    createRuleEngineState(),
    now,
  );
  assert.equal(result.status, 'proposal');
  assert.equal(result.selected?.rule.id, rule.id);
  assert.equal(result.selected?.confidence, 0.78);
  assert.equal(result.selected?.textConditionMet, true);
  assert.deepEqual(result.selected?.matchedClassIds, [0, 1, 4]);
  assert.equal(JSON.stringify(result.evidence).includes(rawOcr), false);
  assert.equal(JSON.stringify(result.evidence).includes('秘密内容'), false);

  const missingScene = makeObservation({
    detections: [makeDetection(0), makeDetection(1)],
    texts: [makeText(rawOcr)],
  });
  assert.equal(
    evaluateRules(project, [rule], missingScene, 2, result.nextState, now + 100).status,
    'no_match',
  );

  const lowConfidence = makeObservation({
    detections: [makeDetection(0, 0.95), makeDetection(1, 0.69), makeDetection(4, 0.95)],
    texts: [makeText(rawOcr, 0.95)],
  });
  assert.equal(
    evaluateRules(project, [rule], lowConfidence, 3, result.nextState, now + 200).status,
    'no_match',
  );

  const wrongText = makeObservation({
    detections: [makeDetection(0, 0.95), makeDetection(1, 0.95), makeDetection(4, 0.95)],
    texts: [makeText('其他文字', 0.95)],
  });
  assert.equal(
    evaluateRules(project, [rule], wrongText, 4, result.nextState, now + 300).status,
    'no_match',
  );

  const optionalTextRule = { ...rule, textContains: '' };
  const optionalResult = evaluateRules(
    project,
    [optionalTextRule],
    wrongText,
    5,
    createRuleEngineState(),
    now + 400,
  );
  assert.equal(optionalResult.status, 'proposal');
  assert.equal(optionalResult.selected?.textConditionMet, null);
});

test('debounce, priority, cooldown, expiry, pause and emergency are deterministic', () => {
  const project = makeProject();
  const low = makeRule({ id: 'rule_low', name: '低优先级', classIds: [0], priority: 1 });
  const high = makeRule({
    id: 'rule_high',
    name: '高优先级',
    classIds: [0, 2],
    priority: 50,
    consecutiveFrames: 2,
  });
  const observation = makeObservation({
    detections: [makeDetection(0, 0.9), makeDetection(2, 0.9)],
  });
  let state = createRuleEngineState();
  const first = evaluateRules(project, [low, high], observation, 1, state, 10_000);
  assert.equal(first.status, 'proposal');
  assert.equal(first.selected?.rule.id, 'rule_low');
  assert.equal(first.debounce.rule_high.count, 1);
  state = first.nextState;
  const second = evaluateRules(project, [low, high], observation, 2, state, 10_100);
  assert.equal(second.selected?.rule.id, 'rule_high');
  state = second.nextState;

  const cooledHigh = {
    lastFrameId: state.lastFrameId,
    matchCounts: state.matchCounts,
    lastSentAt: { ...state.lastSentAt, rule_high: 10_300 },
  };
  const duringCooldown = evaluateRules(
    project,
    [high],
    observation,
    3,
    cooledHigh,
    10_700,
  );
  assert.equal(duringCooldown.status, 'cooldown');
  assert.equal(duringCooldown.selected, null);
  assert.deepEqual(duringCooldown.cooldownRuleIds, ['rule_high']);

  const expired = {
    ...high,
    id: 'rule_expired',
    expiresAt: 10_600,
  };
  const expiredResult = evaluateRules(
    project,
    [expired],
    observation,
    4,
    cooledHigh,
    10_700,
  );
  assert.equal(expiredResult.status, 'expired');

  assert.equal(
    evaluateRules(project, [low], observation, 5, state, 10_800, { paused: true }).status,
    'paused',
  );
  assert.equal(
    evaluateRules(project, [low], observation, 6, state, 10_900, {
      emergencyStopped: true,
    }).status,
    'emergency_stop',
  );
  const blockedObservation = makeObservation({
    detections: [makeDetection(0)],
    blocked: true,
  });
  assert.equal(evaluateRules(project, [low], blockedObservation, 7, state, 11_000).status, 'blocked');
});

test('verification, CAPTCHA and login states always pause without exposing OCR text', () => {
  const project = makeProject();
  const challengeText = '请输入验证码 8848 完成安全验证';
  const textObservation = makeObservation({
    detections: [makeDetection(0, 0.99)],
    texts: [makeText(challengeText, 0.99)],
  });
  assert.equal(isObservationBlocked(project, textObservation), true);
  const rule = makeRule({ classIds: [0] }, project);
  const result = evaluateRules(project, [rule], textObservation, 1, createRuleEngineState(), 20_000);
  assert.equal(result.status, 'blocked');
  assert.equal(result.blocked, true);
  assert.equal(result.manualTakeover, true);
  assert.equal(JSON.stringify(result).includes(challengeText), false);

  const verificationClassObservation = makeObservation({
    detections: [makeDetection(6, 0.85)],
  });
  assert.equal(isObservationBlocked(project, verificationClassObservation), true);
  assert.equal(
    isObservationBlocked(project, makeObservation({ detections: [makeDetection(6, 0.01)] })),
    true,
  );
  assert.equal(
    isObservationBlocked(project, makeObservation({ texts: [makeText(challengeText, 0.01)] })),
    true,
  );
  const blockedFlag = makeObservation({ detections: [makeDetection(0)], blocked: true });
  assert.equal(isObservationBlocked(project, blockedFlag), true);
  assert.equal(isObservationBlocked(project, makeObservation({ detections: [makeDetection(0)] })), false);
});

test('debounce resets on missing frames, duplicate frame ids are stale, and preview is isolated', () => {
  const project = makeProject();
  const rule = makeRule({ classIds: [0], consecutiveFrames: 3, cooldownMs: 0 }, project);
  const observation = makeObservation({ detections: [makeDetection(0)] });
  const now = 30_000;
  let state = createRuleEngineState();
  const first = evaluateRules(project, [rule], observation, 100, state, now);
  assert.equal(first.status, 'debouncing');
  assert.equal(first.debounce[rule.id].count, 1);
  state = first.nextState;
  const duplicate = evaluateRules(project, [rule], observation, 100, state, now + 10);
  assert.equal(duplicate.status, 'stale');
  assert.equal(duplicate.nextState.matchCounts[rule.id], 1);
  const missing = evaluateRules(project, [rule], null, 101, duplicate.nextState, now + 20);
  assert.equal(missing.status, 'no_observation');
  assert.equal(missing.nextState.matchCounts[rule.id], 0);

  const preview = simulateRules(project, [rule], observation, 200, now + 30);
  assert.equal(preview.iterations, 3);
  assert.equal(preview.evaluation.status, 'proposal');
  assert.equal(state.matchCounts[rule.id], 1);
  assert.equal(preview.evaluation.nextState.matchCounts[rule.id], 3);

  const pausedPreview = simulateRules(project, [rule], observation, 200, now + 40, { paused: true });
  assert.equal(pausedPreview.evaluation.status, 'paused');
  assert.equal(pausedPreview.iterations, 1);
});

test('capture time bounds consecutive evidence, including slow startup and gaps', () => {
  const project = makeProject();
  const rule = makeRule({ classIds: [0], consecutiveFrames: 2 });
  const captured = (time) => ({
    ...makeObservation({ detections: [makeDetection(0)] }),
    capturedAt: time,
  });
  const first = evaluateRules(project, [rule], captured(5000), 1, createRuleEngineState(), 5100);
  const late = evaluateRules(project, [rule], captured(5050), 2, first.nextState, 8500);
  assert.equal(late.status, 'stale');
  assert.equal(late.nextState.matchCounts[rule.id], 0);
  const resumed = evaluateRules(project, [rule], captured(8400), 3, first.nextState, 8500);
  assert.equal(resumed.status, 'debouncing');
  const ok = evaluateRules(project, [rule], captured(8600), 4, resumed.nextState, 8700);
  assert.equal(ok.status, 'proposal');
  const blocked = evaluateRules(project, [rule], { ...captured(2000), blocked: true }, 5,
    ok.nextState, 8800);
  assert.equal(blocked.status, 'blocked');
});

test('manual confirmation gate blocks static, blocked, stale, paused and expired states', () => {
  const project = makeProject();
  const rule = makeRule({}, project);
  const observation = makeObservation({
    detections: [makeDetection(0), makeDetection(2)],
  });
  const result = evaluateRules(project, [rule], observation, 1, createRuleEngineState(), 40_000);
  const match = result.selected;
  assert.ok(match);
  const base = {
    live: true,
    visible: true,
    paused: false,
    emergencyStopped: false,
    observation,
    observationBlocked: false,
    observationReceivedAt: 40_000,
    now: 40_500,
    sessionReady: true,
    proposal: match,
    confirmation: {
      proposalKey: proposalKey(match),
      ruleId: match.rule.id,
      expiresAt: 46_000,
    },
    cooldownReady: true,
  };
  assert.equal(canSendAction(base).ok, true);
  assert.equal(canSendAction({ ...base, checkingText: true }).ok, false);
  assert.equal(canRequestJev({ ...base, checkingText: true }).ok, false);
  for (const capturedAt of [Number.NaN, base.now + 501, base.now - MAX_OBSERVATION_AGE_MS - 1]) {
    const stale = { ...base, observation: { ...observation, capturedAt } };
    assert.equal(canSendAction(stale).ok, false);
    assert.equal(canRequestJev(stale).ok, false);
  }
  for (const [patch, pattern] of [
    [{ live: false }, /静态|回放/],
    [{ visible: false }, /页面不可见/],
    [{ paused: true }, /暂停/],
    [{ emergencyStopped: true }, /急停/],
    [{ observationBlocked: true }, /人工接管|验证/],
    [{ observationReceivedAt: base.now - MAX_OBSERVATION_AGE_MS - 1 }, /过期/],
    [{ observation: null }, /缺少/],
    [{ sessionReady: false }, /未连接|握手/],
    [{ proposal: null }, /没有/],
    [{ cooldownReady: false }, /冷却/],
    [{ confirmation: null }, /明确确认/],
    [{ confirmation: { ...base.confirmation, expiresAt: base.now - 1 } }, /过期/],
    [
      {
        confirmation: {
          ...base.confirmation,
          proposalKey: 'different:key',
        },
      },
      /变化|确认/,
    ],
  ]) {
    const guard = canSendAction({ ...base, ...patch });
    assert.equal(guard.ok, false, JSON.stringify(patch));
    assert.match(guard.reason, pattern);
  }

  assert.equal(
    canRequestJev({ ...base, live: false, observationBlocked: false }).ok,
    false,
  );
  assert.equal(canRequestJev({ ...base, observationBlocked: true }).ok, false);
  assert.equal(canRequestJev({ ...base, paused: true }).ok, false);
  assert.equal(canRequestJev({ ...base, emergencyStopped: true }).ok, false);
  assert.equal(canRequestJev({ ...base, now: 50_000 }).ok, false);
  assert.equal(canRequestJev(base).ok, true);
});

test('evidence log deduplicates repeated states and is capped in memory', () => {
  const initial = [];
  const entry = {
    id: '1',
    at: 1,
    frameId: 1,
    status: 'no_match',
    detail: '当前帧未满足任何启用规则',
  };
  const once = appendEvidence(initial, entry);
  const twice = appendEvidence(once, { ...entry, id: '2', frameId: 2, at: 2 });
  assert.equal(twice.length, 1);
  let log = [];
  for (let index = 0; index < MAX_EVIDENCE_ENTRIES + 12; index += 1) {
    log = appendEvidence(log, { ...entry, id: String(index), frameId: index, at: index }, false);
  }
  assert.equal(log.length, MAX_EVIDENCE_ENTRIES);
  assert.equal(log[0].frameId, 12);
});

test('protocol framing validates CRC, streams fragments, and rejects unsafe actions', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  const helloPayload = {
    protocol: PROTOCOL_VERSION,
    session: 'session01',
    nonce: 'a'.repeat(32),
    capabilities: ['keyTap', 'mouseClick'],
  };
  const hello = encodeFrame('hello', 0, helloPayload);
  assert.deepEqual([...hello.slice(0, 4)], [0x4d, 0x52, 0x56, 0x31]);
  const decoded = decodeFrame(hello);
  assert.equal(decoded.type, 'hello');
  assert.equal(decoded.seq, 0);
  assert.deepEqual(decoded.payload, helloPayload);

  const second = encodeFrame('hello', 1, helloPayload);
  const joined = new Uint8Array(hello.length + second.length);
  joined.set(hello, 0);
  joined.set(second, hello.length);
  const decoder = new FrameDecoder();
  assert.equal(decoder.push(joined.slice(0, 5)).length, 0);
  assert.equal(decoder.push(joined.slice(5, hello.length - 3)).length, 0);
  const rest = decoder.push(joined.slice(hello.length - 3));
  assert.deepEqual(rest.map((frame) => frame.seq), [0, 1]);

  const tampered = hello.slice();
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => decodeFrame(tampered), /校验/);

  for (const invalid of [
    { kind: 'script', source: 'sendKeys' },
    { kind: 'keyTap', key: 'ShiftLeft', holdMs: 60 },
    { kind: 'keyTap', keys: ['ControlLeft', 'KeyC'], holdMs: 60 },
    { kind: 'keyTap', key: 'KeyW', holdMs: 60, script: 'inject' },
    { kind: 'keyTap', key: 'KeyW', holdMs: 201 },
    { kind: 'keyTap', key: 'KeyW', holdMs: 10 },
    { kind: 'mouseClick', button: 'back', holdMs: 60 },
    { kind: 'mouseClick', button: 'left', holdMs: 60, x: 100 },
  ]) {
    assert.equal(validateSafeGameAction(invalid), null, JSON.stringify(invalid));
  }
  assert.deepEqual(validateSafeGameAction({ kind: 'keyTap', key: 'KeyW', holdMs: 60 }), {
    kind: 'keyTap',
    key: 'KeyW',
    holdMs: 60,
  });
  assert.deepEqual(
    validateSafeGameAction({ kind: 'mouseClick', button: 'left', holdMs: 80 }),
    { kind: 'mouseClick', button: 'left', holdMs: 80 },
  );

  assert.throws(
    () =>
      encodeFrame('action', 1, {
        protocol: PROTOCOL_VERSION,
        session: 'session01',
        seq: 1,
        token: '1'.repeat(32),
        issuedAt: 100,
        notAfter: 100 + ACTION_TTL_MS,
        action: { kind: 'script', source: 'evil' },
      }),
    /白名单/,
  );
});

test('serial mock handshake, ACK, replay, expiry and timeout never retry', async () => {
  const simulation = await simulateProtocolSession(createAllowlistAction('keyTap'), {
    now: () => 90_000,
    token: 'a'.repeat(32),
  });
  assert.equal(simulation.accepted, true);
  assert.deepEqual(
    simulation.steps.map((step) => step.type),
    ['hello', 'welcome', 'action', 'ack'],
  );
  assert.match(simulation.steps[0].hex, /^4d525631/);
  assert.equal(simulation.steps[2].summary.includes('W'), true);

  let now = 100_000;
  const channel = new MockPicoChannel({ now: () => now });
  await channel.write(
    encodeFrame('hello', 0, {
      protocol: PROTOCOL_VERSION,
      session: 'session02',
      nonce: 'b'.repeat(32),
      capabilities: ['keyTap', 'mouseClick'],
    }),
  );
  await Promise.resolve();
  const baseAction = {
    protocol: PROTOCOL_VERSION,
    session: 'session02',
    seq: 1,
    token: 'c'.repeat(32),
    issuedAt: now,
    notAfter: now + ACTION_TTL_MS,
    action: { kind: 'keyTap', key: 'KeyW', holdMs: 60 },
  };
  await channel.write(encodeFrame('action', 1, baseAction));
  await Promise.resolve();
  assert.equal(channel.framesSent.at(-1).type, 'ack');
  assert.equal(channel.acceptedActions.length, 1);
  assert.equal(channel.framesSent.at(-1).payload.seq, 1);

  await channel.write(encodeFrame('action', 1, baseAction));
  await Promise.resolve();
  assert.equal(channel.framesSent.at(-1).type, 'nack');
  assert.equal(channel.framesSent.at(-1).payload.reason, 'sequence_error');

  await channel.write(
    encodeFrame('action', 2, { ...baseAction, seq: 2, issuedAt: now, notAfter: now + ACTION_TTL_MS }),
  );
  await Promise.resolve();
  assert.equal(channel.framesSent.at(-1).payload.reason, 'replayed_token');

  now = 200_000;
  await channel.write(
    encodeFrame('action', 2, {
      ...baseAction,
      seq: 2,
      token: 'd'.repeat(32),
      issuedAt: now - 2_000,
      notAfter: now - 1_000,
    }),
  );
  await Promise.resolve();
  assert.equal(channel.framesSent.at(-1).payload.reason, 'expired');

  const invalidActionAck = channel.respond({
    type: 'action',
    seq: 3,
    payload: {
      ...baseAction,
      seq: 3,
      token: 'e'.repeat(32),
      issuedAt: now,
      notAfter: now + ACTION_TTL_MS,
      action: { kind: 'script', source: 'evil' },
    },
  });
  const invalidActionNack = decodeFrame(invalidActionAck);
  assert.equal(invalidActionNack.type, 'nack');
  assert.equal(invalidActionNack.payload.reason, 'invalid_action');
  await channel.close();

  class DropActionChannel extends MockPicoChannel {
    respond(frame) {
      if (frame.type === 'action') return null;
      return super.respond(frame);
    }
  }
  const dropChannel = new DropActionChannel();
  const timeoutSession = new SerialProtocolSession(dropChannel, {
    ackTimeoutMs: 20,
    tokenFactory: () => 'f'.repeat(32),
    sessionIdFactory: () => 'timeout01',
  });
  await timeoutSession.handshake();
  await assert.rejects(
    timeoutSession.sendAction(createAllowlistAction('mouseClick')),
    /ACK 超时/,
  );
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(dropChannel.hostBytes.length, 2);
  assert.equal(dropChannel.framesReceived.filter((frame) => frame.type === 'action').length, 1);
  assert.equal(timeoutSession.ready, false);
  await timeoutSession.disconnect();

  class DelayedAckChannel extends MockPicoChannel {
    delayedAck = null;
    respond(frame) {
      if (frame.type === 'action') {
        this.delayedAck = super.respond(frame);
        return null;
      }
      return super.respond(frame);
    }
  }
  const delayedChannel = new DelayedAckChannel();
  const delayedSession = new SerialProtocolSession(delayedChannel, {
    ackTimeoutMs: 150,
    tokenFactory: () => '9'.repeat(32),
    sessionIdFactory: () => 'delayed01',
  });
  await delayedSession.handshake();
  const pendingAction = delayedSession.sendAction(createAllowlistAction('keyTap'));
  await new Promise((resolve) => setTimeout(resolve, 5));
  delayedSession.disarm();
  await assert.rejects(pendingAction, /解除武装/);
  assert.ok(delayedChannel.delayedAck);
  for (const handler of delayedChannel.handlers) handler(delayedChannel.delayedAck);
  assert.equal(delayedSession.ready, false);
  await delayedSession.disconnect();
});

test('Web Serial stays unavailable without browser permission and is never requested implicitly', async () => {
  assert.equal(webSerialSupport().supported, false);
  await assert.rejects(requestWebSerialChannel(), /Web Serial|桌面浏览器/);
});

test('Jev preview fits the backend fact contract and excludes OCR, images, tokens and logs', () => {
  const project = makeProject();
  const rules = [
    makeRule({ id: 'rule_a', name: '规则 A', classIds: [0], priority: 40 }, project),
    makeRule({ id: 'rule_b', name: '规则 B', classIds: [0], priority: 30 }, project),
    makeRule({ id: 'rule_c', name: '规则 C', classIds: [0], priority: 20 }, project),
    makeRule({ id: 'rule_d', name: '规则 D', classIds: [0], priority: 10 }, project),
  ];
  const sensitiveOcr = '绝密OCR原文-请勿发送';
  const observation = makeObservation({
    detections: [makeDetection(0, 0.93)],
    texts: [makeText(sensitiveOcr, 0.99)],
  });
  const evaluation = evaluateRules(
    project,
    rules,
    observation,
    1,
    createRuleEngineState(),
    60_000,
  );
  assert.equal(evaluation.eligible.length, 4);
  const preview = buildJevPreview(evaluation);
  assert.ok(preview);
  assert.ok(preview.facts.length <= JEV_MAX_FACTS);
  assert.equal(preview.candidates.length, 5);
  assert.equal(preview.candidates.at(-1).id, 'abstain');
  assert.ok(preview.facts.includes('candidate.3.rule_id=rule_d'));
  assert.equal(validateJevInput(preview.input), null);
  const serialized = JSON.stringify(preview.input);
  assert.equal(serialized.includes(sensitiveOcr), false);
  assert.equal(serialized.includes('data:image'), false);
  assert.equal(serialized.includes('base64'), false);
  assert.equal(serialized.includes('token='), false);
  assert.equal(serialized.includes('logs'), false);

  assert.match(
    validateJevInput({ ...preview.input, facts: ['文字=绝密OCR原文'] }) ?? '',
    /事实|自由文本/,
  );
  assert.match(
    validateJevInput({ ...preview.input, consent: false }) ?? '',
    /同意/,
  );
  assert.match(
    validateJevInput({ ...preview.input, image: 'data:image/png;base64,AAAA' }) ?? '',
    /只允许/,
  );
  assert.match(
    validateJevInput({
      ...preview.input,
      candidates: preview.input.candidates.filter((candidate) => candidate.id !== 'abstain'),
    }) ?? '',
    /abstain/,
  );
  assert.match(
    validateJevInput({
      ...preview.input,
      candidates: [
        ...preview.input.candidates,
        { id: 'rule_extra', label: '额外候选' },
      ],
    }) ?? '',
    /数量/,
  );
});

test('Jev gate, rate limit, simulated preview and one-shot response validation', async () => {
  assert.equal(canCallJev({
    enabled: false,
    configured: false,
    guardOk: true,
    guardReason: '',
    preview: null,
    retryAfterMs: 0,
  }).ok, false);

  const limiter = createJevRateLimiter({
    minIntervalMs: 5_000,
    windowMs: 60_000,
    maxPerWindow: 2,
  });
  assert.equal(limiter.take(0).ok, true);
  assert.equal(limiter.take(1_000).ok, false);
  assert.equal(limiter.take(5_000).ok, true);
  assert.equal(limiter.take(10_000).ok, false);
  limiter.reset();
  assert.equal(limiter.take(20_000).ok, true);

  const project = makeProject();
  const rule = makeRule({ id: 'rule_one', name: '规则一', classIds: [0] }, project);
  const evaluation = evaluateRules(
    project,
    [rule],
    makeObservation({ detections: [makeDetection(0)] }),
    1,
    createRuleEngineState(),
    70_000,
  );
  const preview = buildJevPreview(evaluation);
  assert.ok(preview);
  assert.equal(
    canCallJev({
      enabled: true,
      configured: true,
      guardOk: true,
      guardReason: '',
      preview,
      retryAfterMs: 0,
    }).ok,
    true,
  );

  const simulated = simulateJevPreview(preview, false);
  assert.equal(simulated.simulated, true);
  assert.equal(simulated.confidence, 0);
  assert.match(simulated.note, /MERIDIAN_OPENCODE_API_KEY/);
  assert.match(simulated.note, /OPENCODE_API_KEY/);

  let calls = 0;
  const decision = await executeJevOnce(preview.input, async (input) => {
    calls += 1;
    assert.equal(input.consent, true);
    return { choice: 'rule_one', confidence: 0.79 };
  });
  assert.deepEqual(decision, { choice: 'rule_one', confidence: 0.79 });
  assert.equal(calls, 1);

  await assert.rejects(
    executeJevOnce(preview.input, async () => ({ choice: 'script', confidence: 0.99 })),
    /候选之外/,
  );
  assert.equal(calls, 1);
  assert.throws(
    () => parseJevDecision({ choice: 'rule_one', confidence: 1.2 }, preview.candidates),
    /置信度/,
  );
  assert.throws(
    () => parseJevDecision({ choice: 'rule_one', confidence: 0.8, token: 'x' }, preview.candidates),
    /未允许字段/,
  );
});

test('ActionPanel source exposes clear target, consent and manual-takeover guards', async () => {
  const paths = {
    panel: '../src/modules/vision/actions/ActionPanel.tsx',
    controller: '../src/modules/vision/actions/useVisionActions.ts',
    pico: '../src/modules/vision/actions/PicoSection.tsx',
    jev: '../src/modules/vision/actions/JevSection.tsx',
    proposal: '../src/modules/vision/actions/ProposalSection.tsx',
    transport: '../src/modules/vision/actions/transport.ts',
  };
  const files = Object.fromEntries(
    await Promise.all(
      Object.entries(paths).map(async ([key, path]) => [
        key,
        await readFile(new URL(path, import.meta.url), 'utf8'),
      ]),
    ),
  );
  const ui = [files.panel, files.controller, files.pico, files.jev, files.proposal].join('\n');
  assert.match(files.pico, /Pico 2 的键鼠会作用于目标机/);
  assert.match(files.pico, /独立目标电脑/);
  assert.match(files.panel, /需要人工接管/);
  assert.match(files.panel, /静态图片 \/ 视频回放只用于预览/);
  assert.match(files.jev, /默认关闭/);
  assert.match(files.jev, /同意并发送 1 次/);
  assert.match(files.proposal, /确认发送 1 次/);
  assert.match(files.controller, /visionApi\.jev/);
  assert.match(files.controller, /requestWebSerialChannel/);
  assert.doesNotMatch(ui, /navigator\.serial/);
  assert.doesNotMatch(ui, /KeyboardEvent|clipboard\.writeText|dispatchEvent\(new KeyboardEvent/);
  const { transport } = files;
  assert.match(transport, /requestPort\(\)/);
  assert.doesNotMatch(transport, /KeyboardEvent|clipboard|__TAURI__/);
});
