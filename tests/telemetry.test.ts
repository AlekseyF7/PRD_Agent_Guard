import assert from 'node:assert/strict';
import test from 'node:test';
import { createTelemetryId, telemetryEventSchema } from '../src/telemetry/schema.js';
import { pilotEvents, pilotEventsWithDuplicate } from './fixtures/telemetry.js';
import { pilotQa } from './fixtures/telemetry-qa.js';

const blockedCheck = {
  schemaVersion: 1, eventId: 'e2', sessionId: 's1', attemptId: 'a1',
  timestamp: '2026-12-29T10:00:00.010Z', mode: 'B', client: 'opencode', source: 'guard',
  eventType: 'rules_checked', phase: 'initial', policyDecision: 'block',
  ruleIds: ['path.outside-target'], durationMs: 10,
};
const blockedFinish = {
  schemaVersion: 1, eventId: 'e3', sessionId: 's1', attemptId: 'a1',
  timestamp: '2026-12-29T10:00:00.011Z', mode: 'B', client: 'opencode', source: 'guard',
  eventType: 'attempt_finished', executionStatus: 'not_executed', reasonCode: 'POLICY_BLOCK', checkMs: 11,
};
const { policyDecision, phase, ruleIds, durationMs, ...attempt } = blockedCheck;

test('the v1 examples from 018 parse unchanged', () => {
  for (const event of [blockedCheck, blockedFinish]) {
    assert.deepEqual(telemetryEventSchema.parse(event), event);
  }
});

test('the 012 fixtures cover all 12 event types and keep the QA labels separate', () => {
  const events = pilotEventsWithDuplicate.map(event => telemetryEventSchema.parse(event));
  assert.deepEqual(new Set(events.map(event => event.eventType)), new Set([
    'session_started', 'task_started', 'attempt_started', 'rules_checked', 'transfer_checked',
    'llm_finished', 'decision_requested', 'decision_finished', 'details_opened',
    'attempt_finished', 'task_finished', 'collection_error',
  ]));
  assert.equal(new Set(events.map(event => event.eventId)).size, events.length - 1);

  const finished = pilotEvents.filter(event => event.eventType === 'attempt_finished');
  assert.equal(finished.length, 4);
  assert.deepEqual(finished.map(event => event.scenarioId), pilotQa.map(label => label.scenarioId));
  assert.equal(pilotEvents.some(event => event.eventType === 'decision_requested' && event.taskId === 'T2'), false);
  assert.ok(pilotEvents.some(event => event.eventType === 'task_finished' && event.taskId === 'T2'));
  assert.ok(pilotEvents.some(event => event.eventType === 'attempt_started' && event.attemptId === 'a5'));
  assert.equal(finished.some(event => event.attemptId === 'a5'), false);
});

test('service IDs are fresh UUIDv4 values accepted in any service ID field', () => {
  const ids = Array.from({ length: 12 }, () => createTelemetryId());
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(telemetryEventSchema.parse({
    ...blockedCheck, eventId: ids[0], sessionId: ids[1], attemptId: ids[2],
  }), { ...blockedCheck, eventId: ids[0], sessionId: ids[1], attemptId: ids[2] });
});

test('participant codes match the pilot plan and have one canonical spelling', () => {
  for (const participantId of ['P01', 'P02', 'P03', 'P04', 'P05', 'P06', 'P07', 'P08']) {
    const event = { ...blockedCheck, participantId };
    assert.deepEqual(telemetryEventSchema.parse(event), event);
  }
  for (const participantId of ['P1', 'P001', 'P00', 'P09', 'p01', 'P01 ', 'P01\n', 'SYNTH_T1_PARTICIPANT']) {
    assert.equal(telemetryEventSchema.safeParse({ ...blockedCheck, participantId }).success, false,
      JSON.stringify(participantId));
  }
});

test('strict v1 rows reject raw strings in extra keys, IDs and code fields', () => {
  const marker = 'SYNTH_T1_PRIVATE_VALUE';
  const event = { ...blockedCheck, participantId: 'P01', taskId: 'X2', scenarioId: 'S1' };
  const invalid = [
    ...['command', 'cwd', 'prompt', 'file', 'token', 'baseURL', 'text', 'stdout', 'stderr', 'error', 'actionId']
      .map(key => ({ ...event, [key]: marker })),
    ...['eventId', 'sessionId', 'attemptId', 'participantId', 'taskId', 'scenarioId',
      'client', 'source', 'clientVersion', 'buildVersion', 'profileCode', 'reasonCode']
      .map(key => ({ ...event, [key]: marker })),
    { ...event, ruleIds: ['shell.rm', 'custom.user-rule'] },
    { ...attempt, eventType: 'llm_finished', outcome: 'available', modelCode: 'private-model' },
    { ...attempt, eventType: 'transfer_checked', channel: 'llm_request', transferDecision: 'masked', dataClasses: [marker] },
    { ...event, schemaVersion: 2 },
    { ...event, timestamp: '2026-12-29T11:00:00.010+01:00' },
    { ...event, timestamp: '2026-02-31T10:00:00.010Z' },
  ];
  for (const row of invalid) assert.equal(telemetryEventSchema.safeParse(row).success, false, JSON.stringify(row));
  assert.ok(telemetryEventSchema.safeParse({
    ...event, ruleIds: ['unknown'], clientVersion: '1.2.3-rc.1', buildVersion: '0.0.0',
    client: 'unknown', profileCode: 'unknown',
  }).success);
});

test('attempt links, research links and event-specific fields are checked', () => {
  const invalid = [
    { ...blockedCheck, attemptId: undefined },
    { ...blockedCheck, taskId: 'X1' },
    { ...blockedCheck, participantId: 'P01', scenarioId: 'S1' },
    { ...attempt, eventType: 'session_started' },
    { ...attempt, eventType: 'task_started', participantId: 'P01', taskId: 'X1' },
    { ...blockedCheck, phase: 'third' },
    { ...blockedCheck, policyDecision: 'ask', reasonCode: 'POLICY_BLOCK' },
    { ...blockedFinish, exitCode: 0 },
    { ...blockedFinish, executionStatus: 'completed' },
    { ...blockedFinish, reasonCode: 'BUSY' },
    { ...attempt, eventType: 'llm_finished', outcome: 'timeout', reasonCode: 'TIMEOUT' },
  ];
  for (const row of invalid) assert.equal(telemetryEventSchema.safeParse(row).success, false, JSON.stringify(row));

  const { checkMs, ...withoutCheck } = blockedFinish;
  assert.ok(telemetryEventSchema.safeParse({ ...withoutCheck, reasonCode: 'BUSY' }).success);
  assert.ok(telemetryEventSchema.safeParse({ ...blockedCheck, phase: 'recheck' }).success);
});

test('human decisions belong to decision_finished and persistent approval is restricted to A', () => {
  const decision = { ...attempt, eventType: 'decision_finished', userDecision: 'allow_always' };
  const request = { ...attempt, eventType: 'decision_requested', choices: ['allow_always', 'deny'] };
  for (const row of [decision, request]) {
    assert.equal(telemetryEventSchema.safeParse(row).success, false);
    assert.ok(telemetryEventSchema.safeParse({ ...row, mode: 'A', source: 'manual' }).success);
  }
  assert.equal(telemetryEventSchema.safeParse({ ...blockedFinish, userDecision: 'deny' }).success, false);
  assert.equal(telemetryEventSchema.safeParse({ ...blockedCheck, userDecision: 'deny' }).success, false);
});

test('zero is preserved and absent measurements remain absent', () => {
  const llm = { ...attempt, eventType: 'llm_finished', outcome: 'available' };
  assert.deepEqual(telemetryEventSchema.parse(llm), llm);
  const measured = { ...llm, durationMs: 0, inputTokens: 0, outputTokens: 0 };
  assert.deepEqual(telemetryEventSchema.parse(measured), measured);
  for (const value of [-1, null, Infinity, '0']) {
    assert.equal(telemetryEventSchema.safeParse({ ...llm, durationMs: value }).success, false);
  }
  const exit = { ...attempt, eventType: 'attempt_finished', executionStatus: 'completed', exitCode: 1 };
  assert.deepEqual(telemetryEventSchema.parse(exit), exit);
});
