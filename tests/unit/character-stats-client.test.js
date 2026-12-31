import { afterEach, describe, expect, jest, test } from '@jest/globals';

const characters = [{ avatar: 'Alice.png', first_mes: 'Hi' }];
const popup = jest.fn();
jest.unstable_mockModule('../../public/script.js', () => ({
    characters,
    this_chid: 0,
    getCharacterFirstMessage: character => character.first_mes,
    getRequestHeaders: () => ({}),
}));
jest.unstable_mockModule('../../public/scripts/RossAscends-mods.js', () => ({ humanizeGenTime: String }));
jest.unstable_mockModule('../../public/scripts/popup.js', () => ({ callGenericPopup: popup, POPUP_TYPE: { TEXT: 1 } }));
jest.unstable_mockModule('../../public/scripts/power-user.js', () => ({ registerDebugFunction: jest.fn() }));
jest.unstable_mockModule('../../public/scripts/i18n.js', () => ({ t: String.raw, translate: text => text }));

const { characterStatsHandler, statMesProcess } = await import('../../public/scripts/stats.js');

function serveStats(initial) {
    const updates = [];
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
        if (url === '/api/stats/get') return Response.json(initial);
        if (url !== '/api/stats/update') throw new Error(`Unexpected request to ${url}`);
        updates.push(JSON.parse(options.body));
        return Response.json({});
    });
    return updates;
}

describe('character statistics', () => {
    afterEach(() => {
        jest.restoreAllMocks();
        popup.mockClear();
    });

    test('a first reply is included in the update even before the stats popup has been opened', async () => {
        const updates = serveStats({});
        await statMesProcess({ is_user: false, mes: 'A new reply' }, 'normal', characters, 0, '');
        expect(updates).toHaveLength(1);
        expect(updates[0]['Alice.png']).toMatchObject({ non_user_msg_count: 1, non_user_word_count: 3 });
    });

    test.each(['Alice', 'Alice.png'])('updates the existing %s entry without creating a second counter', async key => {
        const updates = serveStats({ [key]: { user_msg_count: 3, user_word_count: 6, total_gen_time: 0 } });
        await statMesProcess({ is_user: true, mes: 'Hello there' }, 'user', characters, 0, '');
        expect(Object.keys(updates[0])).toEqual([key]);
        expect(updates[0][key]).toMatchObject({ user_msg_count: 4, user_word_count: 8 });
    });

    test('keeps the existing avatar entry when both forms of the key are present', async () => {
        const updates = serveStats({
            Alice: { user_msg_count: 7 },
            'Alice.png': { user_msg_count: 1, user_word_count: 3, total_gen_time: 0 },
        });
        await statMesProcess({ is_user: true, mes: 'Hello' }, 'user', characters, 0, '');
        expect(updates[0].Alice.user_msg_count).toBe(7);
        expect(updates[0]['Alice.png'].user_msg_count).toBe(2);
    });

    test('a character named timestamp does not overwrite the document timestamp', async () => {
        const updates = serveStats({ timestamp: 123 });
        await statMesProcess({ is_user: true, mes: 'Hello' }, 'user', [{ avatar: 'timestamp.png' }], 0, '');
        expect(updates[0].timestamp).toBe(123);
        expect(updates[0]['timestamp.png'].user_msg_count).toBe(1);
    });

    test('opening the character report uses the counters rebuilt by the server', async () => {
        const updates = serveStats({ Alice: { user_msg_count: 17 } });
        await characterStatsHandler(characters, 0);
        expect(popup.mock.calls[0][0]).toContain('>17</div>');
        expect(updates).toEqual([]);
    });
});
