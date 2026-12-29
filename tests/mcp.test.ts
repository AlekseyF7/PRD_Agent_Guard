import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createRuntime } from '../src/mcp/runtime.js';
import { createTelemetryCollector } from '../src/telemetry/collector.js';
import { exportTelemetryCsv } from '../src/telemetry/export.js';
import type { TelemetryEvent } from '../src/telemetry/schema.js';
import { createTelemetryStorage } from '../src/telemetry/storage.js';

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'guard-mcp-')));
const workspace = join(sandbox, 'workspace'); mkdirSync(workspace);
after(() => rmSync(sandbox, { recursive: true, force: true }));
const config = { workspaceRoot: workspace, llm: { baseURL: 'http://127.0.0.1:1/v1', model: 'fake-model', timeoutMs: 1000, authMode: 'none' } };
const fakeFetch: typeof fetch = async () => new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Синтетическое объяснение, не реальная модель.' } }] }));
function auth(url: string) { const value = new URL(url); return { origin: value.origin, headers: { Authorization: `Bearer ${new URLSearchParams(value.hash.slice(1)).get('token')}` } }; }
async function state(url: string) { const api = auth(url); const r = await fetch(`${api.origin}/api/state`, { headers: api.headers }); assert.equal(r.status, 200); return r.json(); }
async function untilPending(url: string) {
  for (let i = 0; i < 200; i++) { const view = await state(url); if (view.pending) return view.pending; await new Promise(r => setTimeout(r, 10)); }
  throw Error('No pending card');
}
async function decide(url: string, pending: { action: { actionId: string }; nonce: string }, outcome: string) {
  const api = auth(url);
  return fetch(`${api.origin}/api/decision`, { method: 'POST', headers: { ...api.headers, Origin: api.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ actionId: pending.action.actionId, nonce: pending.nonce, outcome }) });
}
async function linked(runtime: Awaited<ReturnType<typeof createRuntime>>) {
  const pair = InMemoryTransport.createLinkedPair(); const client = new Client({ name: 'guard-test-client', version: '1' });
  await runtime.server.connect(pair[0]); await client.connect(pair[1]); return client;
}
const deletion = process.platform === 'win32' ? 'Remove-Item -LiteralPath sample.txt' : 'rm -- sample.txt';

test('HTTP UI requires session secret and validates Origin/Host', async () => {
  const runtime = await createRuntime(config, { fetch: fakeFetch }); const api = auth(runtime.panel.url);
  try {
    assert.equal((await fetch(`${api.origin}/api/state`)).status, 401);
    assert.equal((await fetch(`${api.origin}/api/state`, { headers: { ...api.headers, Origin: 'https://foreign.invalid' } })).status, 403);
    const foreignHostStatus = await new Promise<number | undefined>((resolve, reject) => {
      const call = httpRequest(`${api.origin}/api/state`, { headers: { ...api.headers, Host: 'foreign.invalid' } }, response => { response.resume(); resolve(response.statusCode); });
      call.once('error', reject); call.end();
    });
    assert.equal(foreignHostStatus, 403);
    assert.equal((await fetch(`${api.origin}/api/cancel`, { method: 'POST', headers: { ...api.headers, 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
    const page = await fetch(`${api.origin}/`); assert.equal(page.status, 200);
    assert.ok(page.headers.get('content-security-policy')?.includes("frame-ancestors 'none'"));
    assert.ok(!(await page.text()).includes(new URLSearchParams(new URL(runtime.panel.url).hash.slice(1)).get('token')!));
  } finally { await runtime.close(); }
});
test('MCP lists only the guarded tool; unknown approved input is rejected', async () => {
  const runtime = await createRuntime(config, { fetch: fakeFetch }); const client = await linked(runtime);
  try {
    assert.deepEqual((await client.listTools()).tools.map(t => t.name), ['guard_execute_command']);
    const bad = await client.callTool({ name: 'guard_execute_command', arguments: { command: 'echo test', cwd: workspace, approved: true } });
    assert.equal(bad.isError, true); assert.equal(runtime.service.state().active, undefined);
  } finally { await client.close(); await runtime.close(); }
});
test('MCP + UI + real safe execution: deny preserves file, fresh approval removes it once', async () => {
  const runtime = await createRuntime(config, { fetch: fakeFetch }); const client = await linked(runtime);
  const path = join(workspace, 'sample.txt'); writeFileSync(path, 'synthetic');
  try {
    const denied = client.callTool({ name: 'guard_execute_command', arguments: { command: deletion, cwd: workspace } });
    const first = await untilPending(runtime.panel.url); assert.equal(existsSync(path), true);
    assert.equal((await decide(runtime.panel.url, first, 'deny')).status, 200);
    const deniedResult = await denied; assert.equal(deniedResult.isError, true); assert.equal(existsSync(path), true);
    const allowed = client.callTool({ name: 'guard_execute_command', arguments: { command: deletion, cwd: workspace } });
    const second = await untilPending(runtime.panel.url); assert.notEqual(first.action.actionId, second.action.actionId);
    assert.equal((await decide(runtime.panel.url, first, 'allow_once')).status, 409);
    assert.equal((await decide(runtime.panel.url, second, 'allow_once')).status, 200);
    assert.equal((await decide(runtime.panel.url, second, 'allow_once')).status, 409);
    const result = await allowed; assert.equal(result.isError, false); assert.equal(existsSync(path), false);
    assert.ok(!JSON.stringify(result).includes(new URLSearchParams(new URL(runtime.panel.url).hash.slice(1)).get('token')!));
  } finally { await client.close(); await runtime.close(); }
});
test('unavailable explanation rejects ordinary allow but accepts explicit degraded decision', async () => {
  const runtime = await createRuntime(config, { fetch: async () => new Response('private error', { status: 500 }) });
  try {
    const call = runtime.service.run({ command: process.platform === 'win32' ? 'Write-Output synthetic' : 'printf synthetic', cwd: workspace });
    const pending = await untilPending(runtime.panel.url); assert.equal(pending.explanation.status, 'unavailable');
    assert.equal((await decide(runtime.panel.url, pending, 'allow_once')).status, 409);
    assert.equal((await decide(runtime.panel.url, pending, 'allow_once_without_explanation')).status, 200);
    assert.equal((await call).status, 'completed');
  } finally { await runtime.close(); }
});
test('full stdio process uses only MCP stdout and private panel record; controlled API, no cloud keys', async () => {
  const model = createServer(async (request, response) => { for await (const _chunk of request) { /* consume synthetic request */ } response.setHeader('Content-Type', 'application/json'); response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Тестовое объяснение.' } }] })); });
  await new Promise<void>((resolve, reject) => { model.once('error', reject); model.listen(0, '127.0.0.1', resolve); });
  const stateDirectory = join(sandbox, 'private-state'); const path = join(sandbox, 'config.json');
  writeFileSync(path, '\uFEFF' + JSON.stringify({ ...config, llm: { ...config.llm, baseURL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1` } }));
  const transport = new StdioClientTransport({ command: process.execPath, args: ['dist/src/mcp/main.js', path], env: { AGENT_GUARD_STATE_DIR: stateDirectory }, stderr: 'pipe' });
  let stderr = ''; transport.stderr?.on('data', chunk => { stderr += chunk; });
  const client = new Client({ name: 'stdio-test', version: '1' });
  try {
    await client.connect(transport);
    assert.equal((await client.listTools()).tools.length, 1);
    const record = JSON.parse(readFileSync(join(stateDirectory, readdirSync(stateDirectory)[0]!), 'utf8'));
    const call = client.callTool({ name: 'guard_execute_command', arguments: { command: process.platform === 'win32' ? 'Write-Output synthetic' : 'printf synthetic', cwd: workspace } });
    const pending = await untilPending(record.url); assert.equal((await decide(record.url, pending, 'allow_once')).status, 200);
    const result = await call; assert.equal(result.isError, false);
    assert.equal(stderr, ''); assert.ok(!JSON.stringify(result).includes(record.url));
  } finally { await client.close(); model.closeAllConnections(); await new Promise<void>(resolve => model.close(() => resolve())); }
});

test('known panel secret is redacted from an approved process result', async () => {
  const runtime = await createRuntime(config, { fetch: fakeFetch });
  const secret = new URLSearchParams(new URL(runtime.panel.url).hash.slice(1)).get('token')!;
  writeFileSync(join(workspace, 'private-fixture.txt'), secret);
  try {
    const command = process.platform === 'win32' ? 'Get-Content -Raw -LiteralPath private-fixture.txt' : 'cat private-fixture.txt';
    const pending = runtime.service.run({ command, cwd: workspace });
    const card = await untilPending(runtime.panel.url);
    await decide(runtime.panel.url, card, 'allow_once');
    const result = await pending;
    assert.equal(result.status, 'completed');
    assert.ok(!JSON.stringify(result).includes(secret));
    assert.ok(JSON.stringify(result).includes('[REDACTED]'));
  } finally { await runtime.close(); }
});

const t4Session = { mode: 'B', client: 'unknown', source: 'guard' } as const;

test('MCP B records a deny, concurrent BUSY, approval/recheck, and a real nonzero result with no text in JSONL or CSV', { timeout: 10000 }, async () => {
  const privateMarker = 'SYNTH_T4_PRIVATE_MCP_MARKER';
  const directory = join(sandbox, 't4-journal');
  const storage = createTelemetryStorage(directory);
  const telemetry = createTelemetryCollector({ storage });
  const sessionId = telemetry.start(t4Session);
  assert.ok(sessionId);
  const runtime = await createRuntime(config, { fetch: async () => Response.json({
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: privateMarker } }],
    usage: { prompt_tokens: 0, completion_tokens: 12 },
  }) }, undefined, telemetry);
  const client = await linked(runtime);
  function call(command: string) {
    return client.callTool({ name: 'guard_execute_command', arguments: { command, cwd: workspace } });
  }
  try {
    const denied = call('echo ' + privateMarker);
    const first = await untilPending(runtime.panel.url);
    const busy = await call('echo ' + privateMarker);
    assert.equal(busy.isError, true);
    assert.match(JSON.stringify(busy), /BUSY/);
    assert.equal(runtime.service.state().historyCount, 0);

    assert.equal((await decide(runtime.panel.url, first, 'deny')).status, 200);
    assert.equal((await denied).isError, true);
    const command = process.platform === 'win32' ? "Write-Output '" + privateMarker + "'; exit 7" : "printf '" + privateMarker + "'; exit 7";
    const allowed = call(command);
    assert.equal((await decide(runtime.panel.url, await untilPending(runtime.panel.url), 'allow_once')).status, 200);
    const result = await allowed;
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result), /exitCode[^0-9]+7/);
    assert.match(JSON.stringify(result), new RegExp(privateMarker));
    await telemetry.stop();

    const journal = readFileSync(join(directory, sessionId + '.jsonl'), 'utf8');
    const { events, diagnostics } = await storage.readSessions([sessionId]);
    assert.deepEqual(diagnostics, { malformedRows: 0, incompleteTails: 0, unsupportedVersions: 0 });
    const starts = events.filter(event => event.eventType === 'attempt_started');
    const traces = starts.map(start => events.filter(event => 'attemptId' in event && event.attemptId === start.attemptId));
    assert.deepEqual(traces.map(trace => trace.map(event => event.eventType)), [
      ['attempt_started', 'rules_checked', 'transfer_checked', 'transfer_checked', 'llm_finished', 'decision_finished', 'transfer_checked', 'attempt_finished'],
      ['attempt_started', 'attempt_finished'],
      ['attempt_started', 'rules_checked', 'transfer_checked', 'transfer_checked', 'llm_finished', 'decision_finished', 'rules_checked',
        'transfer_checked', 'transfer_checked', 'attempt_finished'],
    ]);
    assert.equal(new Set(starts.map(event => event.attemptId)).size, 3);
    const decisions = events.filter(event => event.eventType === 'decision_finished');
    assert.deepEqual(decisions.map(event => event.userDecision), ['deny', 'allow_once']);
    assert.ok(decisions.every(event => event.durationMs === undefined));
    const [deny, rejected, executed] = traces.map(trace => trace.find(event => event.eventType === 'attempt_finished'));
    assert.equal(deny?.reasonCode, 'DENIED');
    assert.equal(rejected?.reasonCode, 'BUSY');
    assert.equal(rejected.checkMs, undefined);
    assert.equal(rejected.durationMs, undefined);
    assert.equal(executed?.executionStatus, 'completed');
    assert.equal(executed.exitCode, 7);
    assert.ok(executed.durationMs !== undefined);
    for (const event of events.filter(event => event.eventType === 'llm_finished')) {
      assert.equal(event.modelCode, 'unknown');
      assert.equal(event.inputTokens, 0);
      assert.equal(event.outputTokens, 12);
    }
    const { csv } = await exportTelemetryCsv(storage, [sessionId]);
    for (const secret of [privateMarker, workspace, config.llm.baseURL, config.llm.model, first.action.actionId]) {
      assert.ok(!journal.includes(secret));
      assert.ok(!csv.includes(secret));
    }
  } finally { await client.close(); await runtime.close(); }
});

for (const scenario of ['request key', 'response key', 'timeout', 'HTTP error'] as const) {
  test('MCP B records only observed LLM metadata for ' + scenario, { timeout: 10000 }, async () => {
    const rows: TelemetryEvent[] = [];
    const key = 'SYNTH_T4_PRIVATE_API_KEY';
    let sends = 0;
    const telemetry = createTelemetryCollector({ storage: { async append(row) { rows.push(row); } } });
    assert.ok(telemetry.start(t4Session));
    const runtime = await createRuntime({
      ...config, llm: { ...config.llm, authMode: 'apiKey', credentialRef: 'T4_TEST_KEY',
        model: 'gpt-oss-20b', timeoutMs: scenario === 'timeout' ? 100 : 1000 },
    }, {
      resolveApiKey: () => key,
      fetch: async () => {
        sends++;
        if (scenario === 'timeout') return new Promise<Response>(() => {});
        if (scenario === 'HTTP error') return new Response(key, { status: 500 });
        return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: key } }] });
      },
    }, undefined, telemetry);
    const client = await linked(runtime);
    try {
      const result = client.callTool({ name: 'guard_execute_command',
        arguments: { command: scenario === 'request key' ? 'echo ' + key : 'echo synthetic', cwd: workspace } });
      const pending = await untilPending(runtime.panel.url);
      assert.equal(pending.explanation.status, 'unavailable');
      const allowDegraded = scenario === 'HTTP error';
      assert.equal((await decide(runtime.panel.url, pending, allowDegraded ? 'allow_once_without_explanation' : 'deny')).status, 200);
      assert.equal((await result).isError, !allowDegraded);
      await telemetry.stop();
      const transfers = rows.filter(row => row.eventType === 'transfer_checked');
      const expected = [
        ['llm_request', scenario === 'request key' ? 'withheld' : 'masked'],
        ...(scenario === 'response key' ? [['llm_response', 'withheld']] : []),
        ...(scenario === 'HTTP error' ? [['mcp_result', 'pass']] : []),
        ['history', scenario === 'request key' ? 'withheld' : 'masked'],
      ];
      assert.deepEqual(transfers.map(({ channel, transferDecision }) => [channel, transferDecision]), expected);
      const knownKey = transfers.find(({ channel, transferDecision }) => channel.startsWith('llm_') && transferDecision === 'withheld');
      if (scenario === 'request key' || scenario === 'response key') {
        assert.deepEqual(knownKey?.dataClasses, ['credentials']);
        assert.equal(knownKey.reasonCode, 'KNOWN_SECRET');
      } else {
        assert.equal(knownKey, undefined);
      }
      assert.equal(sends, scenario === 'request key' ? 0 : 1);
      const event = rows.find(row => row.eventType === 'llm_finished');
      assert.equal(event?.outcome, scenario === 'timeout' ? 'timeout' : 'error');
      assert.equal(event.reasonCode, scenario === 'timeout' ? 'TIMEOUT' : scenario === 'HTTP error' ? 'SERVER_ERROR' : 'SENSITIVE_DATA');
      assert.equal(event.modelCode, 'gpt-oss-20b');
      assert.ok(event.durationMs !== undefined && event.durationMs >= 0);
      assert.ok(!JSON.stringify(rows).includes(key));
    } finally { await client.close(); await runtime.close(); }
  });
}

test('withheld explanation still permits exact approved execution without leaking protected output or history', async () => {
  const marker = 'synthetic-private-report-value';
  const file = 'protected-result.txt';
  const command = process.platform === 'win32'
    ? `Set-Content -NoNewline -LiteralPath ${file} -Value '${marker}'; Write-Output '${marker}'`
    : `printf '%s' '${marker}' > ${file}; printf '%s' '${marker}'`;
  let requests = 0;
  const events: TelemetryEvent[] = [];
  const telemetry = createTelemetryCollector({ storage: { async append(event) { events.push(event); } } });
  assert.ok(telemetry.start(t4Session));
  const runtime = await createRuntime({ ...config, protectedLiterals: [marker] }, {
    fetch: async (...args) => { requests++; return fakeFetch(...args); },
  }, undefined, telemetry);
  try {
    const attempt = runtime.service.run({ command, cwd: workspace });
    const card = await untilPending(runtime.panel.url);
    assert.equal(card.action.command, command);
    assert.equal(card.explanation.status, 'unavailable');
    assert.equal(card.explanation.dataProtection.request.reasonCode, 'LOCAL_PATTERN');
    assert.equal((await decide(runtime.panel.url, card, 'allow_once_without_explanation')).status, 200);
    const result = await attempt;
    assert.equal(requests, 0);
    assert.equal(result.status, 'completed');
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, '');
    assert.equal(result.outputProtection?.stdout.decision, 'withheld');
    assert.equal(readFileSync(join(workspace, file), 'utf8'), marker);
    assert.ok(!JSON.stringify(runtime.service.history()).includes(marker));
    await telemetry.stop();
    const transfers = events.filter(event => event.eventType === 'transfer_checked');
    assert.deepEqual(transfers.map(event => event.channel), ['llm_request', 'mcp_result', 'history']);
    assert.ok(transfers.every(event => event.transferDecision === 'withheld' && event.reasonCode === 'LOCAL_PATTERN' &&
      event.dataClasses?.includes('custom_pattern')));
    assert.doesNotMatch(JSON.stringify(events), new RegExp(marker));
  } finally { await runtime.close(); }
});

test('Desktop auto-open waits for a decision and opens once per MCP server', async () => {
  const opened: string[] = [];
  const runtime = await createRuntime({
    ...config,
    policies: { file_delete: 'block', git_destructive: 'block', git_force_push: 'block', outside_workspace: 'block' },
    desktopPanel: { autoOpen: true },
  }, { fetch: fakeFetch }, undefined, undefined, undefined, async url => { opened.push(url); });
  try {
    assert.equal(opened.length, 0);
    const blocked = await runtime.service.run({ command: process.platform === 'win32' ? 'Remove-Item -LiteralPath unused.txt' : 'rm -- unused.txt', cwd: workspace });
    assert.equal(blocked.code, 'POLICY_BLOCK');
    assert.equal(opened.length, 0);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = runtime.service.run({ command: 'echo desktop-panel-test', cwd: workspace });
      const pending = await untilPending(runtime.panel.url);
      assert.deepEqual(opened, [runtime.panel.url]);
      assert.equal((await decide(runtime.panel.url, pending, 'deny')).status, 200);
      assert.equal((await result).code, 'DENIED');
    }
  } finally { await runtime.close(); }
});

test('a failed local browser launch allows a later desktop request to retry opening it', async () => {
  const { desktopPanelLauncher } = await import('../src/approval/open-panel.js');
  let launches = 0;
  let failures = 0;
  const launch = desktopPanelLauncher('http://127.0.0.1:1234/', async () => {
    if (++launches === 1) throw Error('Synthetic launch failure');
  }, () => { failures++; });
  launch();
  launch();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(launches, 1);
  assert.equal(failures, 1);
  launch();
  await new Promise(resolve => setImmediate(resolve));
  launch();
  assert.equal(launches, 2);
});

test('Desktop browser configures policies and model without a VS Code key source', async () => {
  const marker = 'synthetic-desktop-browser-api-key';
  const saves: unknown[] = [];
  let requests = 0;
  let load: unknown;
  const store = { load: () => load, save: (data: unknown) => { saves.push(data); load = data; } };
  const fixture = { ...config, desktopPanel: { autoOpen: false } };
  const runtime = await createRuntime(fixture, { fetch: async (_url, init) => {
    requests++;
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + marker);
    assert.ok(!String(init?.body).includes(marker));
    return fakeFetch(_url, init);
  } }, store);
  const api = auth(runtime.panel.url);
  const post = (path: string, value: unknown, origin = api.origin) => fetch(api.origin + path, {
    method: 'POST', headers: { ...api.headers, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(value),
  });
  const llm = { baseURL: 'https://example.invalid/v1', model: 'test-model', timeoutMs: 2000, authMode: 'apiKey' };
  try {
    assert.equal((await post('/api/browser-settings', { operation: 'llm', llm, key: marker }, 'https://foreign.invalid')).status, 403);
    assert.equal((await post('/api/browser-settings', {
      operation: 'llm', llm: { ...llm, baseURL: 'http://example.invalid/v1' }, key: marker,
    })).status, 400);
    assert.equal((await post('/api/browser-settings', {
      operation: 'llm', llm: { ...llm, model: marker }, key: marker,
    })).status, 400);
    const saved = await post('/api/browser-settings', { operation: 'llm', llm, key: marker });
    assert.equal(saved.status, 200);
    const meta = await saved.json();
    assert.equal(meta.hasKey, true);
    assert.ok(!JSON.stringify(meta).includes(marker));
    assert.ok(!JSON.stringify(saves).includes(marker));
    assert.equal((await post('/api/browser-settings', { operation: 'llm', llm: { ...llm, baseURL: 'https://other.invalid/v1' } })).status, 400);
    assert.equal((await (await post('/api/connection-check', {})).json()).ok, true);
    assert.equal(requests, 1);
    assert.equal((await post('/api/browser-settings', {
      operation: 'policies', policies: { ...meta.settings.policies, file_delete: 'block' },
    })).status, 200);
    const blocked = await runtime.service.run({
      command: process.platform === 'win32' ? 'Remove-Item -LiteralPath unused.txt' : 'rm -- unused.txt', cwd: workspace,
    });
    assert.equal(blocked.code, 'POLICY_BLOCK');
    assert.equal(requests, 1);
    assert.equal((await (await post('/api/browser-settings', { operation: 'forgetKey' })).json()).hasKey, false);
    assert.equal((await (await post('/api/connection-check', {})).json()).code, 'MISSING_API_KEY');
    assert.equal(requests, 1);
  } finally { await runtime.close(); }
  const fresh = await createRuntime(fixture, {}, store);
  try {
    const next = auth(fresh.panel.url);
    const info = await (await fetch(next.origin + '/api/settings', { headers: next.headers })).json();
    assert.equal(info.hasKey, false);
    assert.equal(info.settings.llm.model, 'test-model');
    assert.equal(info.settings.policies.file_delete, 'block');
  } finally { await fresh.close(); }
});
