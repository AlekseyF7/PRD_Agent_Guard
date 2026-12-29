import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
export interface PanelRecord { readonly pid: number; readonly url: string; readonly workspaceRoot: string }
export async function selectPanelRecord(
  records: PanelRecord[], roots: string[], canonical: (path: string) => string,
  current: PanelRecord | undefined, explicit: boolean,
  state: (record: PanelRecord) => Promise<{ active?: unknown; pending?: unknown }>,
): Promise<PanelRecord | undefined> {
  const previous = records.find(record => record.pid === current?.pid && record.url === current.url);
  if (explicit && previous) return previous;
  const matching = records.filter(record => roots.includes(canonical(record.workspaceRoot)));
  const candidates = matching.length ? matching : records;
  const states = await Promise.all(candidates.map(async record => {
    try { return { record, state: await state(record) }; } catch { return undefined; }
  }));
  const live = states.filter(item => item !== undefined);
  const activePrevious = live.find(item => item.record === previous && item.state.active);
  if (activePrevious) return activePrevious.record;
  const pending = live.filter(item => item.state.pending);
  if (pending.length === 1) return pending[0]!.record;
  if (pending.length > 1) return undefined;
  return live.length === 1 ? live[0]!.record : live.find(item => item.record === previous)?.record;
}
export function parsePanelRecord(input: unknown): PanelRecord | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const record = input as Record<string, unknown>;
  if (!Number.isSafeInteger(record.pid) || Number(record.pid) <= 0 || typeof record.url !== 'string' || typeof record.workspaceRoot !== 'string') return;
  try {
    const url = new URL(record.url);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.pathname !== '/' || url.search || !/^#token=[0-9a-f]{64}$/.test(url.hash)) return;
    return Object.freeze({ pid: record.pid as number, url: url.href, workspaceRoot: record.workspaceRoot });
  } catch { return; }
}
export function discoverPanels(directory: string): PanelRecord[] {
  const result: PanelRecord[] = [];
  try {
    for (const name of readdirSync(directory)) {
      if (!/^\d+\.json$/.test(name)) continue;
      try {
        const path = join(directory, name); const stat = lstatSync(path);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8192) continue;
        const record = parsePanelRecord(JSON.parse(readFileSync(path, 'utf8')));
        if (!record || name !== `${record.pid}.json`) continue;
        process.kill(record.pid, 0); result.push(record);
      } catch { /* stale or malformed record */ }
    }
  } catch { /* no running server */ }
  return result;
}
export interface UiMessage { readonly type: 'guard-request'; readonly id: number; readonly path: string; readonly body?: Record<string, unknown> }
export function parseUiMessage(input: unknown): UiMessage | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return;
  const value = input as Record<string, unknown>;
  if (value.type !== 'guard-request' || !Number.isSafeInteger(value.id) || Number(value.id) <= 0) return;
  if (Object.keys(value).some(key => !['type', 'id', 'path', 'body'].includes(key))) return;
  if (typeof value.path !== 'string') return;
  if (['/api/state', '/api/history', '/api/telemetry'].includes(value.path) && !('body' in value)) return value as unknown as UiMessage;
  const body = value.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return;
  if (value.path === '/api/cancel' && Object.keys(body).length === 0) return value as unknown as UiMessage;
  const data = body as Record<string, unknown>;
  const fields = Object.keys(data).sort().join(',');
  if (value.path === '/api/decision-shown' && fields === 'actionId,nonce' && typeof data.actionId === 'string' && typeof data.nonce === 'string') return value as unknown as UiMessage;
  if (value.path === '/api/details-opened' && fields === 'historyId' && Number.isSafeInteger(data.historyId) && Number(data.historyId) > 0) return value as unknown as UiMessage;
  if (value.path === '/api/telemetry') {
    if (fields === 'operation' && data.operation === 'stop') return value as unknown as UiMessage;
    if (fields === 'consent,operation' && data.operation === 'start' && data.consent === true) return value as unknown as UiMessage;
    if (fields === 'operation,sessionIds' && typeof data.operation === 'string' && ['read', 'export', 'clear'].includes(data.operation) &&
        Array.isArray(data.sessionIds) && data.sessionIds.length > 0 &&
        data.sessionIds.every(id => typeof id === 'string')) return value as unknown as UiMessage;
  }
  if (value.path === '/api/decision') {
    if (fields === 'actionId,nonce,outcome' && typeof data.actionId === 'string' && typeof data.nonce === 'string' && ['deny', 'allow_once', 'allow_once_without_explanation'].includes(data.outcome as string)) return value as unknown as UiMessage;
  }
  return;
}
// The secret stays here, in extension host. The Webview never sees URL or token.
export async function panelRequest(record: PanelRecord, message: UiMessage, fetchApi: typeof fetch = globalThis.fetch): Promise<unknown> {
  const checked = parsePanelRecord(record); if (!checked || !parseUiMessage(message)) throw Error('Invalid bridge request');
  const timeout = message.path === '/api/telemetry' ? 60000 : 3000;
  return hostRequest(checked, message.path, message.body, timeout, fetchApi);
}
// Settings and credentials originate in the host. Webview routes are checked separately.
export async function hostRequest(record: PanelRecord, path: string, body?: Record<string, unknown>, timeoutMs = 3000, fetchApi: typeof fetch = globalThis.fetch): Promise<unknown> {
  const checked = parsePanelRecord(record);
  if (!checked || !['/api/state', '/api/history', '/api/decision', '/api/decision-shown', '/api/details-opened', '/api/telemetry', '/api/cancel', '/api/settings', '/api/key', '/api/connection-check'].includes(path)) throw Error('Invalid host request');
  const url = new URL(checked.url); const token = url.hash.slice('#token='.length);
  const response = await fetchApi(`${url.origin}${path}`, {
    method: body === undefined ? 'GET' : 'POST', redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(timeoutMs),
    headers: { Authorization: `Bearer ${token}`, Origin: url.origin, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw Error('Panel unavailable');
  return response.json();
}
