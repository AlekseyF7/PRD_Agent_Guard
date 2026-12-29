import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { createCore } from '../core/index.js';
import { createLlmClient, environmentKeySource } from '../llm/index.js';
import type { LlmDependencies } from '../llm/types.js';
import { createApprovalBroker } from '../approval/broker.js';
import { desktopPanelLauncher, openLocalPanel } from '../approval/open-panel.js';
import { startApprovalHttp } from '../approval/http.js';
import type { ExecutionDependencies } from '../execution/types.js';
import { createExecutionService } from '../execution/service.js';
import { createProcessExecutor } from '../execution/process.js';
import { noPosixParsing, powerShellRule } from '../execution/powershell.js';
import { runtimeConfigSchema } from './config.js';
import { checkUnmaskable } from '../security/transfer.js';
import { settingsSchema, type SettingsStore, type UserSettings } from './settings.js';
import { createMcpServer } from './server.js';
import { createTelemetryCollector, type TelemetryCollector } from '../telemetry/collector.js';
import { createTelemetryStorage } from '../telemetry/storage.js';
import { createTelemetryPanel } from '../telemetry/panel.js';

const browserKeyReference = /^browser:[0-9a-f-]{36}$/;
const keyReference = /^(?:(?:vscode|browser):[0-9a-f-]{36}|[A-Za-z_][A-Za-z0-9_]*)$/;
const browserSettingsInput = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('policies'), policies: settingsSchema.shape.policies }),
  z.strictObject({
    operation: z.literal('llm'),
    llm: settingsSchema.shape.llm.omit({ credentialRef: true }),
    key: z.string().min(1).max(4096).refine(value => value === value.trim() && !/[\r\n\0]/.test(value)).optional(),
  }),
  z.strictObject({ operation: z.literal('forgetKey') }),
]);

export async function createRuntime(
  input: unknown,
  llmDependencies: LlmDependencies = {},
  store?: SettingsStore,
  telemetry?: TelemetryCollector,
  storage = createTelemetryStorage(),
  openBrowser = openLocalPanel,
) {
  const collector = telemetry ?? createTelemetryCollector({ storage });
  const initial = runtimeConfigSchema.parse(input);
  const telemetryPanel = createTelemetryPanel(collector, storage, initial.pilot);
  const loaded = store?.load();
  let config = runtimeConfigSchema.parse({ ...initial, ...(loaded === undefined ? {} : settingsSchema.parse(loaded)) });
  let configured = loaded !== undefined;
  const shell = process.platform === 'win32' ? 'windows-powershell' as const : 'posix-sh' as const;
  const token = randomBytes(32).toString('hex');
  const secrets = new Set([token]);
  const keys = new Map<string, string | undefined>();
  const waiters = new Map<string, Set<(key: string | undefined) => void>>();
  const environment = llmDependencies.resolveApiKey ?? environmentKeySource();
  const redact = (text: string) => { for (const key of secrets) text = text.replaceAll(key, '[REDACTED]'); return text; };
  const safe = <T>(value: T): T => JSON.parse(JSON.stringify(value, (_key, item: unknown) => typeof item === 'string' ? redact(item) : item)) as T;
  const source = async (reference: string) => {
    let key: string | undefined;
    if (reference.startsWith('vscode:')) {
      if (keys.has(reference)) key = keys.get(reference);
      else key = await new Promise<string | undefined>(resolve => {
        const finish = (value: string | undefined) => { clearTimeout(timer); waiters.get(reference)?.delete(finish); resolve(value); };
        const timer = setTimeout(() => finish(undefined), 10000);
        const pending = waiters.get(reference) ?? new Set(); pending.add(finish); waiters.set(reference, pending);
      });
    } else if (browserKeyReference.test(reference)) {
      key = reference === config.llm.credentialRef ? keys.get(reference) : undefined;
    } else key = await environment(reference);
    if (reference.startsWith('vscode:') && reference !== config.llm.credentialRef) key = undefined;
    if (key) secrets.add(key);
    return key;
  };
  let launchPanel: (() => void) | undefined;
  const broker = createApprovalBroker(() => launchPanel?.());
  const components = (candidate: typeof config) => {
    if (candidate.llm.authMode === 'apiKey' && !keyReference.test(candidate.llm.credentialRef ?? '')) throw Error('Invalid reference');
    const coreConfig = { workspaceRoot: candidate.workspaceRoot, mode: 'paranoid', policies: candidate.policies };
    const core = shell === 'windows-powershell' ? createCore(coreConfig, [powerShellRule], noPosixParsing) : createCore(coreConfig);
    const llm = createLlmClient(candidate.llm, { ...llmDependencies, resolveApiKey: source, knownSecrets: () => secrets, protectedLiterals: candidate.protectedLiterals });
    const dependencies: ExecutionDependencies = {
      check: core.check, explain: llm.explain, explanationModel: llm.settings.model,
      approve: broker.request, shell,
      approvalTimeoutMs: candidate.approvalTimeoutMs,
      inspectHistory: (text: string) => checkUnmaskable(text, secrets, candidate.protectedLiterals),
      execute: createProcessExecutor({ shell, timeoutMs: candidate.commandTimeoutMs, outputLimitBytes: candidate.outputLimitBytes, redact, protectedLiterals: candidate.protectedLiterals }),
    };
    return { core, llm, dependencies };
  };
  const service = createExecutionService(components(config).dependencies, { collector, ...(initial.pilot ? { pilot: initial.pilot } : {}) });
  const metadata = () => ({ configured, settings: { policies: config.policies, llm: config.llm },
    hasKey: config.llm.authMode === 'apiKey' && !!keys.get(config.llm.credentialRef ?? '') });
  function applySettings(settings: UserSettings, confirmKeyReuse = false, newKey?: string) {
    const serialized = JSON.stringify(settings);
    if ((newKey && serialized.includes(newKey)) || [...secrets].some(secret => serialized.includes(secret))) throw Error('Secret in settings');
    if (service.state().active?.phase === 'executing') throw Error('Wait for execution');
    const llm = settings.llm;
    if (llm.authMode === 'apiKey' && llm.baseURL !== config.llm.baseURL &&
        llm.credentialRef === config.llm.credentialRef && !confirmKeyReuse) throw Error('Confirm credential for new address');
    const candidate = runtimeConfigSchema.parse({ ...config, ...settings });
    const next = components(candidate);
    store?.save(settings);
    const previousReference = config.llm.credentialRef;
    service.replace(next.dependencies);
    config = candidate;
    configured = true;
    if (previousReference && previousReference !== config.llm.credentialRef) {
      keys.delete(previousReference);
      for (const finish of waiters.get(previousReference) ?? []) finish(undefined);
    }
    if (newKey && llm.credentialRef) {
      keys.set(llm.credentialRef, newKey);
      secrets.add(newKey);
    }
    return metadata();
  }
  const admin = async (path: string, input?: unknown) => {
    if (path === '/api/telemetry') return telemetryPanel.request(input);
    if (path === '/api/details-opened') {
      const { historyId } = z.strictObject({ historyId: z.int().positive() }).parse(input);
      service.detailsOpened(historyId);
      return { ok: true };
    }
    if (path === '/api/history') return safe(service.history());
    if (path === '/api/settings' && input === undefined) return metadata();
    if (path === '/api/key') {
      const data = z.object({ credentialRef: z.string(), key: z.string().max(4096).optional() }).strict().parse(input);
      if (data.credentialRef !== config.llm.credentialRef || !/^vscode:[0-9a-f-]{36}$/.test(data.credentialRef)) throw Error('Invalid reference');
      if (keys.has(data.credentialRef) && keys.get(data.credentialRef) !== (data.key || undefined) && service.state().active?.phase === 'executing') throw Error('Wait for execution');
      if (data.key) secrets.add(data.key);
      if (keys.has(data.credentialRef) && keys.get(data.credentialRef) !== (data.key || undefined)) service.cancel();
      keys.set(data.credentialRef, data.key || undefined);
      for (const finish of waiters.get(data.credentialRef) ?? []) finish(data.key || undefined);
      return { ok: true };
    }
    if (path === '/api/connection-check') {
      z.object({}).strict().parse(input);
      const { core, llm } = components(config);
      const checked = core.check({ command: shell === 'posix-sh' ? "printf 'guard-connection-check'" : "Write-Output 'guard-connection-check'", cwd: config.workspaceRoot });
      if (checked.decision !== 'ask') throw Error('Synthetic action unavailable');
      const result = await llm.explain(checked.action);
      return safe({ ok: result.status === 'available', ...(result.status === 'unavailable' ? { message: result.error.message, code: result.error.code } : { message: 'Подключение работает: объяснение получено, команда не запускалась.' }) });
    }
    if (path === '/api/browser-settings') {
      if (!initial.desktopPanel) throw Error('Browser settings disabled');
      const data = browserSettingsInput.parse(input);
      if (data.operation === 'policies') return applySettings({ ...metadata().settings, policies: data.policies });
      if (data.operation === 'forgetKey') {
        const ref = config.llm.credentialRef;
        if (service.state().active?.phase === 'executing' || !ref || !browserKeyReference.test(ref)) throw Error('Cannot remove browser key');
        service.cancel();
        keys.delete(ref);
        return metadata();
      }
      const llm = data.llm;
      if (llm.authMode === 'none') {
        if (data.key) throw Error('Key not allowed');
        return applySettings({ policies: config.policies, llm });
      }
      const url = new URL(llm.baseURL);
      if (url.protocol !== 'https:' &&
          !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw Error('Remote key requires HTTPS');
      const ref = config.llm.credentialRef;
      const usedRef = data.key ? 'browser:' + randomUUID()
        : ref && browserKeyReference.test(ref) && keys.get(ref) && llm.baseURL === config.llm.baseURL ? ref : undefined;
      if (!usedRef) throw Error('Enter browser key');
      return applySettings({ policies: config.policies, llm: { ...llm, credentialRef: usedRef } }, false, data.key);
    }
    if (path === '/api/settings') {
      const data = z.object({ settings: settingsSchema, confirmKeyReuse: z.boolean().optional() }).strict().parse(input);
      return applySettings(data.settings, data.confirmKeyReuse);
    }
    throw Error('Unsupported request');
  };
  const panel = await startApprovalHttp({ token, port: config.uiPort,
    state: () => safe({ workspaceRoot: config.workspaceRoot, ...service.state(), pending: broker.state(), configured, telemetry: telemetryPanel.status(),
      ...(initial.desktopPanel ? { desktopPanel: true } : {}),
      ...(config.llm.credentialRef?.startsWith('vscode:') && !keys.has(config.llm.credentialRef) ? { credentialNeeded: config.llm.credentialRef } : {}) }),
    decide: data => broker.submit(data.actionId, data.nonce, data.outcome), cancel: service.cancel, shown: data => broker.shown(data.actionId, data.nonce), admin,
  });
  if (initial.desktopPanel?.autoOpen) {
    launchPanel = desktopPanelLauncher(panel.url, openBrowser, () => {
      process.stderr.write('Agent Guard: не удалось открыть локальную панель автоматически.\n');
    });
  }
  const server = createMcpServer(service, shell);
  let closing = false;
  return { server, service, panel, shell, telemetry: collector,
    async close() {
      if (closing) return; closing = true;
      for (const pending of waiters.values()) for (const finish of pending) finish(undefined);
      keys.clear();
      try {
        await service.close();
        await server.close();
        await panel.close();
      } finally {
        await collector.close();
      }
    },
  };
}
