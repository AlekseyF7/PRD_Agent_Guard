import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCore, DEFAULT_POLICIES } from '../src/core/index.js';
import type { Action, Explanation, UserDecision } from '../src/core/types.js';
import { createExecutionService } from '../src/execution/service.js';
import { createProcessExecutor, commandEnvironment, shellCommand } from '../src/execution/process.js';
import { createApprovalBroker } from '../src/approval/broker.js';
import { noPosixParsing, parsePowerShell, powerShellRule } from '../src/execution/powershell.js';
import type { ExecutionDependencies, ProcessResult } from '../src/execution/types.js';
import { createTelemetryCollector } from '../src/telemetry/collector.js';
import type { TelemetryEvent } from '../src/telemetry/schema.js';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'guard-execution-')));
after(() => rmSync(root, { recursive: true, force: true }));
const request = (command = 'echo synthetic') => ({ command, cwd: root });
const core = createCore({ workspaceRoot: root, mode: 'paranoid', policies: DEFAULT_POLICIES });
const success: ProcessResult = { status: 'completed', exitCode: 0, stdout: 'synthetic', stderr: '', stdoutTruncated: false, stderrTruncated: false };
const explain = async (action: Action): Promise<Explanation> => ({ actionId: action.actionId, status: 'available', text: 'Синтетическое действие' });
const approve: ExecutionDependencies['approve'] = async ({ action }) => ({ actionId: action.actionId, outcome: 'allow_once' });
const dependencies = (overrides: Partial<ExecutionDependencies> = {}): ExecutionDependencies => ({ check: core.check, explain, approve, execute: async () => success, shell: 'posix-sh', approvalTimeoutMs: 1000, ...overrides });
const pause = () => new Promise(resolve => setImmediate(resolve));

test('policy block skips LLM, UI and execution', async () => {
  const instance = createExecutionService(dependencies({ check: () => ({ decision: 'block', code: 'INVALID_REQUEST', reason: 'Invalid' }), explain: async () => { throw Error('unexpected'); }, approve: async () => { throw Error('unexpected'); }, execute: async () => { throw Error('unexpected'); } }));
  assert.equal((await instance.run(request())).status, 'not_executed');
});
for (const outcome of ['deny', 'cancel', 'error', 'no_answer', 'allow_once_without_explanation'] as const) test(`no execution for ${outcome} with available explanation`, async () => {
  let launches = 0;
  const instance = createExecutionService(dependencies({ approve: async ({ action }) => ({ actionId: action.actionId, outcome }), execute: async () => { launches++; return success; } }));
  assert.equal((await instance.run(request())).status, 'not_executed'); assert.equal(launches, 0);
});
test('unavailable explanation accepts only an explicit degraded approval', async () => {
  for (const outcome of ['allow_once', 'deny', 'allow_once_without_explanation'] as const) {
    let launches = 0;
    const instance = createExecutionService(dependencies({ explain: async a => ({ actionId: a.actionId, status: 'unavailable', error: { code: 'TIMEOUT', message: 'Unavailable' } }), approve: async ({ action }) => ({ actionId: action.actionId, outcome }), execute: async () => { launches++; return success; } }));
    await instance.run(request()); assert.equal(launches, outcome === 'allow_once_without_explanation' ? 1 : 0);
  }
});
test('broken explanation falls back to unavailable without executing automatically', async () => {
  let calls = 0;
  const instance = createExecutionService(dependencies({ explain: async () => { throw Error('private'); }, approve: async ({ action, explanation }) => { assert.equal(explanation.status, 'unavailable'); return { actionId: action.actionId, outcome: 'deny' }; }, execute: async () => { calls++; return success; } }));
  await instance.run(request()); assert.equal(calls, 0);
});
test('approved snapshot runs once; a new call gets a fresh identity', async () => {
  const seen: string[] = [];
  const instance = createExecutionService(dependencies({ execute: async a => { seen.push(a.actionId); assert.equal(a.command, 'echo synthetic'); return success; } }));
  assert.equal((await instance.run(request())).status, 'completed'); await instance.run(request());
  assert.equal(seen.length, 2); assert.notEqual(seen[0], seen[1]);
});
test('BUSY rejects a parallel request and cancel prevents a late LLM result', async () => {
  let release!: (e: Explanation) => void; let saved!: Action; let launches = 0;
  const instance = createExecutionService(dependencies({ explain: a => { saved = a; return new Promise(resolve => { release = resolve; }); }, execute: async () => { launches++; return success; } }));
  const first = instance.run(request()); await pause();
  const second = await instance.run(request()); assert.ok(second.status === 'not_executed' && second.code === 'BUSY');
  instance.cancel(); assert.equal((await first).status, 'not_executed');
  release({ actionId: saved.actionId, status: 'available', text: 'late' }); await pause(); assert.equal(launches, 0);
});
test('approval timeout and external disconnect never invoke executor', async () => {
  for (const disconnect of [false, true]) {
    const broker = createApprovalBroker(); let launches = 0; const external = new AbortController();
    const instance = createExecutionService(dependencies({ approve: broker.request, approvalTimeoutMs: 20, execute: async () => { launches++; return success; } }));
    const pending = instance.run(request(), external.signal); await pause(); if (disconnect) external.abort();
    const result = await pending; assert.equal(result.status, 'not_executed'); assert.equal(broker.state(), undefined); assert.equal(launches, 0);
  }
});
test('decision duration starts at the first valid display acknowledgement', async () => {
  const events: TelemetryEvent[] = [];
  const collector = createTelemetryCollector({ storage: { async append(event) { events.push(event); } } });
  assert.ok(collector.start({ mode: 'B', client: 'unknown', source: 'guard' }));
  const broker = createApprovalBroker();
  let time = 0;
  const instance = createExecutionService(dependencies({
    approve: broker.request,
    explain: async action => ({ actionId: action.actionId, status: 'unavailable', error: { code: 'TIMEOUT', message: 'Unavailable' } }),
  }), { collector, monotonicNow: () => time });
  const result = instance.run(request());
  await pause();
  const card = broker.state()!;
  time = 100;
  assert.equal(broker.shown(card.action.actionId, 'wrong'), false);
  time = 150;
  assert.equal(broker.shown(card.action.actionId, card.nonce), true);
  time = 170;
  assert.equal(broker.shown(card.action.actionId, card.nonce), true);
  time = 175;
  assert.equal(broker.submit(card.action.actionId, card.nonce, 'allow_once_without_explanation'), true);
  assert.equal((await result).status, 'completed');
  await collector.stop();

  const shown = events.filter(event => event.eventType === 'decision_requested');
  assert.deepEqual(shown.map(event => event.choices), [['deny', 'allow_once_without_explanation']]);
  const decision = events.find(event => event.eventType === 'decision_finished');
  assert.equal(decision?.userDecision, 'allow_once_without_explanation');
  assert.equal(decision.durationMs, 25);
  assert.equal(decision.attemptId, shown[0]?.attemptId);
});
test('changed files after explanation invalidate approval', async () => {
  writeFileSync(join(root, 'sample.txt'), 'before'); let launches = 0;
  const events: TelemetryEvent[] = [];
  const collector = createTelemetryCollector({ storage: { async append(event) { events.push(event); } } });
  assert.ok(collector.start({ mode: 'B', client: 'unknown', source: 'guard' }));
  const instance = createExecutionService(dependencies({ approve: async ({ action }) => { writeFileSync(join(root, 'sample.txt'), 'changed longer content'); return { actionId: action.actionId, outcome: 'allow_once' }; }, execute: async () => { launches++; return success; } }), { collector });
  const result = await instance.run(request('rm -- sample.txt'));
  assert.ok(result.status === 'not_executed' && result.code === 'STALE_ACTION'); assert.equal(launches, 0);
  await collector.stop();
  assert.deepEqual(events.filter(event => event.eventType === 'rules_checked').map(event => event.phase), ['initial', 'recheck']);
  const finished = events.find(event => event.eventType === 'attempt_finished');
  assert.equal(finished?.reasonCode, 'STALE_ACTION');
  assert.equal(finished.durationMs, undefined);
});
test('configuration replacement cancels an old decision', async () => {
  const broker = createApprovalBroker(); const instance = createExecutionService(dependencies({ approve: broker.request }));
  const pending = instance.run(request()); await pause(); const old = broker.state()!;
  instance.replace(dependencies()); assert.equal((await pending).status, 'not_executed');
  assert.equal(broker.submit(old.action.actionId, old.nonce, 'allow_once'), false);
});
test('foreign actionId in a decision or explanation is rejected', async () => {
  const wrongDecision = createExecutionService(dependencies({ approve: async () => ({ actionId: 'other', outcome: 'allow_once' }) }));
  assert.equal((await wrongDecision.run(request())).status, 'not_executed');
  const wrongExplanation = createExecutionService(dependencies({ explain: async () => ({ actionId: 'other', status: 'available', text: 'not this action' }) }));
  assert.equal((await wrongExplanation.run(request())).status, 'not_executed');
});
test('duplicate UI messages accept one decision, not two', async () => {
  const broker = createApprovalBroker(); const controller = new AbortController(); const checked = core.check(request()); assert.equal(checked.decision, 'ask'); if (checked.decision !== 'ask') return;
  const pending = broker.request({ action: checked.action, explanation: await explain(checked.action), shell: 'posix-sh' }, controller.signal);
  const data = broker.state()!;
  assert.equal(broker.submit(data.action.actionId, 'wrong nonce', 'allow_once'), false);
  assert.equal(broker.submit(data.action.actionId, data.nonce, 'allow_once'), true);
  assert.equal(broker.submit(data.action.actionId, data.nonce, 'allow_once'), false);
  assert.equal((await pending).outcome, 'allow_once');
});
test('execution exception after start is an unknown result, never a safe block', async () => {
  const instance = createExecutionService(dependencies({ execute: async () => { throw Error('crash'); } }));
  assert.equal((await instance.run(request())).status, 'unknown');
});
test('PowerShell lexer preserves Windows backslashes and literal quotes', () => {
  const parsed = parsePowerShell("Remove-Item -LiteralPath 'C:\\project\\a b.txt'");
  assert.equal(parsed.segments[0]![2]!.value, 'C:\\project\\a b.txt');
  assert.equal(parsed.segments[0]![2]!.literal, true);
  assert.equal(parsePowerShell("echo 'it''s fine'").segments[0]![1]!.value, "it's fine");
});
for (const command of ['Remove-Item sample.txt', 'del sample.txt', 'rm -LiteralPath sample.txt', 'Remove-Item "$file"', 'git reset --hard']) test(`Windows profile detects bounded risk: ${command}`, () => {
  const instance = createCore({ workspaceRoot: root, mode: 'paranoid', policies: { ...DEFAULT_POLICIES, file_delete: 'block', git_destructive: 'block' } }, [powerShellRule], noPosixParsing);
  const result = instance.check(request(command)); assert.equal(result.decision, 'block');
  assert.ok('action' in result && result.action.analysis === 'partial');
});
test('PowerShell quoted text is not executed as a deletion', () => {
  const instance = createCore({ workspaceRoot: root, mode: 'paranoid', policies: { ...DEFAULT_POLICIES, file_delete: 'block' } }, [powerShellRule], noPosixParsing);
  assert.equal(instance.check(request("Write-Output 'Remove-Item sample.txt'")).decision, 'ask');
});
test('Windows shell uses an exact UTF-16 encoded command and no profile', () => {
  const command = 'Write-Output "привет"'; const spec = shellCommand(command, 'windows-powershell');
  assert.ok(spec.file.endsWith('powershell.exe')); assert.ok(spec.args.includes('-NoProfile'));
  assert.equal(Buffer.from(spec.args.at(-1)!, 'base64').toString('utf16le'), command);
});
test('child environment excludes LLM and UI credentials', () => {
  assert.deepEqual(commandEnvironment({ PATH: '/synthetic', AGENT_GUARD_LLM_API_KEY: 'not-real', UI_TOKEN: 'not-real', OTHER_SECRET: 'not-real' }), { PATH: '/synthetic' });
});
const profile = process.platform === 'win32' ? 'windows-powershell' : 'posix-sh';
const snapshot = (command: string): Action => { const c = core.check(request(command)); if (c.decision !== 'ask') throw Error('Fixture invalid'); return c.action; };
test('real safe process returns output and nonzero exit without claiming success', async () => {
  const execute = createProcessExecutor({ shell: profile, timeoutMs: 10000, outputLimitBytes: 65536 });
  const good = await execute(snapshot(process.platform === 'win32' ? "Write-Output 'synthetic'" : "printf 'synthetic'"), new AbortController().signal);
  assert.equal(good.status, 'completed'); assert.match(good.stdout, /synthetic/);
  const bad = await execute(snapshot('exit 7'), new AbortController().signal); assert.equal(bad.exitCode, 7);
});
test('real safe process output is capped while streaming', async () => {
  const execute = createProcessExecutor({ shell: profile, timeoutMs: 10000, outputLimitBytes: 32 });
  const command = process.platform === 'win32' ? "Write-Output ('x' * 10000)" : "i=0; while [ $i -lt 1000 ]; do printf x; i=$((i+1)); done";
  const result = await execute(snapshot(command), new AbortController().signal);
  assert.equal(result.stdoutTruncated, true); assert.equal(result.stdout, ''); assert.equal(result.outputProtection?.stdout.decision, 'withheld');
});
test('real process timeout/cancellation are distinct from normal completion', async () => {
  for (const cancel of [false, true]) {
    const execute = createProcessExecutor({ shell: profile, timeoutMs: cancel ? 10000 : 50, outputLimitBytes: 64 });
    const controller = new AbortController();
    const result = execute(snapshot(process.platform === 'win32' ? 'Start-Sleep -Seconds 10' : 'sleep 10'), controller.signal);
    if (cancel) setTimeout(() => controller.abort(), 50);
    assert.equal((await result).code, cancel ? 'CANCELLED' : 'TIMEOUT');
  }
});

test('POSIX timeout stops descendant before its delayed file write', { skip: process.platform === 'win32' }, async () => {
  const marker = join(root, 'late-marker'); rmSync(marker, { force: true });
  const execute = createProcessExecutor({ shell: 'posix-sh', timeoutMs: 50, outputLimitBytes: 64 });
  const result = await execute(snapshot('(sleep 0.3; printf late > late-marker) & wait'), new AbortController().signal);
  assert.equal(result.code, 'TIMEOUT');
  await new Promise(resolve => setTimeout(resolve, 400));
  const { existsSync } = await import('node:fs'); assert.equal(existsSync(marker), false);
});
test('missing execution cwd gives a safe spawn error', async () => {
  const execute = createProcessExecutor({ shell: profile, timeoutMs: 1000, outputLimitBytes: 64 });
  const result = await execute({ ...snapshot('echo synthetic'), cwd: join(root, 'missing-directory') }, new AbortController().signal);
  assert.equal(result.status, 'execution_error'); assert.equal(result.code, 'SPAWN_ERROR');
});

const telemetrySession = { mode: 'B', client: 'unknown', source: 'guard' } as const;

test('telemetry times automatic check, recheck, and executor separately and passes private correlation to approval', async () => {
  const events: TelemetryEvent[] = [];
  let timestamp = Date.UTC(2026, 11, 29);
  let monotonic = 0;
  let checks = 0;
  const collector = createTelemetryCollector({
    now: () => new Date(timestamp--),
    storage: { async append(event) { events.push(event); } },
  });
  const sessionId = collector.start(telemetrySession);
  let approvalAttemptId: string | undefined;
  const instance = createExecutionService(dependencies({
    check(input) {
      monotonic += ++checks === 1 ? 2 : 5;
      return core.check(input);
    },
    explain: async action => {
      monotonic += 7;
      return explain(action);
    },
    approve: async (approval, signal, telemetry) => {
      assert.equal(telemetry?.sessionId, sessionId);
      assert.equal('telemetry' in approval, false);
      approvalAttemptId = telemetry?.attemptId;
      monotonic += 1000;
      return approve(approval, signal);
    },
    execute: async () => { monotonic += 13; return { ...success, exitCode: 7 }; },
  }), { collector, monotonicNow: () => monotonic });

  const result = await instance.run(request());
  await collector.stop();
  assert.equal(result.status, 'completed');
  assert.ok(approvalAttemptId);
  assert.notEqual(result.actionId, approvalAttemptId);
  const related = events.filter(event => 'attemptId' in event);
  assert.ok(related.every(event => event.attemptId === approvalAttemptId));
  assert.deepEqual(related.map(event => event.eventType),
    ['attempt_started', 'rules_checked', 'llm_finished', 'decision_finished', 'rules_checked', 'transfer_checked', 'attempt_finished']);
  const decision = related.find(event => event.eventType === 'decision_finished');
  assert.equal(decision?.userDecision, 'allow_once');
  assert.equal(decision.durationMs, undefined);
  assert.deepEqual(related.filter(event => event.eventType === 'rules_checked').map(({ phase, durationMs }) => [phase, durationMs]),
    [['initial', 2], ['recheck', 5]]);
  assert.equal(related.find(event => event.eventType === 'llm_finished')?.durationMs, 7);
  const finished = related.find(event => event.eventType === 'attempt_finished');
  assert.equal(finished?.checkMs, 9);
  assert.equal(finished?.durationMs, 13);
  assert.equal(finished?.exitCode, 7);
  assert.ok(related[0]!.timestamp > finished!.timestamp);
});

test('policy block and invalid input omit later stages, while failed recheck and executor retain actual progress', async () => {
  const events: TelemetryEvent[] = [];
  const collector = createTelemetryCollector({ storage: { async append(event) { events.push(event); } } });
  assert.ok(collector.start(telemetrySession));
  const blockingCore = createCore({ workspaceRoot: root, mode: 'paranoid', policies: { ...DEFAULT_POLICIES, file_delete: 'block' } });
  const instance = createExecutionService(dependencies({ check: blockingCore.check }), { collector });
  assert.equal((await instance.run(null)).code, 'INVALID_REQUEST');
  assert.equal((await instance.run(request('rm -- synthetic-t4.txt'))).code, 'POLICY_BLOCK');

  let checks = 0;
  instance.replace(dependencies({
    check(input) {
      checks++;
      if (checks === 2) throw Error('SYNTH_T4_PRIVATE_RULE_FAILURE');
      return core.check(input);
    },
  }));
  assert.equal((await instance.run(request())).code, 'CHECK_FAILED');
  instance.replace(dependencies({ execute: async () => { throw Error('SYNTH_T4_PRIVATE_EXECUTOR_FAILURE'); } }));
  assert.equal((await instance.run(request())).code, 'RESULT_UNKNOWN');
  await collector.stop();
  const starts = events.filter(event => event.eventType === 'attempt_started');
  const traces = starts.map(start => events.filter(event => 'attemptId' in event && event.attemptId === start.attemptId));
  assert.equal(traces.length, 4);
  assert.deepEqual(traces[0]!.map(event => event.eventType), ['attempt_started', 'rules_checked', 'attempt_finished']);
  assert.deepEqual(traces[1]!.map(event => event.eventType), ['attempt_started', 'rules_checked', 'transfer_checked', 'attempt_finished']);
  assert.equal(traces[1]!.find(event => event.eventType === 'transfer_checked')?.channel, 'history');
  for (const trace of traces.slice(0, 2)) {
    assert.equal(trace.find(event => event.eventType === 'attempt_finished')?.durationMs, undefined);
  }
  assert.deepEqual(traces[1]!.find(event => event.eventType === 'rules_checked')?.ruleIds, ['shell.rm']);
  const recheck = traces[2]!.find(event => event.eventType === 'rules_checked' && event.phase === 'recheck');
  assert.ok(recheck?.eventType === 'rules_checked');
  assert.equal(recheck.policyDecision, 'unknown');
  assert.equal(recheck.reasonCode, 'CHECK_FAILED');
  const execution = traces[3]!.find(event => event.eventType === 'attempt_finished');
  assert.equal(execution?.executionStatus, 'unknown');
  assert.ok(execution.durationMs !== undefined);
  assert.equal(execution.exitCode, undefined);
  assert.doesNotMatch(JSON.stringify(events), /SYNTH_T4_PRIVATE/);
});

test('stopping collection mid-attempt prevents an old result from being recorded in a new session', async () => {
  const events: TelemetryEvent[] = [];
  const collector = createTelemetryCollector({ storage: { async append(event) { events.push(event); } } });
  const first = collector.start(telemetrySession);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const instance = createExecutionService(dependencies({ explain: async action => { await gate; return explain(action); } }), { collector });
  const pending = instance.run(request());
  await collector.stop();
  const next = collector.start(telemetrySession);
  assert.ok(next && next !== first);
  release();
  assert.equal((await pending).status, 'completed');
  await collector.stop();
  assert.deepEqual(events.filter(event => event.sessionId === first).map(event => event.eventType),
    ['session_started', 'attempt_started', 'rules_checked']);
  assert.deepEqual(events.filter(event => event.sessionId === next).map(event => event.eventType), ['session_started']);
});

test('disabled and stalled/failing storage never delays approval or changes the result', { timeout: 5000 }, async () => {
  let writes = 0;
  let executions = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const collector = createTelemetryCollector({ storage: { async append() {
    writes++;
    await gate;
    throw Error('SYNTH_T4_PRIVATE_DISK_ERROR');
  } } });
  const instance = createExecutionService(dependencies({
    execute: async () => { executions++; return success; },
  }), { collector });
  assert.equal((await instance.run(request())).status, 'completed');
  assert.equal(writes, 0);
  assert.ok(collector.start(telemetrySession));
  assert.equal((await instance.run(request())).status, 'completed');
  assert.equal(writes, 1);
  assert.equal(executions, 2);
  release();
  await collector.stop();
  assert.deepEqual(collector.getStatus(), { enabled: false, warnings: ['WRITE_FAILED'] });
});

test('closing a pending explanation records cancellation once and ignores late observations', async () => {
  const events: TelemetryEvent[] = [];
  const collector = createTelemetryCollector({ storage: { async append(event) { events.push(event); } } });
  assert.ok(collector.start(telemetrySession));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const instance = createExecutionService(dependencies({
    explain: async (action, observe) => {
      await gate;
      observe?.({ type: 'transfer_checked', channel: 'llm_response',
        check: { decision: 'withheld', reasonCode: 'KNOWN_SECRET', dataClasses: ['TOKEN'] } });
      return explain(action);
    },
  }), { collector });
  const pending = instance.run(request());
  await instance.close();
  assert.equal((await pending).code, 'CANCELLED');
  release();
  await pause();
  await collector.close();
  assert.deepEqual(events.map(event => event.eventType), ['session_started', 'attempt_started', 'rules_checked', 'transfer_checked', 'attempt_finished']);
  assert.equal(events.find(event => event.eventType === 'transfer_checked')?.channel, 'history');
  assert.equal(events.find(event => event.eventType === 'attempt_finished')?.reasonCode, 'CANCELLED');
});

test('safe process output masks recognized data and keeps the exit code', async () => {
  const execute = createProcessExecutor({ shell: profile, timeoutMs: 10000, outputLimitBytes: 65536 });
  const result = await execute(snapshot(process.platform === 'win32'
    ? "Write-Output 'contact demo@example.invalid'; exit 7"
    : "printf 'contact demo@example.invalid'; exit 7"), new AbortController().signal);
  assert.equal(result.status, 'completed');
  assert.equal(result.exitCode, 7);
  assert.match(result.stdout, /contact \[EMAIL_1\]/);
  assert.equal(result.outputProtection?.stdout.decision, 'masked');
});
