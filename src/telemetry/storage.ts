import { lstat, mkdir, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { readTelemetry } from './export.js';
import { createJournalAccess, knownSessionIds } from './journal.js';
import { telemetryEventSchema, type TelemetryEvent } from './schema.js';

export interface TelemetryStorage {
  append(event: TelemetryEvent): Promise<void>;
  clearSessions?(sessionIds: readonly string[]): Promise<string[]>;
  holdSession?(sessionId: string): (() => void) | undefined;
}

export function telemetryDirectory(): string {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA;
    const userData = localAppData && isAbsolute(localAppData)
      ? localAppData : join(homedir(), 'AppData', 'Local');
    return join(userData, 'AgentGuard', 'telemetry');
  }
  return join(homedir(), '.local', 'share', 'agent-guard', 'telemetry');
}

// Share reservations between storage instances in this process.
const heldJournals = new Set<string>();

export function createTelemetryStorage(directory = telemetryDirectory()) {
  const journals = createJournalAccess(directory);

  function hold(ids: readonly string[]): (() => void) | undefined {
    const keys = ids.map(id => {
      const path = resolve(directory, id + '.jsonl');
      return process.platform === 'win32' ? path.toLowerCase() : path;
    });
    if (keys.some(key => heldJournals.has(key))) return undefined;
    for (const key of keys) heldJournals.add(key);
    return () => {
      for (const key of keys) heldJournals.delete(key);
    };
  }

  return {
    directory,
    listSessions: journals.listSessions,
    readSessions: (ids: readonly string[]) => readTelemetry(journals, ids),
    // Use the owning collector for cleanup while a writer can still be active.
    async clearSessions(sessionIds: readonly string[]) {
      const ids = knownSessionIds(sessionIds);
      const release = hold(ids);
      if (!release) throw new Error('Telemetry journal is busy');
      try {
        return await journals.clearSessions(ids);
      } finally {
        release();
      }
    },
    holdSession: (id: string) => hold(knownSessionIds([id])),
    async append(input: TelemetryEvent) {
      const parsed = telemetryEventSchema.safeParse(input);
      if (!parsed.success) throw new TypeError('Invalid telemetry event');
      const event = parsed.data;
      const path = join(directory, `${event.sessionId}.jsonl`);

      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (!(await lstat(directory)).isDirectory()) throw new Error('Invalid telemetry directory');
      const existing = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (existing && !existing.isFile()) throw new Error('Invalid telemetry journal');

      const journal = await open(path, 'a+', 0o600);
      try {
        const { size } = await journal.stat();
        const lastByte = Buffer.alloc(1);
        if (size > 0) await journal.read(lastByte, 0, 1, size - 1);
        // Keep a partial row from a previous failed append separate from the next row.
        const separator = size > 0 && lastByte[0] !== 0x0a ? '\n' : '';
        await journal.writeFile(separator + JSON.stringify(event) + '\n', 'utf8');
      } finally {
        await journal.close();
      }
    },
  };
}
