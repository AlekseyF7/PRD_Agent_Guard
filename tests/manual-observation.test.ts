import assert from 'node:assert/strict';
import { test } from 'node:test';
import { manualObservationEvents } from '../src/telemetry/manual.js';
import { parseTelemetry } from '../src/metrics/parser.js';
import { createTelemetryCollector } from '../src/telemetry/collector.js';
import { startExecutionAttempt } from '../src/telemetry/attempt.js';
import { createTelemetryPanel } from '../src/telemetry/panel.js';
import { createTelemetryStorage } from '../src/telemetry/storage.js';
import type { TelemetryEvent } from '../src/telemetry/schema.js';

const start = '2026-12-29T13:00:00.000Z';
const finish = '2026-12-29T13:00:03.000Z';
const context = { participantId: 'P01', taskId: 'T1', scenarioId: 'S1', client: 'gigacode', clientVersion: '1.0.0', buildVersion: '0.0.0' } as const;

test('manual GigaCode observations link a task and observed decisions without invented timing', () => {
  const events = manualObservationEvents({ consent: true, context, start, finish, outcome: 'completed', attempts: [{
    start, prompt: start, decision: { at: finish, outcome: 'deny' }, finish: { at: finish, status: 'not_executed' },
  }] });
  const result = parseTelemetry(events);
  assert.equal(result.taskRuns[0]?.decisions, 'observed');
  assert.equal(result.taskRuns[0]?.attempts.length, 1);
  assert.ok(events.every(event => event.source === 'manual' && event.mode === 'A'));
  assert.ok(events.every(event => !('durationMs' in event) || event.durationMs === undefined));
});

test('manual import rejects arbitrary text and records no invented outcome for an unobserved operation', () => {
  const input = { consent: true, context, start, finish, outcome: 'unknown', attempts: [{ start, prompt: start }] };
  assert.throws(() => manualObservationEvents({ ...input, consent: false }));
  assert.throws(() => manualObservationEvents({ ...input, attempts: [{ start, prompt: finish, decision: { at: start, outcome: 'deny' } }] }));
  assert.throws(() => manualObservationEvents({ ...input, attempts: [{ start, command: 'synthetic text' }] }));
  const events = manualObservationEvents(input);
  assert.equal(events.some(event => event.eventType === 'attempt_finished' || event.eventType === 'decision_finished'), false);
  assert.equal(parseTelemetry(events).taskRuns[0]?.decisions, 'incomplete');
});

test('opt-in B session puts task boundaries and attempt events under the same pilot context', async () => {
  const events: TelemetryEvent[] = [];
  const collector = createTelemetryCollector({ storage: { async append(event) { events.push(event); } } });
  const panel = createTelemetryPanel(collector, createTelemetryStorage(), context);
  assert.equal(startExecutionAttempt(collector, context), undefined);
  await panel.request({ operation: 'start', consent: true });
  const attempt = startExecutionAttempt(collector, context);
  assert.ok(attempt);
  attempt.record({ eventType: 'attempt_finished', executionStatus: 'not_executed', reasonCode: 'DENIED' });
  await panel.request({ operation: 'stop' });
  const task = parseTelemetry(events).taskRuns[0];
  assert.equal(task?.attempts.length, 1);
  assert.equal(task?.client, 'gigacode');
  assert.equal(task?.finished?.outcome, 'unknown');
  assert.deepEqual(events.map(event => event.eventType), ['session_started', 'task_started', 'attempt_started', 'attempt_finished', 'task_finished']);
});
