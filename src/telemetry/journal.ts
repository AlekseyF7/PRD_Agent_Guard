import { execFile } from 'node:child_process';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, readdir, realpath, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { telemetrySessionIdSchema } from './schema.js';

export function knownSessionIds(sessionIds: readonly string[]): string[] {
  const ids = [...new Set(sessionIds)];
  if (ids.some(id => !telemetrySessionIdSchema.safeParse(id).success)) {
    throw new TypeError('Invalid telemetry session ID');
  }
  return ids;
}

const run = promisify(execFile);

// Node's lstat reports symlinks and junctions on Windows. The native attribute
// also covers reparse points whose tag is not represented as a link by Node.
async function hasWindowsReparsePoint(path: string): Promise<boolean> {
  if (process.platform !== 'win32') return false;
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await run(powershell, [
    '-NoProfile', '-NonInteractive', '-Command',
    '$ErrorActionPreference = "Stop"; ' +
      'for ($p = $env:AGENT_GUARD_JOURNAL_CHECK; $p; $p = [IO.Path]::GetDirectoryName($p)) { ' +
      'if ([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint) { "yes"; exit } }; "no"',
  ], {
    windowsHide: true,
    env: { ...process.env, AGENT_GUARD_JOURNAL_CHECK: path },
  });
  return stdout.trim() !== 'no';
}

async function statIfPresent(path: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function sameFile(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

async function withJournalAccess<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch {
    // OS errors can include the journal directory or external target paths.
    throw new Error('Telemetry journal access failed');
  }
}

export function createJournalAccess(directory: string) {
  if (!isAbsolute(directory)) throw new TypeError('Telemetry directory must be absolute');
  const root = resolve(directory);

  async function checkedDirectory(): Promise<BigIntStats | undefined> {
    const stat = await statIfPresent(root);
    if (!stat) return undefined;
    if (!stat.isDirectory() || await hasWindowsReparsePoint(root) ||
        relative(root, await realpath(root)) !== '') {
      throw new Error('Invalid telemetry directory');
    }
    return stat;
  }

  async function checkedFile(name: string, directoryStat: BigIntStats): Promise<BigIntStats | undefined> {
    const path = join(root, name);
    const stat = await statIfPresent(path);
    if (!stat?.isFile() || stat.nlink !== 1n ||
        await hasWindowsReparsePoint(path) || relative(path, await realpath(path)) !== '') {
      return undefined;
    }
    const currentRoot = await statIfPresent(root);
    const currentFile = await statIfPresent(path);
    if (!currentRoot?.isDirectory() || !sameFile(directoryStat, currentRoot) ||
        !currentFile?.isFile() || currentFile.nlink !== 1n || !sameFile(stat, currentFile)) {
      return undefined;
    }
    return stat;
  }

  return {
    listSessions(): Promise<string[]> {
      return withJournalAccess(async () => {
        const directoryStat = await checkedDirectory();
        if (!directoryStat) return [];
        const sessions: string[] = [];
        for (const name of (await readdir(root)).sort()) {
          if (!name.endsWith('.jsonl')) continue;
          const id = name.slice(0, -6);
          if (telemetrySessionIdSchema.safeParse(id).success && await checkedFile(name, directoryStat)) {
            sessions.push(id);
          }
        }
        return sessions;
      });
    },

    readSession(sessionId: string): Promise<Buffer | undefined> {
      knownSessionIds([sessionId]);
      return withJournalAccess(async () => {
        const name = sessionId + '.jsonl';
        const directoryStat = await checkedDirectory();
        if (!directoryStat || !(await readdir(root)).includes(name)) return undefined;
        const stat = await checkedFile(name, directoryStat);
        if (!stat) return undefined;
        const path = join(root, name);
        const flags = process.platform === 'win32' ? constants.O_RDONLY :
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
        const handle = await open(path, flags);
        try {
          const opened = await handle.stat({ bigint: true });
          const current = await checkedFile(name, directoryStat);
          if (!opened.isFile() || !current || !sameFile(stat, opened) || !sameFile(current, opened)) {
            throw new Error('Telemetry journal changed during open');
          }
          return await handle.readFile();
        } finally {
          await handle.close();
        }
      });
    },

    clearSessions(sessionIds: readonly string[]): Promise<string[]> {
      const ids = knownSessionIds(sessionIds);
      return withJournalAccess(async () => {
        if (ids.length === 0) return [];
        const directoryStat = await checkedDirectory();
        if (!directoryStat) return [];
        const names = new Set(await readdir(root));
        const removed: string[] = [];
        for (const id of ids) {
          const name = id + '.jsonl';
          if (!names.has(name) || !await checkedFile(name, directoryStat)) continue;
          try {
            await unlink(join(root, name));
            removed.push(id);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        }
        return removed;
      });
    },
  };
}
