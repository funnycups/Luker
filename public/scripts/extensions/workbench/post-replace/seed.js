// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 FunnyCups (https://github.com/funnycups)
//
// Post-replace worldbook snapshot resolver & concise visible merge prompt
// builder for the unified Workbench AI Assistant. Full book payloads are staged
// under `/scratch/post-replace/` instead of stuffed into the chat prompt.

import { i18n, i18nFormat } from '../i18n.js';

export const POST_REPLACE_PREVIOUS_BOOK_PATH = '/scratch/post-replace/previous-book.json';
export const POST_REPLACE_INCOMING_BOOK_PATH = '/scratch/post-replace/incoming-book.json';
export const POST_REPLACE_CARD_DIFF_PATH = '/scratch/post-replace/card-diff.json';

const CHARACTER_DIFF_FIELDS = Object.freeze([
    'name',
    'description',
    'personality',
    'scenario',
    'first_mes',
    'mes_example',
    'creator_notes',
    'system_prompt',
    'post_history_instructions',
]);

async function loadLorebookData(context, bookName) {
    if (typeof context?.loadWorldInfo !== 'function' || !bookName) {
        return { entries: {} };
    }
    const data = await context.loadWorldInfo(bookName);
    if (data && typeof data === 'object') {
        if (!data.entries || typeof data.entries !== 'object') {
            data.entries = {};
        }
        return data;
    }
    return { entries: {} };
}

/**
 * Resolve the incoming card's authoritative world book data. Prefers the
 * embedded `data.character_book` via `convertCharacterBook`, falling back to
 * disk only when the card carries no embedded book.
 *
 * @param {object} context
 * @param {object|null} nextCharacter
 * @returns {Promise<{ entries: Record<string, object> }>}
 */
export async function resolvePostReplaceNextLorebookData(context, nextCharacter) {
    const liveCtx = context || globalThis.Luker?.getContext?.() || null;
    let nextLorebookData = { entries: {} };
    const embeddedBook = nextCharacter?.data?.character_book;
    const embeddedHasEntries = Boolean(
        embeddedBook
        && Array.isArray(embeddedBook.entries)
        && embeddedBook.entries.length > 0,
    );
    if (embeddedHasEntries && typeof liveCtx?.convertCharacterBook === 'function') {
        const converted = liveCtx.convertCharacterBook(JSON.parse(JSON.stringify(embeddedBook)));
        if (converted && typeof converted === 'object' && converted.entries) {
            nextLorebookData = { entries: converted.entries };
        }
    }
    const nextBookName = String(nextCharacter?.data?.extensions?.world || '').trim();
    if (!Object.keys(nextLorebookData.entries).length && nextBookName) {
        nextLorebookData = await loadLorebookData(liveCtx, nextBookName);
    }
    return nextLorebookData;
}

function readCardField(character, key) {
    if (!character || typeof character !== 'object') return '';
    const dataVal = character.data && typeof character.data === 'object' ? character.data[key] : undefined;
    const topVal = character[key];
    return String(dataVal ?? topVal ?? '');
}

/**
 * Compute changed character fields between previous and incoming cards.
 *
 * @param {object|null} prevCharacter
 * @param {object|null} nextCharacter
 * @returns {Record<string, { previous: string, incoming: string }>}
 */
export function buildCharacterFieldDiff(prevCharacter, nextCharacter) {
    if (!prevCharacter || !nextCharacter) return {};
    const diff = {};
    for (const key of CHARACTER_DIFF_FIELDS) {
        const prevVal = readCardField(prevCharacter, key);
        const nextVal = readCardField(nextCharacter, key);
        if (prevVal !== nextVal) {
            diff[key] = { previous: prevVal, incoming: nextVal };
        }
    }
    return diff;
}

/**
 * Build the structured JSON snapshots staged into `/scratch/post-replace/` and
 * the concise visible user prompt for unified Workbench Ask.
 *
 * @param {object} context
 * @param {object} detail
 */
export async function buildPostReplaceStagingBundle(context, detail) {
    const previousCharacter = detail?.previousCharacter && typeof detail.previousCharacter === 'object'
        ? detail.previousCharacter
        : null;
    const previousLorebookSnapshot = detail?.previousLorebookSnapshot && typeof detail.previousLorebookSnapshot === 'object'
        ? detail.previousLorebookSnapshot
        : null;
    const nextCharacter = detail?.character && typeof detail.character === 'object'
        ? detail.character
        : null;

    const prevBookName = String(
        previousLorebookSnapshot?.bookName
        || previousCharacter?.data?.extensions?.world
        || '',
    ).trim();
    const nextBookName = String(
        nextCharacter?.data?.extensions?.world
        || nextCharacter?.data?.character_book?.name
        || '',
    ).trim();
    const characterName = String(
        nextCharacter?.name
        || nextCharacter?.data?.name
        || previousCharacter?.name
        || '',
    ).trim();

    const prevEntries = previousLorebookSnapshot?.entries && typeof previousLorebookSnapshot.entries === 'object'
        ? previousLorebookSnapshot.entries
        : {};
    const nextLorebookData = await resolvePostReplaceNextLorebookData(context, nextCharacter);
    const nextEntries = nextLorebookData?.entries && typeof nextLorebookData.entries === 'object'
        ? nextLorebookData.entries
        : {};

    const cardDiff = buildCharacterFieldDiff(previousCharacter, nextCharacter);
    const hasCardDiff = Object.keys(cardDiff).length > 0;

    const files = [
        {
            path: POST_REPLACE_PREVIOUS_BOOK_PATH,
            content: JSON.stringify({
                bookName: prevBookName,
                entryCount: Object.keys(prevEntries).length,
                entries: prevEntries,
            }, null, 2),
        },
        {
            path: POST_REPLACE_INCOMING_BOOK_PATH,
            content: JSON.stringify({
                bookName: nextBookName,
                entryCount: Object.keys(nextEntries).length,
                entries: nextEntries,
            }, null, 2),
        },
    ];

    if (hasCardDiff) {
        files.push({
            path: POST_REPLACE_CARD_DIFF_PATH,
            content: JSON.stringify({
                characterName,
                previousBookName: prevBookName,
                incomingBookName: nextBookName,
                changedFields: cardDiff,
            }, null, 2),
        });
    }

    const promptLines = [
        characterName
            ? i18nFormat('I just replaced character card "${0}" with a new version and want to merge my previous world book customizations into the incoming version.', characterName)
            : i18n('I just replaced this character card with a new version and want to merge my previous world book customizations into the incoming version.'),
        i18nFormat('Previous world book (${0}) snapshot: `${1}`', prevBookName || i18n('(none)'), POST_REPLACE_PREVIOUS_BOOK_PATH),
        i18nFormat('Incoming world book (${0}) snapshot: `${1}`', nextBookName || i18n('(none)'), POST_REPLACE_INCOMING_BOOK_PATH),
    ];
    if (hasCardDiff) {
        promptLines.push(i18nFormat('Character card field changes: `${0}`', POST_REPLACE_CARD_DIFF_PATH));
    }
    promptLines.push(
        i18n('Please diff `/scratch/post-replace/previous-book.json` and `/scratch/post-replace/incoming-book.json` first, summarize what changed and which hand-edited entries from the previous book should be carried forward, and propose a concrete merge plan before editing the live world book or character card.'),
    );

    return {
        prevBookName,
        nextBookName,
        characterName,
        files,
        prompt: promptLines.join('\n'),
    };
}
