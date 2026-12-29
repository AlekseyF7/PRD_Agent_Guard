import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { JSDOM } from 'jsdom';
import { createRuntime } from '../src/mcp/runtime.js';
import { createTelemetryStorage } from '../src/telemetry/storage.js';
import { telemetryEventSchema } from '../src/telemetry/schema.js';

async function until<T>(probe: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const end = performance.now() + 7000;
  while (performance.now() < end) {
    const value = await probe();
    if (value !== undefined) return value;
    await delay(25);
  }
  throw new Error('Expected state did not arrive');
}

function panelApi(url: string) {
  const { origin, hash } = new URL(url);
  const authorization = 'Bearer ' + new URLSearchParams(hash.slice(1)).get('token');
  return (path: string, body?: unknown, overrides?: Record<string, string>) => fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: authorization, Origin: origin, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...overrides },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test('stdio MCP and served browser panel collect only after opt-in and manage selected local journals', { timeout: 45000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'guard-t5-')));
  const workspace = join(root, 'workspace');
  const panelRecords = join(root, 'panel');
  const journal = process.platform === 'win32' ? join(root, 'AgentGuard', 'telemetry') : join(root, '.local', 'share', 'agent-guard', 'telemetry');
  const configPath = join(root, 'guard.json');
  const marker = 'SYNTH_T5_PRIVATE_TEXT';
  const modelBodies: string[] = [];
  const model = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    modelBodies.push(body);
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: marker } }] }));
  });
  const client = new Client({ name: 'local-t5-test', version: '1' });
  let dom: JSDOM | undefined;
  t.after(async () => {
    dom?.window.close();
    await client.close();
    model.closeAllConnections();
    await new Promise<void>(resolve => model.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(workspace);
  await new Promise<void>((resolve, reject) => { model.once('error', reject); model.listen(0, '127.0.0.1', resolve); });
  await writeFile(configPath, JSON.stringify({
    workspaceRoot: workspace,
    approvalTimeoutMs: 12000,
    llm: { baseURL: 'http://127.0.0.1:' + (model.address() as AddressInfo).port + '/v1', model: 'synthetic', timeoutMs: 1000, authMode: 'none' },
  }));
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['dist/src/mcp/main.js', configPath],
    env: { AGENT_GUARD_STATE_DIR: panelRecords, LOCALAPPDATA: root, HOME: root }, stderr: 'pipe',
  }));
  const files = await readdir(panelRecords);
  const { url } = JSON.parse(await readFile(join(panelRecords, files[0]!), 'utf8')) as { url: string };
  const origin = new URL(url).origin;
  const api = panelApi(url);
  const html = await (await fetch(origin)).text();
  let visible = false;
  let withinViewport = false;
  let exported: Blob | undefined;
  let exportName = '';
  dom = new JSDOM(html, { runScripts: 'dangerously', pretendToBeVisual: true, url, beforeParse(window) {
    Object.defineProperty(window.document, 'visibilityState', { get: () => visible ? 'visible' : 'hidden' });
    window.HTMLButtonElement.prototype.getBoundingClientRect = () => new window.DOMRect(0, withinViewport ? 20 : 10000, 50, 20);
    Object.defineProperty(window, 'Blob', { value: Blob });
    Object.defineProperty(window, 'AbortSignal', { value: AbortSignal });
    Object.defineProperty(window.URL, 'createObjectURL', { value: (blob: Blob) => { exported = blob; return 'blob:local-test'; } });
    Object.defineProperty(window.URL, 'revokeObjectURL', { value: () => {} });
    window.HTMLAnchorElement.prototype.click = function () { exportName = this.download; };
    window.fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      if (init?.method === 'POST') headers.set('Origin', origin); // Browsers attach this automatically.
      return fetch(new URL(String(input), origin), { ...init, headers });
    };
  } });
  const { document } = dom.window;
  const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
  const button = (id: string) => element<HTMLButtonElement>(id);
  const sessions = element<HTMLSelectElement>('telemetry-sessions');
  const telemetry = async () => {
    const response = await api('/api/telemetry');
    assert.equal(response.status, 200);
    return response.json();
  };
  const state = () => api('/api/state').then(response => response.json());
  const call = () => client.callTool({ name: 'guard_execute_command', arguments: {
    command: process.platform === 'win32' ? 'Write-Output ' + marker : 'printf ' + marker, cwd: workspace,
  } });
  const readRows = async (id: string) => {
    const contents = await readFile(join(journal, id + '.jsonl'), 'utf8');
    return contents.trimEnd().split('\n').map(line => telemetryEventSchema.parse(JSON.parse(line)));
  };
  const selectOnly = (id: string) => {
    for (const option of sessions.options) option.selected = option.value === id;
    sessions.dispatchEvent(new dom!.window.Event('change'));
  };
  const click = async (id: string) => {
    await until(() => !button(id).disabled ? true : undefined);
    button(id).click();
  };

  const disabled = await state();
  assert.deepEqual(disabled.telemetry, { enabled: false, warnings: [], directory: journal });
  assert.deepEqual((await telemetry()).sessionIds, []);
  const before = call();
  await until(async () => (await state()).pending);
  assert.equal((await api('/api/cancel', {})).status, 200);
  assert.match(JSON.stringify(await before), /CANCELLED/);
  await assert.rejects(readdir(journal), { code: 'ENOENT' });

  element<HTMLDetailsElement>('telemetry').open = true;
  await until(() => element('telemetry-directory').textContent === journal ? true : undefined);
  assert.match(element('telemetry').textContent!, /Команды, рабочие пути, объяснения, вывод и секреты/);
  await click('telemetry-start');
  const first = await until(async () => (await telemetry()).sessionIds[0] as string | undefined);
  await until(() => sessions.options.length === 1 ? true : undefined);
  const denied = call();
  const card = await until(async () => (await state()).pending);
  const ids = { actionId: card.action.actionId, nonce: card.nonce };
  assert.equal((await api('/api/decision-shown', { ...ids, nonce: 'wrong' })).status, 409);
  assert.equal((await api('/api/decision-shown', ids, { Authorization: 'Bearer invalid' })).status, 401);
  assert.equal((await api('/api/decision-shown', ids, { Origin: 'https://foreign.invalid' })).status, 403);
  await until(() => !element('buttons').hidden ? true : undefined);
  for (let i = 0; i < 3; i++) await state();
  assert.ok(!(await readRows(first)).some(row => row.eventType === 'decision_requested'));
  visible = true;
  dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'));
  await delay(80);
  assert.ok(!(await readRows(first)).some(row => row.eventType === 'decision_requested'));
  withinViewport = true;
  dom.window.dispatchEvent(new dom.window.Event('scroll'));
  await until(async () => (await readRows(first)).find(row => row.eventType === 'decision_requested'));
  assert.equal((await api('/api/decision-shown', ids)).status, 200);
  button('deny').click();
  assert.match(JSON.stringify(await denied), /DENIED/);

  await until(() => !element('result-detail').hidden && element('result-summary').textContent?.includes('Отклонено') ? true : undefined);
  const technical = element<HTMLDetailsElement>('technical-details');
  for (let i = 1; i <= 2; i++) {
    technical.open = true;
    await until(async () => (await readRows(first)).filter(row => row.eventType === 'details_opened').length === i ? true : undefined);
    technical.open = false;
    await delay(40);
  }

  const interrupted = call();
  await until(async () => (await readRows(first)).filter(row => row.eventType === 'decision_requested').length === 2 ? true : undefined);
  await click('telemetry-stop');
  await until(async () => (await state()).telemetry.enabled === false ? true : undefined);
  await until(() => !button('telemetry-start').disabled ? true : undefined);
  const stopped = await readRows(first);
  await click('telemetry-start');
  const second = await until(async () => (await telemetry()).sessionIds.find((id: string) => id !== first) as string | undefined);
  await click('cancel');
  assert.match(JSON.stringify(await interrupted), /CANCELLED/);
  assert.deepEqual(await readRows(first), stopped);
  assert.deepEqual((await readRows(second)).map(row => row.eventType), ['session_started']);
  const deniedEvents = stopped.filter(row => row.eventType === 'decision_finished');
  assert.equal(deniedEvents.length, 1);
  assert.equal(deniedEvents[0]!.userDecision, 'deny');
  assert.ok(deniedEvents[0]!.durationMs !== undefined);
  const firstRequest = stopped.find(row => row.eventType === 'decision_requested');
  assert.equal(firstRequest?.attemptId, deniedEvents[0]!.attemptId);
  assert.deepEqual(firstRequest?.choices, ['deny', 'allow_once']);
  assert.ok(stopped.filter(row => row.eventType === 'details_opened').every(row => row.attemptId === firstRequest?.attemptId));

  await until(() => sessions.options.length === 2 ? true : undefined);
  selectOnly(first);
  await click('telemetry-read');
  await until(() => element('telemetry-output').textContent?.includes('decision_finished') ? true : undefined);
  const view = element('telemetry-output').textContent!;
  await click('telemetry-export');
  await until(() => exported);
  assert.equal(exportName, 'agent-guard-telemetry.csv');
  const csv = await exported!.text();
  const exportedCopy = join(root, exportName);
  await writeFile(exportedCopy, csv);
  for (const secret of [marker, workspace, ids.actionId, ids.nonce, new URL(url).hash.slice(7)]) {
    assert.ok(!view.includes(secret));
    assert.ok(!csv.includes(secret));
  }
  for (const row of stopped) {
    assert.ok(view.includes(row.eventId));
    assert.ok(csv.includes(row.eventId));
    assert.ok(modelBodies.every(body => !body.includes(row.eventId)));
  }
  await click('telemetry-clear');
  assert.ok(!element('telemetry-clear-confirmation').hidden);
  assert.deepEqual((await telemetry()).sessionIds.sort(), [first, second].sort());
  button('telemetry-clear-confirm').click();
  await until(async () => (await telemetry()).sessionIds.length === 1 ? true : undefined);
  assert.equal((await state()).telemetry.enabled, true);
  assert.deepEqual(await readdir(journal), [second + '.jsonl']);
  assert.equal(await readFile(exportedCopy, 'utf8'), csv);

  await until(() => sessions.options.length === 1 ? true : undefined);
  selectOnly(second);
  await click('telemetry-clear');
  button('telemetry-clear-confirm').click();
  await until(async () => (await telemetry()).sessionIds.length === 0 ? true : undefined);
  assert.equal((await state()).telemetry.enabled, false);
  assert.deepEqual(await readdir(journal), []);
});

test('local telemetry routes reject unauthorized requests and report cancellation, timeout, and disk errors', { timeout: 25000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'guard-t5-api-')));
  const folder = join(root, 'journal');
  const runtime = await createRuntime({
    workspaceRoot: root, approvalTimeoutMs: 1500,
    llm: { baseURL: 'http://127.0.0.1:1/v1', model: 'fake-model', timeoutMs: 1000, authMode: 'none' },
  }, { fetch: async () => Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Synthetic explanation.' } }] }) },
  undefined, undefined, createTelemetryStorage(folder));
  t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
  const api = panelApi(runtime.panel.url);
  const manage = (body?: unknown) => api('/api/telemetry', body);
  for (const body of [undefined, { operation: 'start', consent: true }, { operation: 'stop' },
    ...['read', 'export', 'clear'].map(operation => ({ operation, sessionIds: [] }))]) {
    assert.equal((await api('/api/telemetry', body, { Authorization: 'Bearer invalid' })).status, 401);
    assert.equal((await api('/api/telemetry', body, { Origin: 'https://outside.invalid' })).status, 403);
  }
  assert.equal((await api('/api/details-opened', {}, { Authorization: 'Bearer invalid' })).status, 401);
  assert.equal((await manage({ operation: 'start' })).status, 400);
  assert.equal((await manage({ operation: 'read', sessionIds: ['../outside'] })).status, 400);
  assert.equal((await manage({ operation: 'start', consent: true })).status, 200);
  const run = () => runtime.service.run({ cwd: root, command: 'echo synthetic' });
  const pending = () => until(async () => (await (await api('/api/state')).json()).pending);
  const cancelled = run();
  const shown = await pending();
  assert.equal((await api('/api/decision-shown', { actionId: shown.action.actionId, nonce: shown.nonce })).status, 200);
  assert.equal((await api('/api/cancel', {})).status, 200);
  assert.equal((await cancelled).code, 'CANCELLED');

  const expired = run();
  await pending();
  assert.equal((await expired).code, 'NO_ANSWER');
  const invalid = await runtime.service.run(null);
  assert.equal(invalid.actionId, undefined);
  const { historyVersion } = await (await api('/api/state')).json();
  assert.equal((await api('/api/details-opened', { historyId: historyVersion })).status, 200);
  assert.equal((await manage({ operation: 'stop' })).status, 200);
  const { sessionIds } = await (await manage()).json() as { sessionIds: string[] };
  const { events } = await createTelemetryStorage(folder).readSessions(sessionIds);
  const decisions = events.filter(event => event.eventType === 'decision_finished');
  assert.deepEqual(decisions.map(event => event.userDecision), ['cancel', 'no_answer']);
  assert.ok(decisions[0]?.durationMs !== undefined);
  assert.equal(decisions[1]?.durationMs, undefined);
  assert.equal(events.filter(event => event.eventType === 'decision_requested').length, 1);
  const invalidAttempt = events.find(event => event.eventType === 'attempt_finished' && event.reasonCode === 'INVALID_REQUEST');
  assert.ok(invalidAttempt && 'attemptId' in invalidAttempt);
  assert.deepEqual(events.filter(event => event.eventType === 'details_opened').map(event => event.attemptId), [invalidAttempt.attemptId]);

  await rm(join(folder, sessionIds[0]! + '.jsonl'));
  await rm(folder, { recursive: true });
  await writeFile(folder, 'forces a local storage error');
  assert.equal((await manage({ operation: 'start', consent: true })).status, 200);
  await until(async () => (await (await api('/api/state')).json()).telemetry.warnings.includes('WRITE_FAILED') ? true : undefined);
  const denied = run();
  const card = await pending();
  assert.equal((await api('/api/decision', { actionId: card.action.actionId, nonce: card.nonce, outcome: 'deny' })).status, 200);
  assert.equal((await denied).code, 'DENIED');
  assert.deepEqual((await (await manage({ operation: 'stop' })).json()).warnings, ['WRITE_FAILED']);
});
