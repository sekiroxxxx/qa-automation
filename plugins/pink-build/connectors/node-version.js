export function requireNodeVersion(version = process.versions.node) {
  const [major, minor] = version.split(".").map(Number);
  if (major > 24 || (major === 24 && minor >= 2)) return;
  throw new Error(`PinK 自动化需要 Node.js 24.2.0 或更高版本，当前为 ${version}`);
}
