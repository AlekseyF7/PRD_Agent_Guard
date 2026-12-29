import { execFile } from 'node:child_process';
import { win32 } from 'node:path';

export async function openLocalPanel(address: string): Promise<void> {
  const url = new URL(address);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port ||
      url.username || url.password || url.pathname !== '/' || url.search ||
      !/^#token=[0-9a-f]{64}$/.test(url.hash)) {
    throw new Error('Invalid local panel address');
  }
  const windows = process.platform === 'win32';
  const file = process.platform === 'darwin' ? '/usr/bin/open' : windows
    ? win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'rundll32.exe') : 'xdg-open';
  const args = windows ? ['url.dll,FileProtocolHandler', url.href] : [url.href];
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: 5000 }, error => {
      if (error) reject(new Error('Local panel could not open'));
      else resolve();
    });
  });
}

export function desktopPanelLauncher(url: string, open: typeof openLocalPanel, onFailure: () => void) {
  let opened = false;
  let opening = false;
  return () => {
    if (opened || opening) return;
    opening = true;
    void Promise.resolve().then(() => open(url)).then(() => {
      opened = true;
    }, () => {
      try { onFailure(); } catch { /* A diagnostic cannot change the pending action. */ }
    }).finally(() => { opening = false; });
  };
}
