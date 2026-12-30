import { createHash } from 'node:crypto';
import _ from 'lodash';

import { applyJsonPatch } from '../repositories/json-patch.js';
import { UnsafePatchPathError } from '../errors.js';
import { chatHeaderWithIntegrity } from './chat-record.js';

export const SETTINGS_ROOT_SECTION = '';
export const SETTINGS_EXT_SECTION = 'extension_settings';

const INDEXED_GEN_ID_MAX_CHARS = 128;

export function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Encodes an arbitrary generation-id string into a bounded ASCII token suitable
 * for indexed VARCHAR(128) columns on MySQL while remaining collision-resistant
 * for arbitrarily long identifiers. Callers still verify exact raw matches when
 * a hashed token is matched.
 *
 * @param {unknown} raw
 * @returns {string}
 */
export function encodeIndexedGenId(raw) {
    if (typeof raw !== 'string' || raw.length === 0) return '';
    if (raw.length <= INDEXED_GEN_ID_MAX_CHARS && !raw.startsWith('sha256:')) {
        return raw;
    }
    return `sha256:${createHash('sha256').update(raw, 'utf8').digest('hex')}`;
}

export function extractChatMessageGenId(message) {
    const raw = message?.extra?.gen_id;
    return typeof raw === 'string' && raw.length > 0 ? raw : '';
}

export function extractChatMessageLukerGenId(message) {
    const raw = message?.extra?.luker_generation_id;
    return typeof raw === 'string' ? raw.trim() : '';
}

/**
 * Splits a full chat record into its normalized header row and per-message rows.
 *
 * @param {{ header: object, body: unknown[], integrity?: string }} record
 * @returns {{
 *   headerObj: object,
 *   headerJson: string,
 *   messages: Array<{ seq: number, docJson: string, genId: string, lukerGenId: string, byteLen: number }>,
 *   messageCount: number,
 *   bodyBytes: number,
 * }}
 */
export function splitChatDocument(record) {
    const headerObj = chatHeaderWithIntegrity(record);
    const headerJson = JSON.stringify(headerObj);
    const body = Array.isArray(record?.body) ? record.body : [];
    const messages = new Array(body.length);
    let bodyBytes = 0;

    for (let seq = 0; seq < body.length; seq++) {
        const msg = body[seq];
        const docJson = JSON.stringify(msg);
        const byteLen = Buffer.byteLength(docJson, 'utf8');
        bodyBytes += byteLen;
        messages[seq] = {
            seq,
            docJson,
            genId: encodeIndexedGenId(extractChatMessageGenId(msg)),
            lukerGenId: encodeIndexedGenId(extractChatMessageLukerGenId(msg)),
            byteLen,
        };
    }

    return {
        headerObj,
        headerJson,
        messages,
        messageCount: body.length,
        bodyBytes,
    };
}

/**
 * Builds normalized row payloads for a slice of appended or updated messages
 * starting at `startSeq`.
 *
 * @param {unknown[]} messages
 * @param {number} startSeq
 * @returns {{ rows: Array<{ seq: number, docJson: string, genId: string, lukerGenId: string, byteLen: number }>, totalBytes: number }}
 */
export function buildChatMessageRows(messages, startSeq = 0) {
    const rows = new Array(messages.length);
    let totalBytes = 0;
    for (let i = 0; i < messages.length; i++) {
        const msg = messages[i];
        const docJson = JSON.stringify(msg);
        const byteLen = Buffer.byteLength(docJson, 'utf8');
        totalBytes += byteLen;
        rows[i] = {
            seq: startSeq + i,
            docJson,
            genId: encodeIndexedGenId(extractChatMessageGenId(msg)),
            lukerGenId: encodeIndexedGenId(extractChatMessageLukerGenId(msg)),
            byteLen,
        };
    }
    return { rows, totalBytes };
}

/**
 * Computes approximate JSONL UTF-8 byte size from header JSON length, sum of
 * message JSON byte lengths, and message count (one '\n' delimiter per message).
 * Matches `ChatRepo.getInfo` byteSize formula without loading message bodies.
 *
 * @param {string} headerJson
 * @param {number} bodyBytes
 * @param {number} messageCount
 * @returns {number}
 */
export function estimateChatJsonlBytes(headerJson, bodyBytes, messageCount) {
    const headerBytes = headerJson ? Buffer.byteLength(headerJson, 'utf8') : 0;
    if (!messageCount) return headerBytes;
    const newlines = messageCount; // header\nmsg0\nmsg1...
    return headerBytes + bodyBytes + newlines;
}

function decodePointerSegment(seg) {
    return seg.replace(/~1/g, '/').replace(/~0/g, '~');
}

export function parsePatchPointer(path) {
    if (typeof path !== 'string' || (path !== '' && !path.startsWith('/'))) {
        throw new UnsafePatchPathError(path);
    }
    if (path === '') return [];
    return path.split('/').slice(1).map(decodePointerSegment);
}

function parseArrayIndexToken(token, allowDash = false) {
    if (allowDash && token === '-') return { kind: 'dash' };
    if (/^(0|[1-9]\d*)$/.test(token)) {
        return { kind: 'index', index: Number(token) };
    }
    return null;
}

/**
 * Classifies a list of RFC 6902 operations over `{ header, body }` to determine
 * the minimal subset of `chat_messages` rows required for exact patch execution.
 *
 * Modes returned:
 * - `'header_only'`: zero ops reference `/body`; no message rows need reading or writing.
 * - `'in_place'`: body ops only read/mutate specific existing indices (no array shift or append).
 *   Note: `add /body/<idx>` where `idx < messageCount` is placed in `possibleIdempotentAddIndices`;
 *   if at runtime any such add does not equal the existing element, caller escalates to `suffix_from`.
 * - `'append_tail'`: body mutations only append sequentially at the tail (`/-` or `/<len>`),
 *   plus optional `test` ops on existing indices.
 * - `'suffix_from'`: structural array mutations (insert/remove/truncate) affect only
 *   `seq >= suffixStart` plus any `testIndices` below `suffixStart`.
 * - `'full'`: root or `/body` replacement/removal or non-numeric body indexing.
 *
 * @param {object[]} ops
 * @param {number} messageCount
 */
export function planChatDocumentPatch(ops, messageCount) {
    let touchesHeader = false;
    let touchesBody = false;
    const referencedIndices = new Set();
    const possibleIdempotentAddIndices = new Set();
    let hasBodyMutation = false;
    let hasTailAppend = false;
    let hasNonAppendMutation = false;
    let minStructuralSeq = Infinity;
    let simulatedLen = messageCount;

    for (const op of ops) {
        if (!op || typeof op !== 'object') {
            return { mode: 'full', touchesHeader: true, touchesBody: true };
        }
        const segs = parsePatchPointer(op.path);
        if (segs.length === 0) {
            return { mode: 'full', touchesHeader: true, touchesBody: true };
        }
        const root = segs[0];
        if (root === 'header') {
            touchesHeader = true;
            continue;
        }
        if (root !== 'body') {
            // Unknown top-level pointer on {header, body}: fall back to full applyJsonPatch
            // so validation/error behavior remains 100% identical.
            return { mode: 'full', touchesHeader: true, touchesBody: true };
        }

        touchesBody = true;
        if (segs.length === 1) {
            // Op targets `/body` directly (e.g. replace /body, test /body, remove /body)
            return { mode: 'full', touchesHeader: true, touchesBody: true };
        }

        const kind = op.op;
        const idxInfo = parseArrayIndexToken(segs[1], kind === 'add' && segs.length === 2);
        if (!idxInfo) {
            return { mode: 'full', touchesHeader: true, touchesBody: true };
        }

        if (segs.length > 2) {
            // Nested field op inside body[idx]: never changes array length.
            const idx = idxInfo.index;
            if (idx < messageCount) referencedIndices.add(idx);
            if (kind !== 'test') {
                hasBodyMutation = true;
                hasNonAppendMutation = true;
                if (idx >= messageCount) {
                    // Mutating an index appended earlier in the same batch: treat via suffix.
                    minStructuralSeq = Math.min(minStructuralSeq, messageCount);
                }
            }
            continue;
        }

        // segs.length === 2: op directly targets /body/<idx> or /body/-
        if (kind === 'test') {
            if (idxInfo.kind === 'index' && idxInfo.index < messageCount) {
                referencedIndices.add(idxInfo.index);
            } else {
                return { mode: 'full', touchesHeader: true, touchesBody: true };
            }
            continue;
        }

        if (kind === 'replace') {
            hasBodyMutation = true;
            hasNonAppendMutation = true;
            if (idxInfo.index < messageCount) {
                referencedIndices.add(idxInfo.index);
            } else {
                minStructuralSeq = Math.min(minStructuralSeq, messageCount);
            }
            continue;
        }

        if (kind === 'add') {
            hasBodyMutation = true;
            if (idxInfo.kind === 'dash' || idxInfo.index === simulatedLen) {
                hasTailAppend = true;
                simulatedLen += 1;
                continue;
            }
            if (idxInfo.index < messageCount) {
                // Might be rewritten to `test` by ChatRepo idempotency check; otherwise structural insert.
                referencedIndices.add(idxInfo.index);
                possibleIdempotentAddIndices.add(idxInfo.index);
                minStructuralSeq = Math.min(minStructuralSeq, idxInfo.index);
                continue;
            }
            // Out-of-bounds or mid-appended insert
            minStructuralSeq = Math.min(minStructuralSeq, Math.min(idxInfo.index, messageCount));
            hasNonAppendMutation = true;
            continue;
        }

        if (kind === 'remove') {
            hasBodyMutation = true;
            hasNonAppendMutation = true;
            if (idxInfo.index < simulatedLen) {
                minStructuralSeq = Math.min(minStructuralSeq, idxInfo.index);
                simulatedLen -= 1;
            } else {
                return { mode: 'full', touchesHeader: true, touchesBody: true };
            }
            continue;
        }

        // Unsupported op type: let full applyJsonPatch throw UnsupportedPatchOpError
        return { mode: 'full', touchesHeader: true, touchesBody: true };
    }

    if (!touchesBody) {
        return { mode: 'header_only', touchesHeader, touchesBody: false };
    }

    if (!hasBodyMutation) {
        return {
            mode: 'in_place',
            touchesHeader,
            touchesBody: true,
            indices: [...referencedIndices].sort((a, b) => a - b),
            possibleIdempotentAddIndices: [],
        };
    }

    if (hasTailAppend && !hasNonAppendMutation && minStructuralSeq === Infinity) {
        return {
            mode: 'append_tail',
            touchesHeader,
            touchesBody: true,
            testIndices: [...referencedIndices].sort((a, b) => a - b),
        };
    }

    if (minStructuralSeq === Infinity && !hasTailAppend) {
        return {
            mode: 'in_place',
            touchesHeader,
            touchesBody: true,
            indices: [...referencedIndices].sort((a, b) => a - b),
            possibleIdempotentAddIndices: [],
        };
    }

    if (possibleIdempotentAddIndices.size > 0 && !hasTailAppend && minStructuralSeq !== Infinity) {
        // Check whether every structural op was solely a potential idempotent add.
        const onlyPotentialIdempotentAdds = ops.every((op) => {
            const segs = parsePatchPointer(op.path);
            if (segs[0] !== 'body') return true;
            if (segs.length > 2) return true;
            if (op.op === 'test' || op.op === 'replace') return true;
            if (op.op === 'add') {
                const idxInfo = parseArrayIndexToken(segs[1], true);
                return idxInfo?.kind === 'index' && possibleIdempotentAddIndices.has(idxInfo.index);
            }
            return false;
        });
        if (onlyPotentialIdempotentAdds) {
            return {
                mode: 'in_place',
                touchesHeader,
                touchesBody: true,
                indices: [...referencedIndices].sort((a, b) => a - b),
                possibleIdempotentAddIndices: [...possibleIdempotentAddIndices].sort((a, b) => a - b),
                fallbackSuffixStart: minStructuralSeq,
            };
        }
    }

    const suffixStart = Math.max(0, Math.min(minStructuralSeq, messageCount));
    const preSuffixIndices = [...referencedIndices].filter((i) => i < suffixStart).sort((a, b) => a - b);
    return {
        mode: 'suffix_from',
        touchesHeader,
        touchesBody: true,
        suffixStart,
        preSuffixIndices,
    };
}

/**
 * Rewrites `/body/<idx>...` operations so indices `>= offset` shift down by `offset`,
 * enabling exact `applyJsonPatch` execution against a loaded suffix slice `[offset..end]`.
 * Pre-suffix indices (only `test` or nested in-place ops) are split out or handled separately.
 *
 * @param {object[]} ops
 * @param {number} offset
 */
export function rebaseBodyPatchOpsForSuffix(ops, offset) {
    if (offset === 0) return ops;
    return ops.map((op) => {
        const segs = parsePatchPointer(op.path);
        if (segs[0] !== 'body' || segs.length < 2) return op;
        const idxInfo = parseArrayIndexToken(segs[1], op.op === 'add' && segs.length === 2);
        if (!idxInfo || idxInfo.kind !== 'index') return op;
        const shifted = idxInfo.index - offset;
        if (shifted < 0) return op;
        const rest = segs.slice(2).map((s) => s.replace(/~/g, '~0').replace(/\//g, '~1'));
        const rebasedPath = rest.length > 0 ? `/body/${shifted}/${rest.join('/')}` : `/body/${shifted}`;
        return { ...op, path: rebasedPath };
    });
}

/**
 * Splits a settings root object into normalized rows without serializing values.
 * Values are borrowed from the source document and must not be mutated.
 *
 * Rules:
 * - Every top-level key other than `extension_settings` lives in `section = ''`.
 * - If `extension_settings` is a non-empty plain object, each child key lives in
 *   `section = 'extension_settings'` with `entryKey = childKey`.
 * - If `extension_settings` is an empty plain object `{}`, a sentinel row
 *   `(section = '', entryKey = 'extension_settings', doc = '{}')` preserves key presence.
 * - If `extension_settings` is not a plain object (null, array, primitive), it is
 *   stored directly in `(section = '', entryKey = 'extension_settings')`.
 *
 * @param {Record<string, unknown>} doc
 * @returns {Array<{ section: string, entryKey: string, doc: unknown }>}
 */
export function settingsValueRows(doc) {
    if (!isPlainObject(doc)) {
        return [];
    }
    const rows = [];
    for (const [key, value] of Object.entries(doc)) {
        if (value === undefined) continue;
        if (key === SETTINGS_EXT_SECTION && isPlainObject(value)) {
            const extEntries = Object.entries(value).filter(([, v]) => v !== undefined);
            if (extEntries.length === 0) {
                rows.push({
                    section: SETTINGS_ROOT_SECTION,
                    entryKey: SETTINGS_EXT_SECTION,
                    doc: {},
                });
            } else {
                for (const [extKey, extVal] of extEntries) {
                    rows.push({
                        section: SETTINGS_EXT_SECTION,
                        entryKey: extKey,
                        doc: extVal,
                    });
                }
            }
            continue;
        }
        rows.push({
            section: SETTINGS_ROOT_SECTION,
            entryKey: key,
            doc: value,
        });
    }
    return rows;
}

/** Materialize wire-format rows only for engines that store partitions separately. */
export function splitSettingsDocument(doc) {
    return settingsValueRows(doc).map(({ section, entryKey, doc: value }) => ({
        section, entryKey, docJson: JSON.stringify(value),
    }));
}

/**
 * Reassembles a settings root object from normalized `(section, entryKey, doc)` rows.
 * Expects each row's `doc` to already be a parsed JS value (never re-parses strings).
 *
 * @param {Array<{ section: string, entry_key?: string, entryKey?: string, doc: unknown }>} rows
 * @returns {Record<string, unknown>}
 */
export function assembleSettingsDocument(rows) {
    const out = {};
    let hasExtChildren = false;
    const extObj = {};

    for (const row of rows) {
        const section = row.section ?? SETTINGS_ROOT_SECTION;
        const key = row.entryKey ?? row.entry_key;
        const value = row.doc;
        if (section === SETTINGS_EXT_SECTION) {
            hasExtChildren = true;
            extObj[key] = value;
        } else {
            out[key] = value;
        }
    }

    if (hasExtChildren) {
        out[SETTINGS_EXT_SECTION] = extObj;
    }
    return out;
}

/**
 * Classifies RFC 6902 patch operations on settings into a minimal fetch & write plan.
 *
 * @param {object[]} ops
 * @returns {{
 *   mode: 'full' | 'partial',
 *   rootKeys: string[],
 *   extKeys: string[],
 *   loadAllExt: boolean,
 *   touchesWorldReferences: boolean,
 * }}
 */
export function planSettingsPatch(ops) {
    const rootKeys = new Set();
    const extKeys = new Set();
    let loadAllExt = false;
    let touchesWorldReferences = false;

    for (const op of ops) {
        if (!op || typeof op !== 'object') {
            return { mode: 'full', rootKeys: [], extKeys: [], loadAllExt: true, touchesWorldReferences: true };
        }
        const segs = parsePatchPointer(op.path);
        if (segs.length === 0) {
            return { mode: 'full', rootKeys: [], extKeys: [], loadAllExt: true, touchesWorldReferences: true };
        }
        const top = segs[0];
        if (top === 'world_info' || top === 'world_info_settings') {
            touchesWorldReferences = true;
        }
        if (top === SETTINGS_EXT_SECTION) {
            rootKeys.add(SETTINGS_EXT_SECTION);
            if (segs.length === 1) {
                loadAllExt = true;
            } else {
                extKeys.add(segs[1]);
            }
        } else {
            rootKeys.add(top);
        }
    }

    return {
        mode: 'partial',
        rootKeys: [...rootKeys],
        extKeys: [...extKeys],
        loadAllExt,
        touchesWorldReferences,
    };
}

/**
 * Applies RFC 6902 patch ops to a partially loaded settings subset and computes
 * the exact minimal set of `(section, entryKey)` upserts and deletes to apply.
 *
 * @param {object} loadedSubset Partial settings object containing all loaded root/ext keys
 * @param {object[]} ops
 * @param {{ rootKeys: string[], extKeys: string[], loadAllExt: boolean, hadAnyOtherExtKeys: boolean }} scope
 * @returns {{
 *   patchedSubset: object,
 *   upserts: Array<{ section: string, entryKey: string, docJson: string }>,
 *   deletes: Array<{ section: string, entryKey: string }>,
 *   deleteAllExtSection: boolean,
 * }}
 */
export function computePartialSettingsPatchDelta(loadedSubset, ops, {
    rootKeys,
    extKeys,
    loadAllExt,
    hadAnyOtherExtKeys,
}) {
    const before = _.cloneDeep(loadedSubset);
    const after = applyJsonPatch(before, ops);

    const upserts = [];
    const deletes = [];
    let deleteAllExtSection = false;

    const trackedRootKeys = new Set([...rootKeys, ...Object.keys(after)]);

    for (const key of trackedRootKeys) {
        if (key === SETTINGS_EXT_SECTION) continue;
        const hadBefore = Object.hasOwn(loadedSubset, key);
        const hasAfter = Object.hasOwn(after, key) && after[key] !== undefined;
        if (!hasAfter) {
            if (hadBefore) {
                deletes.push({ section: SETTINGS_ROOT_SECTION, entryKey: key });
            }
            continue;
        }
        if (!hadBefore || !_.isEqual(loadedSubset[key], after[key])) {
            upserts.push({
                section: SETTINGS_ROOT_SECTION,
                entryKey: key,
                docJson: JSON.stringify(after[key]),
            });
        }
    }

    const touchedExt = rootKeys.includes(SETTINGS_EXT_SECTION) || Object.hasOwn(after, SETTINGS_EXT_SECTION);
    if (touchedExt) {
        const beforeExt = loadedSubset[SETTINGS_EXT_SECTION];
        const hasAfterExt = Object.hasOwn(after, SETTINGS_EXT_SECTION) && after[SETTINGS_EXT_SECTION] !== undefined;
        const afterExt = hasAfterExt ? after[SETTINGS_EXT_SECTION] : undefined;

        if (!hasAfterExt) {
            // extension_settings removed completely
            deletes.push({ section: SETTINGS_ROOT_SECTION, entryKey: SETTINGS_EXT_SECTION });
            deleteAllExtSection = true;
        } else if (!isPlainObject(afterExt)) {
            // Replaced with non-plain-object (null, array, scalar)
            deleteAllExtSection = true;
            upserts.push({
                section: SETTINGS_ROOT_SECTION,
                entryKey: SETTINGS_EXT_SECTION,
                docJson: JSON.stringify(afterExt),
            });
        } else if (loadAllExt) {
            // Full extension_settings partition loaded: diff child keys cleanly.
            const prevChildren = isPlainObject(beforeExt) ? beforeExt : {};
            const nextEntries = Object.entries(afterExt).filter(([, v]) => v !== undefined);
            if (nextEntries.length === 0) {
                deleteAllExtSection = true;
                upserts.push({
                    section: SETTINGS_ROOT_SECTION,
                    entryKey: SETTINGS_EXT_SECTION,
                    docJson: '{}',
                });
            } else {
                // Remove sentinel row if present
                deletes.push({ section: SETTINGS_ROOT_SECTION, entryKey: SETTINGS_EXT_SECTION });
                const allChildKeys = new Set([...Object.keys(prevChildren), ...nextEntries.map(([k]) => k)]);
                for (const childKey of allChildKeys) {
                    const hadChild = Object.hasOwn(prevChildren, childKey);
                    const hasChild = Object.hasOwn(afterExt, childKey) && afterExt[childKey] !== undefined;
                    if (!hasChild) {
                        if (hadChild) deletes.push({ section: SETTINGS_EXT_SECTION, entryKey: childKey });
                    } else if (!hadChild || !_.isEqual(prevChildren[childKey], afterExt[childKey])) {
                        upserts.push({
                            section: SETTINGS_EXT_SECTION,
                            entryKey: childKey,
                            docJson: JSON.stringify(afterExt[childKey]),
                        });
                    }
                }
            }
        } else {
            // Only specific extKeys were loaded alongside any sentinel row.
            const prevChildren = isPlainObject(beforeExt) ? beforeExt : {};
            const candidateExtKeys = new Set([...extKeys, ...Object.keys(afterExt)]);
            let remainingLoadedChildren = 0;

            for (const childKey of candidateExtKeys) {
                const hadChild = Object.hasOwn(prevChildren, childKey);
                const hasChild = Object.hasOwn(afterExt, childKey) && afterExt[childKey] !== undefined;
                if (hasChild) remainingLoadedChildren += 1;
                if (!hasChild) {
                    if (hadChild) deletes.push({ section: SETTINGS_EXT_SECTION, entryKey: childKey });
                } else if (!hadChild || !_.isEqual(prevChildren[childKey], afterExt[childKey])) {
                    upserts.push({
                        section: SETTINGS_EXT_SECTION,
                        entryKey: childKey,
                        docJson: JSON.stringify(afterExt[childKey]),
                    });
                }
            }

            if (remainingLoadedChildren > 0 || hadAnyOtherExtKeys) {
                // Non-empty extension_settings object: ensure sentinel row is removed.
                deletes.push({ section: SETTINGS_ROOT_SECTION, entryKey: SETTINGS_EXT_SECTION });
            } else {
                // Became empty plain object {}: write sentinel row so key presence survives round-trip.
                upserts.push({
                    section: SETTINGS_ROOT_SECTION,
                    entryKey: SETTINGS_EXT_SECTION,
                    docJson: '{}',
                });
            }
        }
    }

    return {
        patchedSubset: after,
        upserts,
        deletes,
        deleteAllExtSection,
    };
}

/**
 * Splits a World Info document into top-level metadata (`metaDoc`, excluding `entries`)
 * and per-entry rows (`entryKey`, `docJson`).
 *
 * @param {Record<string, unknown>} doc
 * @returns {{ metaObj: Record<string, unknown>, metaJson: string, entries: Array<{ entryKey: string, docJson: string }> }}
 */
export function splitWorldDocument(doc) {
    const metaObj = {};
    const entries = [];
    let hasEntriesKey = false;
    if (isPlainObject(doc)) {
        for (const [key, value] of Object.entries(doc)) {
            if (value === undefined) continue;
            if (key === 'entries') {
                hasEntriesKey = true;
                if (isPlainObject(value)) {
                    for (const [entryKey, entryVal] of Object.entries(value)) {
                        if (entryVal === undefined) continue;
                        entries.push({ entryKey, docJson: JSON.stringify(entryVal) });
                    }
                } else {
                    // Legacy non-object entries (array/scalar/null), kept lossless for repair/sync paths
                    metaObj.__luker_legacy_entries = value;
                }
                continue;
            }
            metaObj[key] = value;
        }
        if (!hasEntriesKey) {
            metaObj.__luker_no_entries = true;
        }
    }
    return {
        metaObj,
        metaJson: JSON.stringify(metaObj),
        entries,
    };
}

/**
 * Reassembles a World Info document from parsed `metaDoc` and parsed `world_entries` rows.
 * Expects both `metaDoc` and each row's `doc` to already be parsed JS values.
 *
 * @param {unknown} metaDoc
 * @param {Array<{ entry_key?: string, entryKey?: string, doc: unknown }>} entryRows
 * @returns {Record<string, unknown>}
 */
export function assembleWorldDocument(metaDoc, entryRows) {
    const out = {};
    let hasLegacyEntries = false;
    let legacyEntries;
    let omitEntries = false;
    if (isPlainObject(metaDoc)) {
        for (const [key, value] of Object.entries(metaDoc)) {
            if (key === '__luker_legacy_entries') {
                hasLegacyEntries = true;
                legacyEntries = value;
                continue;
            }
            if (key === '__luker_no_entries') {
                omitEntries = value === true;
                continue;
            }
            out[key] = value;
        }
    }
    if (hasLegacyEntries && entryRows.length === 0) {
        out.entries = legacyEntries;
        return out;
    }
    if (omitEntries && entryRows.length === 0) {
        return out;
    }
    const entries = {};
    for (const row of entryRows) {
        const key = row.entryKey ?? row.entry_key;
        entries[key] = row.doc;
    }
    out.entries = entries;
    return out;
}

/**
 * Classifies RFC 6902 patch operations on a World Info document into a minimal
 * entry fetch plan.
 *
 * @param {object[]} ops
 * @returns {{ mode: 'full' | 'partial', entryKeys: string[], touchesMeta: boolean }}
 */
export function planWorldPatch(ops) {
    const entryKeys = new Set();
    let touchesMeta = false;

    for (const op of ops) {
        if (!op || typeof op !== 'object') {
            return { mode: 'full', entryKeys: [], touchesMeta: true };
        }
        const segs = parsePatchPointer(op.path);
        if (segs.length === 0) {
            return { mode: 'full', entryKeys: [], touchesMeta: true };
        }
        if (segs[0] === 'entries') {
            if (segs.length === 1) {
                return { mode: 'full', entryKeys: [], touchesMeta: true };
            }
            entryKeys.add(segs[1]);
        } else {
            touchesMeta = true;
        }
    }

    return {
        mode: 'partial',
        entryKeys: [...entryKeys],
        touchesMeta,
    };
}
