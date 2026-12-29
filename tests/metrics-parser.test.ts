import assert from 'node:assert/strict';
import { appendFile, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseTelemetry, readMetrics } from '../src/metrics/parser.js';
import { telemetryEventSchema } from '../src/telemetry/schema.js';
import { createTelemetryStorage } from '../src/telemetry/storage.js';
import { pilotEvents, pilotEventsWithDuplicate } from './fixtures/telemetry.js';

const envelope = {
  schemaVersion: 1, sessionId: 's1', timestamp: '2026-12-29T10:00:00Z',
  mode: 'B', client: 'opencode', source: 'guard', participantId: 'P01',
};

function event(id: number, fields: object) {
  return telemetryEventSchema.parse({ ...envelope, eventId: `e${id}`, ...fields });
}

test('reconstructs the T1 pilot with no change from duplicate rows', () => {
  const pilot = parseTelemetry(pilotEvents);
  assert.deepEqual(parseTelemetry(pilotEventsWithDuplicate), pilot);
  assert.deepEqual(pilot.attempts.map(attempt => attempt.attemptId), ['a1', 'a2', 'a3', 'a4', 'a5']);
  assert.deepEqual(pilot.attempts.map(attempt => attempt.initialCheck?.phase),
    ['initial', 'initial', 'initial', 'initial', undefined]);
  assert.equal(pilot.attempts[3]!.initialCheck?.durationMs, 0);
  assert.equal(pilot.attempts[1]!.finished?.exitCode, 0);
  assert.deepEqual(pilot.attempts[4]!.issues, ['missing_finish', 'collection_gap']);
  assert.deepEqual(pilot.taskRuns.map(task => [task.taskId, task.decisions]),
    [['T1', 'observed'], ['T2', 'none'], ['T3', 'incomplete']]);
  assert.deepEqual(pilot.sessions[0]!.collectionErrors.map(error => error.reasonCode), ['WRITE_FAILED']);
});

test('excludes all conflicting ID copies and preserves independent sessions, including reused attempt IDs', () => {
  const task = { taskId: 'X1' };
  const tagged = { ...task, attemptId: 'a1' };
  const rows = [
    event(1, { ...task, eventType: 'task_started' }),
    event(2, { ...tagged, eventType: 'attempt_started' }),
    event(3, { ...tagged, eventType: 'attempt_finished', executionStatus: 'not_executed', reasonCode: 'BUSY' }),
    event(4, { ...task, eventType: 'task_finished', outcome: 'completed' }),
  ];
  const retry = rows.map((row, i) => event(i + 10, { ...row, eventId: `e${i + 10}`, sessionId: 's2' }));
  const equivalent = Object.fromEntries(Object.entries(rows[1]!).reverse());
  assert.deepEqual(parseTelemetry([...rows, telemetryEventSchema.parse(equivalent)]), parseTelemetry(rows));

  const actual = parseTelemetry([...rows, ...retry, { ...rows[2]!, sessionId: 's3' }]);
  assert.deepEqual(actual.conflictingEventIds, ['e3']);
  assert.deepEqual(actual.attempts.map(({ sessionId, attemptId, busy, initialCheck, finished }) =>
    [sessionId, attemptId, busy, initialCheck, finished?.eventId]),
  [['s1', 'a1', false, undefined, undefined], ['s2', 'a1', true, undefined, 'e12']]);
  assert.deepEqual(actual.taskRuns.map(({ sessionId, decisions }) => [sessionId, decisions]),
    [['s1', 'incomplete'], ['s2', 'none']]);
  assert.ok(actual.taskRuns[0]!.issues.includes('collection_gap'));
  assert.ok(actual.attempts[0]!.issues.includes('missing_finish'));
});

test('separates mode, client and build and never guesses a mode A link', () => {
  const a = { mode: 'A', source: 'opencode', clientVersion: '1.2.3', buildVersion: '1.0.0' };
  const task = { ...a, taskId: 'X1' };
  const otherClient = { ...task, client: 'vscode' };
  const otherClientVersion = { ...task, clientVersion: '1.2.4' };
  const otherBuild = { ...task, buildVersion: '1.0.1' };
  const otherMode = { ...task, mode: 'B', source: 'guard' };
  const manual = { ...task, source: 'manual', attemptId: 'a2' };
  const result = parseTelemetry([
    event(1, { ...task, eventType: 'task_started' }),
    event(2, { ...a, attemptId: 'a1', eventType: 'decision_requested' }),
    event(3, { ...manual, eventType: 'decision_finished', userDecision: 'allow_always' }),
    event(4, { ...task, eventType: 'task_finished', outcome: 'completed' }),
    ...[otherClient, otherClientVersion, otherBuild, otherMode].flatMap((context, i) => [
      event(10 + i * 2, { ...context, eventType: 'task_started' }),
      event(11 + i * 2, { ...context, eventType: 'task_finished', outcome: 'completed' }),
    ]),
  ]);
  assert.equal(result.taskRuns.length, 5);
  assert.deepEqual(result.taskRuns.map(taskRun => taskRun.decisions),
    ['incomplete', 'none', 'none', 'none', 'none']);
  assert.deepEqual(result.taskRuns[0]!.attempts.map(attempt => attempt.attemptId), ['a2']);
  assert.ok(result.taskRuns[0]!.issues.includes('unlinked_attempt'));
  assert.ok(result.attempts.every(attempt => attempt.issues.includes('unpaired_decision')));
  assert.equal(result.attempts[1]!.events[0]!.source, 'manual');
});

test('reports incompatible attempt context and distinguishes pre-display cancellation from a missed check', () => {
  const result = parseTelemetry([
    event(1, { attemptId: 'a1', eventType: 'attempt_started' }),
    event(2, { attemptId: 'a1', eventType: 'decision_finished', userDecision: 'cancel' }),
    event(3, { attemptId: 'a1', eventType: 'attempt_finished', executionStatus: 'not_executed', reasonCode: 'CANCELLED' }),
    event(4, { attemptId: 'a2', eventType: 'attempt_started', taskId: 'X1' }),
    event(5, { attemptId: 'a2', eventType: 'attempt_finished', taskId: 'X1', executionStatus: 'completed', checkMs: 0 }),
    event(6, { attemptId: 'a3', eventType: 'attempt_started', taskId: 'X1' }),
    event(7, { attemptId: 'a3', eventType: 'attempt_finished', taskId: 'X2', executionStatus: 'unknown' }),
  ]);
  assert.deepEqual(result.attempts.map(attempt => attempt.issues), [[], ['missing_initial_check'], ['conflicting_context']]);
  assert.deepEqual(result.taskRuns.map(task => task.attempts.map(attempt => attempt.attemptId)), [['a2']]);
  assert.deepEqual(result.taskRuns[0]!.issues, ['missing_start', 'missing_finish', 'incomplete_attempt', 'unlinked_attempt']);
});

test('reads actual local JSONL through T3 with session-scoped failures and gaps in journal order', async t => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'agent-guard-m1-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const storage = createTelemetryStorage(directory);
  const rows = [
    event(1, { eventType: 'task_started', taskId: 'X1' }),
    event(2, { eventType: 'collection_error', reasonCode: 'QUEUE_FULL', timestamp: '2026-12-29T10:01:00Z' }),
    event(3, { eventType: 'task_finished', taskId: 'X1', outcome: 'completed' }),
    event(4, { eventType: 'task_started', taskId: 'X2' }),
    event(5, { eventType: 'task_finished', taskId: 'X2', outcome: 'completed' }),
    event(6, { eventType: 'task_started', taskId: 'X3', sessionId: 's2' }),
    event(7, { eventType: 'task_finished', taskId: 'X3', sessionId: 's2', outcome: 'completed' }),
  ];
  for (const row of rows) await storage.append(row);
  await storage.append(rows[5]!);
  await appendFile(join(directory, 's2.jsonl'), 'private malformed row\n{"schemaVersion":2}\n{');

  const result = await readMetrics(storage, ['s1', 's2', 's1']);
  assert.deepEqual(result.taskRuns.map(task => [task.taskId, task.decisions, task.issues]), [
    ['X1', 'incomplete', ['collection_gap']], ['X2', 'none', []], ['X3', 'incomplete', ['collection_gap']],
  ]);
  assert.deepEqual(result.sessions[1]!.diagnostics, { malformedRows: 1, incompleteTails: 1, unsupportedVersions: 1 });
  assert.equal(JSON.stringify(result).includes('private malformed row'), false);
});
