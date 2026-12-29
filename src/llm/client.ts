import { parseCommand } from '../core/shell.js';
import type { Explanation } from '../core/types.js';
import { checkUnmaskable, createTransferFilter, referencesConfidentialFile, withheld } from '../security/transfer.js';
import type { TransferCheck } from '../security/transfer.js';
import { environmentKeySource } from './credentials.js';
import { buildMessages } from './prompt.js';
import { copyAction, correlationId, parseSettings } from './validation.js';
import type { LlmDependencies, LlmErrorCode, LlmObservation } from './types.js';

export const MAX_BODY_BYTES = 64 * 1024;
const messages: Record<LlmErrorCode, string> = {
  INVALID_ACTION: 'Некорректное действие для объяснения.',
  MISSING_API_KEY: 'Ключ для выбранного подключения не задан.',
  INVALID_API_KEY: 'Ключ имеет недопустимый формат.',
  CREDENTIAL_ERROR: 'Не удалось получить ключ из выбранного источника.',
  TIMEOUT: 'Превышено время ожидания объяснения.',
  NETWORK_ERROR: 'Не удалось связаться с сервисом объяснения.',
  AUTH_ERROR: 'Сервис отклонил авторизацию.',
  RATE_LIMIT: 'Достигнут лимит запросов или доступной квоты сервиса.',
  SERVER_ERROR: 'Ошибка сервиса объяснения.',
  HTTP_ERROR: 'Сервис вернул неуспешный HTTP-ответ.',
  INVALID_RESPONSE: 'Нет завершённого текстового объяснения в поддерживаемом формате.',
  REQUEST_TOO_LARGE: 'Данные действия превышают предел запроса.',
  RESPONSE_TOO_LARGE: 'Ответ сервиса превышает допустимый размер.',
  SENSITIVE_DATA: 'В данных обнаружен защищённый фрагмент. Показаны данные локальной проверки.',
};
function unavailable(actionId: string, code: LlmErrorCode, transfer?: TransferCheck, channel: 'request' | 'response' = 'request'): Explanation {
  return Object.freeze({ actionId, status: 'unavailable', error: Object.freeze({ code, message: messages[code] }),
    ...(transfer ? { dataProtection: { [channel]: transfer } } : {}) });
}
class BodyTooLarge extends Error {}
class InvalidBody extends Error {}

async function readBody(response: Response, signal: AbortSignal): Promise<string> {
  if (Number(response.headers.get('content-length')) > MAX_BODY_BYTES) {
    void response.body?.cancel().catch(() => {});
    throw new BodyTooLarge();
  }
  if (!response.body) throw new InvalidBody();
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const next = await reader.read();
      signal.throwIfAborted();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_BODY_BYTES) throw new BodyTooLarge();
      chunks.push(next.value);
    }
    try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)); }
    catch { throw new InvalidBody(); }
  } finally {
    signal.removeEventListener('abort', cancel);
    if (signal.aborted || size > MAX_BODY_BYTES) cancel();
    reader.releaseLock();
  }
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function readExplanation(raw: string) {
  try {
    const body = JSON.parse(raw);
    const choice = body?.choices?.[0];
    const message = choice?.message;
    if (choice?.finish_reason !== 'stop' || message?.role !== 'assistant' || message?.refusal || message?.function_call || message?.tool_calls?.length) return;
    if (typeof message.content !== 'string' || !message.content.trim()) return;
    return {
      text: message.content.trim(),
      inputTokens: tokenCount(body?.usage?.prompt_tokens),
      outputTokens: tokenCount(body?.usage?.completion_tokens),
    };
  } catch { return; }
}

export function createLlmClient(input: unknown, dependencies: LlmDependencies = {}) {
  const settings = parseSettings(input);
  const resolveApiKey = dependencies.resolveApiKey ?? environmentKeySource();
  const fetchApi = dependencies.fetch ?? globalThis.fetch;
  const protectedLiterals = [...(dependencies.protectedLiterals ?? [])];
  const endpoint = `${settings.baseURL}/chat/completions`;

  async function explain(inputAction: unknown, observe?: (observation: LlmObservation) => void): Promise<Explanation> {
    function report(observation: LlmObservation): void {
      try { observe?.(observation); } catch { /* The observer cannot affect the explanation. */ }
    }
    const action = copyAction(inputAction);
    if (!action) return unavailable(correlationId(inputAction), 'INVALID_ACTION');
    const actionId = action.actionId;
    // All action values and settings are copied before asynchronous dependencies run.
    const actionText = [action.command, action.cwd, ...action.affectedPaths,
      ...action.risks.flatMap(risk => [risk.ruleId, risk.category, risk.reason])].join('\n');
    if (Buffer.byteLength(actionText, 'utf8') > MAX_BODY_BYTES) return unavailable(actionId, 'REQUEST_TOO_LARGE');
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<Explanation>(resolve => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(unavailable(actionId, 'TIMEOUT'));
      }, settings.timeoutMs);
    });

    function blockTransfer(check: TransferCheck, channel: 'request' | 'response' = 'request'): Explanation {
      report({ type: 'transfer_checked', channel: channel === 'request' ? 'llm_request' : 'llm_response', check });
      return unavailable(actionId, 'SENSITIVE_DATA', check, channel);
    }
    const perform = async (): Promise<Explanation> => {
      let key: string | undefined;
      if (settings.authMode === 'apiKey') {
        try { key = await resolveApiKey(settings.credentialRef!); }
        catch { return unavailable(actionId, signal.aborted ? 'TIMEOUT' : 'CREDENTIAL_ERROR'); }
        if (signal.aborted) return unavailable(actionId, 'TIMEOUT');
        if (key === undefined || key === '') return unavailable(actionId, 'MISSING_API_KEY');
        if (typeof key !== 'string' || !key.trim() || key !== key.trim() || /[\r\n\0]/.test(key)) return unavailable(actionId, 'INVALID_API_KEY');
      }
      const known = new Set(dependencies.knownSecrets?.());
      if (key) known.add(key);
      const protectedInput = checkUnmaskable(actionText, known, protectedLiterals);
      if (protectedInput) return blockTransfer(protectedInput);
      // Multiline commands and environment assignments can carry arbitrary payloads.
      const envAssignment = /^[A-Za-z_][A-Za-z0-9_]*=/;
      const hasEnvValues = parseCommand(action.command).segments.some(segment =>
        envAssignment.test(segment[0]!.value) ||
        (segment[0]!.value === 'env' && segment.some(token => envAssignment.test(token.value))));
      if (/[\r\n]|\$env:[\w]+\s*=/i.test(action.command) || hasEnvValues || referencesConfidentialFile(actionText)) {
        return blockTransfer(withheld('UNVERIFIED_INPUT', 'INPUT'));
      }
      const filter = createTransferFilter();
      const cwd = filter.label('PATH', action.cwd);
      const affectedPaths = action.affectedPaths.map(path => filter.label('PATH', path));
      const paths = new Map(action.affectedPaths.map((path, i) => [path, affectedPaths[i]!]));
      paths.set(action.cwd, cwd);
      const knownPaths = [...paths]
        .filter(([path]) => path !== '/' && !/^[A-Z]:[\\/]$/i.test(path))
        .sort(([a], [b]) => b.length - a.length);
      let command = action.command;
      for (const [path, label] of knownPaths) command = command.replaceAll(path, label);
      const messages = buildMessages({ ...action, cwd, affectedPaths, command: filter.mask(command),
        risks: action.risks.map(risk => ({ ...risk, ruleId: filter.mask(risk.ruleId), reason: filter.mask(risk.reason) })) });
      const requestCheck = filter.result();
      const body = JSON.stringify({ model: settings.model, messages, stream: false });
      const protectedBody = checkUnmaskable(body, known, protectedLiterals) ?? checkUnmaskable(settings.model, known, protectedLiterals);
      if ([settings.model, ...messages.map(message => message.content)].some(text => createTransferFilter().mask(text) !== text)) {
        return blockTransfer(withheld('UNVERIFIED_INPUT', 'INPUT'));
      }
      if (protectedBody) return blockTransfer(protectedBody);
      if (Buffer.byteLength(body, 'utf8') > MAX_BODY_BYTES) return unavailable(actionId, 'REQUEST_TOO_LARGE');
      try {
        signal.throwIfAborted();
        report({ type: 'transfer_checked', channel: 'llm_request', check: requestCheck });
        const response = await fetchApi(endpoint, {
          method: 'POST', redirect: 'manual', credentials: 'omit', signal,
          headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
          body,
        });
        signal.throwIfAborted();
        if (!response.ok) {
          // Error bodies can echo credentials. Never read or return them.
          void response.body?.cancel().catch(() => {});
          const status = response.status;
          const code = status === 401 || status === 403 ? 'AUTH_ERROR' : status === 429 ? 'RATE_LIMIT'
            : status >= 500 ? 'SERVER_ERROR' : 'HTTP_ERROR';
          return unavailable(actionId, code, requestCheck);
        }
        const raw = await readBody(response, signal);
        signal.throwIfAborted();
        // A provider must not be able to echo the known credential into logs/results.
        const protectedRaw = checkUnmaskable(raw, known, protectedLiterals);
        if (protectedRaw) return blockTransfer(protectedRaw, 'response');
        const explanation = readExplanation(raw);
        if (!explanation) return unavailable(actionId, 'INVALID_RESPONSE', requestCheck);
        const { text, inputTokens, outputTokens } = explanation;
        if (inputTokens !== undefined || outputTokens !== undefined) report({ type: 'usage', inputTokens, outputTokens });
        const protectedText = checkUnmaskable(text, known, protectedLiterals);
        if (protectedText) return blockTransfer(protectedText, 'response');
        const responseFilter = createTransferFilter();
        const safeText = responseFilter.mask(text);
        const responseCheck = responseFilter.result();
        report({ type: 'transfer_checked', channel: 'llm_response', check: responseCheck });
        return Object.freeze({ actionId, status: 'available', text: safeText,
          dataProtection: { request: requestCheck, response: responseCheck } });
      } catch (error) {
        return unavailable(actionId, signal.aborted ? 'TIMEOUT' : error instanceof BodyTooLarge ? 'RESPONSE_TOO_LARGE'
          : error instanceof InvalidBody ? 'INVALID_RESPONSE' : 'NETWORK_ERROR', requestCheck);
      }
    };
    try { return await Promise.race([perform(), deadline]); }
    finally { if (timer !== undefined) clearTimeout(timer); }
  }
  return Object.freeze({ settings, explain });
}
