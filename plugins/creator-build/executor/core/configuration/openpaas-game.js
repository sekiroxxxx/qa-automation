'use strict';

const { UiError } = require('../execution/case-errors');
const { withChoiceMenu } = require('./choice-menu');

const platformGameKey = platform => 'packages.' + platform + '.appid';
const gameKey = platformGameKey('openpaas');
const gameMessages = {
    FIELD_OWNER_QUERY_FAILED: 'Builder 查询 AppID 插件归属失败',
    FIELD_CONTROL_UNSUPPORTED: 'AppID 控件类型不支持选择已有游戏',
    FIELD_CONTROL_UNVERIFIED: '无法唯一定位 AppID 控件',
    FIELD_SCHEMA_UNAVAILABLE: '无法核验 AppID 的字段声明',
    FIELD_BINDING_UNVERIFIED: '无法核验 AppID 的目标平台和控件归属',
    FIELD_BINDING_AMBIGUOUS: 'AppID 对应多个控件',
    FIELD_GAME_CONTROL_UNVERIFIED: 'AppID 没有可核验的游戏选择控件',
    FIELD_PRESENTATION_UNVERIFIED: '尚未找到 AppID 控件',
    FIELD_NOT_EDITABLE: 'AppID 控件当前不可编辑',
    OPENPAAS_GAME_AMBIGUOUS: '游戏列表存在重复的游戏 ID',
    OBSERVED_CHOICES_INVALID: '游戏列表格式异常或存在重复 ID',
    FIELD_CHOICES_CREDENTIAL_MISSING: 'Creator 当前会话缺少 SUD 登录凭据',
    FIELD_CHOICES_AUTH_FAILED: '游戏服务鉴权失败，请检查 Creator 登录状态',
    FIELD_CHOICES_FORBIDDEN: '游戏服务拒绝访问，请检查账号权限',
    FIELD_CHOICES_NETWORK_ERROR: '连接游戏服务失败或请求超时',
    FIELD_CHOICES_SERVICE_ERROR: '游戏服务返回错误',
    FIELD_CHOICES_EMPTY: '游戏服务已返回，当前没有可选游戏',
    FIELD_CHOICES_LOADING_TIMEOUT: '等待游戏列表加载超时',
    FIELD_CHOICES_UNCONFIRMED: '尚无法确认游戏列表是否加载完成',
};

function gameDiagnostic(reason) {
    const message = gameMessages[reason] || '游戏候选未就绪';
    const code = /^[A-Z][A-Z0-9_]+$/.test(reason) ? reason : 'FIELD_CHOICES_READ_FAILED';
    return 'OpenPaaS ' + message + '（' + code + '）';
}
// The built-in form renders existing games as "ID (name)" and actions as text.
const gameId = label => /^(\d+)\s+[(（](.+)[)）]$/u.exec(label)?.[1];

function gameChoices(options) {
    const choices = options.flatMap(option => {
        const value = option.enabled && gameId(option.label);
        return value ? [{ ...option, value }] : [];
    });
    if (new Set(choices.map(choice => choice.value)).size !== choices.length) {
        throw new UiError('OPENPAAS_GAME_AMBIGUOUS', 'OpenPaaS game IDs are ambiguous in this menu');
    }
    return choices;
}

async function selectedGame(control) {
    return gameId((await control.innerText()).trim()) || '';
}

async function readOpenPaasGames(control, frame, authorize, key = gameKey) {
    return withChoiceMenu(control, frame, key, ({ selected: label, options }) => {
        const selected = gameId(label) || '';
        const choices = gameChoices(options);
        if (!choices.length) throw new UiError('FIELD_CHOICES_UNCONFIRMED', 'The Builder menu has no selectable games or confirmed list state');
        const current = choices.find(choice => choice.value === selected);
        return { selected, choices: current ? [current, ...choices.filter(choice => choice !== current)] : choices };
    }, authorize);
}

async function applyOpenPaasGame({ control, frame, value, wait, flush, authorize, beginWrite, key = gameKey,
    gameState, original }) {
    const page = frame.page();
    let accepted = false, inputPerformed = false;
    let stage = 'control', retain = false;
    const onMessage = message => {
        if (inputPerformed && message.text().startsWith('[builder-ui][portal][env][service-apply]')) accepted = true;
    };
    page.on('console', onMessage);
    try {
        const before = await gameState?.();
        if (gameState && (before?.state !== 'ready' || !before.contextId || !before.games.includes(value)))
            throw new UiError('OPENPAAS_GAME_UNAVAILABLE', 'The selected game is unavailable in the current form');
        await withChoiceMenu(control, frame, key, async ({ options, pick, selected }) => {
            const choices = gameChoices(options);
            const choice = choices.find(item => item.value === value);
            if (!choice) throw new UiError('OPENPAAS_GAME_UNAVAILABLE', 'The selected game is unavailable in the current Builder menu');
            const previous = gameId(selected);
            const selectable = choices.some(item => item.value === original);
            if (previous && previous !== original || selectable && !previous ||
                before && before.games.includes(original) !== selectable)
                throw new UiError('CASE_FIELD_CHANGED', 'The original game selection changed');
            retain = !selectable;
            await pick(choice.label, () => { beginWrite?.(); inputPerformed = true; });
        }, authorize);
        await wait(async () => {
            if (!accepted || await selectedGame(control) !== value || await control.getAttribute('aria-invalid') === 'true') return false;
            if (!gameState) return true;
            const current = await gameState();
            if (current.contextId !== before.contextId) throw new UiError('OBSERVATION_FORM_CHANGED', 'Game form changed');
            return current.state === 'ready' && current.applied === value && current.games.includes(value);
        }, trueValue => trueValue === true);
        stage = 'saved';
        await flush();
        return { retain, contextId: before?.contextId };
    } catch (error) {
        if (inputPerformed || error.choiceCleanupError || error.code === 'UI_CHOICE_MENU_ALREADY_OPEN') error.stopObservation = true;
        throw Object.assign(error, { inputPerformed, fieldStage: stage });
    } finally {
        page.off('console', onMessage);
    }
}

module.exports = { gameKey, platformGameKey, gameDiagnostic, selectedGame, readOpenPaasGames, applyOpenPaasGame };
