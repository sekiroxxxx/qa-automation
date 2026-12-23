import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

const windowsRetryCodes = new Set(['EPERM', 'EBUSY', 'EACCES']);
const nonHardlinkFallbackCodes = new Set(['EPERM', 'ENOTSUP', 'EXDEV', 'EACCES']);

export async function withWindowsRetry(action, { maxAttempts = 8, baseDelayMs = 20 } = {}) {
    for (let attempt = 0; ; attempt++) {
        try {
            return await action();
        } catch (error) {
            if (process.platform !== 'win32' || !windowsRetryCodes.has(error?.code) || attempt >= maxAttempts - 1) {
                throw error;
            }
            await new Promise(resolve => setTimeout(resolve, baseDelayMs * (attempt + 1)));
        }
    }
}

export async function safeRemove(target, { recursive = false } = {}) {
    try {
        await withWindowsRetry(() => rm(target, { force: true, recursive }));
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
    }
}

export async function commitDirectory(sourceDir, targetDir) {
    await withWindowsRetry(() => rename(sourceDir, targetDir));
}

export async function readJsonFile(file, { allowMissing = false } = {}) {
    try {
        const text = await withWindowsRetry(() => readFile(file, 'utf8'));
        return JSON.parse(text.replace(/^\uFEFF/, ''));
    } catch (error) {
        if (allowMissing && error?.code === 'ENOENT') return undefined;
        throw error;
    }
}

async function publish(tmp, file, immutable) {
    try {
        await withWindowsRetry(() => (immutable ? link(tmp, file) : rename(tmp, file)));
        return;
    } catch (error) {
        if (process.platform !== 'win32' || !immutable || !nonHardlinkFallbackCodes.has(error?.code)) {
            throw error;
        }
        // File systems without hard links must still reject a duplicate decision.
        const output = await open(file, 'wx', 0o600);
        try {
            await output.writeFile(await readFile(tmp));
            await output.sync();
        } finally { await output.close(); }
    }
}

export async function writeJson(directory, name, value, { immutable = false } = {}) {
    await mkdir(directory, { recursive: true });
    const tmp = join(directory, name + '.' + randomUUID() + '.tmp');
    const file = join(directory, name);
    const handle = await open(tmp, 'wx', 0o600);
    let moved = false;
    try {
        try {
            await handle.writeFile(JSON.stringify(value, null, 2) + '\n');
            if (immutable) await handle.sync();
        } finally { await handle.close(); }
        await publish(tmp, file, immutable);
        moved = !immutable;
    } finally {
        // A leftover temporary link cannot change a published decision.
        if (!moved) await safeRemove(tmp).catch(() => {});
    }
}
