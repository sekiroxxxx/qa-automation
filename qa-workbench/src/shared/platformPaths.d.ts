// Type declarations for the generated mirror ./platformPaths.js
// Source of truth: shared/platform/paths.mjs

export type PlatformName = NodeJS.Platform | "posix" | (string & {});

export function isWindowsPlatform(platform?: PlatformName): boolean;
export function stripWindowsExtendedPrefix(value: string): string;
export function isAbsolutePath(
  value: unknown,
  platform?: PlatformName,
): boolean;
export function normalizePathKey(
  value: unknown,
  platform?: PlatformName,
): string;
export function samePath(
  left: unknown,
  right: unknown,
  platform?: PlatformName,
): boolean;
export function canonicalAppPath(
  input: unknown,
  platform?: PlatformName,
): string;
export function sameInstallation(
  left: unknown,
  right: unknown,
  platform?: PlatformName,
): boolean;
export function pathsSeparate(
  left: unknown,
  right: unknown,
  platform?: PlatformName,
): boolean;
export function fileUrlToPathKey(url: unknown, platform?: PlatformName): string;
export function sameFileUrl(
  left: unknown,
  right: unknown,
  platform?: PlatformName,
): boolean;
export function toPosixRelativePath(relPath: string): string;
export function sortRelativePaths(files: readonly string[]): string[];
