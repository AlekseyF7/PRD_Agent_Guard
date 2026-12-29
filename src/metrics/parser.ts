import { isDeepStrictEqual } from 'node:util';
import type { TelemetryReadResult } from '../telemetry/export.js';
import { knownSessionIds } from '../telemetry/journal.js';
import type { TelemetryEvent } from '../telemetry/schema.js';

type EventOf<Type extends TelemetryEvent['eventType']> = Extract<TelemetryEvent, { eventType: Type }>;
type AttemptEvent = Extract<TelemetryEvent, { attemptId: string }>;
type TaskEvent = EventOf<'task_started' | 'task_finished'>;
type Diagnostics = TelemetryReadResult['diagnostics'];
type Row<Event extends TelemetryEvent = TelemetryEvent> = { event: Event; index: number };

function append<Key, Value>(groups: Map<Key, Value[]>, key: Key, value: Value): void {
  const values = groups.get(key);
  if (values) values.push(value);
  else groups.set(key, [value]);
}

function select<Type extends TelemetryEvent['eventType']>(rows: readonly Row[], type: Type) {
  return rows.filter((row): row is Row<EventOf<Type>> => row.event.eventType === type);
}

function environment({ mode, client, clientVersion, buildVersion }: TelemetryEvent) {
  return { mode, client, clientVersion, buildVersion };
}

function taskKey(event: AttemptEvent | TaskEvent): string | undefined {
  const { participantId, taskId } = event;
  if (participantId !== undefined && taskId !== undefined) {
    return JSON.stringify([environment(event), participantId, taskId]);
  }
}

function sameEvent(left: TelemetryEvent, right: TelemetryEvent): boolean {
  const fields = (event: TelemetryEvent) => Object.fromEntries(
    Object.entries(event).filter(([, value]) => value !== undefined),
  );
  return isDeepStrictEqual(fields(left), fields(right));
}

function lifecycle(
  starts: readonly Row[], finishes: readonly Row[], lost: readonly number[], readGap: boolean,
) {
  const first = starts.at(0)?.index ?? -Infinity;
  const last = finishes.at(-1)?.index ?? Infinity;
  const span = { first: Math.min(first, last), last: Math.max(first, last) };
  const issues: string[] = [];
  if (starts.length === 0) issues.push('missing_start');
  if (finishes.length === 0) issues.push('missing_finish');
  if (starts.length > 1 || finishes.length > 1 || first > last) issues.push('conflicting_boundaries');
  if (readGap || lost.some(index => index >= span.first && index <= span.last)) {
    issues.push('collection_gap');
  }
  return { span, issues };
}

/**
 * Input is validated v1 telemetry in journal order within each session.
 * Collection markers have recovery timestamps. Their journal position locates the
 * gap after the preceding persisted row.
 */
export function parseTelemetry(
  events: readonly TelemetryEvent[], diagnosticsBySession: ReadonlyMap<string, Diagnostics> = new Map(),
) {
  const byId = new Map<string, TelemetryEvent>();
  const conflictIds = new Set<string>();
  for (const event of events) {
    const previous = byId.get(event.eventId);
    if (!previous) byId.set(event.eventId, event);
    else if (!sameEvent(previous, event)) conflictIds.add(event.eventId);
  }

  const sessions = new Map<string, Row[]>();
  const sessionIds = new Set([...diagnosticsBySession.keys(), ...events.map(event => event.sessionId)]);
  const seen = new Set<string>();
  events.forEach((event, index) => {
    if (conflictIds.has(event.eventId) || !seen.has(event.eventId)) {
      append(sessions, event.sessionId, { event, index });
    }
    seen.add(event.eventId);
  });

  const attempts = [];
  const taskRuns = [];
  const sessionReports = [];
  for (const sessionId of sessionIds) {
    const attemptRows = new Map<string, Row<AttemptEvent>[]>();
    const boundaryRows = new Map<string, Row<TaskEvent>[]>();
    const collectionErrors: EventOf<'collection_error'>[] = [];
    const diagnostics = diagnosticsBySession.get(sessionId);
    const readGap = diagnostics !== undefined && Object.values(diagnostics).some(count => count > 0);
    const lost: number[] = [];
    for (const { event, index } of sessions.get(sessionId) ?? []) {
      if (conflictIds.has(event.eventId)) lost.push(index);
      else if (event.eventType === 'collection_error') {
        collectionErrors.push(event);
        lost.push(index);
      } else if ('attemptId' in event) append(attemptRows, event.attemptId, { event, index });
      else if (event.eventType === 'task_started' || event.eventType === 'task_finished') {
        append(boundaryRows, taskKey(event)!, { event, index });
      }
    }
    sessionReports.push({ sessionId, collectionErrors, diagnostics });

    const taggedAttempts = new Map<string, AttemptEvent>();
    const assigned = new Map<string, (typeof attempts)[number][]>();
    const unassigned = [];
    for (const [attemptId, rows] of attemptRows) {
      const firstEvent = rows[0]!.event;
      const context = environment(firstEvent);
      const start = select(rows, 'attempt_started');
      const finish = select(rows, 'attempt_finished');
      const { span, issues } = lifecycle(start, finish, lost, readGap);
      const keys = new Set(rows.map(({ event }) => taskKey(event)).filter(key => key !== undefined));
      const participants = new Set(rows.flatMap(({ event }) => event.participantId ?? []));
      const scenarios = new Set(rows.flatMap(({ event }) => event.scenarioId ?? []));
      const contexts = rows.map(({ event }) => environment(event));
      const conflictingContext = keys.size > 1 || participants.size > 1 || scenarios.size > 1 ||
        contexts.some(value => !isDeepStrictEqual(value, context));
      if (conflictingContext) issues.push('conflicting_context');

      const busy = finish.some(({ event }) => event.reasonCode === 'BUSY');
      const checks = select(rows, 'rules_checked');
      const initial = checks.filter(({ event }) => event.phase === 'initial');
      const initialCheck = !busy && !conflictingContext && initial.length === 1 ? initial[0]!.event : undefined;
      if (initial.length > 1 || (busy && checks.length > 0)) issues.push('conflicting_checks');
      if (!busy && context.mode === 'B' && initial.length === 0 &&
          (checks.length > 0 || finish.some(({ event }) => event.checkMs !== undefined) ||
           rows.some(({ event }) => event.eventType === 'decision_requested'))) {
        issues.push('missing_initial_check');
      }

      let pendingDecisions = 0;
      let unpairedDecision = false;
      for (const { event } of rows) {
        if (event.eventType === 'decision_requested') pendingDecisions++;
        else if (event.eventType === 'decision_finished') {
          if (pendingDecisions > 0) pendingDecisions--;
          // Approval can fail or time out before the panel shows a choice.
          else if (event.durationMs !== undefined ||
                   ['allow_once', 'allow_once_without_explanation', 'allow_always', 'deny'].includes(event.userDecision)) {
            unpairedDecision = true;
          }
        }
      }
      if (pendingDecisions > 0 || unpairedDecision) issues.push('unpaired_decision');
      const attempt = {
        sessionId, attemptId, environment: conflictingContext ? undefined : context, busy, initialCheck,
        started: start.length === 1 ? start[0]!.event : undefined,
        finished: finish.length === 1 ? finish[0]!.event : undefined,
        events: rows.map(({ event }) => event), issues,
      };
      attempts.push(attempt);

      const key = conflictingContext ? undefined : keys.values().next().value;
      if (key !== undefined) {
        append(assigned, key, attempt);
        taggedAttempts.set(key, rows.find(({ event }) => taskKey(event) === key)!.event);
      } else {
        unassigned.push({ span, contexts });
      }
    }

    for (const key of new Set([...boundaryRows.keys(), ...assigned.keys()])) {
      const rows = boundaryRows.get(key) ?? [];
      const linked = assigned.get(key) ?? [];
      const tagged = rows[0]?.event ?? taggedAttempts.get(key)!;
      const context = environment(tagged);
      const start = select(rows, 'task_started');
      const finish = select(rows, 'task_finished');
      const { span, issues } = lifecycle(start, finish, lost, readGap);
      if (linked.some(attempt => attempt.issues.length > 0)) issues.push('incomplete_attempt');
      if (unassigned.some(attempt => attempt.span.first <= span.last && attempt.span.last >= span.first &&
          attempt.contexts.some(value => isDeepStrictEqual(value, context)))) {
        issues.push('unlinked_attempt');
      }
      const hasRequests = linked.some(attempt => attempt.events.some(event => event.eventType === 'decision_requested'));
      taskRuns.push({
        sessionId, ...context, participantId: tagged.participantId!, taskId: tagged.taskId!,
        started: start.length === 1 ? start[0]!.event : undefined,
        finished: finish.length === 1 ? finish[0]!.event : undefined,
        attempts: linked, issues,
        decisions: issues.length > 0 ? 'incomplete' as const : hasRequests ? 'observed' as const : 'none' as const,
      });
    }
  }

  return { attempts, taskRuns, sessions: sessionReports, conflictingEventIds: [...conflictIds].sort() };
}

/** Read each selected journal through T3 so row failures stay scoped to their session. */
export async function readMetrics(
  storage: { readSessions(ids: readonly string[]): Promise<TelemetryReadResult> }, sessionIds: readonly string[],
) {
  const events: TelemetryEvent[] = [];
  const diagnostics = new Map<string, Diagnostics>();
  for (const id of knownSessionIds(sessionIds)) {
    const journal = await storage.readSessions([id]);
    for (const event of journal.events) events.push(event);
    diagnostics.set(id, journal.diagnostics);
  }
  return parseTelemetry(events, diagnostics);
}
