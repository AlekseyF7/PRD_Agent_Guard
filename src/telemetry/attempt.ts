import type { TelemetryCollector, TelemetryEventInput } from './collector.js';
import { createTelemetryId } from './schema.js';

type WithoutAttemptId<Event> = Event extends { attemptId: string } ? Omit<Event, 'attemptId'> : never;
type AttemptEvent = WithoutAttemptId<TelemetryEventInput>;

/** Internal context, pinned to the session that accepted the start of this attempt. */
export interface AttemptTelemetry {
  readonly attemptId: string;
  readonly sessionId: string;
  readonly record: (event: AttemptEvent) => void;
}

export function startExecutionAttempt(collector?: TelemetryCollector): AttemptTelemetry | undefined {
  try {
    const sessionId = collector?.activeSessionId('B');
    if (!collector || !sessionId) return undefined;
    const attemptId = createTelemetryId();
    if (!collector.record(sessionId, { eventType: 'attempt_started', attemptId, operation: 'execute_command' })) {
      return undefined;
    }
    return {
      attemptId,
      sessionId,
      record(event) {
        try {
          collector.record(sessionId, { ...event, attemptId });
        } catch {
          // A telemetry failure must not change the result of the protected operation.
        }
      },
    };
  } catch {
    return undefined;
  }
}
