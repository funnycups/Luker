import { constants, isUtf8 } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import _ from 'lodash';
import sanitizeFilename from 'sanitize-filename';
import { sync as writeFileAtomic } from 'write-file-atomic';

import { buildSidecarFilename, SIDECAR_INFIX, SIDECAR_EXT } from './sidecar-naming.js';
import { PRESET_FOLDER_BY_API_ID } from '../repositories/preset-repo.js';
import { BUCKET_TO_DIR } from '../repositories/named-doc-repo.js';
import { assertSafeRepoNameShape } from '../name-validation.js';
import { normalizeLookupText } from '../../util.js';
import { getFileVersion } from '../file-version.js';
import { encodePresetRecordRelativePath, presetRecordIdentity } from '../preset-paths.js';
import { readPresetInventory, selectPresetEntry, readPresetEntry } from '../preset-inventory.js';
import { assertConfinedPath } from '../path-confinement.js';
import { assertDistinctFsDestinations } from '../path-identity.js';
import { ConflictError, InvalidArgumentError, NotFoundError, UnreadableResourceError } from '../errors.js';
import { chatHeaderWithIntegrity, normalizeChatTimestampMs, parseChatJson } from './chat-record.js';
import {
    SETTINGS_EXT_SECTION,
    SETTINGS_ROOT_SECTION,
    assembleSettingsDocument,
    assembleWorldDocument,
    extractChatMessageGenId,
    extractChatMessageLukerGenId,
    isPlainObject,
    settingsValueRows,
    splitWorldDocument,
} from './doc-partition.js';
import { STAGING_PREFIX } from '../../sync/staging.js';
import { invalidateCurrentJsonFile, readCurrentJsonFile, readCurrentJsonFileEntry } from './current-json-file.js';
import { jsonTypeOf } from './json-value.js';
import { ByteBoundedLruMap } from '../../util/byte-budget.js';
import { computeServerMemoryBudgets } from '../../util/memory-budget.js';
import { getNativeJsonEngine, mapNativeJsonlError } from '../../chats/jsonl-native.js';

export class FsTransaction {
    constructor({ directoriesByHandle }) {
        this._directoriesByHandle = directoriesByHandle;
        this._handlers = new Map();
        registerChatHandler(this);
        registerSettingsHandler(this);
        registerPresetHandler(this);
        registerWorldInfoHandler(this);
        registerNamedDocHandler(this);
        registerGroupHandler(this);
        registerStatsHandler(this);
    }

    _h(kind, method) {
        const h = this._handlers.get(kind);
        if (!h) throw new Error(`FsTransaction.${method}: unsupported kind ${kind}`);
        return h;
    }

    async getResource(key) {
        return this._h(key.kind, 'getResource').get(key);
    }

    async readResource(key) {
        return this._h(key.kind, 'readResource').read(key);
    }

    async putResource(key, record) {
        return this._h(key.kind, 'putResource').put(key, record);
    }

    async deleteResource(key, options) {
        return this._h(key.kind, 'deleteResource').delete(key, options);
    }

    async listResources(filter) {
        return this._h(filter.kind, 'listResources').list(filter);
    }

    async putResourceIfMatch(key, expectedIntegrity, record) {
        if (key.kind === 'chat' && expectedIntegrity === null) {
            return { updated: this._h('chat', 'putResourceIfMatch').put(key, record, { ifAbsent: true }) };
        }
        const existing = await this.getResource(key);
        if (expectedIntegrity === null) {
            if (existing !== null) return { updated: false };
        } else {
            if (existing === null) return { updated: false };
            if (existing.integrity !== expectedIntegrity) return { updated: false };
        }
        await this.putResource(key, record);
        return { updated: true };
    }

    async hasChatResource(chatKey) {
        return this._h(chatKey.kind, 'hasChatResource').has(chatKey);
    }

    async captureChatMove(key) {
        return this._h('chat', 'captureChatMove').captureMove(key);
    }

    async publishChatMove(key, snapshot) {
        return this._h('chat', 'publishChatMove').publishMove(key, snapshot);
    }

    async deleteChatMoveSource(snapshot) {
        return this._h('chat', 'deleteChatMoveSource').deleteMoveSource(snapshot);
    }

    async getChatState(chatKey, namespace, options) {
        return this._h(chatKey.kind, 'getChatState').getSidecar(chatKey, namespace, options);
    }

    async putChatState(chatKey, namespace, doc, options) {
        return this._h(chatKey.kind, 'putChatState').putSidecar(chatKey, namespace, doc, options);
    }

    async deleteChatState(chatKey, namespace) {
        return this._h(chatKey.kind, 'deleteChatState').deleteSidecar(chatKey, namespace);
    }

    async listChatStateNamespaces(chatKey) {
        return this._h(chatKey.kind, 'listChatStateNamespaces').listSidecarNamespaces(chatKey);
    }

    async getPresetState(presetKey, namespace) {
        return this._h(presetKey.kind, 'getPresetState').getPresetSidecar(presetKey, namespace);
    }

    async putPresetState(presetKey, namespace, doc) {
        return this._h(presetKey.kind, 'putPresetState').putPresetSidecar(presetKey, namespace, doc);
    }

    async deletePresetState(presetKey, namespace) {
        return this._h(presetKey.kind, 'deletePresetState').deletePresetSidecar(presetKey, namespace);
    }

    async listPresetStateNamespaces(presetKey) {
        return this._h(presetKey.kind, 'listPresetStateNamespaces').listPresetSidecarNamespaces(presetKey);
    }

    async listPresetStateRecords(filter) {
        return this._h('preset', 'listPresetStateRecords').listPresetStateRecords(filter);
    }
}

function registerChatHandler(tx) {
    const chatFilePath = (key) => {
        const dirs = tx._directoriesByHandle(key.handle);
        if (key.isGroup) {
            return path.join(dirs.groupChats, `${key.groupId ?? key.name}.jsonl`);
        }
        return path.join(dirs.chats, key.charDir, `${key.name}.jsonl`);
    };

    const sidecarPath = (key, ns) => {
        const file = chatFilePath(key);
        return path.join(path.dirname(file), buildSidecarFilename(path.basename(file, '.jsonl'), ns));
    };

    const confinedParent = (key, file) => assertConfinedPath({ boundary: tx._directoriesByHandle(key.handle).root, absolutePath: path.dirname(file) });
    const statEntry = (key, file) => {
        confinedParent(key, file);
        try { return fs.lstatSync(file); } catch (error) {
            if (error.code === 'ENOENT') return null;
            throw new Error(`Cannot inspect chat entry at ${file}: ${error.code}`);
        }
    };
    const readOwnedBytes = (key, file) => {
        const entry = statEntry(key, file);
        if (entry === null) return null;
        if (!entry.isFile()) throw new Error(`Unsafe chat entry at ${file}: expected a regular file without symbolic links`);
        let fd;
        try {
            fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
            const stat = fs.fstatSync(fd);
            if (!stat.isFile()) throw new Error('nonregular entry');
            const bytes = fs.readFileSync(fd);
            return { bytes, stat };
        } catch (error) {
            throw new Error(`Cannot read owned chat entry at ${file}: ${error.code ?? 'nonregular entry'}`);
        } finally {
            if (fd !== undefined) fs.closeSync(fd);
        }
    };
    const decodeOwned = (owned, file) => {
        if (owned.bytes.length > constants.MAX_STRING_LENGTH) {
            throw new UnreadableResourceError('chat', `Unreadable chat data at ${file}: exceeds maximum string length`);
        }
        if (!isUtf8(owned.bytes)) {
            throw new UnreadableResourceError('chat', `Unreadable chat data at ${file}: invalid UTF-8`);
        }
        return { raw: owned.bytes.toString('utf8'), bytes: owned.bytes, stat: owned.stat };
    };
    const readOwned = (key, file) => {
        const owned = readOwnedBytes(key, file);
        if (owned === null) return null;
        return decodeOwned(owned, file);
    };
    // Publish a complete owned file without replacing a late-arriving entry.
    const createOnly = (key, file, content, updatedAt, { requireEmptyState = false } = {}) => {
        confinedParent(key, file);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const temporary = path.join(path.dirname(file), `${STAGING_PREFIX}chat-create-${randomUUID()}`);
        let fd = fs.openSync(temporary, 'wx');
        let published = false;
        try {
            fs.writeFileSync(fd, content);
            fs.fsyncSync(fd);
            const openFd = fd;
            fd = undefined;
            fs.closeSync(openFd);
            if (typeof updatedAt === 'number' && Number.isFinite(updatedAt)) {
                const secs = normalizeChatTimestampMs(updatedAt) / 1000;
                fs.utimesSync(temporary, secs, secs);
            }
            // State writers and this publication are synchronous in the server.
            // Keep the complete namespace check, target absence check, and rename in one local epoch.
            if (requireEmptyState && listNamespaces(key).length > 0) return false;
            if (statEntry(key, file) !== null) return false;
            fs.renameSync(temporary, file);
            published = true;
            return true;
        } finally {
            try {
                if (fd !== undefined) fs.closeSync(fd);
            } finally {
                if (!published) fs.unlinkSync(temporary);
            }
        }
    };

    const listNamespaces = (key) => {
        const dir = path.dirname(chatFilePath(key));
        confinedParent(key, path.join(dir, 'entry'));
        let entries;
        try { entries = fs.readdirSync(dir); } catch (error) {
            if (error.code === 'ENOENT') return [];
            throw new Error(`Cannot list chat state at ${dir}: ${error.code}`);
        }
        const out = new Set();
        for (const entry of entries) {
            // Separator offsets propose namespaces without requiring literal base,
            // infix or suffix spelling. A selected directory entry owns a namespace;
            // independent hard links must not introduce aliases of another entry.
            for (let index = entry.indexOf('.'); index >= 0; index = entry.indexOf('.', index + 1)) {
                if (index + SIDECAR_INFIX.length > entry.length - SIDECAR_EXT.length) break;
                const namespace = entry.slice(index + SIDECAR_INFIX.length, -SIDECAR_EXT.length);
                const candidatePath = sidecarPath(key, namespace);
                let candidate;
                try { candidate = fs.lstatSync(candidatePath); } catch (error) {
                    // An unrepresentable proposed name cannot identify this entry.
                    if (error.code === 'ENOENT' || error.code === 'ENAMETOOLONG') continue;
                    throw new Error(`Cannot inspect chat state candidate at ${candidatePath}: ${error.code}`);
                }
                const actual = statEntry(key, path.join(dir, entry));
                if (actual && candidate.dev === actual.dev && candidate.ino === actual.ino) {
                    // Unsafe links remain inventoried for explicit read/occupancy
                    // refusal. Regular entries use native paths, not inode deduplication.
                    if (candidate.isSymbolicLink() || fs.realpathSync.native(candidatePath) === fs.realpathSync.native(path.join(dir, entry))) out.add(namespace);
                }
            }
        }
        return [...out];
    };

    const readParent = (key, preloadedOwned = null) => {
        const filePath = chatFilePath(key);
        const owned = preloadedOwned !== null ? decodeOwned(preloadedOwned, filePath) : readOwned(key, filePath);
        if (owned === null) return null;
        const { raw, stat } = owned;
        const lines = raw.split(/\r?\n/).filter((l) => l.length > 0);
        if (lines.length === 0) throw new UnreadableResourceError('chat', `Unreadable chat document at ${filePath}: empty file`);
        const header = parseChatJson(lines[0], `${filePath} line 1`);
        if (!header || typeof header !== 'object' || Array.isArray(header)) throw new UnreadableResourceError('chat', `Unreadable chat header at ${filePath} line 1: expected an object`);
        const body = [];
        for (const [index, line] of lines.slice(1).entries()) body.push(parseChatJson(line, `${filePath} line ${index + 2}`));
        return {
            owned,
            record: {
                key,
                header,
                body,
                integrity: header.chat_metadata?.integrity ?? '',
                updatedAt: normalizeChatTimestampMs(Math.floor(stat.mtimeMs)),
                createdAt: normalizeChatTimestampMs(Math.floor(stat.birthtimeMs || stat.ctimeMs)),
            },
        };
    };
    const assertChatKey = key => {
        if (key.isGroup) {
            assertSafeRepoNameShape(key.groupId ?? key.name, { field: 'chat.groupId', extension: '.jsonl' });
        } else {
            assertSafeRepoNameShape(key.charDir, { field: 'chat.charDir', extension: '' });
            assertSafeRepoNameShape(key.name, { field: 'chat.name', extension: '.jsonl' });
        }
    };
    const snapshots = new WeakMap();
    const sameOwned = (a, b) => b !== null && ['dev', 'ino', 'size', 'mtimeMs', 'ctimeMs', 'mode'].every(field => a.stat[field] === b.stat[field]) && a.bytes.equals(b.bytes);
    const assertSourceUnchanged = snapshot => {
        const changed = namespace => { throw new ConflictError('rename_source_changed', { ...snapshot.key, namespace }); };
        if (!sameOwned(snapshot.owned, readOwnedBytes(snapshot.key, chatFilePath(snapshot.key)))) changed();
        const namespaces = listNamespaces(snapshot.key).sort();
        if (namespaces.length !== snapshot.states.length || namespaces.some((ns, index) => ns !== snapshot.states[index].namespace)) changed();
        for (const state of snapshot.states) {
            if (!sameOwned(state.owned, readOwnedBytes(snapshot.key, sidecarPath(snapshot.key, state.namespace)))) changed(state.namespace);
        }
    };

    tx._handlers.set('chat', {
        has(key) { return statEntry(key, chatFilePath(key)) !== null; },
        get(key) { return readParent(key)?.record ?? null; },
        captureMove(key) {
            const selected = readParent(key);
            if (selected === null) return null;
            const states = listNamespaces(key).sort().map(namespace => {
                const file = sidecarPath(key, namespace), owned = readOwned(key, file);
                if (owned === null) throw new Error(`Cannot read enumerated chat state at ${file}: entry is missing`);
                return { namespace, owned, value: parseChatJson(owned.raw, file) };
            });
            const token = Object.freeze({});
            snapshots.set(token, { key: { ...key }, ...selected, states });
            return token;
        },
        async publishMove(key, token) {
            const snapshot = snapshots.get(token);
            assertChatKey(key);
            assertSourceUnchanged(snapshot);
            const destinations = [chatFilePath(key), ...snapshot.states.map(state => sidecarPath(key, state.namespace))];
            try {
                await assertDistinctFsDestinations({
                    boundary: tx._directoriesByHandle(key.handle).root,
                    destinations: destinations.map(absolutePath => ({ absolutePath, treePath: path.basename(absolutePath), logicalIdentity: absolutePath, kind: 'file' })),
                    operation: 'rename chat',
                });
            } catch (error) {
                if (error.code === 'SYNC_FS_ALIAS') throw new ConflictError('rename_target_exists', key);
                throw error;
            }
            assertSourceUnchanged(snapshot);
            if (!createOnly(key, chatFilePath(key), snapshot.owned.bytes, snapshot.record.updatedAt, { requireEmptyState: true })) return { updated: false };
            for (const state of snapshot.states) {
                if (!createOnly(key, sidecarPath(key, state.namespace), state.owned.bytes, state.owned.stat.mtimeMs)) throw new ConflictError('rename_target_exists', { ...key, namespace: state.namespace });
            }
            return { updated: true };
        },
        deleteMoveSource(token) {
            const snapshot = snapshots.get(token);
            // Inspection and captured-path deletion share one synchronous local epoch.
            assertSourceUnchanged(snapshot);
            for (const state of snapshot.states) fs.unlinkSync(sidecarPath(snapshot.key, state.namespace));
            fs.unlinkSync(chatFilePath(snapshot.key));
            snapshots.delete(token);
        },
        put(key, record, { ifAbsent = false } = {}) {
            assertChatKey(key);
            const filePath = chatFilePath(key);
            confinedParent(key, filePath);
            fs.mkdirSync(path.dirname(filePath), { recursive: true });
            const headerWithIntegrity = chatHeaderWithIntegrity(record);
            const lines = [JSON.stringify(headerWithIntegrity)];
            for (const msg of record.body) lines.push(JSON.stringify(msg));
            if (ifAbsent) return createOnly(key, filePath, lines.join('\n') + '\n', record.updatedAt, { requireEmptyState: true });
            writeFileAtomic(filePath, lines.join('\n') + '\n');
            // Restore the caller-supplied updatedAt as the file mtime so a
            // migration-time saveRaw doesn't reset every chat's "last edited"
            // to the migration moment. createdAt maps to birthtime on FS,
            // which most OSes don't expose for writing — chat.get falls back
            // to ctime there, and a migrated chat will report the migration
            // moment as createdAt. The user payload is unaffected.
            if (typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)) {
                const secs = normalizeChatTimestampMs(record.updatedAt) / 1000;
                try { fs.utimesSync(filePath, secs, secs); } catch { /* best-effort */ }
            }
        },
        delete(key) {
            const namespaces = listNamespaces(key);
            for (const ns of namespaces) {
                const sp = sidecarPath(key, ns);
                if (fs.existsSync(sp)) fs.unlinkSync(sp);
            }
            const filePath = chatFilePath(key);
            if (!fs.existsSync(filePath)) return false;
            fs.unlinkSync(filePath);
            return true;
        },
        list(filter) {
            const dirs = tx._directoriesByHandle(filter.handle);
            const out = [];

            // Walk per-character chats. Each subdirectory is one character's
            // chat folder; ".jsonl" files inside are individual chats. Honors
            // the optional filter.charDir filter; if absent, includes every
            // character.
            const walkCharacterChats = () => {
                if (!fs.existsSync(dirs.chats)) return;
                const charDirs = (typeof filter.charDir === 'string')
                    ? [filter.charDir]
                    : fs.readdirSync(dirs.chats);
                for (const charDir of charDirs) {
                    if (!charDir) continue;
                    const charDirPath = path.join(dirs.chats, charDir);
                    let st;
                    try { st = fs.statSync(charDirPath); } catch { continue; }
                    if (!st.isDirectory()) continue;
                    for (const entry of fs.readdirSync(charDirPath)) {
                        if (!entry.endsWith('.jsonl')) continue;
                        const name = entry.slice(0, -'.jsonl'.length);
                        const filePath = path.join(charDirPath, entry);
                        const fileStat = fs.statSync(filePath);
                        out.push({
                            key: { kind: 'chat', handle: filter.handle, charDir, name, isGroup: false },
                            header: undefined,
                            body: undefined,
                            integrity: undefined,
                            updatedAt: normalizeChatTimestampMs(Math.floor(fileStat.mtimeMs)),
                            createdAt: normalizeChatTimestampMs(Math.floor(fileStat.birthtimeMs || fileStat.ctimeMs)),
                        });
                    }
                }
            };

            // Walk group chats. The chat row's `groupId` is the file's base
            // name minus ".jsonl"; the on-disk file lives flat under
            // <groupChats>/. There is no per-group subdirectory.
            const walkGroupChats = () => {
                if (!fs.existsSync(dirs.groupChats)) return;
                for (const entry of fs.readdirSync(dirs.groupChats)) {
                    if (!entry.endsWith('.jsonl')) continue;
                    const name = entry.slice(0, -'.jsonl'.length);
                    const filePath = path.join(dirs.groupChats, entry);
                    let fileStat;
                    try { fileStat = fs.statSync(filePath); } catch { continue; }
                    out.push({
                        key: {
                            kind: 'chat',
                            handle: filter.handle,
                            charDir: '',
                            name,
                            isGroup: true,
                            // For group chats the on-disk filename IS the chatId,
                            // and in the FS engine that chatId doubles as the
                            // groupId-routing key. Surface it so callers can
                            // resolve group identity without a second read.
                            groupId: name,
                        },
                        header: undefined,
                        body: undefined,
                        integrity: undefined,
                        updatedAt: normalizeChatTimestampMs(Math.floor(fileStat.mtimeMs)),
                        createdAt: normalizeChatTimestampMs(Math.floor(fileStat.birthtimeMs || fileStat.ctimeMs)),
                    });
                }
            };

            // Branch by filter:
            //   isGroup=false       → only character chats
            //   isGroup=true        → only group chats
            //   isGroup=undefined   → both, character first (insertion order
            //                         not load-bearing; downstream sorts by
            //                         orderBy)
            //   groupId given       → only group chats matching that id
            //   charDir given       → only that character (forced isGroup=false)
            if (typeof filter.groupId === 'string') {
                if (filter.isGroup !== false && !(typeof filter.charDir === 'string' && filter.charDir !== '')) {
                    walkGroupChats();
                    for (let i = out.length - 1; i >= 0; i--) {
                        if (out[i].key.groupId !== filter.groupId) out.splice(i, 1);
                    }
                }
            } else if (filter.isGroup === true) {
                if (!(typeof filter.charDir === 'string' && filter.charDir !== '')) {
                    walkGroupChats();
                }
            } else if (filter.isGroup === false) {
                walkCharacterChats();
            } else if (typeof filter.charDir === 'string') {
                if (filter.charDir === '') {
                    walkGroupChats();
                } else {
                    walkCharacterChats();
                }
            } else {
                walkCharacterChats();
                walkGroupChats();
            }

            if (filter.orderBy === 'name') {
                out.sort((a, b) => (a.key.name < b.key.name ? -1 : (a.key.name > b.key.name ? 1 : 0)));
            } else {
                out.sort((a, b) => b.updatedAt - a.updatedAt);
            }
            if (typeof filter.limit === 'number') out.length = Math.min(out.length, filter.limit);
            return out;
        },
        getSidecar(key, ns, { required = false } = {}) {
            const sp = sidecarPath(key, ns);
            const owned = readOwned(key, sp);
            if (owned === null) {
                if (required) throw new Error(`Cannot read enumerated chat state at ${sp}: entry is missing`);
                return null;
            }
            return parseChatJson(owned.raw, sp);
        },
        putSidecar(key, ns, doc, { ifAbsent = false } = {}) {
            if (statEntry(key, chatFilePath(key)) === null) {
                throw new NotFoundError('chat', {
                    handle: key.handle,
                    charDir: key.charDir,
                    name: key.name,
                });
            }
            const sp = sidecarPath(key, ns);
            if (ifAbsent) {
                if (!createOnly(key, sp, JSON.stringify(doc))) throw new ConflictError('rename_target_exists', { ...key, namespace: ns });
                return;
            }
            fs.mkdirSync(path.dirname(sp), { recursive: true });
            writeFileAtomic(sp, JSON.stringify(doc));
        },
        deleteSidecar(key, ns) {
            const sp = sidecarPath(key, ns);
            if (!fs.existsSync(sp)) return false;
            fs.unlinkSync(sp);
            return true;
        },
        listSidecarNamespaces(key) {
            return listNamespaces(key);
        },
    });

    // Reads the chat file once, runs the native JSONL reader when available, and falls
    // back to JS parsing on the same preloaded buffer if simdjson rejects valid JS JSON
    // (such as unpaired surrogates, integers beyond 64 bits, or nesting deeper than 1024).
    const readWithNativeJsonl = (key, onMissing, readNative, readRecord) => {
        const filePath = chatFilePath(key);
        const owned = readOwnedBytes(key, filePath);
        if (!owned) return onMissing();
        const nativeJson = getNativeJsonEngine();
        if (nativeJson) {
            try {
                return readNative(nativeJson, owned, filePath);
            } catch (error) {
                if (error?.code !== 'LUKER_JSONL_PARSE_ERROR') {
                    throw mapNativeJsonlError(error, filePath) ?? error;
                }
            }
        }
        return readRecord(readParent(key, owned).record);
    };

    tx.getChatHeader = (key) => readWithNativeJsonl(
        key,
        () => null,
        (nativeJson, owned, filePath) => {
            const inspected = nativeJson.inspectJsonlBuffer(owned.bytes);
            const header = parseChatJson(inspected.headerJson, `${filePath} line 1`);
            return {
                key,
                header,
                integrity: header.chat_metadata?.integrity ?? '',
                messageCount: inspected.messageCount,
                bodyBytes: inspected.bodyBytes,
                updatedAt: normalizeChatTimestampMs(Math.floor(owned.stat.mtimeMs)),
                createdAt: normalizeChatTimestampMs(Math.floor(owned.stat.birthtimeMs || owned.stat.ctimeMs)),
            };
        },
        (record) => {
            let bodyBytes = 0;
            for (const msg of record.body) {
                bodyBytes += Buffer.byteLength(JSON.stringify(msg), 'utf8');
            }
            return {
                key,
                header: record.header,
                integrity: record.integrity,
                messageCount: record.body.length,
                bodyBytes,
                updatedAt: record.updatedAt,
                createdAt: record.createdAt,
            };
        },
    );

    tx.getChatInfo = (key) => readWithNativeJsonl(
        key,
        () => null,
        (nativeJson, owned, filePath) => {
            const inspected = nativeJson.inspectJsonlBuffer(owned.bytes);
            const header = parseChatJson(inspected.headerJson, `${filePath} line 1`);
            const lastMessage = inspected.lastMessageJson !== null
                ? parseChatJson(inspected.lastMessageJson, `${filePath} line ${inspected.messageCount + 1}`)
                : null;
            return {
                key,
                header,
                integrity: header.chat_metadata?.integrity ?? '',
                messageCount: inspected.messageCount,
                byteSize: inspected.serializedBytes,
                lastMessage,
                updatedAt: normalizeChatTimestampMs(Math.floor(owned.stat.mtimeMs)),
                createdAt: normalizeChatTimestampMs(Math.floor(owned.stat.birthtimeMs || owned.stat.ctimeMs)),
            };
        },
        (record) => {
            const body = Array.isArray(record.body) ? record.body : [];
            const headerLine = record.header ? JSON.stringify(record.header) : '';
            const bodyLines = body.map((m) => JSON.stringify(m)).join('\n');
            const serialized = bodyLines ? `${headerLine}\n${bodyLines}` : headerLine;
            return {
                key,
                header: record.header,
                integrity: record.integrity,
                messageCount: body.length,
                byteSize: Buffer.byteLength(serialized, 'utf8'),
                lastMessage: body.length > 0 ? body[body.length - 1] : null,
                updatedAt: record.updatedAt,
                createdAt: record.createdAt,
            };
        },
    );

    tx.getChatMessagesBySeq = (key, seqs) => {
        const out = new Map();
        if (!Array.isArray(seqs) || seqs.length === 0) return out;
        return readWithNativeJsonl(
            key,
            () => out,
            (nativeJson, owned, filePath) => {
                const validSeqs = seqs.filter((n) => Number.isInteger(n) && n >= 0);
                const items = nativeJson.readJsonlBySeqBuffer(owned.bytes, validSeqs);
                const bySeq = new Map();
                for (const item of items) {
                    bySeq.set(item.seq, item.json);
                }
                for (const seq of validSeqs) {
                    const rawJson = bySeq.get(seq);
                    if (rawJson !== undefined && !out.has(seq)) {
                        out.set(seq, parseChatJson(rawJson, `${filePath} line ${seq + 2}`));
                    }
                }
                return out;
            },
            (record) => {
                for (const seq of seqs) {
                    if (Number.isInteger(seq) && seq >= 0 && seq < record.body.length) {
                        out.set(seq, record.body[seq]);
                    }
                }
                return out;
            },
        );
    };

    tx.getChatMessagesRange = (key, fromSeq = 0) => readWithNativeJsonl(
        key,
        () => [],
        (nativeJson, owned, filePath) => {
            const start = Math.max(0, Number(fromSeq) || 0);
            const rawLines = nativeJson.readJsonlRangeBuffer(owned.bytes, start);
            const out = new Array(rawLines.length);
            for (let i = 0; i < rawLines.length; i++) {
                const seq = start + i;
                out[i] = { seq, doc: parseChatJson(rawLines[i], `${filePath} line ${seq + 2}`) };
            }
            return out;
        },
        (record) => {
            const start = Math.max(0, Number(fromSeq) || 0);
            const out = [];
            for (let seq = start; seq < record.body.length; seq++) {
                out.push({ seq, doc: record.body[seq] });
            }
            return out;
        },
    );

    tx.getLastChatMessage = (key) => readWithNativeJsonl(
        key,
        () => null,
        (nativeJson, owned, filePath) => {
            const inspected = nativeJson.inspectJsonlBuffer(owned.bytes);
            if (inspected.messageCount === 0 || inspected.lastMessageJson === null) {
                return null;
            }
            const seq = inspected.messageCount - 1;
            return {
                seq,
                doc: parseChatJson(inspected.lastMessageJson, `${filePath} line ${seq + 2}`),
            };
        },
        (record) => {
            if (record.body.length === 0) return null;
            const seq = record.body.length - 1;
            return { seq, doc: record.body[seq] };
        },
    );

    tx.findChatMessagesByGenIds = (key, { genIds = [], lukerGenIds = [] } = {}) => {
        const matchedGenIds = new Set();
        const matchedLukerGenIds = new Set();
        if (genIds.length === 0 && lukerGenIds.length === 0) {
            return { matchedGenIds, matchedLukerGenIds };
        }
        return readWithNativeJsonl(
            key,
            () => ({ matchedGenIds, matchedLukerGenIds }),
            (nativeJson, owned) => {
                const wantGen = genIds.filter((s) => typeof s === 'string' && s.length > 0);
                const wantLuker = lukerGenIds.filter((s) => typeof s === 'string' && s.length > 0);
                const res = nativeJson.findGenIdsBuffer(owned.bytes, wantGen, wantLuker);
                for (const gid of res.matchedGenIds) matchedGenIds.add(gid);
                for (const lgid of res.matchedLukerGenIds) matchedLukerGenIds.add(lgid);
                return { matchedGenIds, matchedLukerGenIds };
            },
            (record) => {
                const wantGen = new Set(genIds);
                const wantLuker = new Set(lukerGenIds);
                for (const msg of record.body) {
                    if (wantGen.size > 0) {
                        const gid = extractChatMessageGenId(msg);
                        if (gid && wantGen.has(gid)) matchedGenIds.add(gid);
                    }
                    if (wantLuker.size > 0) {
                        const lgid = extractChatMessageLukerGenId(msg);
                        if (lgid && wantLuker.has(lgid)) matchedLukerGenIds.add(lgid);
                    }
                }
                return { matchedGenIds, matchedLukerGenIds };
            },
        );
    };

    const assertFsExpectedIntegrity = (selected, expectedIntegrity) => {
        if (expectedIntegrity !== null && expectedIntegrity !== undefined
            && selected.record.integrity !== expectedIntegrity) {
            throw new ConflictError('integrity_mismatch', {
                expected: expectedIntegrity,
                actual: selected.record.integrity,
            });
        }
    };

    tx.appendChatMessages = (key, { header, integrity, messages, updatedAt, expectedIntegrity = null }) => {
        const selected = readParent(key);
        if (!selected) throw new NotFoundError('chat', key);
        assertFsExpectedIntegrity(selected, expectedIntegrity);
        const nextBody = selected.record.body.concat(messages);
        tx._handlers.get('chat').put(key, {
            header,
            body: nextBody,
            integrity,
            updatedAt,
            createdAt: selected.record.createdAt,
        });
    };

    tx.updateChatHeader = (key, { header, integrity, updatedAt, expectedIntegrity = null }) => {
        const selected = readParent(key);
        if (!selected) throw new NotFoundError('chat', key);
        assertFsExpectedIntegrity(selected, expectedIntegrity);
        tx._handlers.get('chat').put(key, {
            header,
            body: selected.record.body,
            integrity,
            updatedAt,
            createdAt: selected.record.createdAt,
        });
    };

    tx.applyChatMessageMutations = (key, { header, integrity, updatedAt, upserts = [], deleteFromSeq = null, expectedIntegrity = null }) => {
        const selected = readParent(key);
        if (!selected) throw new NotFoundError('chat', key);
        assertFsExpectedIntegrity(selected, expectedIntegrity);
        const nextBody = selected.record.body.slice();
        if (deleteFromSeq !== null && deleteFromSeq >= 0 && deleteFromSeq < nextBody.length) {
            nextBody.length = deleteFromSeq;
        }
        for (const { seq, doc } of upserts) {
            nextBody[seq] = doc;
        }
        tx._handlers.get('chat').put(key, {
            header,
            body: nextBody,
            integrity,
            updatedAt,
            createdAt: selected.record.createdAt,
        });
    };
}

function registerSettingsHandler(tx) {
    const filePath = (key) => path.join(tx._directoriesByHandle(key.handle).root, 'settings.json');
    // A partial patch reads its scope, awaits world-reference checks, then merges
    // the delta. Keep the parsed rows only in this transaction. Recheck the file
    // identity after the await and reload if the file has changed.
    let snapshot = null;
    const stampOf = (stat) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].join(':');
    function readRows(handle) {
        const fp = filePath({ handle });
        const stat = fs.statSync(fp, { bigint: true, throwIfNoEntry: false });
        if (!stat) {
            snapshot = null;
            return null;
        }
        if (snapshot?.fp === fp && snapshot.stamp === stampOf(stat)) return snapshot.rows;
        let fd;
        try {
            fd = fs.openSync(fp, 'r');
            const fdStat = fs.fstatSync(fd, { bigint: true });
            const doc = JSON.parse(fs.readFileSync(fd, 'utf8'));
            if (doc == null) {
                snapshot = null;
                return null;
            }
            const rows = settingsValueRows(doc);
            snapshot = { fp, stamp: stampOf(fdStat), rows };
            return rows;
        } catch (error) {
            if (error?.code === 'ENOENT') {
                snapshot = null;
                return null;
            }
            throw error;
        } finally {
            if (fd !== undefined) fs.closeSync(fd);
        }
    }
    tx._handlers.set('settings', {
        get(key) {
            const fp = filePath(key);
            if (!fs.existsSync(fp)) return null;
            return JSON.parse(fs.readFileSync(fp, 'utf-8'));
        },
        read(key) {
            const fp = filePath(key);
            let entry;
            try {
                entry = readCurrentJsonFileEntry(fp, { retainOversized: true });
            } catch (error) {
                if (error instanceof SyntaxError) {
                    return { exists: true, valid: false, detail: `Invalid settings JSON at ${fp}; restore or repair this file` };
                }
                throw error;
            }
            if (entry == null) return { exists: false };
            return { exists: true, valid: true, value: entry.value, cacheEntry: entry };
        },
        getResourceField(key, segments) {
            const fp = filePath(key);
            const entry = readCurrentJsonFileEntry(fp, { retainOversized: true });
            if (entry == null) {
                return { exists: false };
            }
            let current = entry.value;
            let parentType;
            for (const segment of segments) {
                if (current === null || typeof current !== 'object' || Array.isArray(current)
                    || !Object.prototype.hasOwnProperty.call(current, segment)) {
                    return { exists: false };
                }
                parentType = jsonTypeOf(current);
                current = current[segment];
            }
            return { exists: true, value: current, type: jsonTypeOf(current), parentType, cacheEntry: entry };
        },
        getResourceFieldType(key, segments) {
            const fp = filePath(key);
            const doc = readCurrentJsonFile(fp, { retainOversized: true });
            if (doc == null) {
                return { exists: false };
            }
            let current = doc;
            for (const segment of segments) {
                if (current === null || typeof current !== 'object' || Array.isArray(current)
                    || !Object.prototype.hasOwnProperty.call(current, segment)) {
                    return { exists: false };
                }
                current = current[segment];
            }
            return { exists: true, type: jsonTypeOf(current) };
        },
        put(key, record) {
            const fp = filePath(key);
            fs.mkdirSync(path.dirname(fp), { recursive: true });
            writeFileAtomic(fp, JSON.stringify(record.doc, null, 4));
            snapshot = null;
            invalidateCurrentJsonFile(fp);
        },
        delete(key) {
            const fp = filePath(key);
            if (!fs.existsSync(fp)) return false;
            fs.unlinkSync(fp);
            snapshot = null;
            invalidateCurrentJsonFile(fp);
            return true;
        },
        list() { throw new Error('settings is a singleton; list unsupported'); },
    });
    tx.getResourceField = (key, segments) => tx._h('settings', 'getResourceField').getResourceField(key, segments);
    tx.getResourceFieldType = (key, segments) => tx._h('settings', 'getResourceFieldType').getResourceFieldType(key, segments);
    tx.hasSettingsResource = (handle) => fs.existsSync(filePath({ handle }));
    tx.getSettingsEntries = (handle, { rootKeys = [], extKeys = [], loadAllExt = false } = {}) => {
        const allRows = readRows(handle);
        if (allRows == null) {
            return { exists: false, rows: [], hasOtherExtKeys: false };
        }
        const rootSet = new Set(rootKeys);
        const extSet = new Set(extKeys);
        const rows = [];
        let hasOtherExtKeys = false;
        for (const row of allRows) {
            if (row.section === SETTINGS_ROOT_SECTION) {
                if (rootSet.has(row.entryKey)) {
                    rows.push(_.cloneDeep(row));
                }
            } else if (row.section === SETTINGS_EXT_SECTION) {
                if (loadAllExt || extSet.has(row.entryKey)) {
                    rows.push(_.cloneDeep(row));
                } else {
                    hasOtherExtKeys = true;
                }
            }
        }
        return { exists: true, rows, hasOtherExtKeys };
    };
    tx.patchSettingsEntries = (handle, { upserts = [], deletes = [], deleteAllExtSection = false } = {}) => {
        const allRows = readRows(handle);
        if (allRows == null) throw new NotFoundError('settings', { handle });
        const rowMap = new Map();
        for (const row of allRows) {
            rowMap.set(`${row.section}\0${row.entryKey}`, row);
        }
        if (deleteAllExtSection) {
            for (const mapKey of [...rowMap.keys()]) {
                if (mapKey.startsWith(`${SETTINGS_EXT_SECTION}\0`)) rowMap.delete(mapKey);
            }
        }
        for (const del of deletes) {
            rowMap.delete(`${del.section}\0${del.entryKey}`);
        }
        for (const up of upserts) {
            rowMap.set(`${up.section}\0${up.entryKey}`, {
                section: up.section,
                entryKey: up.entryKey,
                doc: JSON.parse(up.docJson),
            });
        }
        const nextDoc = assembleSettingsDocument([...rowMap.values()]);
        tx._handlers.get('settings').put({ handle }, { doc: nextDoc });
    };
}

function registerPresetHandler(tx) {
    const document = key => ({ kind: 'preset', dirKey: key.dirKey, name: key.name });
    const state = (key, namespace) => ({ kind: 'preset-state', dirKey: key.dirKey, name: key.name, namespace });
    const inventories = new Map();
    const inventoryKey = key => `${key.handle}\0${key.dirKey}`;
    const inventory = key => {
        const cacheKey = inventoryKey(key);
        if (!inventories.has(cacheKey)) {
            const dirs = tx._directoriesByHandle(key.handle);
            inventories.set(cacheKey, readPresetInventory({ folder: dirs[key.dirKey], dirKey: key.dirKey, boundary: dirs.root }));
        }
        return inventories.get(cacheKey);
    };
    const invalidateInventory = key => {
        inventories.delete(inventoryKey(key));
    };
    const get = (key, record) => {
        const entry = selectPresetEntry(inventory(key), record);
        return entry ? readPresetEntry(entry).doc : null;
    };
    const put = async (key, record, doc) => {
        const dirs = tx._directoriesByHandle(key.handle);
        const current = inventory(key);
        const owned = current.entries.get(presetRecordIdentity(record));
        const absolutePath = owned?.absolutePath ?? path.join(dirs[key.dirKey], ...encodePresetRecordRelativePath(record).split('/'));
        const destinations = [...current.entries.values()].map(entry => ({ treePath: entry.relativePath, absolutePath: entry.absolutePath, logicalIdentity: presetRecordIdentity(entry.record), kind: 'file' }));
        destinations.push({ treePath: encodePresetRecordRelativePath(record), absolutePath, logicalIdentity: presetRecordIdentity(record), kind: 'file' });
        await assertDistinctFsDestinations({ boundary: dirs.root, destinations, operation: 'save preset record' });
        assertConfinedPath({ boundary: dirs.root, absolutePath });
        fs.mkdirSync(path.dirname(absolutePath), { recursive: true });
        writeFileAtomic(absolutePath, JSON.stringify(doc, null, 4));
        invalidateCurrentJsonFile(absolutePath);
        invalidateInventory(key);
    };
    const remove = entry => {
        assertConfinedPath({ boundary: entry.boundary, absolutePath: entry.absolutePath });
        fs.unlinkSync(entry.absolutePath);
        invalidateCurrentJsonFile(entry.absolutePath);
    };
    const namespaces = key => [...inventory(key).entries.values()].filter(entry => entry.record.kind === 'preset-state' && entry.record.name === key.name).map(entry => entry.record.namespace).sort();
    tx._handlers.set('preset', {
        get: key => get(key, document(key)),
        read(key) {
            const entry = inventory(key).entries.get(presetRecordIdentity(document(key)));
            if (!entry) return { exists: false };
            let cached;
            try {
                cached = readCurrentJsonFileEntry(entry.absolutePath);
            } catch (error) {
                if (error instanceof SyntaxError) {
                    return { exists: true, valid: false, detail: `Invalid preset JSON at ${entry.absolutePath}; restore or import this resource` };
                }
                throw error;
            }
            if (!cached) return { exists: false };
            const doc = cached.value;
            if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
                return { exists: true, valid: false, detail: `Unsupported preset document shape at ${entry.absolutePath}; expected an object` };
            }
            return { exists: true, valid: true, value: doc, cacheEntry: cached };
        },
        put(key, value) {
            assertSafeRepoNameShape(key.name, { field: 'preset.name' });
            return put(key, document(key), value.doc);
        },
        delete(key) {
            const current = inventory(key);
            const entry = selectPresetEntry(current, document(key));
            if (!entry) return false;
            for (const stateEntry of current.entries.values()) if (stateEntry.record.kind === 'preset-state' && stateEntry.record.name === key.name) remove(stateEntry);
            remove(entry);
            invalidateInventory(key);
            return true;
        },
        list(filter) {
            const dirKey = PRESET_FOLDER_BY_API_ID[filter.apiId];
            if (!dirKey) throw new Error(`preset list: invalid apiId ${filter.apiId}`);
            return [...inventory({ ...filter, dirKey }).entries.values()].filter(entry => entry.record.kind === 'preset').map(entry => ({ key: { ...entry.record, handle: filter.handle } }));
        },
        getPresetSidecar: (key, namespace) => get(key, state(key, namespace)),
        putPresetSidecar: (key, namespace, doc) => put(key, state(key, namespace), doc),
        deletePresetSidecar(key, namespace) {
            const entry = selectPresetEntry(inventory(key), state(key, namespace));
            if (!entry) return false;
            remove(entry);
            invalidateInventory(key);
            return true;
        },
        listPresetSidecarNamespaces: namespaces,
        listPresetStateRecords(filter) {
            return [...inventory(filter).entries.values()].filter(entry => entry.record.kind === 'preset-state').map(({ record }) => ({ name: record.name, namespace: record.namespace }));
        },
    });
}

// World metadata entries retain arbitrary `extensions` blobs per file; scale
// total retained bytes from the effective process memory ceiling so large
// world libraries on constrained containers or mobile runtimes cannot grow
// this cache without limit.
const WORLD_LIST_META_CACHE_BYTES = computeServerMemoryBudgets().worldListMetaCacheBytes;
const worldListMetaCache = new ByteBoundedLruMap(WORLD_LIST_META_CACHE_BYTES);

function worldStatFingerprint(stat) {
    return `${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function registerWorldInfoHandler(tx) {
    const worldsDir = (handle) => tx._directoriesByHandle(handle).worlds;

    const sanitizeWorldFilename = (name) => {
        const requested = String(name || '').trim();
        if (!requested || /^\.+$/.test(requested)) return '';
        const filename = sanitizeFilename(`${requested}.json`);
        return filename.toLowerCase().endsWith('.json') && filename.length > '.json'.length
            ? filename
            : '';
    };

    const detectCaseInsensitive = (dir, files) => {
        if (files.length === 0) return false;
        const sample = files[0];
        const ext = path.extname(sample);
        const flippedExt = ext === ext.toLowerCase() ? ext.toUpperCase() : ext.toLowerCase();
        if (flippedExt === ext) return false;
        const alt = sample.slice(0, -ext.length) + flippedExt;
        try {
            const sampleStat = fs.lstatSync(path.join(dir, sample), { bigint: true });
            const altStat = fs.lstatSync(path.join(dir, alt), { bigint: true });
            return sampleStat.dev === altStat.dev && sampleStat.ino === altStat.ino;
        } catch (error) {
            if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
            throw error;
        }
    };

    const readWorldCatalog = (handle) => {
        const dir = worldsDir(handle);
        if (!fs.existsSync(dir)) return { files: [], caseInsensitive: false };
        const files = fs.readdirSync(dir)
            .filter((f) => path.extname(f).toLowerCase() === '.json')
            .sort();
        return { files, caseInsensitive: detectCaseInsensitive(dir, files) };
    };

    const resolveCanonicalFilename = (key, catalog = readWorldCatalog(key.handle)) => {
        const requested = String(key.name || '').trim();
        const exactName = sanitizeWorldFilename(requested);
        const jsonFiles = catalog.files;
        if (exactName && jsonFiles.includes(exactName)) return exactName;
        if (requested) {
            const exactMatch = jsonFiles.find((f) => path.parse(f).name === requested);
            if (exactMatch) return exactMatch;
            if (catalog.caseInsensitive) {
                if (exactName) {
                    const exactLower = exactName.toLowerCase();
                    const ciFilename = jsonFiles.find((f) => f.toLowerCase() === exactLower);
                    if (ciFilename) return ciFilename;
                }
                const requestedLower = requested.toLowerCase();
                const ciStem = jsonFiles.find((f) => path.parse(f).name.toLowerCase() === requestedLower);
                if (ciStem) return ciStem;
            }
            const normalizedRequested = normalizeLookupText(requested);
            if (normalizedRequested) {
                const tolerant = jsonFiles.find((f) => normalizeLookupText(path.parse(f).name) === normalizedRequested);
                if (tolerant) return tolerant;
                if (catalog.caseInsensitive) {
                    const normalizedLower = normalizedRequested.toLowerCase();
                    const ciTolerant = jsonFiles.find((f) => normalizeLookupText(path.parse(f).name).toLowerCase() === normalizedLower);
                    if (ciTolerant) return ciTolerant;
                }
            }
        }
        return null;
    };

    const exactFilePath = (key) => {
        const filename = sanitizeWorldFilename(key.name);
        if (!filename) return null;
        return path.join(worldsDir(key.handle), filename);
    };

    tx._handlers.set('world', {
        get(key) {
            const filename = resolveCanonicalFilename(key);
            if (!filename) return null;
            const fp = path.join(worldsDir(key.handle), filename);
            if (!fs.existsSync(fp)) return null;
            const raw = fs.readFileSync(fp, 'utf-8');
            if (!raw) return null;
            try {
                const parsed = JSON.parse(raw);
                if (!_.isObjectLike(parsed) || Array.isArray(parsed)) return null;
                return parsed;
            } catch { return null; }
        },
        read(key) {
            const filename = resolveCanonicalFilename(key);
            if (!filename) return { exists: false };
            const canonical = path.parse(filename).name;
            const fp = path.join(worldsDir(key.handle), filename);
            let cached;
            try {
                cached = readCurrentJsonFileEntry(fp);
            } catch (error) {
                if (error instanceof SyntaxError) {
                    return { exists: true, valid: false, canonical };
                }
                throw error;
            }
            if (!cached) return { exists: false };
            const parsed = cached.value;
            if (!_.isObjectLike(parsed) || Array.isArray(parsed)) {
                return { exists: true, valid: false, canonical };
            }
            return { exists: true, valid: true, canonical, value: parsed, cacheEntry: cached };
        },
        put(key, record) {
            assertSafeRepoNameShape(key.name, { field: 'world.name' });
            const existing = resolveCanonicalFilename(key);
            const fp = existing
                ? path.join(worldsDir(key.handle), existing)
                : exactFilePath(key);
            if (!fp) throw new Error(`world put: invalid name ${key.name}`);
            fs.mkdirSync(path.dirname(fp), { recursive: true });
            writeFileAtomic(fp, JSON.stringify(record.doc, null, 4));
            invalidateCurrentJsonFile(fp);
            worldListMetaCache.delete(path.resolve(fp));
            return getFileVersion(fp);
        },
        delete(key, { expectedVersion, resolvedTarget } = {}) {
            // A captured locator is the inspected filename, not its shared stem.
            const filename = resolvedTarget === undefined ? resolveCanonicalFilename(key) : resolvedTarget?.locator;
            const fp = filename ? path.join(worldsDir(key.handle), filename) : null;
            if (!fp || !fs.existsSync(fp)) {
                if (expectedVersion !== undefined) throw new ConflictError('world_changed');
                return false;
            }
            if (expectedVersion !== undefined && getFileVersion(fp) !== expectedVersion) throw new ConflictError('world_changed');
            // No asynchronous gap between resource version validation and unlink.
            fs.unlinkSync(fp);
            invalidateCurrentJsonFile(fp);
            worldListMetaCache.delete(path.resolve(fp));
            return true;
        },
        list(filter) {
            const dir = worldsDir(filter.handle);
            if (!fs.existsSync(dir)) return [];
            const entries = fs.readdirSync(dir, { withFileTypes: true })
                .filter((e) => e.isFile() && path.extname(e.name).toLowerCase() === '.json')
                .sort((a, b) => a.name.localeCompare(b.name));
            const out = [];
            for (const entry of entries) {
                const fp = path.join(dir, entry.name);
                const resolvedFp = path.resolve(fp);
                const fileNameWithoutExt = path.parse(entry.name).name;
                let stat = null;
                try {
                    stat = fs.statSync(resolvedFp, { bigint: true });
                } catch (error) {
                    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
                        worldListMetaCache.delete(resolvedFp);
                        continue;
                    }
                    throw error;
                }
                const fpKey = worldStatFingerprint(stat);
                const cached = worldListMetaCache.get(resolvedFp);
                if (cached?.fingerprint === fpKey) {
                    out.push({
                        key: { kind: 'world', handle: filter.handle, name: fileNameWithoutExt },
                        name: cached.name || fileNameWithoutExt,
                        extensions: structuredClone(cached.extensions),
                    });
                    continue;
                }
                let parsed = null;
                try {
                    const raw = fs.readFileSync(resolvedFp, 'utf-8');
                    parsed = JSON.parse(raw);
                } catch {
                    parsed = null;
                }
                const safeParsed = (_.isObjectLike(parsed) && !Array.isArray(parsed)) ? parsed : {};
                const displayName = typeof safeParsed.name === 'string' && safeParsed.name ? safeParsed.name : fileNameWithoutExt;
                const extensions = _.isObjectLike(safeParsed.extensions) && !Array.isArray(safeParsed.extensions)
                    ? safeParsed.extensions
                    : {};
                worldListMetaCache.set(resolvedFp, {
                    fingerprint: fpKey,
                    name: displayName,
                    extensions,
                });
                out.push({
                    key: { kind: 'world', handle: filter.handle, name: fileNameWithoutExt },
                    name: displayName,
                    extensions: structuredClone(extensions),
                });
            }
            return out;
        },
    });

    tx.listWorldNames = async (handle) => {
        const dir = worldsDir(handle);
        if (!fs.existsSync(dir)) return [];
        return fs.readdirSync(dir)
            .filter((entry) => path.extname(entry).toLowerCase() === '.json')
            .map((entry) => path.parse(entry).name)
            .sort((a, b) => a.localeCompare(b));
    };

    tx.resolveWorldName = async (key) => {
        const filename = resolveCanonicalFilename(key);
        return filename ? path.parse(filename).name : null;
    };
    tx.captureWorldInfoIdentity = handle => {
        const catalog = readWorldCatalog(handle);
        return {
            resolve: requested => {
                const filename = resolveCanonicalFilename({ handle, name: requested }, catalog);
                return filename ? { name: path.parse(filename).name, locator: filename } : null;
            },
            has: locator => catalog.caseInsensitive
                ? catalog.files.some(file => file.toLowerCase() === locator.toLowerCase())
                : catalog.files.includes(locator),
        };
    };
    tx.getWorldInfoVersion = async (key) => {
        const filename = resolveCanonicalFilename(key);
        return filename ? getFileVersion(path.join(worldsDir(key.handle), filename)) : null;
    };
    tx.getWorldMeta = async (key) => {
        const envelope = tx._handlers.get('world').read(key);
        if (!envelope.exists) return { exists: false };
        if (!envelope.valid) return { exists: true, valid: false, canonical: envelope.canonical };
        const split = splitWorldDocument(envelope.value);
        return { exists: true, valid: true, canonical: envelope.canonical, metaDoc: split.metaObj };
    };
    tx.getWorldEntries = async (key, canonical, entryKeys) => {
        const existing = tx._handlers.get('world').get({ handle: key.handle, name: canonical });
        if (!existing || !isPlainObject(existing.entries)) return [];
        const out = [];
        for (const entryKey of entryKeys) {
            if (Object.hasOwn(existing.entries, entryKey)) {
                out.push({ entryKey, doc: existing.entries[entryKey] });
            }
        }
        return out;
    };
    tx.patchWorldEntries = async (key, canonical, { metaDoc = null, upserts = [], deletes = [], replaceAllEntries = false } = {}) => {
        const targetName = canonical ?? String(key.name || '').trim();
        const existing = canonical ? tx._handlers.get('world').get({ handle: key.handle, name: canonical }) : null;
        const split = existing ? splitWorldDocument(existing) : { metaObj: {}, entries: [] };
        const nextMeta = metaDoc !== null ? metaDoc : split.metaObj;
        const entryMap = new Map();
        if (!replaceAllEntries) {
            for (const row of split.entries) {
                entryMap.set(row.entryKey, JSON.parse(row.docJson));
            }
            for (const delKey of deletes) {
                entryMap.delete(delKey);
            }
        }
        for (const up of upserts) {
            entryMap.set(up.entryKey, JSON.parse(up.docJson));
        }
        const entryRows = [...entryMap.entries()].map(([entryKey, doc]) => ({ entryKey, doc }));
        const nextDoc = assembleWorldDocument(nextMeta, entryRows);
        return tx._handlers.get('world').put({ handle: key.handle, name: targetName }, { doc: nextDoc });
    };
}

function registerNamedDocHandler(tx) {
    const folderPath = (key) => tx._directoriesByHandle(key.handle)[BUCKET_TO_DIR[key.bucket]];
    const filePath = (key) => {
        // Existing keys come from filenames; rewriting them can select a sibling.
        const name = String(key.name ?? '');
        if (!name || /^\.+$/.test(name) || /[/\\\0]/.test(name)) {
            throw new InvalidArgumentError(`named-doc: invalid name ${key.name}`);
        }
        const fp = path.join(folderPath(key), `${name}.json`);
        assertConfinedPath({ boundary: tx._directoriesByHandle(key.handle).root, absolutePath: fp });
        return fp;
    };

    tx._handlers.set('named-doc', {
        get(key) {
            const fp = filePath(key);
            if (!fs.existsSync(fp)) return null;
            const raw = fs.readFileSync(fp, 'utf-8');
            if (!raw) return null;
            try {
                const parsed = JSON.parse(raw);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
                return parsed;
            } catch { return null; }
        },
        read(key) {
            const name = String(key.name || '');
            if (!name || /[/\\\0]/.test(name)) return { exists: false };
            const fp = path.join(folderPath(key), `${name}.json`);
            assertConfinedPath({ boundary: tx._directoriesByHandle(key.handle).root, absolutePath: fp });
            let cached;
            try {
                cached = readCurrentJsonFileEntry(fp);
            } catch (error) {
                if (error instanceof SyntaxError) {
                    return { exists: true, valid: false, detail: 'Document is not valid JSON.' };
                }
                throw error;
            }
            if (!cached) return { exists: false };
            const parsed = cached.value;
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                return { exists: true, valid: false, detail: 'Document is not valid JSON.' };
            }
            return { exists: true, valid: true, value: parsed, cacheEntry: cached };
        },
        put(key, record) {
            const name = assertSafeRepoNameShape(key.name, { field: 'named-doc.name' });
            const fp = filePath({ ...key, name });
            fs.mkdirSync(path.dirname(fp), { recursive: true });
            writeFileAtomic(fp, JSON.stringify(record.doc, null, 4));
            invalidateCurrentJsonFile(fp);
        },
        delete(key) {
            const fp = filePath(key);
            if (!fs.existsSync(fp)) return false;
            fs.unlinkSync(fp);
            invalidateCurrentJsonFile(fp);
            return true;
        },
        list(filter) {
            const dirKey = BUCKET_TO_DIR[filter.bucket];
            if (!dirKey) throw new Error(`named-doc list: invalid bucket ${filter.bucket}`);
            const dir = tx._directoriesByHandle(filter.handle)[dirKey];
            if (!fs.existsSync(dir)) return [];
            const out = [];
            for (const entry of fs.readdirSync(dir)) {
                if (!entry.endsWith('.json')) continue;
                out.push({
                    key: {
                        kind: 'named-doc',
                        handle: filter.handle,
                        bucket: filter.bucket,
                        name: entry.slice(0, -'.json'.length),
                    },
                });
            }
            return out.sort((a, b) => (a.key.name < b.key.name ? -1 : (a.key.name > b.key.name ? 1 : 0)));
        },
    });
}

function registerGroupHandler(tx) {
    const folderPath = (handle) => tx._directoriesByHandle(handle).groups;
    const filePath = (key) => {
        const requested = String(key.id ?? '').trim();
        if (!requested || /^\.+$/.test(requested) || /[/\\\0]/.test(requested)) {
            throw new InvalidArgumentError(`group: invalid id ${key.id}`);
        }
        const fp = path.join(folderPath(key.handle), `${requested}.json`);
        assertConfinedPath({ boundary: tx._directoriesByHandle(key.handle).root, absolutePath: fp });
        return fp;
    };

    tx._handlers.set('group', {
        get(key) {
            const fp = filePath(key);
            if (!fs.existsSync(fp)) return null;
            const raw = fs.readFileSync(fp, 'utf-8');
            if (!raw) return null;
            try {
                const parsed = JSON.parse(raw);
                if (!_.isObjectLike(parsed) || Array.isArray(parsed)) return null;
                return parsed;
            } catch { return null; }
        },
        put(key, record) {
            assertSafeRepoNameShape(key.id, { field: 'group.id' });
            const fp = filePath(key);
            fs.mkdirSync(path.dirname(fp), { recursive: true });
            writeFileAtomic(fp, JSON.stringify(record.doc, null, 4));
        },
        delete(key) {
            const fp = filePath(key);
            if (!fs.existsSync(fp)) return false;
            fs.unlinkSync(fp);
            return true;
        },
        list(filter) {
            const dir = folderPath(filter.handle);
            if (!fs.existsSync(dir)) return [];
            const out = [];
            for (const entry of fs.readdirSync(dir)) {
                if (!entry.endsWith('.json')) continue;
                const id = entry.slice(0, -'.json'.length);
                out.push({ key: { kind: 'group', handle: filter.handle, id } });
            }
            return out.sort((a, b) => (a.key.id < b.key.id ? -1 : (a.key.id > b.key.id ? 1 : 0)));
        },
    });

    // Composite read for /all — replicates legacy getGroupsSnapshot semantics:
    // joins group metadata with member-chat file stats (chat_size, date_last_chat).
    tx.listGroupsWithChatStats = async (filter) => {
        const dirs = tx._directoriesByHandle(filter.handle);
        if (!fs.existsSync(dirs.groups)) {
            return [];
        }
        const groupFiles = fs.readdirSync(dirs.groups).filter((x) => path.extname(x) === '.json');
        const chatFiles = fs.existsSync(dirs.groupChats)
            ? fs.readdirSync(dirs.groupChats).filter((x) => path.extname(x) === '.jsonl')
            : [];
        const groups = [];
        for (const file of groupFiles) {
            try {
                const fp = path.join(dirs.groups, file);
                const raw = fs.readFileSync(fp, 'utf-8');
                const group = JSON.parse(raw);
                const groupStat = fs.statSync(fp);
                // Prefer doc.date_added (set by GroupRepo.save on first write)
                // so the value survives FS↔DB migration. Fall back to the file
                // birthtime for groups created before the GroupRepo started
                // stamping date_added.
                const docDateAdded = (typeof group.date_added === 'number' && Number.isFinite(group.date_added))
                    ? group.date_added
                    : null;
                group.date_added = docDateAdded ?? groupStat.birthtimeMs;
                group.create_date = new Date(group.date_added).toISOString();
                let chat_size = 0;
                let date_last_chat = 0;
                if (Array.isArray(group.chats)) {
                    const memberChats = new Set(
                        group.chats
                            .map((id) => String(id ?? '').trim().replace(/\.jsonl$/i, ''))
                            .filter(Boolean),
                    );
                    for (const chat of chatFiles) {
                        if (memberChats.has(path.parse(chat).name)) {
                            const chatStat = fs.statSync(path.join(dirs.groupChats, chat));
                            chat_size += chatStat.size;
                            date_last_chat = Math.max(date_last_chat, normalizeChatTimestampMs(chatStat.mtimeMs));
                        }
                    }
                }
                group.date_last_chat = date_last_chat;
                group.chat_size = chat_size;
                groups.push(group);
            } catch (error) {
                console.error(error);
            }
        }
        return groups;
    };
}

function registerStatsHandler(tx) {
    const filePath = (key) => path.join(tx._directoriesByHandle(key.handle).root, 'stats.json');
    tx._handlers.set('stats', {
        get(key) {
            const fp = filePath(key);
            if (!fs.existsSync(fp)) return null;
            const raw = fs.readFileSync(fp, 'utf-8');
            if (!raw) return null;
            try { return JSON.parse(raw); } catch { return null; }
        },
        put(key, record) {
            const fp = filePath(key);
            fs.mkdirSync(path.dirname(fp), { recursive: true });
            writeFileAtomic(fp, JSON.stringify(record.doc));
        },
        delete(key) {
            const fp = filePath(key);
            if (!fs.existsSync(fp)) return false;
            fs.unlinkSync(fp);
            return true;
        },
        list() { throw new Error('FsTransaction.list: stats is a singleton'); },
    });
}
