import assert from 'node:assert/strict';
import { lstat, mkdtemp, mkdir, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createTelemetryId, telemetryEventSchema, type TelemetryEvent } from '../src/telemetry/schema.js';
import {
  createTelemetryCollector, type TelemetryEventInput, type TelemetrySession,
} from '../src/telemetry/collector.js';
import { createTelemetryStorage, telemetryDirectory } from '../src/telemetry/storage.js';

const context = { mode: 'B', client: 'opencode', source: 'guard' } satisfies TelemetrySession;
const attemptId = 'a1';
const attempt = { eventType: 'attempt_started', attemptId } satisfies TelemetryEventInput;
const blocked = {
  eventType: 'rules_checked', attemptId, phase: 'initial', policyDecision: 'block',
  ruleIds: ['path.outside-target'], durationMs: 0,
} satisfies TelemetryEventInput;
const finished = {
  eventType: 'attempt_finished', attemptId, executionStatus: 'not_executed', reasonCode: 'POLICY_BLOCK',
} satisfies TelemetryEventInput;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function tempDirectory(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agent-guard-telemetry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, 'журнал');
}

async function readEvents(directory: string, sessionId: string): Promise<TelemetryEvent[]> {
  const text = await readFile(join(directory, `${sessionId}.jsonl`), 'utf8');
  assert.ok(text.endsWith('\n'));
  return text.trimEnd().split('\n').map(line => telemetryEventSchema.parse(JSON.parse(line)));
}

test('the collector creates no journal before explicit start and drains ordered JSONL on stop', async t => {
  const directory = await tempDirectory(t);
  const instant = Date.UTC(2026, 11, 29, 10);
  let tick = 0;
  let nextId = 0;
  const ids = Array.from({ length: 10 }, createTelemetryId);
  const collector = createTelemetryCollector({
    storage: createTelemetryStorage(directory),
    now: () => new Date(instant + tick++),
    createId: () => ids[nextId++]!,
  });
  assert.equal(collector.record('s1', attempt), false);
  await collector.stop();
  await assert.rejects(lstat(directory), { code: 'ENOENT' });
  assert.equal(nextId, 0);

  const first = collector.start(context);
  assert.equal(first, ids[0]);
  assert.ok(first);
  assert.equal(collector.start(context), undefined);
  for (const event of [attempt, blocked, finished]) assert.equal(collector.record(first, event), true);

  const stopping = collector.stop();
  assert.equal(collector.record(first, attempt), false);
  assert.equal(collector.start(context), undefined);
  await stopping;
  const rows = await readEvents(directory, first);
  assert.deepEqual(rows.map(row => row.eventType), ['session_started', 'attempt_started', 'rules_checked', 'attempt_finished']);
  assert.deepEqual(rows.map(row => row.eventId), ids.slice(1, 5));
  assert.deepEqual(rows.map(row => row.timestamp), [0, 1, 2, 3].map(offset => new Date(instant + offset).toISOString()));
  assert.ok(rows.every(row => row.sessionId === first));
  assert.equal(rows.find(row => row.eventType === 'rules_checked')?.durationMs, 0);
  assert.deepEqual(await readdir(directory), [`${first}.jsonl`]);

  const second = collector.start(context);
  assert.ok(second && second !== first);
  assert.equal(collector.record(first, attempt), false);
  assert.equal(collector.record(second, attempt), true);
  await collector.close();
  assert.deepEqual((await readEvents(directory, second)).map(row => row.eventType), ['session_started', 'attempt_started']);
  assert.equal(collector.start(context), undefined);
  assert.equal(collector.record(second, attempt), false);
  assert.deepEqual(collector.getStatus(), { enabled: false, warnings: [] });
});

test('one writer drains the bounded queue and records a gap for overflow without waiting on the producer', { timeout: 5000 }, async () => {
  const rows: TelemetryEvent[] = [];
  const firstWrite = deferred();
  const entered = deferred();
  const collector = createTelemetryCollector({
    capacity: 2,
    storage: {
      async append(row) {
        if (row.eventType === 'session_started') {
          entered.resolve();
          await firstWrite.promise;
        }
        rows.push(row);
      },
    },
  });
  const sessionId = collector.start(context);
  assert.ok(sessionId);
  assert.equal(collector.record(sessionId, attempt), true);
  assert.equal(rows.length, 0);
  await entered.promise;
  assert.equal(collector.record(sessionId, blocked), false);
  assert.equal(collector.record(sessionId, finished), false);
  assert.deepEqual(collector.getStatus(), { enabled: true, warnings: ['QUEUE_FULL'] });

  const closing = collector.close();
  assert.equal(collector.close(), closing);
  assert.equal(collector.record(sessionId, finished), false);
  assert.equal(rows.length, 0);
  firstWrite.resolve();
  await closing;
  assert.deepEqual(rows.map(row => row.eventType), ['session_started', 'attempt_started', 'collection_error']);
  assert.equal(rows.find(row => row.eventType === 'collection_error')?.reasonCode, 'QUEUE_FULL');
  assert.deepEqual(collector.getStatus(), { enabled: false, warnings: ['QUEUE_FULL'] });
});

test('a real write failure raises a safe warning and a recovery row precedes resumed collection', { timeout: 5000 }, async t => {
  const directory = await tempDirectory(t);
  const storage = createTelemetryStorage(directory);
  const failed = deferred();
  const started = deferred();
  const collector = createTelemetryCollector({
    storage: {
      async append(row) {
        try {
          await storage.append(row);
          if (row.eventType === 'session_started') started.resolve();
        } catch (error) {
          failed.resolve();
          throw error;
        }
      },
    },
  });
  const sessionId = collector.start(context);
  assert.ok(sessionId);
  await started.promise;

  // A directory at the journal filename prevents an append without touching a real user journal.
  const path = join(directory, `${sessionId}.jsonl`);
  const prefix = await readFile(path);
  await rm(path);
  await mkdir(path);
  assert.equal(collector.record(sessionId, attempt), true);
  await failed.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(collector.getStatus(), { enabled: true, warnings: ['WRITE_FAILED'] });

  await rmdir(path);
  await writeFile(path, prefix);
  assert.equal(collector.record(sessionId, { ...attempt, attemptId: 'a2' }), true);
  await collector.stop();
  assert.deepEqual(collector.getStatus(), { enabled: false, warnings: ['WRITE_FAILED'] });
  const rows = await readEvents(directory, sessionId);
  assert.deepEqual(rows.map(row => row.eventType), ['session_started', 'collection_error', 'attempt_started']);
  const marker = rows.find(row => row.eventType === 'collection_error');
  assert.equal(marker?.reasonCode, 'WRITE_FAILED');
  assert.deepEqual(Object.keys(marker ?? {}).sort(), [
    'client', 'eventId', 'eventType', 'mode', 'reasonCode', 'schemaVersion', 'sessionId', 'source', 'timestamp',
  ].sort());
  assert.equal(rows.find(row => row.eventType === 'attempt_started')?.attemptId, 'a2');
});

test('persistent failures leave a warning on close and never expose the exception or replay lost events', async () => {
  let writes = 0;
  const collector = createTelemetryCollector({
    storage: {
      append() {
        writes++;
        throw new Error('SYNTH_T2_PRIVATE_DISK_ERROR');
      },
    },
  });
  const sessionId = collector.start(context);
  assert.ok(sessionId);
  for (const event of [attempt, blocked, finished]) assert.equal(collector.record(sessionId, event), true);
  await collector.close();
  assert.equal(writes, 4);
  assert.deepEqual(collector.getStatus(), { enabled: false, warnings: ['WRITE_FAILED'] });
});

test('the collector and storage reject raw values and write a detached snapshot of accepted fields', async t => {
  const directory = await tempDirectory(t);
  const storage = createTelemetryStorage(directory);
  const collector = createTelemetryCollector({ storage });
  const secret = 'SYNTH_T2_СЕКРЕТ';
  assert.equal(collector.start({ ...context, participantId: secret }), undefined);
  await assert.rejects(lstat(directory), { code: 'ENOENT' });
  const sessionId = collector.start(context);
  assert.ok(sessionId);
  const rows = [
    ...['command', 'cwd', 'prompt', 'file', 'token', 'baseURL', 'text', 'stdout', 'stderr', 'error', 'actionId',
      'attemptId', 'taskId', 'scenarioId'].map(key => ({ ...attempt, [key]: secret })),
    { ...blocked, ruleIds: [secret] },
    { ...attempt, eventType: 'llm_finished', outcome: 'available', modelCode: secret },
  ];
  for (const row of rows) assert.equal(collector.record(sessionId, row as TelemetryEventInput), false);
  const valid = { ...blocked, ruleIds: [...blocked.ruleIds] };
  assert.equal(collector.record(sessionId, valid), true);
  valid.ruleIds.length = 0;
  await collector.close();

  const recorded = await readEvents(directory, sessionId);
  assert.equal(recorded.length, 2);
  assert.deepEqual(recorded.find(row => row.eventType === 'rules_checked')?.ruleIds, blocked.ruleIds);
  const first = recorded[0]!;
  await assert.rejects(storage.append({ ...first, sessionId: '../outside' }), { message: 'Invalid telemetry event' });
  await assert.rejects(storage.append({ ...first, clientVersion: secret }), { message: 'Invalid telemetry event' });
  assert.equal((await readFile(join(directory, `${sessionId}.jsonl`), 'utf8')).includes(secret), false);
  assert.deepEqual(await readdir(directory), [`${sessionId}.jsonl`]);
});

test('the default location is user-local and a partial row does not swallow the next append', async t => {
  const location = telemetryDirectory();
  const userDirectory = process.platform === 'win32' && isAbsolute(process.env.LOCALAPPDATA ?? '')
    ? process.env.LOCALAPPDATA! : homedir();
  const subdirectory = relative(userDirectory, location);
  assert.ok(subdirectory && subdirectory !== '..' && !subdirectory.startsWith('..' + (process.platform === 'win32' ? '\\' : '/')));
  assert.equal(isAbsolute(subdirectory), false);
  assert.throws(() => createTelemetryStorage('relative'), /absolute/);

  const directory = await tempDirectory(t);
  const storage = createTelemetryStorage(directory);
  const collector = createTelemetryCollector({ storage });
  const sessionId = collector.start(context);
  assert.ok(sessionId);
  await collector.stop();
  const [started] = await readEvents(directory, sessionId);
  assert.ok(started?.eventType === 'session_started');
  const path = join(directory, `${sessionId}.jsonl`);
  const partial = '{"schemaVersion":1';
  await writeFile(path, partial, { flag: 'a', encoding: 'utf8' });
  await storage.append({
    ...started, eventId: createTelemetryId(), eventType: 'collection_error', reasonCode: 'WRITE_FAILED',
  });
  const lines = (await readFile(path, 'utf8')).split('\n');
  assert.equal(lines.length, 4);
  assert.equal(lines[1], partial);
  assert.equal(telemetryEventSchema.parse(JSON.parse(lines[2]!)).eventType, 'collection_error');
});
