import { test, expect } from '../harness/frontend.js';
import { testSetup } from './frontent-test-utils.js';

const NAMESPACE = 'delete_chat_change';

test.describe('opening another chat while a changed message list is saved', () => {
    test.beforeEach(testSetup.awaitST);

    const actions = {
        'deleting messages': async page => {
            await page.evaluate(() => document.querySelector('#option_delete_mes').click());
            await page.locator('.mes[mesid="1"] .del_checkbox').waitFor({ state: 'visible' });
            await page.evaluate(() => {
                document.querySelector('.mes[mesid="1"]').click();
                document.querySelector('#dialogue_del_mes_ok').click();
            });
        },
        'copying a message': async page => {
            await page.evaluate(() => document.querySelector('.mes[mesid="0"] .mes_edit').click());
            await page.locator('.mes[mesid="0"] .edit_textarea').waitFor();
            await page.evaluate(() => document.querySelector('.mes[mesid="0"] .mes_edit_copy').click());
            await page.locator('dialog[open] .popup-button-ok').click();
        },
    };
    for (const [name, act] of Object.entries(actions)) {
        test(`${name} only removes the data of these messages in their own chat`, async ({ page }) => {
            const other = await createChat(page);
            const own = await createChat(page);
            const save = Promise.withResolvers();
            let isSaving = false;
            await page.route(/\/api\/chats\/(save|append|patch)$/, async route => {
                isSaving = true;
                await save.promise;
                await route.continue();
            });

            await act(page);
            await expect.poll(() => isSaving).toBe(true);
            const opened = openChat(page, other);
            await Promise.race([opened, page.getByRole('button', { name: 'Switch anyway' }).click()]); // not asked after a deletion
            await opened;
            save.resolve();

            await expect.poll(() => storedFloors(page, own)).toEqual([0]);
            expect(await storedFloors(page, other)).toEqual([0, 1, 2]);
        });
    }
});

/** Creates a character whose chat has three messages with data for each of them. */
async function createChat(page) {
    const avatar = await page.evaluate(async () => {
        const { getRequestHeaders, getCharacters } = SillyTavern.getContext();
        const body = new FormData();
        body.append('ch_name', `Delete test ${Date.now()}`);
        body.append('first_mes', 'Greeting');
        const response = await fetch('/api/characters/create', { method: 'POST', headers: getRequestHeaders({ omitContentType: true }), body });
        await getCharacters();
        return response.text();
    });
    await openChat(page, avatar);
    await page.evaluate(async (namespace) => {
        const { addOneMessage, chat, saveChatConditional } = await import('./script.js');
        for (const is_user of [true, false]) {
            const message = { name: 'Test', is_user, is_system: false, mes: 'Message', extra: {} };
            chat.push(message);
            await addOneMessage(message);
        }
        await saveChatConditional();
        globalThis.floorState ??= await SillyTavern.getContext().createFloorState({ namespace });
        for (const floor of chat.keys()) await globalThis.floorState.update(state => ({ ...state, [floor]: true }), { floor });
    }, NAMESPACE);
    return avatar;
}

function openChat(page, avatar) {
    return page.evaluate(avatar => {
        const { characters, selectCharacterById } = SillyTavern.getContext();
        return selectCharacterById(characters.findIndex(character => character.avatar === avatar));
    }, avatar);
}

function storedFloors(page, avatar) {
    return page.evaluate(async ([avatar, namespace]) => {
        const { characters, getChatState, invalidateChatStateCache } = SillyTavern.getContext();
        const target = { is_group: false, avatar_url: avatar, file_name: characters.find(character => character.avatar === avatar).chat };
        await invalidateChatStateCache({ target });
        const { state } = await getChatState(`${namespace}__floor_log`, { target });
        return state.commits.map(commit => commit.floor);
    }, [avatar, NAMESPACE]);
}
