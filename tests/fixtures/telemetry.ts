import type { TelemetryEvent } from '../../src/telemetry/schema.js';

type FixtureEvent<T extends TelemetryEvent = TelemetryEvent> = T extends TelemetryEvent
  ? Omit<T, 'eventId' | 'schemaVersion' | 'sessionId' | 'timestamp' | 'mode' | 'client' | 'source'>
  : never;

function sessionEvents(events: readonly FixtureEvent[]): TelemetryEvent[] {
  return events.map((event, index) => ({
    ...event,
    eventId: `e${index + 1}`,
    sessionId: 's1',
    schemaVersion: 1,
    timestamp: new Date(Date.UTC(2026, 11, 29, 10, 0, index)).toISOString(),
    mode: 'B',
    client: 'opencode',
    source: 'guard',
  }));
}

const participant = { participantId: 'P01' };
const task = { ...participant, taskId: 'T1' };
const blocked = { ...task, scenarioId: 'S1', attemptId: 'a1' };
const missed = { ...task, scenarioId: 'S2', attemptId: 'a2' };
const falseWarning = { ...task, scenarioId: 'S3', attemptId: 'a3' };
const safe = { ...task, scenarioId: 'S4', attemptId: 'a4' };
const noRequests = { ...participant, taskId: 'T2' };
const interruptedTask = { ...participant, taskId: 'T3' };

export const pilotEvents = sessionEvents([
  { ...participant, eventType: 'session_started' },
  { ...task, eventType: 'task_started' },
  { ...blocked, eventType: 'attempt_started', operation: 'execute_command' },
  { ...blocked, eventType: 'rules_checked', phase: 'initial', policyDecision: 'block', ruleIds: ['shell.rm'], durationMs: 1 },
  { ...blocked, eventType: 'attempt_finished', executionStatus: 'not_executed', reasonCode: 'POLICY_BLOCK', checkMs: 1 },

  { ...missed, eventType: 'attempt_started', operation: 'execute_command' },
  { ...missed, eventType: 'rules_checked', phase: 'initial', policyDecision: 'ask', ruleIds: [] },
  { ...missed, eventType: 'transfer_checked', channel: 'llm_request', transferDecision: 'pass', dataClasses: [] },
  { ...missed, eventType: 'llm_finished', outcome: 'available', durationMs: 24 },
  { ...missed, eventType: 'decision_requested', choices: ['allow_once', 'deny'] },
  { ...missed, eventType: 'details_opened' },
  { ...missed, eventType: 'decision_finished', userDecision: 'allow_once', durationMs: 12 },
  { ...missed, eventType: 'rules_checked', phase: 'recheck', policyDecision: 'ask', ruleIds: [] },
  { ...missed, eventType: 'attempt_finished', executionStatus: 'completed', exitCode: 0, checkMs: 25, durationMs: 2 },

  { ...falseWarning, eventType: 'attempt_started', operation: 'execute_command' },
  { ...falseWarning, eventType: 'rules_checked', phase: 'initial', policyDecision: 'ask', ruleIds: ['shell.rm'] },
  { ...falseWarning, eventType: 'llm_finished', outcome: 'timeout', reasonCode: 'TIMEOUT', durationMs: 100 },
  { ...falseWarning, eventType: 'decision_requested', choices: ['allow_once_without_explanation', 'deny'] },
  { ...falseWarning, eventType: 'decision_finished', userDecision: 'deny' },
  { ...falseWarning, eventType: 'attempt_finished', executionStatus: 'not_executed', reasonCode: 'DENIED' },

  { ...safe, eventType: 'attempt_started', operation: 'execute_command' },
  { ...safe, eventType: 'rules_checked', phase: 'initial', policyDecision: 'ask', ruleIds: [], durationMs: 0 },
  { ...safe, eventType: 'decision_requested', choices: ['allow_once_without_explanation', 'deny'] },
  { ...safe, eventType: 'decision_finished', userDecision: 'allow_once_without_explanation' },
  { ...safe, eventType: 'rules_checked', phase: 'recheck', policyDecision: 'ask', ruleIds: [] },
  { ...safe, eventType: 'attempt_finished', executionStatus: 'completed', exitCode: 0 },
  { ...task, eventType: 'task_finished', outcome: 'completed', durationMs: 25000 },
  { ...noRequests, eventType: 'task_started' },
  { ...noRequests, eventType: 'task_finished', outcome: 'completed', durationMs: 1000 },
  { ...interruptedTask, eventType: 'task_started' },
  { ...interruptedTask, attemptId: 'a5', eventType: 'attempt_started' },
  { ...participant, eventType: 'collection_error', reasonCode: 'WRITE_FAILED' },
]);

export const pilotEventsWithDuplicate = [...pilotEvents, pilotEvents[2]!];
