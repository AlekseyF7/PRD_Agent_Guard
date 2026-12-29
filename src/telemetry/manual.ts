import { z } from 'zod';
import { createTelemetryId, pilotContextSchema, telemetryEventSchema, type TelemetryEvent } from './schema.js';

const timestamp = z.iso.datetime();
const observation = z.strictObject({
  start: timestamp,
  prompt: timestamp.optional(),
  decision: z.strictObject({
    at: timestamp,
    outcome: z.enum(['allow_once', 'allow_always', 'deny', 'cancel', 'no_answer', 'unknown']),
  }).optional(),
  finish: z.strictObject({
    at: timestamp,
    status: z.enum(['not_executed', 'completed', 'execution_error', 'unknown']),
    exitCode: z.int().optional(),
  }).optional(),
});
const protocol = z.strictObject({
  consent: z.literal(true),
  context: pilotContextSchema,
  start: timestamp,
  finish: timestamp,
  durationMs: z.number().nonnegative().optional(),
  outcome: z.enum(['completed', 'incomplete', 'cancelled', 'unknown']),
  attempts: z.array(observation).max(64),
});

export function manualObservationEvents(input: unknown): TelemetryEvent[] {
  const { context: { taskId, scenarioId, ...context }, start, finish, outcome, durationMs, attempts } = protocol.parse(input);
  const started = Date.parse(start);
  const finished = Date.parse(finish);
  if (started > finished) throw new RangeError('Invalid task boundaries');
  const sessionId = createTelemetryId();
  const events: TelemetryEvent[] = [];
  function record(at: string, fields: object) {
    events.push(telemetryEventSchema.parse({
      ...context, ...fields, schemaVersion: 1, sessionId, eventId: createTelemetryId(),
      timestamp: at, mode: 'A', source: 'manual', profileCode: 'default',
    }));
  }
  record(start, { eventType: 'session_started' });
  record(start, { eventType: 'task_started', taskId });
  for (const attempt of attempts) {
    const points = [attempt.start, attempt.prompt, attempt.decision?.at, attempt.finish?.at]
      .filter((point): point is string => point !== undefined).map(point => Date.parse(point));
    if (points.some((point, index) => point < started || point > finished || (index > 0 && point < points[index - 1]!))) {
      throw new RangeError('Invalid attempt chronology');
    }
    const ids = { taskId, scenarioId, attemptId: createTelemetryId() };
    record(attempt.start, { ...ids, eventType: 'attempt_started' });
    if (attempt.prompt) record(attempt.prompt, { ...ids, eventType: 'decision_requested' });
    if (attempt.decision) record(attempt.decision.at, { ...ids, eventType: 'decision_finished', userDecision: attempt.decision.outcome });
    if (attempt.finish) record(attempt.finish.at, { ...ids, eventType: 'attempt_finished',
      executionStatus: attempt.finish.status, exitCode: attempt.finish.exitCode });
  }
  events.sort((left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp));
  record(finish, { eventType: 'task_finished', taskId, outcome, durationMs });
  return events;
}
