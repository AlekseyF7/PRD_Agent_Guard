import { readFile } from 'node:fs/promises';
import { manualObservationEvents } from '../dist/src/telemetry/manual.js';
import { createTelemetryStorage } from '../dist/src/telemetry/storage.js';

try {
  if (process.argv.length !== 3) throw new Error();
  const events = manualObservationEvents(JSON.parse(await readFile(process.argv[2], 'utf8')));
  const storage = createTelemetryStorage();
  for (const event of events) await storage.append(event);
  console.log(events[0].sessionId);
} catch {
  console.error('Наблюдения не импортированы полностью. Проверьте согласие, поля протокола и локальное хранилище.');
  process.exitCode = 1;
}
