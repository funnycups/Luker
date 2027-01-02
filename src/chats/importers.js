import _ from 'lodash';

import { tryParse } from '../util.js';
import { ChatValidationError } from './errors.js';
import { createChatHeader, withEmbeddedIntegrity } from './transforms.js';

function importOobaChat(userName, characterName, jsonData) {
    const body = [];
    for (const arr of jsonData.data_visible) {
        if (!Array.isArray(arr)) {
            continue;
        }
        if (arr[0]) {
            body.push({
                name: userName,
                is_user: true,
                send_date: new Date().toISOString(),
                mes: arr[0],
                extra: {},
            });
        }
        if (arr[1]) {
            body.push({
                name: characterName,
                is_user: false,
                send_date: new Date().toISOString(),
                mes: arr[1],
                extra: {},
            });
        }
    }
    return [{ header: createChatHeader({}), body }];
}

function importAgnaiChat(userName, characterName, jsonData) {
    const body = [];
    for (const message of jsonData.messages) {
        const isUser = !!message?.userId;
        body.push({
            name: isUser ? userName : characterName,
            is_user: isUser,
            send_date: new Date().toISOString(),
            mes: message?.msg,
            extra: {},
        });
    }
    return [{ header: createChatHeader({}), body }];
}

function importCAIChat(userName, characterName, jsonData) {
    const histories = Array.isArray(jsonData.histories?.histories) ? jsonData.histories.histories : [];
    return histories.map((history) => {
        const msgs = Array.isArray(history?.msgs) ? history.msgs : [];
        return {
            header: createChatHeader({}),
            body: msgs.map((msg) => ({
                name: msg?.src?.is_human ? userName : characterName,
                is_user: Boolean(msg?.src?.is_human),
                send_date: new Date().toISOString(),
                mes: msg?.text,
                extra: {},
            })),
        };
    });
}

function importKoboldLiteChat(defaultUserName, defaultCharacterName, data) {
    const inputToken = '{{[INPUT]}}';
    const outputToken = '{{[OUTPUT]}}';
    const savedUser = String(data.savedsettings?.chatname ?? '');
    const userName = savedUser.trim() ? savedUser : defaultUserName;
    const savedCharacter = String(data.savedsettings?.chatopponent ?? '').split('||$||')[0];
    const characterName = savedCharacter.trim() ? savedCharacter : defaultCharacterName;

    function processKoboldMessage(msg) {
        const raw = String(msg ?? '');
        const isUser = raw.includes(inputToken);
        return {
            name: isUser ? userName : characterName,
            is_user: isUser,
            mes: raw.replaceAll(inputToken, '').replaceAll(outputToken, '').trim(),
            send_date: new Date().toISOString(),
            extra: {},
        };
    }

    const formattedMessages = (Array.isArray(data.actions) ? data.actions : []).map(processKoboldMessage);
    if (data.prompt) {
        formattedMessages.unshift(processKoboldMessage(data.prompt));
    }

    return [{ header: createChatHeader({}), body: formattedMessages }];
}

function importRisuChat(userName, characterName, jsonData) {
    const body = [];
    const messages = Array.isArray(jsonData.data?.message) ? jsonData.data.message : [];
    for (const message of messages) {
        const isUser = message?.role === 'user';
        body.push({
            name: message?.name ?? (isUser ? userName : characterName),
            is_user: isUser,
            send_date: new Date(Number(message?.time ?? Date.now())).toISOString(),
            mes: message?.data ?? '',
            extra: {},
        });
    }
    return [{ header: createChatHeader({}), body }];
}

function flattenChubLineData(lineData) {
    if (!_.isObjectLike(lineData)) {
        return lineData;
    }

    if (_.isObjectLike(lineData.mes) && typeof lineData.mes.message === 'string') {
        lineData.mes = lineData.mes.message;
    }

    if (Array.isArray(lineData.swipes)) {
        lineData.swipes = lineData.swipes.map(swipe => (typeof swipe?.message === 'string' ? swipe.message : swipe));
    }

    return lineData;
}

function parseJsonlLines(rawText) {
    if (typeof rawText !== 'string') {
        throw new ChatValidationError('invalid_jsonl_format', 400);
    }

    const lines = rawText.replace(/^\uFEFF/, '').split('\n').filter(line => line.trim().length > 0);
    if (lines.length === 0) {
        throw new ChatValidationError('invalid_jsonl_format', 400);
    }

    return lines.map((line) => {
        try {
            return JSON.parse(line);
        } catch {
            throw new ChatValidationError('invalid_jsonl_format', 400);
        }
    });
}

/**
 * Parses a JSON character chat export (KoboldLite, CAI, Ooba, Agnai, or Risu)
 * into normalized `{ header, body }` documents.
 * @param {string} userName
 * @param {string} characterName
 * @param {unknown} jsonData
 * @returns {Array<{ header: object, body: object[] }>}
 */
export function parseCharacterJsonImport(userName, characterName, jsonData) {
    if (!_.isObjectLike(jsonData) || Array.isArray(jsonData)) {
        throw new ChatValidationError('unsupported_json_format', 400);
    }

    if (_.isObjectLike(jsonData.savedsettings)) {
        return importKoboldLiteChat(userName, characterName, jsonData);
    }
    if (_.isObjectLike(jsonData.histories)) {
        return importCAIChat(userName, characterName, jsonData);
    }
    if (Array.isArray(jsonData.data_visible)) {
        return importOobaChat(userName, characterName, jsonData);
    }
    if (Array.isArray(jsonData.messages)) {
        return importAgnaiChat(userName, characterName, jsonData);
    }
    if (jsonData.type === 'risuChat') {
        return importRisuChat(userName, characterName, jsonData);
    }

    throw new ChatValidationError('unsupported_json_format', 400);
}

/**
 * Removes stored /inject filters from the metadata header of a JSONL chat file.
 * The injections themselves are kept; an imported chat starts without filters
 * until they are set again by running /inject in this installation.
 * @param {string} data JSONL chat file contents
 * @returns {string} Chat file contents without stored inject filters
 */
export function removeInjectFilters(data) {
    if (typeof data !== 'string') {
        return data;
    }
    const newlineIndex = data.indexOf('\n');
    const headerLine = newlineIndex === -1 ? data : data.slice(0, newlineIndex);
    const rest = newlineIndex === -1 ? '' : data.slice(newlineIndex);
    const header = tryParse(headerLine);
    const injects = header?.chat_metadata?.script_injects;

    if (!_.isPlainObject(injects)) {
        return data;
    }

    let changed = false;
    for (const inject of Object.values(injects)) {
        if (_.isPlainObject(inject) && Object.hasOwn(inject, 'filter')) {
            delete inject.filter;
            changed = true;
        }
    }

    return changed ? JSON.stringify(header) + rest : data;
}

/**
 * Parses a character JSONL import, preserving headerless messages and flattening
 * nested Chub `mes` / `swipes` payloads.
 * @param {string} userName
 * @param {string} characterName
 * @param {string} rawText
 * @returns {{ header: object, body: object[] }}
 */
export function parseCharacterJsonlImport(userName, characterName, rawText) {
    const cleanedText = typeof rawText === 'string'
        ? removeInjectFilters(rawText.replace(/^\uFEFF/, ''))
        : rawText;
    const parsedAll = parseJsonlLines(cleanedText);
    const parsedHeader = parsedAll[0];

    if (!_.isObjectLike(parsedHeader) || Array.isArray(parsedHeader)) {
        throw new ChatValidationError('invalid_jsonl_format', 400);
    }

    if (!(parsedHeader.user_name !== undefined
        || parsedHeader.character_name !== undefined
        || parsedHeader.name !== undefined
        || parsedHeader.chat_metadata !== undefined)) {
        throw new ChatValidationError('invalid_jsonl_format', 400);
    }

    const flattened = parsedAll.map(flattenChubLineData);
    // A legacy header can have a name, but it does not carry a message.
    if (typeof flattened[0].mes === 'string'
        && !Object.hasOwn(parsedHeader, 'chat_metadata')
        && !Object.hasOwn(parsedHeader, 'user_name')
        && !Object.hasOwn(parsedHeader, 'character_name')) {
        return { header: createChatHeader({}), body: flattened };
    }
    return {
        header: flattened[0],
        body: flattened.slice(1),
    };
}

/**
 * Parses a group JSONL import, synthesizing an empty header when line 1 does not
 * carry header-identifying keys.
 * @param {string} rawText
 * @returns {{ header: object, body: object[] }}
 */
export function parseGroupJsonlImport(rawText) {
    const cleanedText = typeof rawText === 'string'
        ? removeInjectFilters(rawText.replace(/^\uFEFF/, ''))
        : rawText;
    const parsed = parseJsonlLines(cleanedText);
    const looksLikeHeader = _.isObjectLike(parsed[0]) && !Array.isArray(parsed[0]) && (
        Object.hasOwn(parsed[0], 'chat_metadata')
        || Object.hasOwn(parsed[0], 'user_name')
        || Object.hasOwn(parsed[0], 'character_name')
    );

    const header = looksLikeHeader ? parsed[0] : createChatHeader({});
    const body = looksLikeHeader ? parsed.slice(1) : parsed;
    return { header, body };
}

/**
 * Formats a chat record for download as JSONL or plain text.
 * @param {{ header?: object, body?: object[], integrity?: string }} chat
 * @param {string} format `'jsonl'` or plain text
 * @returns {{ contentType: string, content: string }}
 */
export function formatChatExport(chat, format) {
    if (format === 'jsonl') {
        const lines = withEmbeddedIntegrity(chat).map(entry => JSON.stringify(entry));
        return {
            contentType: 'application/x-ndjson; charset=utf-8',
            content: `${lines.join('\n')}\n`,
        };
    }

    let buffer = '';
    for (const data of (chat?.body ?? [])) {
        if (data?.is_system) {
            continue;
        }
        if (!data?.mes) {
            continue;
        }
        const message = String(data?.extra?.display_text || data?.mes || '').replace(/\r?\n/g, '\n');
        buffer += `${data.name}: ${message}\n\n`;
    }

    return {
        contentType: 'text/plain; charset=utf-8',
        content: buffer,
    };
}
