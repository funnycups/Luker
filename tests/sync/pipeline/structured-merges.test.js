import { describe, test, expect } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import extract from 'png-chunks-extract';
import PNGtext from 'png-chunk-text';

import encode from '../../../src/png/encode.js';
import { write as writeCard } from '../../../src/character-card-parser.js';
import { chooseChatId, mergeGroupDocuments, mergeCharacterCards } from '../../../src/sync/pipeline/bookkeeping-merge.js';
import { mergeImageMetadataDocuments } from '../../../src/sync/pipeline/image-metadata-merge.js';
import { serializeImageMetadataIndex } from '../../../src/image-metadata-index.js';
import { cleanupOrphanedMetadata, METADATA_CACHE_FILE } from '../../../src/endpoints/image-metadata.js';
import { mergeStatsDocuments } from '../../../src/sync/pipeline/stats-merge.js';
import { classifyStateIndexPath, mergeStateIndexDocument } from '../../../src/sync/pipeline/state-index-merge.js';
import { encodePresetRecordPath } from '../../../src/sync/preset-projection.js';
import { makeUserDirs } from '../_lib/user-dirs.js';

const SEED_PNG = fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../default/content/default_Seraphina.png'));

describe('group document merge', () => {
    const group = extra => ({ id: 'g1', name: 'Glade Watch', chat_id: 'gc1', chats: ['gc1'], date_last_chat: 100, ...extra });

    test('later date_last_chat wins and brings chat_id; ties keep ours; chats list preserves ours order', () => {
        expect(mergeGroupDocuments(group(), group({ chat_id: 'gc2', chats: ['gc1', 'gc2'], date_last_chat: 300 }), group({ date_last_chat: 200 })))
            .toEqual({ value: group({ chat_id: 'gc2', chats: ['gc1', 'gc2'], date_last_chat: 300 }), conflicted: false });
        expect(mergeGroupDocuments(group(), group({ date_last_chat: 200 }), group({ chat_id: 'gc3', chats: ['gc1', 'gc3'], date_last_chat: 300 })).value)
            .toMatchObject({ chat_id: 'gc3', date_last_chat: 300 });
        const chats = ['gc1', 'gc2', 'gc3'];
        expect(mergeGroupDocuments(group({ chats }), group({ chat_id: 'gc2', chats, date_last_chat: 300 }), group({ chat_id: 'gc3', chats, date_last_chat: 300 })).value.chat_id)
            .toBe('gc2');
        expect(mergeGroupDocuments(group({ chats: ['gc1', 'gc2'] }), group({ chats: ['gc1', 'gc4'] }), group({ chats: ['gc3', 'gc1', 'gc2'] })).value.chats)
            .toEqual(['gc1', 'gc4', 'gc3']);
    });

    test('handles one-sided edits, removals, conflicts, missing base, non-objects, and key order', () => {
        expect(mergeGroupDocuments(group({ fav: false }), group({ name: 'North Watch', fav: true }), group({ fav: true, date_last_chat: 150 })))
            .toEqual({ value: group({ name: 'North Watch', fav: true, date_last_chat: 150 }), conflicted: false });

        const removed = mergeGroupDocuments(group({ avatar_url: 'a.png' }), group(), group({ avatar_url: 'a.png', date_last_chat: 200 }));
        expect(removed.value).not.toHaveProperty('avatar_url');
        expect(removed.conflicted).toBe(false);

        expect(mergeGroupDocuments(group(), group({ name: 'Glade', date_last_chat: 200 }), group({ name: 'Watch', chat_id: 'gc5', chats: ['gc1', 'gc5'], date_last_chat: 300 })))
            .toEqual({ value: group({ name: 'Glade', chat_id: 'gc5', chats: ['gc1', 'gc5'], date_last_chat: 300 }), conflicted: true });

        expect(mergeGroupDocuments(null, group({ date_last_chat: 1 }), group({ date_last_chat: 2 })).conflicted).toBe(false);
        expect(mergeGroupDocuments(null, group({ name: 'A' }), group({ name: 'B' })).conflicted).toBe(true);
        expect(mergeGroupDocuments(group(), 'oops', group())).toBeNull();
        expect(mergeGroupDocuments(group(), group(), [1])).toBeNull();
        expect(Object.keys(mergeGroupDocuments({}, { b: 1, a: 1 }, { c: 1, a: 1, b: 1 }).value)).toEqual(['b', 'a', 'c']);
    });

    test('resolves date_added/create_date/chat_size, chat_id fallbacks, chooseChatId, non-numeric dates, and second-precision timestamps', () => {
        expect(mergeGroupDocuments(
            group(),
            group({ date_added: 20.5, create_date: '1970-01-01T00:00:00.020Z', chat_size: 400, date_last_chat: 300 }),
            group({ date_added: 10.25, create_date: '1970-01-01T00:00:00.010Z', chat_size: 300, date_last_chat: 200 }),
        )).toEqual({ value: group({ date_added: 10.25, create_date: '1970-01-01T00:00:00.010Z', chat_size: 400, date_last_chat: 300 }), conflicted: false });

        expect(mergeGroupDocuments(group({ chats: ['gc1', 'gc2'] }), group({ chats: ['gc1'], date_last_chat: 200 }), group({ chat_id: 'gc2', chats: ['gc1', 'gc2'], date_last_chat: 300 })).value)
            .toMatchObject({ chat_id: 'gc1', chats: ['gc1'] });
        expect(mergeGroupDocuments(
            group({ chats: ['gc1', 'gc2', 'gc3'] }),
            group({ chat_id: 'gc2', chats: ['gc1', 'gc2', 'gc4'], date_last_chat: 200 }),
            group({ chat_id: 'gc3', chats: ['gc1', 'gc3', 'gc5'], date_last_chat: 300 }),
        ).value).toMatchObject({ chats: ['gc1', 'gc4', 'gc5'], chat_id: 'gc5' });
        expect(mergeGroupDocuments(group({ chats: ['gc1'] }), group({ chats: [], chat_id: 'gc2', date_last_chat: 200 }), group({ chats: ['gc1'], chat_id: 'gc3', date_last_chat: 300 })).value)
            .toMatchObject({ chats: [], chat_id: 'gc3' });

        expect(chooseChatId(['b', 'a'], ['a', 'b'])).toBe('b');
        expect(chooseChatId(['x', 'a'], ['a', 'b'])).toBe('a');
        expect(chooseChatId(['x', undefined], ['a', 'b'])).toBe('b');
        expect(chooseChatId([undefined, 'x'], [])).toBe('x');

        const nonNumConflict = mergeGroupDocuments(group(), group({ date_last_chat: 'yesterday', chat_id: 'gc2', chats: ['gc1', 'gc2'] }), group({ date_last_chat: 300, chat_id: 'gc3', chats: ['gc1', 'gc2', 'gc3'] }));
        expect(nonNumConflict.conflicted).toBe(true);
        expect(nonNumConflict.value).toMatchObject({ date_last_chat: 'yesterday', chat_id: 'gc2' });
        expect(mergeGroupDocuments(group({ date_added: 'x' }), group({ date_added: 'x' }), group({ date_added: 5, create_date: 'c' })))
            .toEqual({ value: group({ date_added: 5, create_date: 'c' }), conflicted: false });

        const olderMs = 1_760_000_100_000;
        const newerSec = 1_760_000_200;
        const earlierMs = 1_750_000_000_000;
        const laterSec = 1_755_000_000;
        const norm = mergeGroupDocuments(
            group({ chats: ['gc1'] }),
            group({ chat_id: 'gc-old', chats: ['gc1', 'gc-old'], chat_size: 111, date_last_chat: olderMs, date_added: earlierMs, create_date: new Date(earlierMs).toISOString() }),
            group({ chat_id: 'gc-new', chats: ['gc1', 'gc-new'], chat_size: 222, date_last_chat: newerSec, date_added: laterSec, create_date: new Date(laterSec * 1000).toISOString() }),
        );
        expect(norm.conflicted).toBe(false);
        expect(norm.value).toMatchObject({ chat_id: 'gc-new', chat_size: 222, date_last_chat: newerSec * 1000, date_added: earlierMs, create_date: new Date(earlierMs).toISOString() });
    });
});

describe('character card merge', () => {
    const card = extra => ({ spec: 'chara_card_v3', spec_version: '3.0', name: 'Seraphina', data: { name: 'Seraphina', description: 'A guardian.', extensions: {} }, ...extra });
    const png = (value, image = SEED_PNG, options) => writeCard(image, JSON.stringify(value), options);
    const textChunksOf = bytes => extract(new Uint8Array(bytes)).filter(c => c.name === 'tEXt').map(c => PNGtext.decode(c.data));
    const cardOf = bytes => {
        const cardChunks = textChunksOf(bytes).filter(t => t.keyword === 'ccv3' || t.keyword === 'chara');
        expect(cardChunks.map(t => t.keyword)).toEqual(['ccv3']);
        return JSON.parse(Buffer.from(cardChunks[0].text, 'base64').toString('utf8'));
    };

    test('merges bookkeeping chat fields, timestamps, one-sided edits, and flags concurrent content conflicts', () => {
        const m1 = mergeCharacterCards(png(card()), png(card({ chat: 'Forest Path' })), png(card({ chat: 'River Ford' })));
        expect(m1.conflicted).toBe(false);
        expect(cardOf(m1.bytes)).toMatchObject({ name: 'Seraphina', chat: 'Forest Path' });

        const m2 = mergeCharacterCards(png(card({ chat: 'A' })), png(card({ chat: 'A', data: { name: 'Seraphina', description: 'Edited.', extensions: {} } })), png(card({ chat: 'B' })));
        expect(m2.conflicted).toBe(false);
        expect(cardOf(m2.bytes)).toMatchObject({ chat: 'B', data: { description: 'Edited.' } });

        const m3 = mergeCharacterCards(png(card()), png(card({ chat: 'A', date_last_chat: 1 })), png(card({ chat: 'B', date_last_chat: 2 })));
        expect(cardOf(m3.bytes)).toMatchObject({ chat: 'B', date_last_chat: 2 });

        const [base, oursB, theirsB] = [png(card()), png(card({ chat: 'A' })), png(card({ chat: 'B' }))];
        expect(Buffer.compare(mergeCharacterCards(base, oursB, theirsB).bytes, mergeCharacterCards(base, oursB, theirsB).bytes)).toBe(0);

        const edited = card({ chat: 'A', data: { name: 'Seraphina', description: 'Edited.', extensions: {} } });
        const m4 = mergeCharacterCards(png(card()), png(edited), png(card({ chat: 'B' })));
        expect(m4.conflicted).toBe(false);
        expect(cardOf(m4.bytes)).toEqual({ ...edited, chat: 'A' });

        const oursC = card({ chat: 'A', data: { name: 'Seraphina', description: 'Ours.', extensions: {} } });
        const conflict = mergeCharacterCards(png(card()), png(oursC), png(card({ chat: 'B', data: { name: 'Seraphina', description: 'Theirs.', extensions: {} } })));
        expect(conflict.conflicted).toBe(true);
        expect(cardOf(conflict.bytes)).toEqual(oursC);

        const nonNum = mergeCharacterCards(png(card()), png(card({ chat: 'A', date_last_chat: 'later' })), png(card({ chat: 'B', date_last_chat: 2 })));
        expect(nonNum.conflicted).toBe(true);
        expect(cardOf(nonNum.bytes)).toMatchObject({ chat: 'A', date_last_chat: 'later' });
        expect(mergeCharacterCards(png(card()), Buffer.from('not a png'), png(card()))).toBeNull();

        const norm = mergeCharacterCards(
            png(card()),
            png(card({ chat: 'Old Ms Chat', date_last_chat: 1_760_000_100_000 })),
            png(card({ chat: 'New Sec Chat', date_last_chat: 1_760_000_200 })),
        );
        expect(norm.conflicted).toBe(false);
        expect(cardOf(norm.bytes)).toMatchObject({ chat: 'New Sec Chat', date_last_chat: 1_760_000_200_000 });
    });

    test('handles image changes, legacy v2/v3-compat dual chunks, and divergent chara chunk rejection', () => {
        const variant = text => {
            const chunks = extract(new Uint8Array(SEED_PNG));
            chunks.splice(-1, 0, PNGtext.encode('Comment', text));
            return Buffer.from(encode(chunks));
        };
        const imgMerged = mergeCharacterCards(png(card()), png(card({ chat: 'A' })), png(card({ chat: 'B' }), variant('repainted')));
        expect(imgMerged.conflicted).toBe(false);
        expect(textChunksOf(imgMerged.bytes).filter(t => t.keyword === 'Comment').map(t => t.text)).toEqual(['repainted']);
        expect(cardOf(imgMerged.bytes).chat).toBe('A');
        expect(mergeCharacterCards(png(card()), png(card(), variant('a')), png(card(), variant('b'))).conflicted).toBe(true);

        const v2Fields = { name: 'Seraphina', description: 'A guardian.', personality: '', scenario: '', first_mes: '', mes_example: '', creator_notes: '', system_prompt: '', post_history_instructions: '', alternate_greetings: [], tags: [], creator: '', character_version: '', extensions: {} };
        const legacyBase = png({ spec: 'chara_card_v2', spec_version: '2.0', data: v2Fields }, SEED_PNG, { mode: 'v2' });
        const v3Ours = png({ spec: 'chara_card_v3', spec_version: '3.0', chat: 'Forest Path', data: v2Fields });
        const legacyTheirs = png({ spec: 'chara_card_v2', spec_version: '2.0', data: v2Fields }, SEED_PNG, { mode: 'v2' });
        const v2v3 = mergeCharacterCards(legacyBase, v3Ours, legacyTheirs);
        expect(v2v3.conflicted).toBe(false);
        expect(cardOf(v2v3.bytes)).toMatchObject({ spec: 'chara_card_v3', spec_version: '3.0', chat: 'Forest Path' });

        const baseCard = card({ data: { name: 'Seraphina', description: 'A guardian.', extensions: {}, group_only_greetings: ['Hello'] } });
        const compatMerged = mergeCharacterCards(png(baseCard), png({ ...baseCard, chat: 'A' }, SEED_PNG, { mode: 'v3-compat' }), png({ ...baseCard, chat: 'B', date_last_chat: 2 }));
        expect(compatMerged.conflicted).toBe(false);
        expect(cardOf(compatMerged.bytes)).toMatchObject({ chat: 'B', date_last_chat: 2, data: { group_only_greetings: ['Hello'] } });

        const badChunks = extract(new Uint8Array(png(card({ chat: 'A' }), SEED_PNG, { mode: 'v3-compat' })));
        const charaIdx = badChunks.findIndex(c => c.name === 'tEXt' && PNGtext.decode(c.data).keyword === 'chara');
        badChunks[charaIdx] = PNGtext.encode('chara', Buffer.from(JSON.stringify({ spec: 'chara_card_v2', spec_version: '2.0', data: { name: 'Seraphina', description: 'Edited only in chara.', extensions: {} } })).toString('base64'));
        const mismatched = Buffer.from(encode(badChunks));
        expect(mergeCharacterCards(png(card()), mismatched, png(card({ chat: 'B' })))).toBeNull();
        expect(mergeCharacterCards(png(card()), png(card({ chat: 'B' })), mismatched)).toBeNull();

        const staleChunks = extract(new Uint8Array(png(card({ chat: 'A' }))));
        staleChunks.splice(-1, 0, PNGtext.encode('chara', Buffer.from(JSON.stringify({ ...card({ chat: 'stale' }), spec: 'chara_card_v2', spec_version: '2.0' })).toString('base64')));
        const staleMerged = mergeCharacterCards(png(card()), Buffer.from(encode(staleChunks)), png(card({ chat: 'B' })));
        expect(staleMerged.conflicted).toBe(false);
        expect(cardOf(staleMerged.bytes).chat).toBe('A');
    });
});

describe('image-metadata.json merge & orphan cleanup', () => {
    const doc = (images = {}, folders = []) => ({ version: 2, images, folders });
    const img = (addedTimestamp, folderIds = []) => ({ addedTimestamp, folderIds });
    const folder = (id, name, thumbnailFile = '') => ({ id, name, thumbnailFile });

    test('unions images/folders, upgrades v1 sides, and serializes deterministically', () => {
        expect(mergeImageMetadataDocuments(
            null,
            doc({ 'backgrounds/__transparent.png': img(500), 'backgrounds/glade.png': img(700) }),
            doc({ 'backgrounds/__transparent.png': img(300), 'backgrounds/river.png': img(900) }),
        )).toEqual({
            conflicted: false,
            value: doc({ 'backgrounds/__transparent.png': img(300), 'backgrounds/glade.png': img(700), 'backgrounds/river.png': img(900) }),
        });

        const legacy = (hash, dominantColor, mtime, folderIds) => ({ hash, aspectRatio: 1, isAnimated: false, dominantColor, folderIds, addedTimestamp: 10, thumbnailResolution: 14400, mtime });
        expect(mergeImageMetadataDocuments(
            null,
            { version: 1, images: { 'backgrounds/a.png': legacy('h1', '#111111', 1, ['f1']) }, folders: [folder('f1', 'Dawn')] },
            { version: 1, images: { 'backgrounds/a.png': legacy('h2', '#222222', 2, []) }, folders: [folder('f1', 'Dawn')] },
        )).toEqual({ conflicted: false, value: doc({ 'backgrounds/a.png': img(10, ['f1']) }, [folder('f1', 'Dawn')]) });

        expect(mergeImageMetadataDocuments(
            doc({}, [folder('f1', 'Dawn')]),
            doc({}, [folder('f1', 'Dawn'), folder('f2', 'Dusk')]),
            doc({}, [folder('f3', 'Noon'), folder('f1', 'Dawn Skies', 'glade.png')]),
        )).toEqual({
            conflicted: false,
            value: doc({}, [folder('f1', 'Dawn Skies', 'glade.png'), folder('f2', 'Dusk'), folder('f3', 'Noon')]),
        });

        expect(mergeImageMetadataDocuments(null, 'oops', doc())).toBeNull();
        expect(mergeImageMetadataDocuments(null, doc(), [1])).toBeNull();

        const a = mergeImageMetadataDocuments(null, doc({ 'backgrounds/b.png': img(2), 'backgrounds/a.png': img(1) }), doc({ 'backgrounds/c.png': img(3) }));
        const b = mergeImageMetadataDocuments(null, doc({ 'backgrounds/a.png': img(1), 'backgrounds/b.png': img(2) }), doc({ 'backgrounds/c.png': img(3) }));
        expect(serializeImageMetadataIndex(a.value)).toBe(serializeImageMetadataIndex(b.value));
        expect(Object.keys(JSON.parse(serializeImageMetadataIndex(a.value)).images)).toEqual(['backgrounds/a.png', 'backgrounds/b.png', 'backgrounds/c.png']);
    });

    test('handles folder/image moves, deletions, and concurrent conflicts', () => {
        const f12 = [folder('f1', 'Dawn'), folder('f2', 'Dusk')];
        const f123 = [...f12, folder('f3', 'Noon')];
        expect(mergeImageMetadataDocuments(doc({}, [folder('f1', 'Dawn')]), doc({}, [folder('f1', 'Dusk')]), doc({}, [folder('f1', 'Noon')])))
            .toEqual({ conflicted: true, value: doc({}, [folder('f1', 'Dusk')]) });
        expect(mergeImageMetadataDocuments(doc({ 'backgrounds/a.png': img(1, ['f1']) }, f12), doc({ 'backgrounds/a.png': img(1, ['f1']) }, f12), doc({ 'backgrounds/a.png': img(1, ['f2']) }, f12)))
            .toEqual({ conflicted: false, value: doc({ 'backgrounds/a.png': img(1, ['f2']) }, f12) });
        expect(mergeImageMetadataDocuments(doc({ 'backgrounds/a.png': img(1, ['f1']) }, f123), doc({ 'backgrounds/a.png': img(1, ['f2']) }, f123), doc({ 'backgrounds/a.png': img(1, ['f3']) }, f123)))
            .toEqual({ conflicted: true, value: doc({ 'backgrounds/a.png': img(1, ['f2']) }, f123) });
        expect(mergeImageMetadataDocuments(doc({}, [folder('f1', 'Dawn')]), doc({ 'backgrounds/a.png': img(5, ['f1']) }, [folder('f1', 'Dawn')]), doc({ 'backgrounds/a.png': img(4) }, [folder('f1', 'Dawn')])))
            .toEqual({ conflicted: false, value: doc({ 'backgrounds/a.png': img(4, ['f1']) }, [folder('f1', 'Dawn')]) });

        expect(mergeImageMetadataDocuments(
            doc({ 'backgrounds/a.png': img(1, ['f1']) }, [folder('f1', 'Dawn')]),
            doc({ 'backgrounds/a.png': img(1) }, []),
            doc({ 'backgrounds/a.png': img(1, ['f1']), 'backgrounds/b.png': img(2, ['f1']) }, [folder('f1', 'Dawn')]),
        )).toEqual({ conflicted: false, value: doc({ 'backgrounds/a.png': img(1), 'backgrounds/b.png': img(2) }, []) });
        expect(mergeImageMetadataDocuments(doc({}, [folder('f1', 'Dawn')]), doc({}, []), doc({}, [folder('f1', 'Dusk')])).conflicted).toBe(true);

        const folders = [folder('f1', 'Dawn')];
        const base = doc({ 'backgrounds/a.png': img(1), 'backgrounds/b.png': img(2) }, folders);
        expect(mergeImageMetadataDocuments(base, doc({}, folders), doc({ 'backgrounds/a.png': img(1), 'backgrounds/b.png': img(2, ['f1']) }, folders)))
            .toEqual({ conflicted: true, value: doc({ 'backgrounds/b.png': img(2, ['f1']) }, folders) });
        expect(mergeImageMetadataDocuments(base, doc({}, folders), doc(base.images, folders)))
            .toEqual({ conflicted: false, value: doc({}, folders) });

        const addedBase = doc({ 'backgrounds/a.png': img(5) });
        expect(mergeImageMetadataDocuments(addedBase, doc({}), doc({ 'backgrounds/a.png': img(3) }))).toEqual({ conflicted: false, value: doc({}) });
        expect(mergeImageMetadataDocuments(addedBase, doc({ 'backgrounds/a.png': img(3) }), doc({}))).toEqual({ conflicted: false, value: doc({}) });
    });

    test('cleanup preserves an unreadable synced index while deleting local cache orphans', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-metadata-cleanup-'));
        try {
            const bytes = '{"folders":[{"name":"recoverable"}]';
            fs.writeFileSync(path.join(root, 'image-metadata.json'), bytes);
            fs.mkdirSync(path.join(root, 'thumbnails'));
            fs.writeFileSync(path.join(root, METADATA_CACHE_FILE), JSON.stringify({ images: { 'user/images/missing.png': { hash: 'local' } } }));
            await expect(cleanupOrphanedMetadata(root)).rejects.toMatchObject({ code: 'IMAGE_METADATA_PRESERVED' });
            expect(fs.readFileSync(path.join(root, 'image-metadata.json'), 'utf8')).toBe(bytes);
            expect(JSON.parse(fs.readFileSync(path.join(root, METADATA_CACHE_FILE), 'utf8')).images).toEqual({});
        } finally { fs.rmSync(root, { recursive: true, force: true }); }
    });
});

describe('stats.json merge', () => {
    const char = extra => ({
        total_gen_time: 10, user_word_count: 5, non_user_word_count: 7, user_msg_count: 1, non_user_msg_count: 1,
        total_swipe_count: 0, chat_size: 100, date_last_chat: 1000, date_first_chat: 500, ...extra,
    });

    test('merges counters/dates, handles additions/removals/non-objects, sorts keys, and protects prototype keys', () => {
        expect(mergeStatsDocuments(
            { Seraphina: char(), timestamp: 1 },
            { Seraphina: char({ user_word_count: 9, date_last_chat: 2000, date_first_chat: 0 }), timestamp: 5 },
            { Seraphina: char({ non_user_word_count: 30, date_last_chat: 1500, date_first_chat: 400 }), timestamp: 7 },
        )).toEqual({ timestamp: 7, Seraphina: char({ user_word_count: 9, non_user_word_count: 30, date_last_chat: 2000, date_first_chat: 400 }) });

        expect(mergeStatsDocuments({ timestamp: 1 }, { timestamp: 2, A: char() }, { timestamp: 3, B: char({ chat_size: 1 }) }))
            .toEqual({ timestamp: 3, A: char(), B: char({ chat_size: 1 }) });
        expect(mergeStatsDocuments({ timestamp: 1, A: char() }, { timestamp: 2 }, { timestamp: 3, A: char({ chat_size: 9 }) }))
            .toEqual({ timestamp: 3 });
        expect(mergeStatsDocuments(null, { A: char({ extra: 'o' }) }, { A: char({ extra: 't' }) }).A.extra).toBe('o');
        expect(mergeStatsDocuments(null, 'oops', { timestamp: 3, A: char() })).toEqual({ timestamp: 3, A: char() });
        expect(Object.keys(mergeStatsDocuments({}, { timestamp: 1, B: char() }, { A: char(), timestamp: 2 }))).toEqual(['A', 'B', 'timestamp']);

        // One device still stores the character under its avatar file name.
        expect(mergeStatsDocuments(
            { timestamp: 1, 'Alice.png': char({ user_msg_count: 5 }) },
            { timestamp: 2, Alice: char({ user_msg_count: 6, user_word_count: 30 }) },
            { timestamp: 3, 'Alice.png': char({ user_msg_count: 8 }), 'timestamp.png': char() },
        )).toEqual({ timestamp: 3, Alice: char({ user_msg_count: 8, user_word_count: 30 }), 'timestamp.png': char() });
        expect(mergeStatsDocuments({}, { 'Alice.png': char({ user_msg_count: 8 }) }, { Alice: char() })).toEqual({ Alice: char({ user_msg_count: 8 }) });
        expect(mergeStatsDocuments({ 'Alice.png': char() }, { Alice: char() }, {})).toEqual({});

        const ours = JSON.parse(`{"timestamp":2,"__proto__":${JSON.stringify(char())}}`);
        const protoMerged = mergeStatsDocuments({ timestamp: 1, constructor: char() }, ours, { timestamp: 3, constructor: char({ chat_size: 9 }) });
        expect(Object.keys(protoMerged)).toEqual(['__proto__', 'timestamp']);
        expect(Object.getPrototypeOf(protoMerged)).toBe(Object.prototype);
        expect(protoMerged.__proto__).toEqual(char());
    });
});

describe('state index & keyed collection merge', () => {
    test('classifies known global, character, and preset state index paths and ignores others', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'luker-state-classify-'));
        try {
            const dirs = makeUserDirs(root);
            expect(classifyStateIndexPath(dirs, 'states/workbench_sessions.json')).toBe('workbench-sessions');
            expect(classifyStateIndexPath(dirs, 'states/__luker_ai_turn_index.json')).toBe('ai-turn-index');
            expect(classifyStateIndexPath(dirs, 'states/sd_studio_sessions.json')).toBe('sd-studio-sessions');
            expect(classifyStateIndexPath(dirs, 'states/sd_character_profiles.json')).toBe('sd-character-profiles');
            expect(classifyStateIndexPath(dirs, 'states/workbench_config_backups.json')).toBe('workbench-config-backups');
            expect(classifyStateIndexPath(dirs, 'states/workbench_preset_packs.json')).toBe('workbench-preset-packs');

            expect(classifyStateIndexPath(dirs, 'characters/Seraphina.state.workbench_sessions.json')).toBe('workbench-sessions');
            expect(classifyStateIndexPath(dirs, 'characters/Seraphina.state.cardapp_studio_sessions.json')).toBe('cardapp-studio-sessions');

            expect(classifyStateIndexPath(dirs, 'OpenAI Settings/Default.luker-state.workbench_sessions.json')).toBe('workbench-sessions');
            const canonicalPresetState = encodePresetRecordPath(dirs, {
                kind: 'preset-state',
                dirKey: 'openAI_Settings',
                name: 'Name/With/Slash',
                namespace: 'workbench_sessions',
            });
            expect(classifyStateIndexPath(dirs, canonicalPresetState)).toBe('workbench-sessions');

            expect(classifyStateIndexPath(dirs, 'states/workbench_session_abc.json')).toBeNull();
            expect(classifyStateIndexPath(dirs, 'states/custom_plugin.json')).toBeNull();
            expect(classifyStateIndexPath(dirs, 'characters/Seraphina.state.memory_graph.json')).toBeNull();
            expect(classifyStateIndexPath(dirs, 'OpenAI Settings/Default.json')).toBeNull();
            expect(classifyStateIndexPath(dirs, 'chats/Seraphina/c1.luker-state.workbench_sessions.json')).toBeNull();
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('merges workbench and CardApp session indexes across disjoint adds, deletions, v1->v2 migrations, and inline conflicts', () => {
        const wbBase = { version: 2, sessions: [{ id: 's1', kind: 'ask', title: 'Base', createdAt: 1, updatedAt: 10 }] };
        const wbOurs = {
            version: 2,
            sessions: [
                { id: 's2', kind: 'ask', title: 'Ours new', createdAt: 2, updatedAt: 30 },
                { id: 's1', kind: 'ask', title: 'Base', createdAt: 1, updatedAt: 10 },
            ],
        };
        const wbTheirs = {
            version: 2,
            sessions: [
                { id: 's3', kind: 'ask', title: 'Theirs new', createdAt: 3, updatedAt: 40 },
                { id: 's1', kind: 'ask', title: 'Base updated', createdAt: 1, updatedAt: 25 },
            ],
        };
        expect(mergeStateIndexDocument('workbench-sessions', wbBase, wbOurs, wbTheirs)).toEqual({
            conflicted: false,
            value: {
                version: 2,
                sessions: [
                    { id: 's3', kind: 'ask', title: 'Theirs new', createdAt: 3, updatedAt: 40 },
                    { id: 's2', kind: 'ask', title: 'Ours new', createdAt: 2, updatedAt: 30 },
                    { id: 's1', kind: 'ask', title: 'Base updated', createdAt: 1, updatedAt: 25 },
                ],
            },
        });

        // One-sided deletion of an unchanged session drops it cleanly; concurrent v2 summary edit picks newer updatedAt without conflict.
        const wbDel = mergeStateIndexDocument(
            'workbench-sessions',
            wbBase,
            { version: 2, sessions: [] },
            { version: 2, sessions: [wbBase.sessions[0], { id: 's4', kind: 'ask', title: 'Added', createdAt: 4, updatedAt: 50 }] },
        );
        expect(wbDel).toEqual({
            conflicted: false,
            value: { version: 2, sessions: [{ id: 's4', kind: 'ask', title: 'Added', createdAt: 4, updatedAt: 50 }] },
        });
        const wbBothSummary = mergeStateIndexDocument(
            'workbench-sessions',
            wbBase,
            { version: 2, sessions: [{ id: 's1', kind: 'ask', title: 'Ours title', createdAt: 1, updatedAt: 15 }] },
            { version: 2, sessions: [{ id: 's1', kind: 'ask', title: 'Theirs title', createdAt: 1, updatedAt: 20 }] },
        );
        expect(wbBothSummary).toEqual({
            conflicted: false,
            value: { version: 2, sessions: [{ id: 's1', kind: 'ask', title: 'Theirs title', createdAt: 1, updatedAt: 20 }] },
        });

        // v1 inline -> v2 summary migration on one side with deletion on the other drops cleanly; concurrent inline body edits conflict.
        const v1Base = { version: 1, sessions: [{ id: 's1', kind: 'ask', title: 'Legacy', createdAt: 1, updatedAt: 10, turns: [{ role: 'user', text: 'hi' }] }] };
        const v1Migrated = { version: 2, sessions: [{ id: 's1', kind: 'ask', title: 'Legacy', createdAt: 1, updatedAt: 10 }] };
        expect(mergeStateIndexDocument('workbench-sessions', v1Base, v1Migrated, { version: 1, sessions: [] })).toEqual({
            conflicted: false,
            value: { version: 2, sessions: [] },
        });
        const v1InlineConflict = mergeStateIndexDocument(
            'workbench-sessions',
            v1Base,
            { version: 1, sessions: [{ id: 's1', kind: 'ask', title: 'Legacy', createdAt: 1, updatedAt: 15, turns: [{ role: 'user', text: 'ours' }] }] },
            { version: 1, sessions: [{ id: 's1', kind: 'ask', title: 'Legacy', createdAt: 1, updatedAt: 20, turns: [{ role: 'user', text: 'theirs' }] }] },
        );
        expect(v1InlineConflict.conflicted).toBe(true);
        expect(v1InlineConflict.value.sessions[0].turns[0].text).toBe('ours');

        // CardApp studio session index merges disjoint additions and v2 recency updates.
        const caBase = { version: 2, sessions: [{ id: 'c1', summary: 'Init', createdAt: 1, updatedAt: 10 }] };
        const caMerged = mergeStateIndexDocument(
            'cardapp-studio-sessions',
            caBase,
            { version: 2, sessions: [{ id: 'c1', summary: 'Init', createdAt: 1, updatedAt: 10 }, { id: 'c2', summary: 'Desk', createdAt: 2, updatedAt: 20 }] },
            { version: 2, sessions: [{ id: 'c1', summary: 'Updated', createdAt: 1, updatedAt: 30 }, { id: 'c3', summary: 'Phone', createdAt: 3, updatedAt: 25 }] },
        );
        expect(caMerged).toEqual({
            conflicted: false,
            value: {
                version: 2,
                sessions: [
                    { id: 'c1', summary: 'Updated', createdAt: 1, updatedAt: 30 },
                    { id: 'c3', summary: 'Phone', createdAt: 3, updatedAt: 25 },
                    { id: 'c2', summary: 'Desk', createdAt: 2, updatedAt: 20 },
                ],
            },
        });

        expect(mergeStateIndexDocument('workbench-sessions', null, { version: 2, sessions: ['bad'] }, wbOurs)).toBeNull();
    });

    test('merges AI turn index cleanly in oldest-first order without flagging eviction conflicts', () => {
        const t = (turnId, status, updatedAt) => ({ turnId, sessionId: 's1', status, updatedAt });
        const merged = mergeStateIndexDocument(
            'ai-turn-index',
            { version: 1, turns: [t('t0', 'finalized', '2026-10-01T00:00:00.000Z'), t('t1', 'running', '2026-10-01T00:01:00.000Z')] },
            { version: 1, turns: [t('t1', 'finalized', '2026-10-01T00:02:00.000Z'), t('t2', 'finalized', '2026-10-01T00:03:00.000Z')] },
            { version: 1, turns: [t('t0', 'undone', '2026-10-01T00:00:30.000Z'), t('t1', 'undone', '2026-10-01T00:05:00.000Z'), t('t3', 'finalized', '2026-10-01T00:04:00.000Z')] },
        );
        expect(merged).toEqual({
            conflicted: false,
            value: {
                version: 1,
                turns: [
                    t('t2', 'finalized', '2026-10-01T00:03:00.000Z'),
                    t('t3', 'finalized', '2026-10-01T00:04:00.000Z'),
                    t('t1', 'undone', '2026-10-01T00:05:00.000Z'),
                ],
            },
        });
    });

    test('merges keyed ID-map collections (sd_studio_sessions and sd_character_profiles) and flags same-ID divergence', () => {
        const sdMerged = mergeStateIndexDocument(
            'sd-studio-sessions',
            { version: 1, sessions: { a: { id: 'a', title: 'A0' } } },
            { version: 1, sessions: { a: { id: 'a', title: 'A1' }, b: { id: 'b', title: 'B' } } },
            { version: 1, sessions: { a: { id: 'a', title: 'A0' }, c: { id: 'c', title: 'C' } } },
        );
        expect(sdMerged).toEqual({
            conflicted: false,
            value: { version: 1, sessions: { a: { id: 'a', title: 'A1' }, b: { id: 'b', title: 'B' }, c: { id: 'c', title: 'C' } } },
        });

        const sdConflict = mergeStateIndexDocument(
            'sd-studio-sessions',
            { version: 1, sessions: { a: { id: 'a', title: 'A0' } } },
            { version: 1, sessions: { a: { id: 'a', title: 'Ours' }, b: { id: 'b', title: 'B' } } },
            { version: 1, sessions: { a: { id: 'a', title: 'Theirs' }, c: { id: 'c', title: 'C' } } },
        );
        expect(sdConflict).toEqual({
            conflicted: true,
            value: { version: 1, sessions: { a: { id: 'a', title: 'Ours' }, b: { id: 'b', title: 'B' }, c: { id: 'c', title: 'C' } } },
        });

        const profMerged = mergeStateIndexDocument(
            'sd-character-profiles',
            { version: 1, profiles: { Alice: { appearance: 'silver hair' } } },
            { version: 1, profiles: { Alice: { appearance: 'silver hair' }, Bob: { appearance: 'scarf' } } },
            { version: 1, profiles: { Alice: { appearance: 'gold eyes' } } },
        );
        expect(profMerged).toEqual({
            conflicted: false,
            value: { version: 1, profiles: { Alice: { appearance: 'gold eyes' }, Bob: { appearance: 'scarf' } } },
        });
        expect(mergeStateIndexDocument('sd-character-profiles', null, { version: 1, profiles: {} }, { version: 2, profiles: {} })).toBeNull();
    });

    test('merges ordered ID-map collections (config backups and preset packs) including activePackIds cleanup', () => {
        const backups = mergeStateIndexDocument(
            'workbench-config-backups',
            { version: 1, order: ['b1'], items: { b1: { id: 'b1', createdAt: '2026-10-01T00:00:00.000Z' } } },
            {
                version: 1,
                order: ['b2', 'b1'],
                items: {
                    b1: { id: 'b1', createdAt: '2026-10-01T00:00:00.000Z' },
                    b2: { id: 'b2', createdAt: '2026-10-02T00:00:00.000Z' },
                },
            },
            {
                version: 1,
                order: ['b3', 'b1'],
                items: {
                    b1: { id: 'b1', createdAt: '2026-10-01T00:00:00.000Z' },
                    b3: { id: 'b3', createdAt: '2026-10-03T00:00:00.000Z' },
                },
            },
        );
        expect(backups).toEqual({
            conflicted: false,
            value: {
                version: 1,
                order: ['b3', 'b2', 'b1'],
                items: {
                    b1: { id: 'b1', createdAt: '2026-10-01T00:00:00.000Z' },
                    b2: { id: 'b2', createdAt: '2026-10-02T00:00:00.000Z' },
                    b3: { id: 'b3', createdAt: '2026-10-03T00:00:00.000Z' },
                },
            },
        });

        const packs = mergeStateIndexDocument(
            'workbench-preset-packs',
            { version: 1, order: ['p1'], items: { p1: { id: 'p1', name: 'One' } }, activePackIds: { bundle: 'p1' } },
            { version: 1, order: ['p2'], items: { p2: { id: 'p2', name: 'Two' } }, activePackIds: { bundle: 'p2' } },
            { version: 1, order: ['p1', 'p3'], items: { p1: { id: 'p1', name: 'One' }, p3: { id: 'p3', name: 'Three' } }, activePackIds: { bundle: 'p1', sd: 'p3' } },
        );
        expect(packs).toEqual({
            conflicted: false,
            value: {
                version: 1,
                order: ['p2', 'p3'],
                items: { p2: { id: 'p2', name: 'Two' }, p3: { id: 'p3', name: 'Three' } },
                activePackIds: { bundle: 'p2', sd: 'p3' },
            },
        });

        // Removing the referenced active pack drops the dangling activePackIds pointer cleanly.
        const packsDroppedActive = mergeStateIndexDocument(
            'workbench-preset-packs',
            { version: 1, order: ['p1'], items: { p1: { id: 'p1', name: 'One' } }, activePackIds: { bundle: 'p1' } },
            { version: 1, order: [], items: {}, activePackIds: {} },
            { version: 1, order: ['p1', 'p2'], items: { p1: { id: 'p1', name: 'One' }, p2: { id: 'p2', name: 'Two' } }, activePackIds: { bundle: 'p1' } },
        );
        expect(packsDroppedActive).toEqual({
            conflicted: false,
            value: {
                version: 1,
                order: ['p2'],
                items: { p2: { id: 'p2', name: 'Two' } },
                activePackIds: {},
            },
        });
    });
});
