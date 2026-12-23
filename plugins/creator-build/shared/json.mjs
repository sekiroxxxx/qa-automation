import { randomUUID } from 'node:crypto';
import { link, mkdir, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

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
        if (immutable) await link(tmp, file);
        else { await rename(tmp, file); moved = true; }
    } finally {
        // A leftover temporary link cannot change a published decision.
        if (!moved) await rm(tmp, { force: true }).catch(() => {});
    }
}
