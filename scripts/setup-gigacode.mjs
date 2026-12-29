import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeConfigSchema } from '../dist/src/mcp/config.js';
import { gigaCodeMcpFragment, gigaCodeRule } from '../dist/src/integrations/gigacode.js';

const created = [];
try {
  if (process.argv.length !== 5) throw Error('Arguments');
  const project = realpathSync(process.argv[2]);
  const configPath = realpathSync(process.argv[3]);
  const config = runtimeConfigSchema.parse(JSON.parse(readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '')));
  if (realpathSync(config.workspaceRoot) !== project) throw Error('Workspace mismatch');
  const output = resolve(process.argv[4]);
  const mcpPath = join(output, 'gigacode-mcp.json');
  const rulePath = join(output, 'agent-guard-rule.md');
  if ([mcpPath, rulePath].some(existsSync)) throw Error('Existing output');
  const server = resolve(dirname(fileURLToPath(import.meta.url)), '../dist/src/mcp/main.js');
  if (!existsSync(server)) throw Error('Build required');
  mkdirSync(output, { recursive: true, mode: 0o700 });
  const fragment = gigaCodeMcpFragment(process.execPath, server, configPath);
  for (const [path, content] of [[mcpPath, JSON.stringify(fragment, null, 2) + '\n'], [rulePath, gigaCodeRule]]) {
    writeFileSync(path, content, { flag: 'wx', mode: 0o600 }); created.push(path);
  }
  console.log('Подготовлены gigacode-mcp.json и agent-guard-rule.md в выбранном каталоге.');
  console.log('Строгий профиль GigaCode 26.11.92: mcp, permission и instructions. Объедините с проектным конфигом, сохранив его поля, и установите файл правила.');
  console.log('Конфигурации GigaCode, Codex и OpenCode не изменялись; ключи не копировались.');
} catch {
  for (const path of created) { try { unlinkSync(path); } catch { /* only our newly created files */ } }
  console.error('Фрагменты не созданы. Укажите PROJECT CONFIG OUTPUT, совпадающий workspaceRoot и свободные выходные файлы.');
  process.exitCode = 1;
}
