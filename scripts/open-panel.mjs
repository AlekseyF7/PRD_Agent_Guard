import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { openLocalPanel } from '../dist/src/approval/open-panel.js';
import { panelRecordDirectory } from '../dist/src/mcp/panel-record.js';
try {
  const directory = panelRecordDirectory();
  const records = [];
  for (const name of readdirSync(directory).filter(n => /^\d+\.json$/.test(n))) {
    try { const record = JSON.parse(readFileSync(join(directory, name), 'utf8')); process.kill(record.pid, 0); records.push(record); } catch { /* stale record */ }
  }
  const id = process.argv[2];
  const selected = id ? records.find(r => String(r.pid) === id) : records.length === 1 ? records[0] : undefined;
  if (!selected) { console.error('Укажите PID активного сервера: npm run guard:panel -- <PID>. Активные PID: '+records.map(r => r.pid).join(', ')); process.exitCode = 1; }
  else {
    try { await openLocalPanel(selected.url); }
    catch { console.error('Не удалось открыть панель. Проверьте браузер и запуск MCP-сервера.'); process.exitCode = 1; }
  }
} catch { console.error('Нет доступной панели. Сначала запустите MCP-сервер с конфигурацией.'); process.exitCode = 1; }
