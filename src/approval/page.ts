import type { Action } from '../core/types.js';
import type { ApprovalRequest, AttemptView, ExecutionResult, HistoryEntry } from '../execution/types.js';
import type { TelemetryWarning } from '../telemetry/collector.js';
import type { UserSettings } from '../mcp/settings.js';
import type { TelemetryReadResult } from '../telemetry/export.js';

type Mode = 'browser' | 'vscode';
interface UiState { workspaceRoot: string; active?: AttemptView; pending?: ApprovalRequest & { nonce: string }; last?: ExecutionResult; historyCount?: number; historyVersion?: number; telemetry?: TelemetryStatus; desktopPanel?: boolean }
interface TelemetryStatus { enabled: boolean; directory: string; warnings: TelemetryWarning[] }

// Kept self-contained: its compiled function body is shared by browser and Webview.
function panelClient(mode: Mode) {
  type Bridge = { postMessage(message: unknown): void };
  const bridge = mode === 'vscode' ? (window as unknown as { acquireVsCodeApi(): Bridge }).acquireVsCodeApi() : undefined;
  const calls = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> | undefined }>();
  let serial = 0;
  if (bridge) window.addEventListener('message', event => {
    const message = event.data;
    if (!message || message.type !== 'guard-response' || !Number.isSafeInteger(message.id)) return;
    const call = calls.get(message.id); if (!call) return;
    clearTimeout(call.timer); calls.delete(message.id);
    if (message.ok) call.resolve(message.data); else call.reject(new Error('Связь с сервером недоступна.'));
  });
  const fromLink = mode === 'browser' ? new URLSearchParams(location.hash.slice(1)).get('token') : null;
  if (fromLink) { sessionStorage.setItem('guard-token', fromLink); history.replaceState(null, '', location.pathname); }
  const token = mode === 'browser' ? sessionStorage.getItem('guard-token') : null;
  let pending: UiState['pending']; let lastCard: AttemptView | undefined; let latest: UiState | undefined;
  let sending = false; let refreshing = false;
  const element = (id: string) => document.getElementById(id)!;
  const put = (id: string, text: string) => { element(id).textContent = text; };
  const button = (id: string) => element(id) as HTMLButtonElement;
  let historyVersion = -1; let historyLoading = false;
  async function loadHistory() {
    if (historyLoading) return; historyLoading = true;
    try {
      const entries = await api('/api/history') as unknown as readonly HistoryEntry[];
      const target = element('history-list'); target.replaceChildren();
      for (const entry of [...entries].reverse()) {
        const details = document.createElement('details');
        const summary = document.createElement('summary');
        const label = resultLabel(entry.result);
        summary.textContent = new Date(entry.finishedAt).toLocaleTimeString() + ' · ' + label.text;
        details.dataset.tone = label.tone; details.append(summary);
        details.ontoggle = () => { if (details.open) reportDetails(entry.historyId); };
        const line = (tag: string, text: string) => { const node = document.createElement(tag); node.textContent = text; details.append(node); };
        line('pre', entry.command ?? 'Некорректный запрос без зафиксированной команды');
        if (entry.cwd) line('small', entry.cwd);
        if (entry.decision) line('p', 'Решение: ' + ({ allow_once: 'разрешено один раз', allow_once_without_explanation: 'разрешено без объяснения', deny: 'отказ', cancel: 'отмена', no_answer: 'нет ответа', error: 'ошибка подтверждения' }[entry.decision]));
        if (entry.explanation) { const explanation = document.createElement('div'); richText(explanation, entry.explanation); details.append(explanation); }
        if (entry.result.status === 'not_executed') line('p', entry.result.message);
        else { line('p', 'Код завершения: ' + entry.result.exitCode); if (entry.result.stdout) line('pre', entry.result.stdout); if (entry.result.stderr) line('pre', entry.result.stderr); }
        if (entry.shortened || (entry.result.status !== 'not_executed' && (entry.result.stdoutTruncated || entry.result.stderrTruncated))) line('small', 'Длинные данные в этой записи сокращены.');
        target.append(details);
      }
      if (!entries.length) target.textContent = 'Завершённых действий пока нет.';
    } catch { element('history-list').textContent = 'История недоступна. Проверьте подключение к серверу.'; }
    finally { historyLoading = false; }
  }
  function status(label: string, tone: string) { put('status', label); element('status').dataset.tone = tone; }
  function richText(target: HTMLElement, text: string) {
    target.replaceChildren(); let list: HTMLUListElement | undefined;
    function inline(parent: HTMLElement, value: string) {
      const pattern = /(\*\*[^*\n]+\*\*|`[^`\n]+`)/g; let start = 0;
      for (const match of value.matchAll(pattern)) {
        parent.append(document.createTextNode(value.slice(start, match.index)));
        const node = document.createElement(match[0].startsWith('**') ? 'strong' : 'code');
        node.textContent = match[0].startsWith('**') ? match[0].slice(2, -2) : match[0].slice(1, -1);
        parent.append(node); start = match.index! + match[0].length;
      }
      parent.append(document.createTextNode(value.slice(start)));
    }
    for (const raw of text.split('\n')) {
      const line = raw.trim(); if (!line) { list = undefined; continue; }
      if (/^[-*]\s+/.test(line)) {
        if (!list) { list = document.createElement('ul'); target.append(list); }
        const item = document.createElement('li'); inline(item, line.replace(/^[-*]\s+/, '')); list.append(item);
      } else {
        list = undefined; const p = document.createElement('p'); inline(p, line.replace(/^#{1,3}\s+/, '')); target.append(p);
      }
    }
  }
  async function api<T = unknown>(path: string, body?: unknown): Promise<T> {
    if (bridge) return await new Promise<unknown>((resolve, reject) => {
      const id = ++serial;
      const savingCsv = path === '/api/telemetry' && (body as { operation?: string } | undefined)?.operation === 'export';
      const timeout = path === '/api/telemetry' ? 65000 : 10000;
      const timer = savingCsv ? undefined : setTimeout(() => { calls.delete(id); reject(new Error('Нет ответа сервера.')); }, timeout);
      calls.set(id, { resolve, reject, timer }); bridge.postMessage({ type: 'guard-request', id, path, ...(body !== undefined ? { body } : {}) });
    }) as T;
    const response = await fetch(path, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: 'Bearer ' + (token ?? ''), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(path === '/api/connection-check' ? 312000 : path === '/api/telemetry' ? 60000 : 5000) });
    if (!response.ok) throw new Error('Запрос отклонён или решение устарело.');
    return response.json();
  }
  let shownNonce: string | undefined;
  let acknowledging: string | undefined;
  function choiceInViewport() {
    return ['allow', 'deny'].every(id => {
      const { top, right, bottom, left, width, height } = button(id).getBoundingClientRect();
      return width > 0 && height > 0 && bottom > 0 && right > 0 && top < innerHeight && left < innerWidth;
    });
  }
  function reportShown() {
    if (!pending || document.visibilityState !== 'visible' || element('buttons').hidden ||
        button('allow').disabled || pending.nonce === shownNonce || pending.nonce === acknowledging ||
        !choiceInViewport()) return;
    const { action, nonce } = pending;
    acknowledging = nonce;
    void api('/api/decision-shown', { actionId: action.actionId, nonce }).then(() => {
      if (pending?.nonce === nonce) shownNonce = nonce;
    }).catch(() => {}).finally(() => { if (acknowledging === nonce) acknowledging = undefined; });
  }
  let checkingDisplay = false;
  function checkDisplay() {
    if (!pending || document.visibilityState !== 'visible' || pending.nonce === shownNonce ||
        pending.nonce === acknowledging || checkingDisplay) return;
    const nonce = pending.nonce;
    checkingDisplay = true;
    // Allow a rendered frame before acknowledging the visible controls.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      checkingDisplay = false;
      if (pending?.nonce === nonce) reportShown();
    }));
  }
  document.addEventListener('visibilitychange', checkDisplay);
  window.addEventListener('scroll', checkDisplay, { capture: true, passive: true });
  window.addEventListener('resize', checkDisplay);

  function reportDetails(historyId?: number) {
    if (historyId) void api('/api/details-opened', { historyId }).catch(() => {});
  }

  let telemetryStatus: TelemetryStatus | undefined;
  let telemetryBusy = false;
  const sessions = element('telemetry-sessions') as HTMLSelectElement;
  const journal = element('telemetry-output');
  const selectedIds = () => [...sessions.selectedOptions].map(option => option.value);
  function renderTelemetry(state?: TelemetryStatus) {
    telemetryStatus = state;
    put('telemetry-status', state ? state.enabled ? 'Сбор включён' : 'Сбор выключен' : 'Состояние недоступно');
    put('telemetry-directory', state?.directory ?? 'Папка недоступна');
    put('telemetry-warning', state?.warnings.map(reason => ({
      QUEUE_FULL: 'Очередь сбора переполнена. Часть событий пропущена.',
      WRITE_FAILED: 'Не удалось записать журнал. Часть событий может отсутствовать.',
    }[reason])).join(' ') ?? '');
    button('telemetry-start').disabled = telemetryBusy || !state || state.enabled;
    button('telemetry-stop').disabled = telemetryBusy || !state?.enabled;
    button('telemetry-list').disabled = telemetryBusy || !state;
    sessions.disabled = telemetryBusy || !state;
    for (const id of ['read', 'export', 'clear']) {
      button('telemetry-' + id).disabled = telemetryBusy || !state || selectedIds().length === 0;
    }
  }
  function diagnosticsText(diagnostics: TelemetryReadResult['diagnostics']) {
    const { malformedRows, incompleteTails, unsupportedVersions } = diagnostics;
    return malformedRows || incompleteTails || unsupportedVersions
      ? 'Пропущено строк: ' + malformedRows + ', неполных хвостов: ' + incompleteTails + ', неподдерживаемых версий: ' + unsupportedVersions + '.'
      : '';
  }
  async function loadSessions() {
    const selection = new Set(selectedIds());
    const state = await api<TelemetryStatus & { sessionIds: string[] }>('/api/telemetry');
    sessions.replaceChildren();
    for (const id of state.sessionIds) {
      const option = document.createElement('option');
      option.value = id; option.textContent = id; option.selected = selection.has(id);
      sessions.append(option);
    }
    renderTelemetry(state);
  }
  async function manageTelemetry(operation: 'start' | 'stop' | 'list' | 'read' | 'export' | 'clear') {
    if (telemetryBusy || !telemetryStatus) return;
    const sessionIds = selectedIds();
    telemetryBusy = true; renderTelemetry(telemetryStatus); put('telemetry-message', '');
    try {
      if (operation === 'list') await loadSessions();
      else if (operation === 'start' || operation === 'stop') {
        const state = await api<TelemetryStatus>('/api/telemetry', operation === 'start' ? { operation, consent: true } : { operation });
        renderTelemetry(state);
        if (operation === 'start') await loadSessions();
      } else if (operation === 'read') {
        const { events, diagnostics } = await api<TelemetryReadResult>('/api/telemetry', { operation, sessionIds });
        journal.textContent = events.map(event => JSON.stringify(event)).join('\n') || 'Событий пока нет.';
        journal.hidden = false;
        put('telemetry-message', diagnosticsText(diagnostics));
      } else if (operation === 'clear') {
        const state = await api<TelemetryStatus & { removed: string[] }>('/api/telemetry', { operation, sessionIds });
        renderTelemetry(state);
        journal.hidden = true; journal.textContent = '';
        put('telemetry-message', 'Удалено журналов: ' + state.removed.length + '.');
        await loadSessions();
      } else {
        const result = await api<{ csv?: string; saved?: boolean; diagnostics: TelemetryReadResult['diagnostics'] }>('/api/telemetry', { operation, sessionIds });
        if (result.csv !== undefined) {
          const url = URL.createObjectURL(new Blob([result.csv], { type: 'text/csv;charset=utf-8' }));
          const link = document.createElement('a');
          link.href = url; link.download = 'agent-guard-telemetry.csv'; link.click();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        }
        put('telemetry-message', [result.saved === false ? 'Экспорт отменён.' : result.saved ? 'CSV сохранён.' : 'CSV подготовлен к скачиванию.', diagnosticsText(result.diagnostics)].filter(Boolean).join(' '));
      }
    } catch { put('telemetry-message', 'Операцию с журналом не удалось завершить. Проверьте подключение и доступ к папке.'); }
    finally { telemetryBusy = false; renderTelemetry(telemetryStatus); }
  }
  const clearConfirmation = element('telemetry-clear-confirmation');
  sessions.onchange = () => {
    clearConfirmation.hidden = true;
    journal.hidden = true; journal.textContent = ''; renderTelemetry(telemetryStatus);
  };
  for (const operation of ['start', 'stop', 'list', 'read', 'export'] as const) {
    button('telemetry-' + operation).onclick = () => { void manageTelemetry(operation); };
  }
  button('telemetry-clear').onclick = () => { clearConfirmation.hidden = false; button('telemetry-clear-confirm').focus(); };
  button('telemetry-clear-back').onclick = () => { clearConfirmation.hidden = true; button('telemetry-clear').focus(); };
  button('telemetry-clear-confirm').onclick = () => { clearConfirmation.hidden = true; void manageTelemetry('clear'); };
  element('telemetry').ontoggle = () => {
    if ((element('telemetry') as HTMLDetailsElement).open) void manageTelemetry('list');
    else clearConfirmation.hidden = true;
  };

  function resultLabel(result: ExecutionResult): { text: string; tone: string } {
    if (result.status === 'completed') return result.exitCode === 0 ? { text: 'Выполнено', tone: 'success' } : { text: 'Команда завершилась с ошибкой', tone: 'error' };
    if (result.status === 'not_executed') {
      if (result.code === 'DENIED') return { text: 'Отклонено пользователем — команда не запускалась', tone: 'denied' };
      if (result.code === 'POLICY_BLOCK') return { text: 'Заблокировано политикой', tone: 'error' };
      return { text: 'Не выполнено', tone: 'warning' };
    }
    return result.status === 'unknown' ? { text: 'Результат неизвестен', tone: 'warning' } : { text: 'Ошибка исполнения', tone: 'error' };
  }
  const technicalDetails = element('technical-details') as HTMLDetailsElement;
  technicalDetails.ontoggle = () => { if (technicalDetails.open) reportDetails(latest?.historyVersion); };
  function renderResult(result?: ExecutionResult) {
    element('result-detail').hidden = !result;
    if (!result) { put('result-summary', 'Пока нет результатов'); return; }
    const label = resultLabel(result); put('result-summary', label.text); element('result-section').dataset.tone = label.tone;
    put('result-id', 'Действие: ' + (result.actionId ?? 'не создано'));
    const executed = result.status !== 'not_executed';
    put('result-message', executed ? 'Код завершения: ' + (result.exitCode ?? 'не получен') : result.message);
    const output = executed ? result.stdout : ''; const errors = executed ? result.stderr : '';
    element('stdout-wrap').hidden = !output; element('stderr-wrap').hidden = !errors;
    put('stdout', output); put('stderr', errors);
    const protection = executed ? Object.values(result.outputProtection ?? {}) : [];
    const outputNote = protection.some(check => check.decision === 'withheld') ? 'Часть вывода скрыта: её не удалось безопасно показать.'
      : protection.some(check => check.decision === 'masked') ? 'Распознанные чувствительные данные скрыты в выводе.'
      : executed && (result.stdoutTruncated || result.stderrTruncated) ? 'Вывод сокращён по установленному лимиту.' : '';
    put('truncated', outputNote);
    put('technical', JSON.stringify(result, null, 2));
  }
  let notifiedNonce: string | undefined;
  let notice: Notification | undefined;
  const notificationButton = button('desktop-notifications');
  function renderDesktopNotification(state?: UiState) {
    const eligible = mode === 'browser' && Boolean(state?.desktopPanel);
    notificationButton.hidden = !eligible || typeof Notification !== 'function' || Notification.permission !== 'default';
    const next = eligible ? state?.pending?.nonce : undefined;
    if (eligible || (mode === 'browser' && latest?.desktopPanel)) document.title = next ? 'Нужно решение — Agent Guard' : 'Agent Guard';
    if (!next || next !== notifiedNonce) {
      notice?.close();
      notice = undefined;
    }
    if (!next || next === notifiedNonce || !document.hidden ||
        typeof Notification !== 'function' || Notification.permission !== 'granted') return;
    try {
      notice = new Notification('Agent Guard', { body: 'Откройте панель, чтобы проверить действие агента.' });
      notice.onclick = () => { window.focus(); notice?.close(); };
      notifiedNonce = next;
    } catch { /* The browser may not support local notifications. */ }
  }
  notificationButton.onclick = () => {
    if (mode !== 'browser' || !latest?.desktopPanel || typeof Notification !== 'function') return;
    void Notification.requestPermission().then(() => renderDesktopNotification(latest)).catch(() => {});
  };
  document.addEventListener('visibilitychange', () => renderDesktopNotification(latest));

  function render(state: UiState) {
    if (state.historyVersion !== latest?.historyVersion || state.last?.actionId !== latest?.last?.actionId) technicalDetails.open = false;
    latest = state; put('error', ''); put('workspace', state.workspaceRoot);
    renderTelemetry(state.telemetry);
    put('history-count', String(state.historyCount ?? 0));
    if (state.historyVersion !== historyVersion) {
      historyVersion = state.historyVersion ?? 0;
      if ((element('history') as HTMLDetailsElement).open) void loadHistory();
    }
    if (state.active) lastCard = state.active;
    const card = state.active ?? (state.last?.actionId === lastCard?.action.actionId ? lastCard : undefined);
    pending = state.pending;
    renderDesktopNotification(state);
    if (state.active) status({ explaining: 'Получаем объяснение', waiting: 'Нужно ваше решение', executing: 'Выполняется…' }[state.active.phase], state.active.phase === 'waiting' ? 'waiting' : 'running');
    else if (state.last) { const label = resultLabel(state.last); status(label.text, label.tone); }
    else status('Готов к работе', 'neutral');
    put('heading', state.active ? 'Действие агента' : card ? 'Последнее действие' : 'Ожидание действия');
    element('action-content').hidden = !card;
    if (card) {
      put('shell', 'Оболочка: ' + card.shell); put('command', card.action.command); put('cwd', 'Рабочая папка: ' + card.action.cwd);
      put('risk-summary', card.action.risks.length ? card.action.risks.map(r => r.reason).join('\n') : 'Правила не выявили известных рисков. В режиме Paranoid всё равно требуется решение.');
      put('paths', card.action.affectedPaths.length ? 'Известные цели:\n' + card.action.affectedPaths.join('\n') : 'Список затрагиваемых файлов не определён.');
      put('analysis', card.action.analysis === 'recognized' ? 'Команда разобрана в пределах поддерживаемых правил.' : 'Анализ неполный: отсутствие найденного риска не гарантирует безопасность.');
      const transfers = Object.values(card.explanation?.dataProtection ?? {});
      const labels: Record<string, string> = { TOKEN: 'учётные данные', PRIVATE_KEY: 'закрытый ключ', EMAIL: 'почта',
        PHONE: 'телефон', INTERNAL_HOST: 'внутренний адрес', PATH: 'пути', INPUT: 'непроверенный фрагмент', CUSTOM: 'локальное ограничение' };
      const protectedClasses = [...new Set(transfers.flatMap(check => check.dataClasses))];
      put('explanation-protection', protectedClasses.length ? 'Скрыты: ' + protectedClasses.map(type => labels[type]).join(', ') + '.' : '');
      richText(element('explanation'), card.explanation ? card.explanation.status === 'available' ? card.explanation.text : 'Объяснение недоступно. ' + card.explanation.error.message : 'Ожидание объяснения…');
    }
    element('buttons').hidden = !pending; button('allow').disabled = sending; button('deny').disabled = sending;
    button('allow').textContent = pending?.explanation.status === 'unavailable' ? 'Разрешить один раз без объяснения' : 'Разрешить один раз';
    element('cancel').hidden = !state.active;
    put('result-title', state.active && state.last ? 'Предыдущий результат' : 'Последний результат'); renderResult(state.last);
  }
  async function refresh() {
    if (refreshing) return; refreshing = true;
    try { render(await api<UiState>('/api/state')); checkDisplay(); }
    catch {
      renderTelemetry();
      renderDesktopNotification();
      pending = undefined; element('buttons').hidden = true; element('cancel').hidden = true;
      status('Сервер остановлен или недоступен', 'offline');
      put('error', latest?.last ? 'Последний полученный результат сохранён ниже.' : 'Связь потеряна. Подтверждённого результата пока нет; проверьте процесс сервера.');
    } finally { refreshing = false; }
  }
  async function decide(deny: boolean) {
    if (!pending || sending) return; reportShown(); sending = true; button('allow').disabled = true; button('deny').disabled = true;
    status(deny ? 'Передаём отказ…' : 'Передаём разрешение…', 'running');
    try { await api('/api/decision', { actionId: pending.action.actionId, nonce: pending.nonce, outcome: deny ? 'deny' : pending.explanation.status === 'available' ? 'allow_once' : 'allow_once_without_explanation' }); }
    catch { put('error', 'Решение не принято: обновите состояние и попробуйте снова.'); }
    finally { sending = false; await refresh(); }
  }
  button('deny').onclick = () => { void decide(true); }; button('allow').onclick = () => { void decide(false); };
  type SettingsView = { settings: UserSettings; hasKey: boolean };
  const settingsPane = element('browser-settings');
  const field = (id: string) => element(id) as HTMLInputElement | HTMLSelectElement;
  const policyNames = ['file_delete', 'git_destructive', 'git_force_push', 'outside_workspace'] as const;
  let browserSettings: SettingsView | undefined;
  let settingsBusy = false;
  function showKeyFields() {
    element('browser-key-field').hidden = field('browser-auth').value !== 'apiKey';
  }
  function fillSettings(data: SettingsView) {
    browserSettings = data;
    const { policies, llm } = data.settings;
    for (const name of policyNames) field('browser-' + name).value = policies[name];
    field('browser-api-url').value = llm.baseURL;
    field('browser-model').value = llm.model;
    field('browser-timeout').value = String(llm.timeoutMs);
    field('browser-auth').value = llm.authMode;
    field('browser-key').value = '';
    button('browser-forget-key').hidden = !llm.credentialRef?.startsWith('browser:') || !data.hasKey;
    put('browser-key-status', llm.authMode === 'apiKey'
      ? data.hasKey ? 'Ключ загружен для этой сессии.' : 'Ключ для этой сессии не загружен.'
      : 'Подключение без ключа.');
    showKeyFields();
  }
  async function updateBrowserSettings(work: () => Promise<void>) {
    if (settingsBusy) return;
    settingsBusy = true;
    const disabled = ['browser-save-policies', 'browser-save-llm', 'browser-test-llm', 'browser-forget-key'];
    for (const id of disabled) button(id).disabled = true;
    put('browser-settings-result', '');
    try { await work(); }
    catch { put('browser-settings-result', 'Настройки не применены. Проверьте поля и дождитесь завершения активной команды.'); }
    finally {
      settingsBusy = false;
      for (const id of disabled) button(id).disabled = false;
      field('browser-key').value = '';
    }
  }
  button('settings').onclick = () => {
    if (bridge) { bridge.postMessage({ type: 'guard-settings' }); return; }
    if (!latest?.desktopPanel) { put('error', 'Для этой сессии настройки доступны в VS Code.'); return; }
    settingsPane.hidden = !settingsPane.hidden;
    if (!settingsPane.hidden) void updateBrowserSettings(async () => fillSettings(await api<SettingsView>('/api/settings')));
  };
  button('browser-close-settings').onclick = () => { settingsPane.hidden = true; field('browser-key').value = ''; };
  field('browser-auth').onchange = showKeyFields;
  (element('browser-policy-form') as HTMLFormElement).onsubmit = event => {
    event.preventDefault();
    void updateBrowserSettings(async () => {
      const policies = Object.fromEntries(policyNames.map(name => [name, field('browser-' + name).value]));
      const data = await api<SettingsView>('/api/browser-settings', { operation: 'policies', policies });
      // Keep unsaved model input when updating policies.
      browserSettings = data;
      put('browser-settings-result', 'Политики сохранены.');
    });
  };
  (element('browser-llm-form') as HTMLFormElement).onsubmit = event => {
    event.preventDefault();
    void updateBrowserSettings(async () => {
      const authMode = field('browser-auth').value;
      const baseURL = field('browser-api-url').value.trim();
      const key = authMode === 'apiKey' ? field('browser-key').value : '';
      if (authMode === 'apiKey' && !key &&
          (!browserSettings?.hasKey || !browserSettings.settings.llm.credentialRef?.startsWith('browser:') ||
            baseURL !== browserSettings.settings.llm.baseURL)) {
        put('browser-settings-result', 'Введите ключ для выбранного адреса.');
        return;
      }
      const llm = { baseURL, model: field('browser-model').value.trim(), timeoutMs: Number(field('browser-timeout').value), authMode };
      fillSettings(await api<SettingsView>('/api/browser-settings', { operation: 'llm', llm, ...(key ? { key } : {}) }));
      put('browser-settings-result', 'Подключение сохранено. Можно проверить модель.');
    });
  };
  button('browser-test-llm').onclick = () => {
    void updateBrowserSettings(async () => {
      put('browser-settings-result', 'Проверяем сохранённое подключение…');
      const result = await api<{ message: string }>('/api/connection-check', {});
      put('browser-settings-result', result.message);
    });
  };
  button('browser-forget-key').onclick = () => {
    void updateBrowserSettings(async () => {
      fillSettings(await api<SettingsView>('/api/browser-settings', { operation: 'forgetKey' }));
      put('browser-settings-result', 'Ключ удалён из подключения.');
    });
  };
  element('history').ontoggle = () => { if ((element('history') as HTMLDetailsElement).open) void loadHistory(); };
  button('cancel').onclick = async () => { try { await api('/api/cancel', {}); } finally { await refresh(); } };
  window.addEventListener('pagehide', () => {
    if (pending && mode === 'browser') void fetch('/api/cancel', { method: 'POST', headers: { Authorization: 'Bearer ' + (token ?? ''), 'Content-Type': 'application/json' }, body: '{}', keepalive: true }).catch(() => {});
  });
  void refresh(); setInterval(() => { void refresh(); }, 700);
}

export function approvalPage(nonce: string, mode: Mode = 'browser'): string {
  const policy = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src ${mode === 'vscode' ? "'none'" : "'self'"}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${policy}"><title>Agent Guard</title>
<style>
:root {
  color-scheme: dark;
  --bg: #0E0E14; --surface: #181924; --border: #2B2D3E;
  --accent: #7B3FE4; --cyan: #00ADEE; --mint: #42E3B4;
  --text: #F4F5F8; --muted: #9498B0; --danger: #FF94A8; --warning: #F3C781;
}
* { box-sizing: border-box; }
body {
  margin: 0; color: var(--text); font: 14px var(--vscode-font-family, system-ui);
  background: radial-gradient(ellipse at 15% 0%, #7B3FE416, transparent 55%), var(--bg);
}
main { max-width: 960px; margin: auto; padding: 28px 24px 24px; }
header { display: flex; gap: 20px; flex-wrap: wrap; justify-content: space-between; align-items: center; margin-bottom: 26px; }
.brand { display: flex; align-items: center; gap: 12px; }
.brand-mark {
  display: grid; place-items: center; flex-shrink: 0; width: 46px; height: 50px;
  border-radius: 14px; background: linear-gradient(145deg, #7B3FE435, #00ADEE12);
  border: 1px solid #7B3FE466; box-shadow: 0 0 30px #7B3FE418;
}
.brand-mark svg { width: 28px; height: 32px; }
.eyebrow, .section-label { display: block; margin: 0 0 6px; font-size: 10px; font-weight: 600; letter-spacing: .14em; color: var(--muted); }
h1 { margin: 0; font-size: 25px; line-height: 1.1; font-weight: 700; letter-spacing: -.04em; }
h2 { font-size: 19px; margin: 10px 0 18px; letter-spacing: -.025em; }
h3 { font-size: 12px; font-weight: 600; color: var(--muted); margin: 20px 0 10px; }
p, li { line-height: 1.65; }
#status {
  display: inline-flex; align-items: center; gap: 9px; max-width: 100%;
  border: 1px solid var(--border); border-radius: 24px; padding: 9px 13px;
  background: #181924CC; font-size: 12px; font-weight: 600; line-height: 1.45;
}
#status::before { content: ''; width: 7px; height: 7px; flex: 0 0 7px; border-radius: 50%; background: currentColor; box-shadow: 0 0 12px currentColor; }
section {
  position: relative; background: linear-gradient(145deg, #FFFFFF03, transparent 55%), var(--surface);
  border: 1px solid var(--border); border-radius: 16px; padding: 24px;
  margin: 18px 0; box-shadow: 0 10px 28px #00000020;
}
#action-section { border-top: 2px solid var(--accent); }
#workspace { display: block; overflow-wrap: anywhere; font-size: 11px; margin-top: 5px; }
#shell { display: inline-block; margin: 0 0 8px; padding: 4px 8px; border: 1px solid var(--border); border-radius: 6px; color: var(--muted); font-size: 11px; }
pre {
  margin: 10px 0; white-space: pre-wrap; overflow-wrap: anywhere;
  background: var(--bg); color: var(--text); border: 1px solid var(--border);
  padding: 14px 16px; border-radius: 9px; font: 13px/1.65 var(--vscode-editor-font-family, monospace);
}
#command { border-left: 3px solid var(--accent); background: linear-gradient(90deg, #7B3FE40C, transparent 75%), var(--bg); font-size: 14px; }
code { background: #7B3FE41A; color: var(--text); border: 1px solid #7B3FE433; padding: 2px 5px; border-radius: 5px; font-size: .92em; }
small, #analysis, #paths, #cwd, #result-id { color: var(--muted); }
#cwd { font-size: 12px; overflow-wrap: anywhere; }
#analysis { display: block; line-height: 1.6; }
#risk-summary, #paths { white-space: pre-wrap; overflow-wrap: anywhere; }
#risk-summary { margin: 16px 0 8px; }
#paths { font-size: 12px; }
#explanation { border: 1px solid var(--border); border-radius: 10px; padding: 4px 16px; background: #0E0E1455; }
#explanation p:first-child { margin-top: 12px; }
#explanation p:last-child { margin-bottom: 12px; }
ul { padding-left: 20px; }
li { margin: 9px 0; padding-left: 2px; }
li::marker { color: var(--cyan); }
#buttons { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 22px; padding-top: 18px; border-top: 1px solid var(--border); }
button { min-height: 44px; font: 600 13px/1.4 var(--vscode-font-family, system-ui); padding: 11px 17px; border-radius: 9px; border: 1px solid transparent; cursor: pointer; transition: background .15s, border-color .15s, box-shadow .15s; }
button:focus-visible, summary:focus-visible { outline: 2px solid var(--cyan); outline-offset: 3px; }
button:disabled { opacity: .5; cursor: wait; }
#allow { background: linear-gradient(135deg, var(--accent), #925CEC); color: var(--text); flex: 1 1 200px; box-shadow: 0 4px 18px #7B3FE426; }
#allow:hover:not(:disabled) { background: linear-gradient(135deg, #8A50EF, #A16FF2); box-shadow: 0 4px 24px #7B3FE444; }
#deny { color: var(--danger); background: #FF94A80A; border-color: #FF94A84D; flex: 1 1 120px; }
#deny:hover:not(:disabled) { background: #FF94A819; border-color: var(--danger); }
#browser-settings form { display: grid; gap: 12px; }
#browser-settings form + form { border-top: 1px solid var(--border); margin-top: 20px; padding-top: 16px; }
#browser-settings label { display: grid; gap: 5px; }
#browser-settings label[hidden] { display: none; }
#browser-settings input, #browser-settings select { min-width: 0; width: 100%; padding: 8px; color: var(--text); background: #0e0e14; border: 1px solid var(--border); border-radius: 6px; }
#browser-settings .settings-buttons { display: flex; flex-wrap: wrap; gap: 8px; }
#settings { background: #7B3FE41A; color: var(--text); border-color: var(--border); }
#history-list details[data-tone=success] > summary { color: var(--mint); }
#history-list details[data-tone=denied] > summary, #history-list details[data-tone=error] > summary { color: var(--danger); }
#cancel { background: transparent; color: var(--muted); border-color: var(--border); margin-top: 12px; }
#cancel:hover { color: var(--text); background: #FFFFFF06; }
#error { color: var(--warning); line-height: 1.6; }
#error:empty, #telemetry-warning:empty, #telemetry-message:empty { display: none; }
#telemetry-warning { color: var(--warning); }
#telemetry-directory { overflow-wrap: anywhere; }
#telemetry-sessions { display: block; width: 100%; margin: 8px 0; font: inherit; }
#telemetry-output { max-height: 28rem; overflow: auto; }
#status[data-tone=running] { color: var(--cyan); border-color: #00ADEE55; background: #00ADEE0D; }
#status[data-tone=waiting] { color: #D8C3FF; border-color: #7B3FE488; background: #7B3FE41A; }
#status[data-tone=warning], #status[data-tone=offline] { color: var(--warning); border-color: #F3C78144; }
#status[data-tone=success] { color: var(--mint); border-color: #42E3B455; background: #42E3B40C; }
#status[data-tone=denied], #status[data-tone=error] { color: var(--danger); border-color: #FF94A855; background: #FF94A80C; }
#status[data-tone=neutral] { color: var(--muted); }
#result-section { border-left: 3px solid var(--border); }
#result-section[data-tone=success] { border-left-color: var(--mint); background: linear-gradient(100deg, #42E3B407, transparent 55%), var(--surface); }
#result-section[data-tone=error], #result-section[data-tone=denied] { border-left-color: var(--danger); }
#result-section[data-tone=warning] { border-left-color: var(--warning); }
#result-summary { font-size: 16px; font-weight: 600; line-height: 1.6; }
#result-section[data-tone=success] #result-summary { color: var(--mint); }
#result-section[data-tone=denied] #result-summary, #result-section[data-tone=error] #result-summary { color: var(--danger); }
#result-id { font: 10px/1.6 var(--vscode-editor-font-family, monospace); overflow-wrap: anywhere; }
details { margin-top: 20px; padding-top: 14px; border-top: 1px solid var(--border); }
summary { cursor: pointer; color: var(--muted); font-size: 12px; }
summary:hover { color: var(--text); }
footer { margin: 22px 2px 0; padding-top: 14px; border-top: 1px solid var(--border); color: var(--muted); font-size: 11px; line-height: 1.7; }
[hidden] { display: none !important; }
@media (max-width: 520px) { main { padding: 20px 14px; } header { gap: 16px; } section { padding: 18px 16px; } h1 { font-size: 23px; } #status { font-size: 11px; } pre { font-size: 12px; padding: 12px; } #command { font-size: 13px; } .eyebrow { font-size: 9px; } }
@media (prefers-reduced-motion: reduce) { button { transition: none; } }
</style></head><body><main><header><div class="brand"><span class="brand-mark" aria-hidden="true"><svg viewBox="0 0 32 36" fill="none"><path d="M16 2 29 7v10c0 8-6 13-13 17C9 30 3 25 3 17V7L16 2Z" stroke="#7B3FE4" stroke-width="2"/><path d="m10 17 4 4 8-9" stroke="#42E3B4" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg></span><div><small class="eyebrow">КОНТРОЛЬ ДЕЙСТВИЙ АГЕНТА</small><h1>Agent Guard</h1></div></div><span id="status" role="status" aria-live="polite">Подключение…</span><button id="settings">Настройки</button></header><button id="desktop-notifications" hidden>Включить уведомления</button><p id="error" role="alert"></p><section id="browser-settings" hidden>
<h2>Настройки Agent Guard</h2>
<p>Изменения отменяют ожидающее решение.</p>
<form id="browser-policy-form">
<h3>Политики безопасности</h3>
<label>Удаление файлов<select id="browser-file_delete"><option value="ask">Запросить решение</option><option value="block">Блокировать</option></select></label>
<label>Разрушительные Git-операции<select id="browser-git_destructive"><option value="ask">Запросить решение</option><option value="block">Блокировать</option></select></label>
<label>Принудительный push<select id="browser-git_force_push"><option value="ask">Запросить решение</option><option value="block">Блокировать</option></select></label>
<label>Известные цели вне проекта<select id="browser-outside_workspace"><option value="ask">Запросить решение</option><option value="block">Блокировать</option></select></label>
<div class="settings-buttons"><button id="browser-save-policies" type="submit">Сохранить политики</button></div>
</form>
<form id="browser-llm-form" autocomplete="off">
<h3>Объясняющая модель</h3>
<label>Адрес API<input id="browser-api-url" type="url" required></label>
<label>Идентификатор модели<input id="browser-model" type="text" required></label>
<label>Тайм-аут, мс<input id="browser-timeout" type="number" min="1000" max="300000" required></label>
<label>Подключение<select id="browser-auth"><option value="none">Без ключа</option><option value="apiKey">С API-ключом</option></select></label>
<label id="browser-key-field" hidden>API-ключ на текущую сессию<input id="browser-key" type="password" maxlength="4096" autocomplete="new-password"></label>
<small id="browser-key-status"></small>
<div class="settings-buttons"><button id="browser-save-llm" type="submit">Сохранить подключение</button>
<button id="browser-test-llm" type="button">Проверить подключение</button>
<button id="browser-forget-key" type="button" hidden>Удалить ключ</button></div>
</form>
<p id="browser-settings-result" role="status"></p><button id="browser-close-settings" type="button">Закрыть настройки</button>
</section><section id="action-section"><p class="section-label">ПРОВЕРКА КОМАНДЫ</p><small id="workspace"></small><h2 id="heading">Ожидание действия</h2><div id="action-content" hidden><p id="shell"></p><pre id="command"></pre><p id="cwd"></p><p id="risk-summary"></p><small id="analysis"></small><p id="paths"></p><h3>Объяснение</h3><div id="explanation"></div><small id="explanation-protection"></small></div><div id="buttons" hidden><button id="deny">Отказать</button><button id="allow">Разрешить один раз</button></div><button id="cancel" hidden>Отменить попытку</button></section><section id="result-section"><h2 id="result-title">Последний результат</h2><p id="result-summary">Пока нет результатов</p><div id="result-detail" hidden><small id="result-id"></small><p id="result-message"></p><div id="stdout-wrap" hidden><h3>Вывод команды</h3><pre id="stdout"></pre></div><div id="stderr-wrap" hidden><h3>Сообщения об ошибках</h3><pre id="stderr"></pre></div><p id="truncated"></p><details id="technical-details"><summary>Технические данные</summary><pre id="technical"></pre></details></div></section><section><details id="history"><summary>История сессии · <span id="history-count">0</span></summary><p><small>Последние 50 завершённых попыток. Исчезнет после завершения сервера.</small></p><div id="history-list"></div></details></section><section><details id="telemetry"><summary>Локальный сбор телеметрии · <span id="telemetry-status" role="status">Состояние недоступно</span></summary><p>В журнал записываются случайные ID, время UTC, режим и профиль, коды правил, модели и результатов, варианты решения, подтверждённые показы и открытия, длительности, код выхода и доступные счётчики токенов. Команды, рабочие пути, объяснения, вывод и секреты в журнал не входят. Журналы и CSV хранятся локально.</p><p>Папка журнала <code id="telemetry-directory">Папка недоступна</code></p><button id="telemetry-start" disabled>Включить сбор</button> <button id="telemetry-stop" disabled>Остановить сбор</button><h3>Локальные журналы</h3><button id="telemetry-list" disabled>Обновить список</button><label for="telemetry-sessions">Выберите журналы</label><select id="telemetry-sessions" multiple size="4" disabled></select><button id="telemetry-read" disabled>Просмотреть</button> <button id="telemetry-export" disabled>Экспортировать CSV</button> <button id="telemetry-clear" disabled>Удалить выбранные</button><p><small>Ранее выгруженные копии сохранятся после очистки.</small></p><div id="telemetry-clear-confirmation" hidden><p>Удалить выбранные журналы? Сбор остановится, если выбран текущий журнал.</p><button id="telemetry-clear-confirm">Подтвердить удаление</button> <button id="telemetry-clear-back">Отмена</button></div><p id="telemetry-message" role="status"></p><pre id="telemetry-output" hidden></pre></details><p id="telemetry-warning" role="alert"></p></section><footer>Каждое разрешение относится только к показанному действию и действует один раз.</footer></main><script nonce="${nonce}">(${panelClient.toString()})(${JSON.stringify(mode)});</script></body></html>`;
}
