import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

// Native Windows previews need a separate desktop. The process-only runner
// cannot create Chromium's sandbox desktop. Keep the capabilities distinct.
let available: string | null | undefined;
export function windowsSandbox() {
  if (process.platform !== 'win32') return;
  if (available !== undefined) return available;
  const roots = [
    process.env.SystemRoot && join(process.env.SystemRoot, 'System32'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps'),
  ];
  for (const root of roots) {
    if (!root) continue;
    const file = join(root, 'wsb.exe');
    if (!existsSync(file)) continue;
    const probe = spawnSync(file, ['list'], { cwd: root, windowsHide: true, stdio: 'ignore', timeout: 3500 });
    if (probe.status === 0) return (available = file);
  }
  return (available = null);
}

export function sandboxConfig(stage: string) {
  if (!/^[a-z]:\\/i.test(stage) || /[%\x00-\x1f]/.test(stage))
    throw new Error('Choose a local sandbox path.');
  const escaped = stage.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return [
    '<Configuration>',
    ...['Networking', 'ClipboardRedirection', 'AudioInput', 'VideoInput', 'PrinterRedirection', 'vGPU'].map(
      (key) => '<' + key + '>Disable</' + key + '>',
    ),
    '<MappedFolders><MappedFolder><HostFolder>' + escaped + '</HostFolder>',
    '<SandboxFolder>C:\\Ziportal</SandboxFolder><ReadOnly>true</ReadOnly></MappedFolder></MappedFolders>',
    '<LogonCommand><Command>C:\\Ziportal\\node.exe C:\\Ziportal\\windows-guest.cjs</Command></LogonCommand>',
    '</Configuration>',
  ].join('');
}
