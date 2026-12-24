// GENERATED FROM shared/platform/paths.mjs — DO NOT EDIT DIRECTLY.
// Run: node scripts/sync-platform-shared.mjs
function defaultPlatform() {
  if (typeof process !== "undefined" && typeof process.platform === "string") {
    return process.platform;
  }
  const ua =
    typeof globalThis !== "undefined"
      ? globalThis.navigator?.platform || globalThis.navigator?.userAgent || ""
      : "";
  return /win/i.test(ua) ? "win32" : "posix";
}

export function isWindowsPlatform(platform = defaultPlatform()) {
  return platform === "win32";
}

export function stripWindowsExtendedPrefix(value) {
  if (typeof value !== "string" || !value) return "";
  if (/^[\\/]{2}\?[\\/]unc[\\/]/i.test(value)) {
    return "\\\\" + value.slice(8).replace(/\//g, "\\");
  }
  if (/^[\\/]{2}\?[\\/]/.test(value)) {
    return value.slice(4);
  }
  return value;
}

export function isAbsolutePath(value, platform = defaultPlatform()) {
  if (typeof value !== "string" || !value) return false;
  if (isWindowsPlatform(platform)) {
    const stripped = stripWindowsExtendedPrefix(value);
    if (/^[A-Za-z]:[\\/]/.test(stripped)) return true;
    const slashes = stripped.replace(/\//g, "\\");
    return /^\\\\[^\\/]+\\[^\\/]+/.test(slashes);
  }
  return value.startsWith("/");
}

function resolveSegments(segments, isAbsolute) {
  const out = [];
  for (const part of segments) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") {
        out.pop();
      } else if (!isAbsolute) {
        out.push("..");
      }
      continue;
    }
    out.push(part);
  }
  return out;
}

export function normalizePathKey(value, platform = defaultPlatform()) {
  if (typeof value !== "string" || !value) return "";
  if (isWindowsPlatform(platform)) {
    const cleaned = stripWindowsExtendedPrefix(value).replace(/\//g, "\\");
    const uncMatch = /^(\\\\[^\\]+\\[^\\]+)(.*)$/.exec(cleaned);
    if (uncMatch) {
      const root = uncMatch[1];
      const parts = resolveSegments(uncMatch[2].split("\\"), true);
      const result = parts.length ? `${root}\\${parts.join("\\")}` : root;
      return result.toLowerCase();
    }
    const driveMatch = /^([A-Za-z]:)(\\.*)?$/.exec(cleaned);
    if (driveMatch) {
      const drive = driveMatch[1];
      const rest = driveMatch[2] ?? "";
      const isRooted = rest.startsWith("\\");
      const parts = resolveSegments(rest.split("\\"), isRooted);
      if (isRooted) {
        return (
          parts.length ? `${drive}\\${parts.join("\\")}` : `${drive}\\`
        ).toLowerCase();
      }
      return (
        parts.length ? `${drive}${parts.join("\\")}` : drive
      ).toLowerCase();
    }
    const isRooted = cleaned.startsWith("\\");
    const parts = resolveSegments(cleaned.split("\\"), isRooted);
    if (isRooted) {
      return (parts.length ? `\\${parts.join("\\")}` : "\\").toLowerCase();
    }
    return parts.join("\\").toLowerCase();
  }
  const isRooted = value.startsWith("/");
  const parts = resolveSegments(value.split("/"), isRooted);
  if (isRooted) {
    return parts.length ? `/${parts.join("/")}` : "/";
  }
  return parts.join("/");
}

export function samePath(left, right, platform = defaultPlatform()) {
  if (!left || !right) return false;
  const leftKey = normalizePathKey(left, platform);
  const rightKey = normalizePathKey(right, platform);
  return Boolean(leftKey && rightKey && leftKey === rightKey);
}

export function canonicalAppPath(input, platform = defaultPlatform()) {
  if (typeof input !== "string" || !input) return "";
  if (isWindowsPlatform(platform)) {
    const cleaned = stripWindowsExtendedPrefix(input).replace(/\//g, "\\");
    const uncMatch = /^(\\\\[^\\]+\\[^\\]+)(.*)$/.exec(cleaned);
    const trimmed = uncMatch
      ? uncMatch[1] + uncMatch[2].replace(/\\+$/, "")
      : /^[A-Za-z]:\\+$/.test(cleaned)
        ? cleaned.slice(0, 3)
        : cleaned.replace(/\\+$/, "");
    const lastSep = trimmed.lastIndexOf("\\");
    const base = lastSep >= 0 ? trimmed.slice(lastSep + 1) : trimmed;
    if (base.toLowerCase().endsWith(".exe")) {
      if (lastSep < 0) return ".";
      if (lastSep === 2 && /^[A-Za-z]:/.test(trimmed)) {
        return trimmed.slice(0, 3);
      }
      if (uncMatch && lastSep < uncMatch[1].length) {
        return uncMatch[1];
      }
      return trimmed.slice(0, lastSep) || trimmed;
    }
    return trimmed;
  }
  if (platform === "darwin") {
    const trimmed = input === "/" ? "/" : input.replace(/\/+$/, "");
    const match = /^(.*)\/Contents\/MacOS\/([^/]+)$/.exec(trimmed);
    if (match && !trimmed.endsWith(".app") && match[1]) {
      return match[1];
    }
    return trimmed;
  }
  return input;
}

export function sameInstallation(left, right, platform = defaultPlatform()) {
  return samePath(
    canonicalAppPath(left, platform),
    canonicalAppPath(right, platform),
    platform,
  );
}

export function pathsSeparate(left, right, platform = defaultPlatform()) {
  if (!isAbsolutePath(left, platform) || !isAbsolutePath(right, platform)) {
    return false;
  }
  const a = normalizePathKey(left, platform);
  const b = normalizePathKey(right, platform);
  if (!a || !b || a === b) return false;
  const sep = isWindowsPlatform(platform) ? "\\" : "/";
  const withSep = (p) => (p.endsWith(sep) ? p : p + sep);
  return !a.startsWith(withSep(b)) && !b.startsWith(withSep(a));
}

function decodeSegments(rawPath) {
  return rawPath
    .split("/")
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join("/");
}

export function fileUrlToPathKey(url, platform = defaultPlatform()) {
  if (typeof url !== "string" || !/^file:/i.test(url)) return "";
  let host = "";
  let rawPath = "";
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "file:") return "";
    host = parsed.hostname || "";
    rawPath = parsed.pathname || "";
  } catch {
    const withoutScheme = url.replace(/^file:\/\//i, "").split(/[?#]/)[0];
    if (/^[A-Za-z]:[\\/]/.test(withoutScheme)) {
      rawPath = "/" + withoutScheme.replace(/\\/g, "/");
    } else if (withoutScheme.startsWith("/")) {
      rawPath = withoutScheme.replace(/\\/g, "/");
    } else {
      const slashIndex = withoutScheme.indexOf("/");
      if (slashIndex === -1) return "";
      host = withoutScheme.slice(0, slashIndex);
      rawPath = withoutScheme.slice(slashIndex).replace(/\\/g, "/");
    }
  }
  const decodedPath = decodeSegments(rawPath);
  if (isWindowsPlatform(platform)) {
    if (host && host.toLowerCase() !== "localhost") {
      return normalizePathKey(
        `\\\\${host}${decodedPath.replace(/\//g, "\\")}`,
        "win32",
      );
    }
    const stripped = /^\/[A-Za-z]:/.test(decodedPath)
      ? decodedPath.slice(1)
      : decodedPath;
    if (!/^[A-Za-z]:/.test(stripped)) return "";
    return normalizePathKey(stripped, "win32");
  }
  if (host && host.toLowerCase() !== "localhost") return "";
  if (!decodedPath.startsWith("/")) return "";
  return normalizePathKey(decodedPath, platform);
}

export function sameFileUrl(left, right, platform = defaultPlatform()) {
  if (!left || !right) return false;
  const leftKey = fileUrlToPathKey(left, platform);
  const rightKey = fileUrlToPathKey(right, platform);
  if (leftKey || rightKey) {
    return Boolean(leftKey && rightKey && leftKey === rightKey);
  }
  const leftPosix = fileUrlToPathKey(left, "posix");
  const rightPosix = fileUrlToPathKey(right, "posix");
  if (!leftPosix || !rightPosix) return false;
  return isWindowsPlatform(platform)
    ? leftPosix.toLowerCase() === rightPosix.toLowerCase()
    : leftPosix === rightPosix;
}

export function toPosixRelativePath(relPath) {
  return String(relPath).replace(/\\/g, "/");
}

export function sortRelativePaths(files) {
  return [...files].sort((left, right) => {
    const a = toPosixRelativePath(left);
    const b = toPosixRelativePath(right);
    return a < b ? -1 : a > b ? 1 : 0;
  });
}
