import { z } from 'zod';
import type { TelemetryCollector } from './collector.js';
import { exportTelemetryCsv } from './export.js';
import { telemetrySessionIdSchema } from './schema.js';
import type { createTelemetryStorage } from './storage.js';

const selection = z.array(telemetrySessionIdSchema).min(1);
const command = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('start'), consent: z.literal(true) }),
  z.strictObject({ operation: z.literal('stop') }),
  z.strictObject({ operation: z.literal('read'), sessionIds: selection }),
  z.strictObject({ operation: z.literal('export'), sessionIds: selection }),
  z.strictObject({ operation: z.literal('clear'), sessionIds: selection }),
]);

export function createTelemetryPanel(collector: TelemetryCollector, storage: ReturnType<typeof createTelemetryStorage>) {
  // A journal can disappear between the Windows metadata checks and the read.
  // Serialize panel reads with panel cleanup while leaving approval and stop independent.
  let journalWork = Promise.resolve();
  function withJournals<T>(operation: () => Promise<T>): Promise<T> {
    const work = journalWork.then(operation);
    journalWork = work.then(() => undefined, () => undefined);
    return work;
  }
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
        case 'start':
          if (!collector.start({ mode: 'B', source: 'guard', client: 'unknown', profileCode: 'paranoid' })) {
            throw new Error('Telemetry could not start');
          }
          return status();
        case 'stop':
          await collector.stop();
          return status();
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
