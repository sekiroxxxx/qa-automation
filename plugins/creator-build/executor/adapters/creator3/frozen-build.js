'use strict';

const path = require('path');
const { isDeepStrictEqual } = require('util');
const { outputDirectory, persistedTasks, readPackageSnapshot, failureMessage } = require('./task-evidence');
const { readFieldValue } = require('../../core/configuration/case-fields');
const { readLegacyOpenPaasTimeout, isSharedProvider } = require('../../core/configuration/openpaas-form');
const { isTerminalState } = require('../../core/evidence/history-checks');
const { assertProjectOutput, assertTaskOutput } = require('../../core/evidence/build-output-path');
const { runtimePlatformId, matchesBuildPlatform, matchTaskParameters, taskProgress, taskFailureDetail } = require('../../core/execution/build-receipts');

const { agcEntry, supportsWebDesktopMd5 } = require('../../core/evidence/artifact-verification');

function actualParameter(options, key, provider) {
    const value = readFieldValue(options, key, provider);
    return key === 'sourceMaps' && typeof value === 'boolean' ? String(value) : value;
}

const buildTerminal = state => state !== 'generated' && isTerminalState(state);
const batchTime = native => native.options?.__builderUiBuildAllBatchTime;
const isLinkedCandidate = native => native.options?.__builderUiAutoLinkedBuild === true
    && matchesBuildPlatform({ platformId: 'openpaas' }, native.options.platform, native.options.builderPlatform);

function createBuildSession(projectPath, builder, creatorVersion) {
    return {
        isPrimary(native, prepared) {
            return matchesBuildPlatform(prepared, native.options?.platform, native.options?.builderPlatform);
        },
        isLinkedCandidate,
        isLinked(primary, linked) {
            const stamp = batchTime(primary);
            return isLinkedCandidate(linked) && Number.isSafeInteger(stamp) && stamp > 0 && batchTime(linked) === stamp;
        },
        expectsLinked(primary) {
            return Number.isSafeInteger(batchTime(primary)) && batchTime(primary) > 0;
        },
        preflight({ platform }, registered) {
            return this.prepare({ platform, operations: [] }, registered);
        },
        async prepare(testCase, registered) {
            const platformId = testCase.platform.platformId;
            if (!registered.includes(platformId)) throw new Error('BUILD_PLATFORM_NOT_REGISTERED');
            const settings = await builder.preferences.get(platformId);
            const expected = Object.fromEntries(testCase.operations.map(({ binding, target }) => [binding.key, target]));
            // Builder's taskOptionsMap is persisted in the provider's profile
            // while the in-memory build options use the target package key.
            // Only a binding already verified against the owned form can
            // redirect the task snapshot lookup.
            const packageOwners = Object.fromEntries(testCase.operations.flatMap(({ binding }) => {
                if (!binding.targetPlatform) return [];
                const prefix = 'packages.' + platformId;
                if (binding.targetPlatform !== platformId || binding.optionsKey !== prefix
                    || !binding.key.startsWith(prefix + '.') || !isSharedProvider(binding.pluginId))
                    throw new Error('BUILD_PACKAGE_BINDING_UNVERIFIED');
                return [[binding.key, binding.pluginId]];
            }));
            const saved = key => actualParameter(settings, key, packageOwners[key]);
            const changed = Object.entries(expected).find(([key, value]) => !isDeepStrictEqual(saved(key), value));
            if (changed) {
                const [field, value] = changed;
                throw Object.assign(new Error('BUILD_CONFIGURATION_CHANGED: ' + field), { fieldIssue: {
                    field, stage: 'before-submit', expected: value, actual: saved(field),
                    reason: '提交前读到的 Builder 保存值与本轮目标不一致',
                } });
            }
            // The persisted preference can omit the mode of a new project.
            // Only the owned, current form can supply that missing value.
            const mode = settings.buildMode === undefined && settings.platform === platformId
                ? await builder.activeBuildMode?.(platformId) : settings.buildMode;
            if (typeof mode !== 'string' || !mode) throw new Error('BUILD_MODE_UNCONFIRMED');
            if (mode !== 'normal') throw new Error('BUILD_MODE_UNSUPPORTED: ' + mode);
            const outputPath = outputDirectory(projectPath, settings);
            assertProjectOutput(projectPath, outputPath);
            return { outputPath, platformId, runtimePlatformId: await runtimePlatformId(builder, platformId), expected,
                ...(Object.keys(packageOwners).length && { packageOwners }) };
        },
        receipt(native, apiTask, prepared, linked = false, lastRead = false, snapshotFields) {
            if (linked) prepared = { platformId: 'openpaas', expected: {} };
            const options = native.options;
            if (native.type !== 'build' || native.stage !== 'build'
                || !linked && isLinkedCandidate(native)
                || apiTask?.builderPlatform !== undefined && apiTask.builderPlatform !== prepared.platformId
                || !matchesBuildPlatform(prepared, options?.platform, options?.builderPlatform ?? apiTask?.builderPlatform)) {
                throw new Error('BUILD_TASK_SCOPE_MISMATCH');
            }
            const outputPath = !linked || options.outputName && options.buildPath ? outputDirectory(projectPath, options) : undefined;
            if (!linked) assertTaskOutput(projectPath, outputPath, prepared.outputPath);
            const terminal = buildTerminal(native.state) && !!apiTask && buildTerminal(apiTask.state);
            if (terminal && (native.state === 'success') !== (apiTask.state === 'success')) {
                throw new Error('BUILD_TASK_TERMINAL_MISMATCH');
            }
            const packages = new Map();
            const unreadableFields = [];
            const parameters = Object.fromEntries(Object.entries(prepared.expected).map(([key, expected]) => {
                let value = actualParameter(options, key, prepared.packageOwners?.[key]);
                if (key.startsWith('packages.')) {
                    const [, plugin, ...fields] = key.split('.');
                    const owner = prepared.packageOwners?.[key] ?? plugin;
                    if (!packages.has(owner)) packages.set(owner, readPackageSnapshot(projectPath, native.id, owner, lastRead));
                    const source = packages.get(owner);
                    if (source?.unreadable) {
                        // A conflicting task option still disproves the target.
                        // A matching option alone cannot establish agreement.
                        unreadableFields.push(key);
                        if (isDeepStrictEqual(value, expected)) value = undefined;
                    }
                    const snapshot = source?.value;
                    if (snapshot !== undefined) {
                        const field = fields.join('.');
                        let stored = readFieldValue(snapshot, field);
                        if (stored === undefined && isSharedProvider(owner)) stored = readLegacyOpenPaasTimeout(snapshot, field);
                        if (stored !== undefined) snapshotFields?.add(key);
                        if (value !== undefined && stored !== undefined && !isDeepStrictEqual(value, stored)) {
                            // Keep the conflicting value as evidence, whichever source supplied it.
                            if (isDeepStrictEqual(value, expected)) value = stored;
                        } else if (stored !== undefined) value = stored;
                    }
                }
                return [key, value];
            }));
            const state = terminal ? native.state === 'success' ? 'success' : 'failed' : 'running';
            const failure = state === 'failed' ? taskFailureDetail(projectPath, {
                message: failureMessage(native, apiTask),
                log: options.logDest || apiTask?.options?.logDest,
                options,
            }) : {};
            return { id: native.id, builderPlatform: prepared.platformId,
                nativePlatform: options.platform, nativeState: native.state, apiState: apiTask?.state,
                state, stage: native.stage, progress: taskProgress(apiTask?.progress ?? native.progress), parameters, ...failure,
                ...(supportsWebDesktopMd5(creatorVersion, prepared.platformId) && typeof prepared.expected.md5Cache === 'boolean' &&
                    typeof options.debug === 'boolean' && { artifactDebug: options.debug }),
                ...(unreadableFields.length && { unreadableFields }),
                parametersMatch: linked ? undefined : matchTaskParameters(prepared.expected, parameters), outputPath,
                ...(state === 'success' && prepared.platformId === 'huawei-agc' && { artifactEntry: { ...agcEntry } }),
                reference: 'creator3.persisted-task.options' };
        },
    };
}

module.exports = { createBuildSession };
