'use strict';

const { selectPlatformCard, bindFormPresentation } = require('../../core/configuration/form-observation');
const { schemaFormFields } = require('./field-applicability');

function navigationAdapter(root, input, api, { waitFor, visibleForm }) {
    const history = root.locator('.history-list-scroll').filter({ visible: true });
    const home = root.locator('.platform-card,.home-scroll,.home-scenario-coming-soon,.home-empty-platforms').filter({ visible: true });
    const back = root.locator('.builder-application-back').filter({ visible: true });
    const title = root.locator('.builder-application-back strong').filter({ visible: true });
    const navigation = async () => {
        const category = await api('read-category');
        const form = await visibleForm(root);
        if (form || await title.count()) return { route: 'form', category,
            title: await title.count() === 1 ? (await title.innerText()).trim() : undefined,
            rebuild: !!form && await form.getByRole('button', { name: /^(重新构建|Rebuild)$/i }).filter({ visible: true }).count() > 0 };
        if (await history.count() === 1) return { route: 'history', category };
        if (await home.count()) return { route: 'home', category };
        return { route: 'unknown', category };
    };
    const openCategory = async category => {
        let state = await navigation();
        if (state.route === 'form') {
            if (await back.count() !== 1) throw new Error('OBSERVATION_FORM_BACK_UNAVAILABLE');
            await input.authorize?.();
            await back.click();
            state = await waitFor(async () => {
                const observed = await navigation();
                return ['home', 'history'].includes(observed.route) && observed;
            });
        }
        // The host keeps the history page open when its active category is reselected.
        if (state.route === 'history' && state.category === category) {
            const other = input.catalog.categories.find(row => row.id !== category);
            if (!other) throw new Error('OBSERVATION_HISTORY_EXIT_UNAVAILABLE');
            await api('category', [other.id]);
            await waitFor(async () => {
                const observed = await navigation();
                return observed.category === other.id && observed.route === 'home';
            });
        }
        await api('category', [category]);
        await waitFor(async () => {
            const observed = await navigation();
            return observed.category === category && observed.route === 'home';
        });
    };
    const isForm = (state, card) => state.route === 'form' && state.title === card.label && state.category === card.category;
    return {
        root, navigation, openCategory, isForm,
        buildControl: frame => frame.locator('.configuration-build-buttons button[data-build-action="build"]')
            .filter({ visible: true, hasNotText: /^(重新构建|Rebuild)$/i }),
        platformId: entry => entry.id,
        async openForm(card, authorizeRead) {
            if (card.nativeEntry) await api('open-platform', [card.id]);
            else await selectPlatformCard(root, card.label, input.authorize, authorizeRead);
            await waitFor(async () => isForm(await navigation(), card));
        },
        bindForm(_page, _card, schema, fields) {
            return bindFormPresentation(schemaFormFields(schema, { fields: [] }), fields);
        },
        emptyReason: async () => await root.locator('.home-scenario-coming-soon').filter({ visible: true }).count() ? 'coming-soon' : 'no-cards',
        async restore(initial) {
            await openCategory(initial.category);
            if (initial.route === 'history') {
                await input.authorize?.();
                await root.getByRole('button', { name: /^(查看构建记录|View Build (History|Records))$/i }).filter({ visible: true }).click();
                await history.waitFor({ state: 'visible' });
            }
        },
    };
}

module.exports = { navigationAdapter };
