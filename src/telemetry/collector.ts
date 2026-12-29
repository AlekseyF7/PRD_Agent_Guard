import {
  createTelemetryId, TELEMETRY_SCHEMA_VERSION, telemetryEventSchema,
  type TelemetryEvent,
} from './schema.js';
import { knownSessionIds } from './journal.js';
import { createTelemetryStorage, type TelemetryStorage } from './storage.js';

type SessionStarted = Extract<TelemetryEvent, { eventType: 'session_started' }>;
type Envelope = 'schemaVersion' | 'eventId' | 'sessionId' | 'timestamp';
export type TelemetrySession = Omit<SessionStarted, Envelope | 'eventType'>;
export type TelemetryWarning = Exclude<
  Extract<TelemetryEvent, { eventType: 'collection_error' }>['reasonCode'], 'unknown'
>;

type EventInput<Event = TelemetryEvent> =
  Event extends { eventType: 'session_started' | 'collection_error' } ? never :
  Event extends TelemetryEvent ? Omit<Event, Exclude<keyof SessionStarted, 'eventType'>> : never;
export type TelemetryEventInput = EventInput;

export interface TelemetryCollectorOptions {
  storage?: TelemetryStorage;
  now?: () => Date;
  createId?: () => string;
  // Counts accepted events waiting or being written. Gap markers are coalesced.
  capacity?: number;
}

const overflow = Symbol('telemetry queue overflow');

export function createTelemetryCollector({
  storage = createTelemetryStorage(),
  now = () => new Date(),
  createId = createTelemetryId,
  capacity = 256,
}: TelemetryCollectorOptions = {}) {
  if (!Number.isSafeInteger(capacity) || capacity < 1) {
    throw new RangeError('Telemetry capacity must be a positive safe integer');
  }

  let session: SessionStarted | undefined;
  let releaseSession: (() => void) | undefined;
  let closed = false;
  let draining: Promise<void> | undefined;
  let clearing: Promise<string[]> | undefined;
  let pending = 0;
  let queuedOverflows = 0;
  const queue: (TelemetryEvent | typeof overflow)[] = [];
  const warnings = new Set<TelemetryWarning>();
  const observedWarnings = new Set<TelemetryWarning>();

  function sessionFields(start: SessionStarted) {
    const { mode, client, source, clientVersion, buildVersion, profileCode, participantId } = start;
    return { mode, client, source, clientVersion, buildVersion, profileCode, participantId };
  }

  function envelope(sessionId: string) {
    return { schemaVersion: TELEMETRY_SCHEMA_VERSION, eventId: createId(), sessionId, timestamp: now().toISOString() };
  }

  async function append(event: TelemetryEvent): Promise<boolean> {
    try {
      await storage.append(event);
      return true;
    } catch {
      warnings.add('WRITE_FAILED');
      observedWarnings.add('WRITE_FAILED');
      return false;
    }
  }

  function validate(build: () => unknown): TelemetryEvent | undefined {
    try {
      const result = telemetryEventSchema.safeParse(build());
      return result.success ? result.data : undefined;
    } catch {
      return undefined;
    }
  }

  async function reportGaps(start: SessionStarted): Promise<boolean> {
    for (const reasonCode of warnings) {
      const marker = validate(() => ({
        ...sessionFields(start), ...envelope(start.sessionId), eventType: 'collection_error', reasonCode,
      }));
      if (marker === undefined || !await append(marker)) return false;
      warnings.delete(reasonCode);
    }
    return true;
  }

  async function drain(start: SessionStarted): Promise<void> {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
      if (item === overflow) {
        queuedOverflows--;
        warnings.add('QUEUE_FULL');
        observedWarnings.add('QUEUE_FULL');
        await reportGaps(start);
      } else {
        if (await reportGaps(start)) await append(item);
        pending--;
      }
    }
    // Clear the worker in the same turn that observes an empty queue.
    draining = undefined;
  }

  function enqueue(start: SessionStarted, event: TelemetryEvent): void {
    queue.push(event);
    pending++;
    if (draining === undefined) {
      // Defer even a synchronous storage implementation off the producer's call stack.
      draining = Promise.resolve().then(() => drain(start));
    }
  }

  function stop(): Promise<void> {
    session = undefined;
    const release = releaseSession;
    releaseSession = undefined;
    if (release) {
      if (draining) void draining.then(release, release);
      else release();
    }
    return draining ?? Promise.resolve();
  }

  return {
    activeSessionId(mode: TelemetrySession['mode']): string | undefined {
      return session?.mode === mode ? session.sessionId : undefined;
    },

    getStatus() {
      const activeWarnings = new Set(observedWarnings);
      if (queuedOverflows > 0) activeWarnings.add('QUEUE_FULL');
      return { enabled: session !== undefined, warnings: [...activeWarnings] };
    },

    start(context: TelemetrySession): string | undefined {
      if (closed || session !== undefined || draining !== undefined || clearing !== undefined) return undefined;
      const event = validate(() => ({
        ...context, ...envelope(createId()), eventType: 'session_started',
      }));
      if (event?.eventType !== 'session_started') return undefined;
      if (storage.holdSession) {
        releaseSession = storage.holdSession(event.sessionId);
        if (!releaseSession) return undefined;
      }
      session = event;
      warnings.clear();
      observedWarnings.clear();
      enqueue(session, session);
      return session.sessionId;
    },

    record(sessionId: string, input: TelemetryEventInput): boolean {
      const start = session;
      if (start === undefined || sessionId !== start.sessionId) return false;
      if (pending >= capacity) {
        if (queue.at(-1) !== overflow) {
          queue.push(overflow);
          queuedOverflows++;
        }
        return false;
      }

      const event = validate(() => ({
        ...input, ...sessionFields(start), ...envelope(sessionId),
      }));
      if (event === undefined || event.eventType === 'session_started' ||
          event.eventType === 'collection_error') return false;
      enqueue(start, event);
      return true;
    },

    stop,

    async clearSessions(sessionIds: readonly string[]): Promise<string[]> {
      const ids = knownSessionIds(sessionIds);
      if (ids.length === 0) return [];
      const clear = storage.clearSessions?.bind(storage);
      if (!clear) throw new Error('Telemetry cleanup is unavailable');

      // Stop only a selected active session, then let its accepted writes finish.
      // When already stopped, draining can still refer to the previous session.
      const writes = session && ids.includes(session.sessionId) ? stop() :
        session === undefined ? draining : undefined;
      const previous = clearing;
      const cleanup = (async () => {
        await previous?.catch(() => undefined);
        await writes;
        return clear(ids);
      })();
      clearing = cleanup;
      try {
        return await cleanup;
      } finally {
        if (clearing === cleanup) clearing = undefined;
      }
    },

    close(): Promise<void> {
      closed = true;
      return stop();
    },
  };
}

export type TelemetryCollector = ReturnType<typeof createTelemetryCollector>;
