import assert from 'node:assert/strict';
import { appendFile, link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createTelemetryCollector, type TelemetrySession } from '../src/telemetry/collector.js';
import { exportTelemetryCsv } from '../src/telemetry/export.js';
import { createTelemetryStorage } from '../src/telemetry/storage.js';
import { pilotEvents } from './fixtures/telemetry.js';

const context = { mode: 'B', client: 'opencode', source: 'guard' } satisfies TelemetrySession;
const initial = pilotEvents[0]!;
const row = { ...initial, sessionId: 's2', eventId: 'e99' };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function tempRoot(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'agent-guard-t3-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function readCsvCells(line: string): string[] {
  return [...line.matchAll(/(?:^|,)("(?:[^"]|"")*"|[^",]*)/g)].map(([, cell]) =>
    cell!.startsWith('"') ? cell!.slice(1, -1).replaceAll('""', '"') : cell!);
}

test('storage read and CSV preserve v1 IDs and values and count invalid records without disclosure', async t => {
  const root = await tempRoot(t);
  const storage = createTelemetryStorage(join(root, 'journal'));
  assert.deepEqual(await storage.listSessions(), []);
  const marker = 'SYNTH_T3_PRIVATE, "КОНТРОЛЬ"';
  const extra = ['command', 'cwd', 'prompt', 'file', 'token', 'baseURL', 'text', 'stdout', 'stderr', 'error']
    .map(key => ({ ...initial, [key]: marker }));
  for (const event of extra) await assert.rejects(storage.append(event), /Invalid telemetry event/);

  for (const event of [...pilotEvents, row]) await storage.append(event);
  const s1 = join(root, 'journal', 's1.jsonl');
  assert.equal((await readFile(s1, 'utf8')).includes(marker), false);
  await appendFile(s1, Buffer.from([
    '', ...extra.map(event => JSON.stringify(event)), JSON.stringify(row),
    JSON.stringify({ ...initial, schemaVersion: 2, command: marker }),
    '{"bad": ' + marker, '',
  ].join('\r\n')));
  await appendFile(s1, Buffer.from([0xff, 0x0a]));
  // Even a valid JSON object at EOF is incomplete when the writer's LF is missing.
  await appendFile(s1, JSON.stringify(initial));
  await writeFile(join(root, 'journal', 's3.jsonl'), JSON.stringify({ ...row, sessionId: 's3' }) + '\r\n');

  assert.deepEqual(await storage.listSessions(), ['s1', 's2', 's3']);
  const selection = ['s1', 's2', 's1'];
  const { events, diagnostics } = await storage.readSessions(selection);
  assert.deepEqual(events, [...pilotEvents, row]);
  assert.deepEqual(diagnostics, { malformedRows: extra.length + 4, incompleteTails: 1, unsupportedVersions: 1 });
  assert.equal(JSON.stringify({ events, diagnostics }).includes('SYNTH_T3_PRIVATE'), false);

  const exported = await exportTelemetryCsv(storage, selection);
  const { csv } = exported;
  assert.deepEqual(exported.diagnostics, diagnostics);
  assert.equal(csv.includes('SYNTH_T3_PRIVATE'), false);
  assert.ok(csv.includes('"[""allow_once"",""deny""]"'));
  const [header, ...records] = csv.split('\r\n');
  assert.equal(records.pop(), '');
  const columns = readCsvCells(header!);
  assert.equal(new Set(columns).size, columns.length);
  assert.equal(records.length, events.length);
  for (const [index, record] of records.entries()) {
    const event = events[index]!;
    const cells = readCsvCells(record);
    assert.equal(cells.length, columns.length);
    assert.deepEqual(
      Object.fromEntries(columns.flatMap((column, i) => {
        const cell = cells[i]!;
        if (cell === '') return [];
        const original = Object.getOwnPropertyDescriptor(event, column)?.value;
        const value = typeof original === 'number' ? Number(cell) : Array.isArray(original) ? JSON.parse(cell) : cell;
        return [[column, value]];
      })),
      event,
    );
  }
  assert.deepEqual((await storage.readSessions(['s3'])).events, [{ ...row, sessionId: 's3' }]);
});

test('selected cleanup stops the active journal, drains queued writes and preserves neighbors and exported copies', { timeout: 30000 }, async t => {
  const root = await tempRoot(t);
  const directory = join(root, 'journal');
  const storage = createTelemetryStorage(directory);
  await storage.append(row);
  const csvCopy = join(directory, 'saved.csv');
  const { csv } = await exportTelemetryCsv(storage, ['s2']);
  await writeFile(csvCopy, csv);
  await writeFile(join(directory, 'notes.jsonl'), 'keep notes');
  const copiedJournal = join(root, 's1.jsonl');
  await writeFile(copiedJournal, JSON.stringify(initial) + '\n');

  let nextId = 0;
  let appended = 0;
  const entered = deferred();
  const gate = deferred();
  const collector = createTelemetryCollector({
    createId: () => ['s1', 'e1', 'e2', 's3', 'e3'][nextId++]!,
    storage: {
      ...storage,
      async append(event) {
        if (event.eventType === 'session_started' && event.sessionId === 's1') {
          entered.resolve();
          await gate.promise;
        }
        await storage.append(event);
        appended++;
      },
    },
  });
  assert.equal(collector.start(context), 's1');
  assert.equal(collector.record('s1', { eventType: 'attempt_started', attemptId: 'a1' }), true);
  await entered.promise;
  await assert.rejects(createTelemetryStorage(directory).clearSessions(['s1']), /Telemetry journal is busy/);

  await assert.rejects(collector.clearSessions(['s1', '../s2']), /Invalid telemetry session ID/);
  assert.equal(collector.getStatus().enabled, true);
  const clearing = collector.clearSessions(['s1', 's1', 's99']);
  const repeat = collector.clearSessions(['s1']);
  assert.equal(collector.getStatus().enabled, false);
  assert.equal(collector.record('s1', { eventType: 'attempt_started', attemptId: 'a2' }), false);
  assert.equal(collector.start(context), undefined);
  assert.equal(appended, 0);
  gate.resolve();

  assert.deepEqual(await clearing, ['s1']);
  assert.deepEqual(await repeat, []);
  assert.equal(appended, 2);
  assert.deepEqual(await storage.listSessions(), ['s2']);
  assert.deepEqual((await storage.readSessions(['s1', 's2'])).events, [row]);
  assert.equal(await readFile(csvCopy, 'utf8'), csv);
  assert.equal(await readFile(copiedJournal, 'utf8'), JSON.stringify(initial) + '\n');
  assert.equal(await readFile(join(directory, 'notes.jsonl'), 'utf8'), 'keep notes');

  assert.equal(collector.start(context), 's3');
  assert.deepEqual(await collector.clearSessions(['s2']), ['s2']);
  assert.equal(collector.getStatus().enabled, true);
  await collector.stop();
  assert.deepEqual(await storage.listSessions(), ['s3']);
});

test('journal selection rejects path traversal, linked files and reparse points in the directory chain', { timeout: 30000 }, async t => {
  const root = await tempRoot(t);
  const directory = join(root, 'journal');
  const outside = join(root, 'outside');
  await mkdir(directory);
  await mkdir(outside);
  const externalFile = join(outside, 's1.jsonl');
  const content = JSON.stringify(initial) + '\n';
  await writeFile(externalFile, content);
  const storage = createTelemetryStorage(directory);
  const collector = createTelemetryCollector({ storage });
  const targets = ['../outside/s1', '..\\outside\\s1', externalFile, 's1.jsonl', 's1:stream', 's1\n', 'notes'];
  for (const target of targets) {
    await assert.rejects(storage.readSessions([target]), /Invalid telemetry session ID/);
    await assert.rejects(exportTelemetryCsv(storage, [target]), /Invalid telemetry session ID/);
    await assert.rejects(collector.clearSessions([target]), /Invalid telemetry session ID/);
  }

  await link(externalFile, join(directory, 's1.jsonl'));
  const junction = join(root, 'alias');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await symlink(outside, junction, linkType);
  await symlink(outside, join(directory, 's2.jsonl'), linkType);
  assert.deepEqual(await storage.listSessions(), []);
  assert.deepEqual((await storage.readSessions(['s1', 's2'])).events, []);
  assert.deepEqual(await collector.clearSessions(['s1', 's2']), []);
  assert.equal((await lstat(join(directory, 's1.jsonl'))).isFile(), true);
  assert.equal((await lstat(join(directory, 's2.jsonl'))).isSymbolicLink(), true);

  const redirected = join(outside, 'nested');
  await mkdir(redirected);
  await writeFile(join(redirected, 's1.jsonl'), content);
  for (const path of [junction, join(junction, 'nested')]) {
    const unsafe = createTelemetryStorage(path);
    await assert.rejects(unsafe.listSessions(), /Telemetry journal access failed/);
    await assert.rejects(unsafe.readSessions(['s1']), /Telemetry journal access failed/);
    await assert.rejects(createTelemetryCollector({ storage: unsafe }).clearSessions(['s1']), /Telemetry journal access failed/);
  }
  assert.equal(await readFile(externalFile, 'utf8'), content);
  assert.equal(await readFile(join(redirected, 's1.jsonl'), 'utf8'), content);
});
