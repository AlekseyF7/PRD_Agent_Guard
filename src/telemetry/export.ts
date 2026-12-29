import { TELEMETRY_SCHEMA_VERSION, telemetryEventSchema, type TelemetryEvent } from './schema.js';
import { knownSessionIds } from './journal.js';

type JournalReader = { readSession(id: string): Promise<Buffer | undefined> };

export interface TelemetryReadResult {
  events: TelemetryEvent[];
  diagnostics: {
    malformedRows: number;
    incompleteTails: number;
    unsupportedVersions: number;
  };
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function parseRow(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(utf8.decode(bytes));
  } catch {
    return undefined;
  }
}

export async function readTelemetry(
  storage: JournalReader, sessionIds: readonly string[],
): Promise<TelemetryReadResult> {
  const events: TelemetryEvent[] = [];
  const diagnostics = { malformedRows: 0, incompleteTails: 0, unsupportedVersions: 0 };
  for (const id of knownSessionIds(sessionIds)) {
    const bytes = await storage.readSession(id);
    if (!bytes) continue;

    let start = 0;
    for (let end = bytes.indexOf(0x0a); end !== -1; end = bytes.indexOf(0x0a, start)) {
      const row = parseRow(bytes.subarray(start, end));
      start = end + 1;
      if (typeof row === 'object' && row !== null && 'schemaVersion' in row &&
          Number.isInteger(row.schemaVersion) && row.schemaVersion !== TELEMETRY_SCHEMA_VERSION) {
        diagnostics.unsupportedVersions++;
        continue;
      }

      const parsed = telemetryEventSchema.safeParse(row);
      if (parsed.success && parsed.data.sessionId === id) {
        events.push(parsed.data);
      } else {
        diagnostics.malformedRows++;
      }
    }
    if (start < bytes.length) diagnostics.incompleteTails++;
  }
  return { events, diagnostics };
}

type EventKeys<Event> = Event extends TelemetryEvent ? keyof Event : never;
type Column = EventKeys<TelemetryEvent>;
const columns = [
  'schemaVersion', 'eventId', 'sessionId', 'timestamp', 'eventType', 'mode', 'client', 'source',
  'clientVersion', 'buildVersion', 'profileCode', 'participantId', 'taskId', 'scenarioId', 'attemptId',
  'operation', 'phase', 'policyDecision', 'analysis', 'ruleIds', 'durationMs', 'reasonCode',
  'channel', 'transferDecision', 'dataClasses', 'outcome', 'modelCode', 'inputTokens', 'outputTokens',
  'choices', 'userDecision', 'executionStatus', 'exitCode', 'checkMs',
] as const satisfies readonly Column[];

function csvCell(value: unknown): string {
  if (value === undefined) return '';
  const text = Array.isArray(value) ? JSON.stringify(value) : String(value);
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

export async function exportTelemetryCsv(
  storage: { readSessions(ids: readonly string[]): Promise<TelemetryReadResult> },
  sessionIds: readonly string[],
) {
  const { events, diagnostics } = await storage.readSessions(sessionIds);
  const rows = events.map(event => {
    const fields: Partial<Record<Column, unknown>> = event;
    return columns.map(column => csvCell(fields[column])).join(',');
  });
  return { csv: [columns.join(','), ...rows, ''].join('\r\n'), diagnostics };
}
