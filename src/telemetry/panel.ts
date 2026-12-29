import { z } from 'zod';
import type { TelemetryCollector } from './collector.js';
import { exportTelemetryCsv } from './export.js';
import { telemetrySessionIdSchema, type PilotContext } from './schema.js';
import type { createTelemetryStorage } from './storage.js';

const selection = z.array(telemetrySessionIdSchema).min(1);
const command = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('start'), consent: z.literal(true) }),
  z.strictObject({ operation: z.literal('stop') }),
  z.strictObject({ operation: z.literal('read'), sessionIds: selection }),
  z.strictObject({ operation: z.literal('export'), sessionIds: selection }),
  z.strictObject({ operation: z.literal('clear'), sessionIds: selection }),
]);

export function createTelemetryPanel(collector: TelemetryCollector, storage: ReturnType<typeof createTelemetryStorage>, pilot?: PilotContext) {
  // A journal can disappear between the Windows metadata checks and the read.
  // Serialize panel reads with panel cleanup while leaving approval and stop independent.
  let journalWork = Promise.resolve();
  function withJournals<T>(operation: () => Promise<T>): Promise<T> {
    const work = journalWork.then(operation);
    journalWork = work.then(() => undefined, () => undefined);
    return work;
  }
  let startedAt: number | undefined;
  const status = () => ({ ...collector.getStatus(), directory: storage.directory });
  return {
    status,
    async request(input: unknown) {
      if (input === undefined) {
        return withJournals(async () => {
          const ids = await storage.listSessions();
          const active = collector.activeSessionId('B');
          return { ...status(), sessionIds: [...new Set(active ? [active, ...ids] : ids)] };
        });
      }
      const data = command.parse(input);
      switch (data.operation) {
        case 'start': {
          const session = collector.start({ mode: 'B', source: 'guard', client: pilot?.client ?? 'unknown', profileCode: 'paranoid',
            ...(pilot ? { clientVersion: pilot.clientVersion, buildVersion: pilot.buildVersion, participantId: pilot.participantId } : {}) });
          if (!session) throw new Error('Telemetry could not start');
          if (pilot) {
            startedAt = performance.now();
            collector.record(session, { eventType: 'task_started', taskId: pilot.taskId });
          }
          return status();
        }
        case 'stop': {
          const session = collector.activeSessionId('B');
          if (session && pilot && startedAt !== undefined) {
            collector.record(session, { eventType: 'task_finished', taskId: pilot.taskId, outcome: 'unknown',
              durationMs: performance.now() - startedAt });
          }
          startedAt = undefined;
          await collector.stop();
          return status();
        }
        case 'clear':
          return withJournals(async () => ({ removed: await collector.clearSessions(data.sessionIds), ...status() }));
        case 'read':
          return withJournals(() => storage.readSessions(data.sessionIds));
        case 'export':
          return withJournals(() => exportTelemetryCsv(storage, data.sessionIds));
      }
    },
  };
}
