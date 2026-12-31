import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { acquireDashboardLock } from '../connectors/launcher/dashboard-ownership.mjs';
import { normalizePathKey } from '../shared/platform-paths.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const root = () => join(homedir(), '.creator-build', 'project-operations');
const blocked = message => Object.assign(new Error(message), { outcome: 'blocked', closeIssued: false });

// Keep the original spelling for the previous protocol. A legacy digest
// made with another spelling can only be settled in its original environment.
function identity(directory, pathKey) {
    if (process.platform !== 'win32') return directory;
    const physical = pathKey(directory);
    if (!physical) throw blocked('无法核对 Creator 工程协调目录');
    return physical;
}

function identities(directory, pathKey) {
    const names = new Set([identity(directory, pathKey)]);
    if (process.platform === 'win32') {
        names.add(normalizePathKey(directory));
        names.add(directory);
    }
    return names;
}

async function lockProject(directory, key, pathKey) {
    const releases = [];
    const unlock = () => Promise.all(releases.map(release => release()));
    try {
        // The coordination directory can be new. Resolve it only after it
        // exists so Windows can expand short names and traverse junctions.
        if (process.platform === 'win32') mkdirSync(directory, { recursive: true, mode: 0o700 });
        for (const rootName of identities(directory, pathKey)) {
            const hash = digest(join(rootName, key));
            releases.push(await acquireDashboardLock(hash, { project: true }));
        }
        return unlock;
    } catch {
        await unlock();
        throw blocked('Creator 工程正在由另一入口操作或无法取得使用权，请核对原窗口');
    }
}

// The socket is only an exclusion primitive. A killed controller drops it,
// but never its pointer to the original lifecycle journal. Only that journal
// removes its own pointer. No cross-process read of arbitrary ledger paths.
export class ProjectOwnership {
    #leases = new WeakMap();
    constructor(directory, pathKey) {
        this.directory = directory;
        this.pathKey = pathKey;
    }
    key(path) {
        const canonical = this.pathKey(path);
        if (!canonical) throw blocked('无法核对 Creator 工程目录');
        return digest(canonical);
    }
    file(operation, key, directory = identity(this.directory, this.pathKey)) {
        // One operation can settle a launch and later submit to the same
        // project. An old recovery must never erase the later checkpoint.
        return digest(JSON.stringify([directory, operation.operationId, operation.projectClaims[key]])) + '.json';
    }
    async enter(operation, path) {
        if (!operation || !this.directory) return;
        const key = this.key(path);
        if (this.#leases.get(operation)?.key === key) return;
        await this.leave(operation);
        const unlock = await lockProject(root(), key, this.pathKey);
        try {
            if (this.key(path) !== key) throw blocked('Creator 工程路径已变化');
            const directory = join(root(), key);
            mkdirSync(directory, { recursive: true, mode: 0o700 });
            for (const name of readdirSync(directory)) {
                if (!name.endsWith('.json')) continue;
                let original;
                try { original = JSON.parse(readFileSync(join(directory, name), 'utf8')); } catch {}
                throw blocked('Creator 工程有待核对操作，请回原入口核对原请求 ' +
                    (original?.requestId || original?.operationId || name) + '，切勿重发');
            }
            this.#leases.set(operation, { key, directory, unlock });
        } catch (error) {
            await unlock();
            throw error;
        }
    }
    async leave(operation) {
        const lease = this.#leases.get(operation);
        if (!lease) return;
        this.#leases.delete(operation);
        await lease.unlock();
    }
    // Called synchronously before dispatch, after the local checkpoint.
    pin(operation) {
        const lease = this.#leases.get(operation);
        if (!lease) return;
        if (this.key(operation.projectPath) !== lease.key) throw blocked('Creator 工程与本次使用权不一致');
        if (lease.pinned) return;
        const { operationId, requestId, taskId } = operation;
        const file = join(lease.directory, this.file(operation, lease.key));
        const tmp = file + '.tmp';
        try {
            writeFileSync(tmp, JSON.stringify({ operationId, requestId, taskId }),
                { flag: 'wx', mode: 0o600, flush: true });
            renameSync(tmp, file);
        } catch (error) {
            rmSync(tmp, { force: true });
            throw error;
        }
        lease.pinned = true;
    }
    clear(operation, pending) {
        if (!this.directory) return;
        const lease = this.#leases.get(operation);
        if (!operation.projectClaims) return;
        // Missing paths cannot prove independence. Re-reading a journal
        // must not fail just because an old project is no longer mounted.
        const paths = pending.map(row => this.pathKey(row.projectPath));
        if (paths.some(path => !path)) return;
        for (const key of Object.keys(operation.projectClaims)) {
            if (!/^[a-f0-9]{64}$/.test(key) || paths.some(path => digest(path) === key)) continue;
            for (const directory of identities(this.directory, this.pathKey))
                rmSync(join(root(), key, this.file(operation, key, directory)), { force: true });
            if (lease?.key === key) lease.pinned = false;
        }
    }
    record(operation) {
        const lease = this.#leases.get(operation);
        if (!lease || lease.pinned) return;
        operation.projectClaims ??= {};
        operation.projectClaims[lease.key] = randomUUID();
    }
}
