'use strict';

const { notApplicable } = require('../planning/platform-availability');
const { caseTemplate } = require('../configuration/case-templates');
const { gameKey, gameDiagnostic } = require('../configuration/openpaas-game');
const { androidApiLevelControlId } = require('../configuration/android-api-level');

const reasons = {
    'platform-host-check-failed': 'Builder 无法核实此平台的系统适用性',
    'platform-display-failed': 'Builder 无法读取此平台的分类或名称',
    BUILDER_PLATFORM_SCHEMA_FAILED: '读取当前平台的配置定义失败',
    BUILDER_PLATFORM_FIELDS_FAILED: '读取当前平台的表单字段失败',
    UI_CHOICE_OPEN_FAILED: '未能打开字段菜单',
    UI_CHOICE_MENU_UNBOUND: '无法核对字段与菜单的对应关系',
    UI_CHOICE_OBSERVATION_FAILED: '读取字段候选失败',
    UI_CHOICE_MENU_ALREADY_OPEN: '字段菜单已被打开，已暂停操作',
    UI_CHOICE_MENU_RESTORE_FAILED: '无法确认字段菜单已关闭，已暂停操作',
    UI_CHOICE_INSPECTION_CHANGED_VALUE: '读取菜单时选值发生变化，已暂停操作',
    'platform-disabled': 'Builder 已停用此平台',
    'platform-not-available': '已注册，但无法在 Builder 当前可用清单中唯一确认',
    'platform-resolution-failed': 'Builder 查询平台运行时 ID 失败',
    'platform-internal-template': 'Builder 内部模板，没有独立构建入口',
    'platform-not-registered': '当前 Builder 未注册此平台',
    'platform-hidden-on-os': '当前操作系统不适用此平台',
    'no-registered-navigable-card': '平台已注册，但没有可核验的导航入口',
    'ambiguous-card': '平台卡片无法唯一定位',
    'platform-not-in-catalog': '原生平台缺少可用的目录映射',
    'ambiguous-platform-binding': '原生平台存在多个目录映射',
    OBSERVATION_CATALOG_UNAVAILABLE: '无法读取当前 Builder 的平台目录',
    OBSERVATION_WINDOW_AMBIGUOUS: '无法唯一定位 Builder 面板',
    OBSERVATION_FORM_CHANGED: '取例期间表单发生变化，需核对原现场',
    OBSERVATION_PAGE_CLOSED: 'Builder 页面已关闭，需核对原现场',
    PLATFORM_CARDS_UNAVAILABLE: 'Builder 平台列表读取失败',
    FIELD_CONTROL_UNSUPPORTED: '当前控件类型无法安全适配',
    FIELD_NOT_EDITABLE: '当前 Builder 控件不可编辑',
    FIELD_CHOICES_UNAVAILABLE: '当前字段没有可核验的可选值',
    FIELD_OWNER_QUERY_FAILED: 'Builder 查询平台插件归属失败',
    FIELD_BINDING_UNVERIFIED: '无法确认当前字段对应的控件',
    FIELD_PRESENTATION_UNVERIFIED: '当前字段尚未在 Builder 表单中就绪',
    BUILDER_FORM_MODEL_NOT_READY: '等待当前平台的 Builder 表单模型就绪超时',
    BUILDER_ENGINE_PROFILE_FAILED: 'Builder 初始化此平台的引擎配置失败（engine-profile）',
    BUILDER_PLATFORM_OPEN_FAILED: 'Builder 未确认打开所选平台的设置页',
    OBSERVATION_VIEW_NOT_READY: 'Builder 页面或表单尚未就绪',
    OBSERVATION_NAVIGATION_CHANGED: '取例期间导航已变化，需核对原现场',
    OBSERVATION_PANEL_CHANGED: '取例期间 Builder 面板被替换或关闭',
    OBSERVATION_USER_INPUT: '检测到无法确认来源的输入事件，已保护当前现场',
    ANDROID_SDK_WRITE_PENDING: 'Android SDK 路径写入待确认',
    ANDROID_API_LEVELS_UNAVAILABLE: 'Builder 未返回可用的 Target API Level',
    CURRENT_CHOICE_UNVERIFIED: '无法确认当前选值',
    UI_CHOICES_AMBIGUOUS: '候选值存在重复，无法唯一绑定',
    FIELD_CONSTRAINT_INVALID: 'Builder 字段约束无法安全解析',
    FIELD_BINDING_AMBIGUOUS: '字段对应多个可见控件',
    TARGET_INVALID: '本轮选值不符合当前 Builder 字段约束',
    TARGET_UNSUPPORTED: '当前 Builder 无法应用已选字段',
    BUILD_FORM_BLOCKED: '当前 Builder 表单未通过校验',
    BUILD_PLATFORM_NOT_REGISTERED: '所选平台没有在当前 Builder 注册',
    BUILD_PLATFORM_ALIAS_CHANGED: '当前 Builder 的目录映射与取例时不同',
    BUILD_PLATFORM_CATEGORY_MISMATCH: '平台分类与已确认的定义不同',
    CASE_CONFIGURATION_BASELINE_UNVERIFIED: '无法核验字段修改前的保存值，本次未写入',
    BUILD_CONFIGURATION_CHANGED: '提交前保存值已变化',
    BUILD_TASK_SCOPE_MISMATCH: '原生任务与本组提交的目标不一致',
    BUILD_NATIVE_JSON_UNREADABLE: '多次读取原生构建记录仍未取得完整 JSON，需核对原任务',
    BUILD_TASK_LINK_UNVERIFIED: '无法唯一关联主任务与联动任务',
    BUILD_TASK_PARAMETERS_CHANGED: '原生任务参数与本组输入不一致',
    BUILD_TASK_PARAMETERS_UNVERIFIED: '原生构建已成功，任务参数证据不足，无法确认本组输入是否生效',
    BUILD_LINKED_TASK_FAILED: '联动构建失败',
    BUILD_TASK_FAILED: '原生构建失败',
    BUILD_ARTIFACT_UNCHANGED: '入口文件与提交前相同，无法证明属于本次任务',
    BUILD_ARTIFACT_MISSING: '同任务产物缺少必需的入口文件',
};

const excluded = new Set(['FIELD_PROTECTED', 'FIELD_ENVIRONMENT_MATERIAL', 'FIELD_HIDDEN', 'FIELD_READONLY']);
const stages = { control: '控件', saved: '保存', validation: '表单校验', 'before-submit': '提交前',
    'native-admission': '原生入队', 'native-parameter': '终态参数' };

function builderDiagnostics(report) {
    const diagnostics = [];
    const add = (raw, fallback, platformId, fieldId, status = 'blocked', reason) => {
        const key = String(raw || '').split(':', 1)[0];
        const code = Object.hasOwn(reasons, key) ? key.toUpperCase().replaceAll('-', '_')
            : /^[A-Z][A-Z0-9_]{1,95}$/.test(key) ? key : fallback;
        diagnostics.push({ code, reason: reason || (Object.hasOwn(reasons, key) && reasons[key]) || reasons[code] || '请核对 Builder 回报（' + code + '）',
            status: notApplicable(key) ? 'not-applicable' : status,
            ...(/^[a-z\d][\w.-]{0,199}$/i.test(platformId || '') && { platformId }), ...(fieldId && { fieldId }) });
    };
    for (const platform of report.platforms || []) {
        if (platform.status !== 'read') {
            const issue = platform.fieldIssue;
            add(issue?.reason || platform.reason, platform.failureStage || 'BUILDER_PLATFORM_UNAVAILABLE', platform.id,
                issue?.field, report.holdReason && report.holdReason === platform.reason ? 'unknown' : 'blocked');
            if (platform.menuCleanup && platform.menuCleanup !== issue?.reason)
                add(platform.menuCleanup, 'UI_CHOICE_MENU_RESTORE_FAILED', platform.id, issue?.field, 'unknown');
            continue;
        }
        for (const field of platform.fieldDiagnostics || []) {
            const api = androidApiLevelControlId(field.key);
            const game = field.game || field.key === gameKey || field.reason === 'FIELD_GAME_CONTROL_UNVERIFIED';
            if (excluded.has(field.reason) || !(api || field.required || game || field.sharedField || field.reason === 'FIELD_CONSTRAINT_INVALID')) continue;
            let reason;
            if (game && !Object.hasOwn(reasons, field.reason)) reason = gameDiagnostic(field.reason);
            if (api && field.reason === 'CURRENT_CHOICE_UNVERIFIED') {
                const labels = field.availableChoices?.map(item => item.label).filter(label => /^android-\d+$/.test(label));
                const hint = labels?.length ? '（' + labels.slice(0, 10).join('、') + '）' : '';
                reason = '已读到 Target API Level 候选' + hint + '，但无法确认当前选值';
            }
            add(field.reason, 'BUILDER_FIELD_UNAVAILABLE', platform.id, field.id || field.key, 'blocked', reason);
        }
    }
    const template = caseTemplate({ ...report.identity, adapter: 'creator' + report.identity.creatorVersion?.[0] });
    const purpose = key => Object.keys(template || {}).find(id => template[id].key === key) || key;
    for (const row of report.execution?.cases || []) {
        const platform = row.platform.platformId;
        const status = row.outcome === 'unknown' ? 'unknown' : 'blocked';
        for (const issue of row.diagnostics || []) {
            if (issue.status === 'retain') continue;
            for (const id of issue.targets || [issue.purpose || purpose(issue.field)])
                add(issue.reason, 'BUILDER_FIELD_BINDING_FAILED', platform, id, status);
        }
        for (const issue of row.configuration?.fieldIssues || []) {
            const label = stages[issue.stage];
            add('BUILDER_FIELD_' + issue.stage.toUpperCase().replaceAll('-', '_'), 'BUILDER_FIELD_FAILED',
                platform, purpose(issue.field), issue.actual === undefined && issue.stage !== 'validation' ? 'unknown' : status,
                label ? '请核对' + label + '阶段的字段值' : undefined);
        }
        if (row.reason && row.outcome !== 'not-run' && !row.diagnostics?.length)
            add(row.reason, 'BUILDER_EXECUTION_FAILED', platform, undefined, status);
    }
    for (const failed of report.categories || []) {
        if (failed.status === 'failed' && failed.reason !== report.error && !report.platforms?.some(row =>
            row.status === 'failed' && row.categoryId === failed.id && row.reason === failed.reason))
            add(failed.reason, 'BUILDER_CATEGORY_UNAVAILABLE', undefined, undefined, 'unknown');
    }
    const failures = new Set([report.error, report.tasks?.error, report.restoration?.reason, report.holdReason]);
    if (report.pageClosed) failures.add('OBSERVATION_PAGE_CLOSED');
    for (const failure of failures) if (failure && !report.platforms?.some(p => p.failureStage && p.reason === failure))
        add(failure, 'BUILDER_OBSERVATION_FAILED', undefined, undefined, 'unknown');
    return diagnostics;
}

module.exports = { builderDiagnostics };
