import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

async function publish(tmp, file, immutable) {
    for (let attempt = 0; ; attempt++) {
        try {
            if (immutable) await link(tmp, file);
            else await rename(tmp, file);
            return;
        } catch (error) {
            if (process.platform !== 'win32') throw error;
            if (['EPERM', 'EBUSY', 'EACCES'].includes(error.code) && attempt < 6) {
                await new Promise(resolve => setTimeout(resolve, 15 * (attempt + 1)));
                continue;
            }
            if (!immutable || !['EPERM', 'ENOTSUP', 'EXDEV'].includes(error.code)) throw error;
            // File systems without hard links must still reject a duplicate decision.
            const output = await open(file, 'wx', 0o600);
            try {
                await output.writeFile(await readFile(tmp));
                await output.sync();
            } finally { await output.close(); }
            return;
        }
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
        if (!moved) await rm(tmp, { force: true }).catch(() => {});
    }
}
