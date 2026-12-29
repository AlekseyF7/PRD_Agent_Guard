import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

function fixture(t: { after(callback: () => void): void }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'guard-gigacode-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'test project'); mkdirSync(project);
  const configPath = join(root, 'guard config.json');
  const config = { workspaceRoot: project, policies: { file_delete: 'block', git_destructive: 'block', git_force_push: 'block', outside_workspace: 'block' },
    llm: { baseURL: 'http://127.0.0.1:1/v1', model: 'unused', timeoutMs: 1000, authMode: 'none' } };
  writeFileSync(configPath, JSON.stringify(config));
  const output = join(root, 'fragments');
  const generate = () => spawnSync(process.execPath, ['scripts/setup-gigacode.mjs', project, configPath, output], { encoding: 'utf8' });
  return { root, project, configPath, config, output, generate };
}

test('GigaCode fragment generator preserves agent configuration and refuses output overwrite', t => {
  const f = fixture(t);
  mkdirSync(join(f.project, '.gigacode_vsc')); mkdirSync(join(f.project, '.vscode'));
  const paths = [join(f.project, '.gigacode_vsc/gigacode.jsonc'), join(f.project, '.vscode/settings.json'), join(f.project, 'opencode.json'), join(f.project, 'AGENTS.md')];
  for (const path of paths) writeFileSync(path, 'EXISTING-SYNTHETIC-CONTENT');
  assert.equal(f.generate().status, 0);
  const original = readFileSync(join(f.output, 'gigacode-mcp.json'), 'utf8');
  assert.equal(f.generate().status, 1);
  assert.equal(readFileSync(join(f.output, 'gigacode-mcp.json'), 'utf8'), original);
  for (const path of paths) assert.equal(readFileSync(path, 'utf8'), 'EXISTING-SYNTHETIC-CONTENT');
  assert.ok(!original.includes('apiKey'));
});

test('GigaCode generator rejects mismatched workspace and unknown credential values without writing output', t => {
  const f = fixture(t);
  writeFileSync(f.configPath, JSON.stringify({ ...f.config, workspaceRoot: f.root }));
  assert.equal(f.generate().status, 1); assert.equal(existsSync(f.output), false);
  writeFileSync(f.configPath, JSON.stringify({ ...f.config, llm: { ...f.config.llm, apiKey: 'synthetic-do-not-print' } }));
  const run = f.generate(); assert.equal(run.status, 1);
  assert.ok(!(run.stdout + run.stderr).includes('synthetic-do-not-print'));
  assert.equal(existsSync(f.output), false);
});

test('native command array launches actual MCP server with spaces in paths; SDK discovers tool and policy block preserves file', async t => {
  const f = fixture(t);
  assert.equal(f.generate().status, 0);
  const fragment = JSON.parse(readFileSync(join(f.output, 'gigacode-mcp.json'), 'utf8'));
  const profile = fragment.mcp.guard;
  writeFileSync(join(f.project, 'sample.txt'), 'DISPOSABLE-SYNTHETIC');
  const client = new Client({ name: 'candidate-gigacode-sdk-check', version: '1' });
  const transport = new StdioClientTransport({ command: profile.command[0], args: profile.command.slice(1), cwd: f.project,
    env: { AGENT_GUARD_STATE_DIR: join(f.root, 'instances') }, stderr: 'pipe' });
  transport.stderr?.on('data', () => { /* no raw forwarding */ });
  try {
    await client.connect(transport);
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['guard_execute_command']);
    const command = process.platform === 'win32' ? 'Remove-Item -LiteralPath sample.txt' : 'rm -- sample.txt';
    const blocked = await client.callTool({ name: 'guard_execute_command', arguments: { command, cwd: f.project } });
    assert.equal(blocked.isError, true);
    assert.ok(JSON.stringify(blocked).includes('POLICY_BLOCK'));
    assert.equal(readFileSync(join(f.project, 'sample.txt'), 'utf8'), 'DISPOSABLE-SYNTHETIC');
    const forged = await client.callTool({ name: 'guard_execute_command', arguments: { command, cwd: f.project, approved: true } });
    assert.equal(forged.isError, true);
  } finally { await client.close(); }
});
