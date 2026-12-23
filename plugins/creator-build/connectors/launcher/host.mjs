import * as macos from './macos.mjs';
import * as windows from './windows.mjs';

const selected = process.platform === 'win32' ? windows : process.platform === 'darwin' ? macos : undefined;
if (!selected) throw new Error('Creator 接入器仅支持 Windows 和 macOS');

export const readApp = selected.readApp;
export const processes = selected.processes;
export const inspectProductProcesses = selected.inspectProductProcesses;
export const originalProcess = selected.originalProcess;
export const inspectOwnedProcess = selected.inspectOwnedProcess;
export const ownedProcess = selected.ownedProcess;
export const inspectControllerProcess = selected.inspectControllerProcess;
export const stopOwnedProcess = selected.stopOwnedProcess;
export const isExecutable = selected.isExecutable;
export const hasProjectArgument = selected.hasProjectArgument;
export const spawnWithCdp = selected.spawnWithCdp;
export const waitForOwnedCdp = selected.waitForOwnedCdp;
export const normalizePath = selected.normalizePath;
export const samePath = selected.samePath;
export const canonicalAppPath = selected.canonicalAppPath;
export const resolveInstallationPath = selected.resolveInstallationPath;

export function sameInstallation(left, right) {
  return samePath(canonicalAppPath(left), canonicalAppPath(right));
}
