import type { TelemetryCollector, TelemetryEventInput } from './collector.js';
import { createTelemetryId, type PilotContext } from './schema.js';

type WithoutAttemptId<Event> = Event extends { attemptId: string } ? Omit<Event, 'attemptId'> : never;
type AttemptEvent = WithoutAttemptId<TelemetryEventInput>;

/** Internal context, pinned to the session that accepted the start of this attempt. */
export interface AttemptTelemetry {
  readonly attemptId: string;
  readonly sessionId: string;
  readonly record: (event: AttemptEvent) => void;
}

export function startExecutionAttempt(collector?: TelemetryCollector, pilot?: PilotContext): AttemptTelemetry | undefined {
  try {
    const sessionId = collector?.activeSessionId('B');
    if (!collector || !sessionId) return undefined;
    const attemptId = createTelemetryId();
    const task = pilot ? { taskId: pilot.taskId, scenarioId: pilot.scenarioId } : {};
    if (!collector.record(sessionId, { eventType: 'attempt_started', attemptId, operation: 'execute_command', ...task })) {
      return undefined;
    }
    return {
      attemptId,
      sessionId,
      record(event) {
        try {
          collector.record(sessionId, { ...event, ...task, attemptId });
        } catch {
          // A telemetry failure must not change the result of the protected operation.
        }
      },
    };
  } catch {
    return undefined;
  }
}
