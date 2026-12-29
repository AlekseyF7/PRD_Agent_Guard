import { lstatSync } from 'node:fs';
import { checkUnmaskable, createTransferFilter, type TransferCheck } from '../security/transfer.js';
import type { Action, Explanation, UserDecision } from '../core/types.js';
import type { AttemptView, ExecutionDependencies, ExecutionResult, HistoryEntry } from './types.js';
import { startExecutionAttempt, type AttemptTelemetry } from '../telemetry/attempt.js';
import { recordTransfer } from '../telemetry/transfer.js';
import type { TelemetryCollector } from '../telemetry/collector.js';
import { telemetryAttemptReasonSchema, telemetryLlmReasonSchema, telemetryModelSchema, telemetryRuleIdSchema, type PilotContext } from '../telemetry/schema.js';

function footprint(action: Action): string {
  return JSON.stringify([action.cwd, ...action.affectedPaths].map(path => {
    try { const s = lstatSync(path); return [path, s.dev, s.ino, s.mode, s.size, s.mtimeMs]; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [path, 'missing']; throw error; }
  }));
}
export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('cancelled'));
  return new Promise((resolve, reject) => {
    const cancel = () => reject(new Error('cancelled'));
    signal.addEventListener('abort', cancel, { once: true });
    promise.then(value => { signal.removeEventListener('abort', cancel); resolve(value); }, error => { signal.removeEventListener('abort', cancel); reject(error); });
  });
}
interface AttemptProgress {
  action?: Action | undefined;
  attempt?: AttemptView | undefined;
  decision?: UserDecision | undefined;
  checkMs?: number;
  executionMs?: number;
}

export function createExecutionService(initial: ExecutionDependencies, {
  collector,
  pilot,
  monotonicNow = () => performance.now(),
}: { collector?: TelemetryCollector; pilot?: PilotContext; monotonicNow?: () => number } = {}) {
  let deps = initial;
  let active: AbortController | undefined;
  let view: AttemptView | undefined;
  let last: ExecutionResult | undefined;
  const history: HistoryEntry[] = [];
  const detailAttempts = new Map<number, AttemptTelemetry>();
  let historyVersion = 0;
  let closed = false;
  let running: Promise<ExecutionResult> | undefined;
  const no = (code: string, message: string, actionId?: string): ExecutionResult => Object.freeze({ status: 'not_executed', code, message, ...(actionId ? { actionId } : {}) });
  async function perform(
    input: unknown,
    external: AbortSignal | undefined,
    telemetry: AttemptTelemetry | undefined,
    progress: AttemptProgress,
  ): Promise<ExecutionResult> {
    if (closed) return no('CLOSED', 'Сервер завершает работу.');
    if (active) return no('BUSY', 'Другая попытка ещё активна; повторите позже.');
    const current = deps;
    const controller = new AbortController(); active = controller;
    const signal = external ? AbortSignal.any([controller.signal, external]) : controller.signal;
    let action: Action | undefined;
    let decision: UserDecision | undefined;
    let checkingSince: number | undefined;
    let executingSince: number | undefined;

    function finishCheck(): void {
      if (checkingSince !== undefined) {
        progress.checkMs = monotonicNow() - checkingSince;
        checkingSince = undefined;
      }
    }

    function check(request: unknown, phase: 'initial' | 'recheck') {
      if (!telemetry) return current.check(request);
      const started = monotonicNow();
      let checked;
      try {
        checked = current.check(request);
      } catch (error) {
        telemetry.record({ eventType: 'rules_checked', phase, policyDecision: 'unknown',
          reasonCode: 'CHECK_FAILED', durationMs: monotonicNow() - started });
        throw error;
      }
      const durationMs = monotonicNow() - started;
      const snapshot = 'action' in checked ? checked.action : undefined;
      telemetry.record({
        eventType: 'rules_checked', phase, policyDecision: checked.decision, durationMs,
        ...(checked.decision === 'block' ? { reasonCode: checked.code } : {}),
        ...(snapshot ? {
          analysis: snapshot.analysis,
          ruleIds: [...new Set(snapshot.risks.map(risk => telemetryRuleIdSchema.safeParse(risk.ruleId).data ?? 'unknown'))],
        } : {}),
      });
      return checked;
    }

    try {
      if (signal.aborted) return no('CANCELLED', 'Попытка отменена до запуска.');
      if (telemetry) checkingSince = monotonicNow();
      const checked = check(input, 'initial');
      if ('action' in checked) action = checked.action;
      if (checked.decision === 'block') return no(checked.code, checked.reason, 'action' in checked ? checked.action.actionId : undefined);
      action = checked.action;
      const before = footprint(action);
      view = Object.freeze({ phase: 'explaining', action, shell: current.shell });
      let explanation: Explanation;
      let observing = telemetry !== undefined;
      let inputTokens: number | undefined;
      let outputTokens: number | undefined;
      const llmStarted = telemetry ? monotonicNow() : undefined;
      try {
        explanation = await abortable(current.explain(action, telemetry && (observation => {
          if (!observing || signal.aborted) return;
          if (observation.type === 'transfer_checked') {
            recordTransfer(telemetry, observation.channel, [observation.check]);
          } else {
            inputTokens = observation.inputTokens;
            outputTokens = observation.outputTokens;
          }
        })), signal);
      } catch {
        if (signal.aborted) return no('CANCELLED', 'Попытка отменена.', action.actionId);
        explanation = { actionId: action.actionId, status: 'unavailable', error: { code: 'EXPLANATION_ERROR', message: 'Объяснение недоступно.' } };
      } finally {
        observing = false;
      }
      if (signal.aborted) return no('CANCELLED', 'Попытка отменена.', action.actionId);
      if (telemetry && llmStarted !== undefined) {
        const durationMs = monotonicNow() - llmStarted;
        const valid = explanation.actionId === action.actionId &&
          (explanation.status === 'unavailable' || Boolean(explanation.text.trim()));
        const reasonCode = valid && explanation.status === 'unavailable'
          ? telemetryLlmReasonSchema.safeParse(explanation.error.code).data ?? 'unknown'
          : valid ? undefined : 'unknown';
        const outcome = reasonCode === 'TIMEOUT' ? 'timeout' : reasonCode !== undefined ? 'error' : 'available';
        const modelCode = current.explanationModel === undefined ? undefined
          : telemetryModelSchema.safeParse(current.explanationModel).data ?? 'unknown';
        telemetry.record({ eventType: 'llm_finished', outcome, durationMs,
          ...(reasonCode !== undefined ? { reasonCode } : {}),
          ...(modelCode !== undefined ? { modelCode } : {}),
          ...(outcome === 'available' && inputTokens !== undefined ? { inputTokens } : {}),
          ...(outcome === 'available' && outputTokens !== undefined ? { outputTokens } : {}),
        });
      }
      if (explanation.actionId !== action.actionId) return no('ACTION_MISMATCH', 'Ответ относится к другому действию.', action.actionId);
      // Snapshot the explanation too; integrations cannot mutate an in-flight card.
      const dataProtection = explanation.dataProtection ? { dataProtection: structuredClone(explanation.dataProtection) } : {};
      explanation = explanation.status === 'available'
        ? Object.freeze({ actionId: action.actionId, status: 'available', text: explanation.text, ...dataProtection })
        : Object.freeze({ actionId: action.actionId, status: 'unavailable', error: Object.freeze({ ...explanation.error }), ...dataProtection });
      if (explanation.status === 'available' && !explanation.text.trim()) return no('INVALID_EXPLANATION', 'Некорректный ответ объяснения.', action.actionId);
      // Freeze checkMs at approval readiness. The recheck has its own measurement.
      finishCheck();
      view = Object.freeze({ phase: 'waiting', action, shell: current.shell, explanation });
      const waitController = new AbortController();
      const waitSignal = AbortSignal.any([signal, waitController.signal]);
      const timer = setTimeout(() => waitController.abort(), current.approvalTimeoutMs);
      const expected = explanation.status === 'available' ? 'allow_once' : 'allow_once_without_explanation';
      let shownAt: number | undefined;
      const shown = telemetry && (() => {
        if (shownAt !== undefined || waitSignal.aborted) return;
        shownAt = monotonicNow();
        telemetry.record({ eventType: 'decision_requested', choices: ['deny', expected] });
      });
      const finishDecision = (userDecision: UserDecision['outcome']) => {
        telemetry?.record({ eventType: 'decision_finished', userDecision,
          ...(shownAt !== undefined ? { durationMs: monotonicNow() - shownAt } : {}),
        });
      };
      try {
        decision = await abortable(current.approve({ action, explanation, shell: current.shell }, waitSignal, telemetry, shown), waitSignal);
      } catch {
        const outcome = signal.aborted ? 'cancel' : waitController.signal.aborted ? 'no_answer' : 'error';
        finishDecision(outcome);
        const code = outcome === 'cancel' ? 'CANCELLED' : outcome === 'no_answer' ? 'NO_ANSWER' : 'APPROVAL_ERROR';
        return no(code, 'Разрешение не получено.', action.actionId);
      } finally { clearTimeout(timer); waitController.abort(); }
      const outcome = decision.outcome;
      const wrongApproval = (outcome === 'allow_once' || outcome === 'allow_once_without_explanation') && outcome !== expected;
      finishDecision(decision.actionId === action.actionId && !wrongApproval ? outcome : 'error');
      if (signal.aborted) return no('CANCELLED', 'Попытка отменена.', action.actionId);
      if (decision.actionId !== action.actionId) return no('ACTION_MISMATCH', 'Решение относится к другому действию.', action.actionId);
      if (decision.outcome !== expected) return no(decision.outcome === 'deny' ? 'DENIED' : 'NO_APPROVAL', 'Действие не разрешено.', action.actionId);
      const rechecked = check({ command: action.command, cwd: action.cwd }, 'recheck');
      if (rechecked.decision !== 'ask' || rechecked.action.command !== action.command || rechecked.action.cwd !== action.cwd || JSON.stringify(rechecked.action.affectedPaths) !== JSON.stringify(action.affectedPaths) || footprint(action) !== before) return no('STALE_ACTION', 'Условия изменились; требуется новая проверка.', action.actionId);
      signal.throwIfAborted();
      if (telemetry) executingSince = monotonicNow();
      // No await between the final check and invocation: only one transition to execution.
      view = Object.freeze({ phase: 'executing', action, shell: current.shell, explanation });
      const result = await current.execute(action, signal);
      return Object.freeze({ ...result, actionId: action.actionId });
    } catch {
      return view?.phase === 'executing'
        ? { status: 'unknown', code: 'RESULT_UNKNOWN', actionId: action!.actionId, exitCode: null, stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false }
        : no(signal.aborted ? 'CANCELLED' : 'CHECK_FAILED', 'Проверка или подтверждение не завершены.', action?.actionId);
    } finally {
      if (executingSince !== undefined) progress.executionMs = monotonicNow() - executingSince;
      finishCheck();
      progress.action = action;
      progress.attempt = view;
      progress.decision = decision;
      view = undefined;
      active = undefined;
    }
  }

  async function finishRun(input: unknown, external?: AbortSignal): Promise<ExecutionResult> {
    const telemetry = startExecutionAttempt(collector, pilot);
    const progress: AttemptProgress = {};
    const current = deps;
    const result = await perform(input, external, telemetry, progress);
    const { action, attempt, decision, checkMs, executionMs } = progress;
    if (result.status !== 'not_executed' && result.outputProtection) {
      recordTransfer(telemetry, 'mcp_result', Object.values(result.outputProtection));
    }
    if (!(result.status === 'not_executed' && result.code === 'BUSY')) {
      last = result;
      let shortened = false;
      const clip = (text: string, limit: number) => { if (text.length > limit) { shortened = true; return text.slice(0, limit); } return text; };
      const brief = result.status === 'not_executed' ? result : Object.freeze({ ...result, stdout: clip(result.stdout, 4096), stderr: clip(result.stderr, 4096) });
      const explanation = attempt?.explanation;
      const historyFilter = createTransferFilter();
      const historyChecks: TransferCheck[] = [];
      function historyText(text: string): string {
        const protectedText = current.inspectHistory?.(text) ?? checkUnmaskable(text);
        if (protectedText) {
          historyChecks.push(protectedText);
          return '[Данные скрыты]';
        }
        // Filter before clipping so a partial value cannot skip detection.
        return historyFilter.mask(text);
      }
      const entry = { historyId: ++historyVersion, finishedAt: new Date().toISOString(),
        ...(action ? { command: clip(historyText(action.command), 8192), cwd: historyText(action.cwd) } : {}),
        ...(explanation ? { explanation: clip(historyText(explanation.status === 'available' ? explanation.text : explanation.error.message), 4096) } : {}),
        ...(decision ? { decision: decision.outcome } : {}),
        result: brief, shortened };
      if (action || explanation) recordTransfer(telemetry, 'history', [historyFilter.result(), ...historyChecks]);
      history.push(Object.freeze(entry));
      if (telemetry) detailAttempts.set(entry.historyId, telemetry);
      if (history.length > 50) detailAttempts.delete(history.shift()!.historyId);
    }
    telemetry?.record({
      eventType: 'attempt_finished',
      executionStatus: result.status,
      ...('exitCode' in result && result.exitCode !== null ? { exitCode: result.exitCode } : {}),
      ...(checkMs !== undefined ? { checkMs } : {}),
      ...(executionMs !== undefined ? { durationMs: executionMs } : {}),
      ...(result.code !== undefined ? { reasonCode: telemetryAttemptReasonSchema.safeParse(result.code).data ?? 'unknown' } : {}),
    });
    return result;
  }

  return {
    run(input: unknown, signal?: AbortSignal) {
      if (active || closed) return finishRun(input, signal);
      const result = finishRun(input, signal).finally(() => {
        if (running === result) running = undefined;
      });
      running = result;
      return result;
    },
    state: () => ({ active: view, last, historyCount: history.length, historyVersion }),
    history: () => Object.freeze([...history]),
    detailsOpened(historyId: number): void {
      detailAttempts.get(historyId)?.record({ eventType: 'details_opened' });
    },
    cancel: () => active?.abort(),
    replace(next: ExecutionDependencies) { active?.abort(); deps = next; },
    async close() {
      closed = true;
      active?.abort();
      await running;
    },
  };
}
