import {
    BLOB_KIND_FLOOR_LIST,
    BLOB_KIND_LARGE_STATE,
    BLOB_KIND_META_MANIFEST,
    BLOB_KIND_META_VALUE,
    BLOB_KIND_MSG_CORE,
    BLOB_KIND_SIDECAR_MANIFEST,
    BLOB_KIND_SIDECAR_VALUE,
    BLOB_KIND_SWIPE,
    CODEC_ZSTD_DICT,
    DELTA_MIN_BYTES,
    LARGE_FLOOR_FIELD_BYTES,
    LARGE_META_OBJECT_BYTES,
    MAX_DELTA_DEPTH,
    compressBuffer,
    decompressBuffer,
    sha256Hex,
} from './codec.js';

const MAX_SESSION_CACHE_ENTRIES = 64;
const MAX_SLOT_CACHE_PER_SESSION = 128;
const MAX_SLOT_CACHE_BYTES_PER_SESSION = 10 * 1024 * 1024;
const MAX_SINGLE_SLOT_BYTES = 4 * 1024 * 1024;
const COLD_SCAN_YIELD_INTERVAL = 64;
const SUB_CAS_MIN_KEYS_FAST_PATH = 16;

/** 进程内增量 LRU 缓存：`${ownerHandle}\0${familyId}\0${chatName}` -> SessionCacheEntry */
const sessionCache = new Map();

/**
 * 判断值是否为普通键值对象（非 null、非数组）。
 * @param {unknown} val
 * @returns {boolean}
 */
function isPlainObject(val) {
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
        return false;
    }
    const proto = Object.getPrototypeOf(val);
    if (proto === null || proto === Object.prototype) {
        return true;
    }
    return Object.getPrototypeOf(proto) === null
        && Object.prototype.toString.call(val) === '[object Object]';
}

/**
 * 让出事件循环一个宏任务片，避免冷启动扫描超长对话时长时间阻塞主线程。
 * @returns {Promise<void>}
 */
function yieldEventLoop() {
    return new Promise((resolve) => setImmediate(resolve));
}

/**
 * 构造会话级增量缓存键。
 * @param {string} ownerHandle
 * @param {string} familyId
 * @param {string} chatName
 * @returns {string}
 */
export function makeSessionCacheKey(ownerHandle, familyId, chatName) {
    return `${ownerHandle}\0${familyId}\0${chatName}`;
}

/**
 * 读取会话增量缓存并刷新 LRU 顺序。
 * @param {string} key
 * @returns {object | null}
 */
export function getSessionCache(key) {
    const entry = sessionCache.get(key);
    if (!entry) {
        return null;
    }
    sessionCache.delete(key);
    sessionCache.set(key, entry);
    return entry;
}

/**
 * 写入会话增量缓存，超出容量时淘汰最久未使用的会话。
 * @param {string} key
 * @param {object} entry
 */
export function setSessionCache(key, entry) {
    if (sessionCache.has(key)) {
        sessionCache.delete(key);
    } else if (sessionCache.size >= MAX_SESSION_CACHE_ENTRIES) {
        const oldestKey = sessionCache.keys().next().value;
        if (oldestKey !== undefined) {
            sessionCache.delete(oldestKey);
        }
    }
    sessionCache.set(key, entry);
}

/**
 * 迁移或删除会话增量缓存（用于聊天的 rename / delete / char_rename）。
 * @param {string} oldKey
 * @param {string | null} newKey
 */
export function moveOrDeleteSessionCache(oldKey, newKey) {
    const existing = sessionCache.get(oldKey);
    sessionCache.delete(oldKey);
    if (existing && newKey) {
        setSessionCache(newKey, existing);
    }
}

/**
 * 清除指定家族下的全部会话增量缓存。
 * @param {string} ownerHandle
 * @param {string} familyId
 */
export function invalidateFamilySessionCache(ownerHandle, familyId) {
    const prefix = `${ownerHandle}\0${familyId}\0`;
    for (const key of Array.from(sessionCache.keys())) {
        if (key.startsWith(prefix)) {
            sessionCache.delete(key);
        }
    }
}

/**
 * 清空全部会话增量缓存（单测隔离用）。
 */
export function clearAllSessionCaches() {
    sessionCache.clear();
}

/**
 * 维护会话内的大状态基线槽位缓存（带条目与字节双上限，防内存泄漏）。
 * @param {{ slots: Map<string, { hash: string, rawBuf: Buffer, depth: number }>, totalBytes: number }} slotStore
 * @param {string} slotKey
 * @param {{ hash: string, rawBuf: Buffer, depth: number }} item
 */
function putSlotBaseline(slotStore, slotKey, item) {
    if (!item.rawBuf || item.rawBuf.length > MAX_SINGLE_SLOT_BYTES) {
        return;
    }
    const existing = slotStore.slots.get(slotKey);
    if (existing) {
        slotStore.totalBytes -= existing.rawBuf.length;
        slotStore.slots.delete(slotKey);
    }
    while (
        slotStore.slots.size >= MAX_SLOT_CACHE_PER_SESSION
        || (slotStore.totalBytes + item.rawBuf.length > MAX_SLOT_CACHE_BYTES_PER_SESSION && slotStore.slots.size > 0)
    ) {
        const oldestKey = slotStore.slots.keys().next().value;
        if (oldestKey === undefined) break;
        const removed = slotStore.slots.get(oldestKey);
        slotStore.slots.delete(oldestKey);
        if (removed) {
            slotStore.totalBytes -= removed.rawBuf.length;
        }
    }
    slotStore.slots.set(slotKey, item);
    slotStore.totalBytes += item.rawBuf.length;
}

/**
 * 创建空的槽位基线缓存容器。
 * @returns {{ slots: Map<string, { hash: string, rawBuf: Buffer, depth: number }>, totalBytes: number }}
 */
export function createSlotStore() {
    return { slots: new Map(), totalBytes: 0 };
}

/**
 * 将原始内容写入 CAS `blobs` 表；相同 SHA-256 直接去重复用，大块内容自动尝试 Zstd 字典差分。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {{ kind: number, rawBuf: Buffer, baseHash?: string | null, baseRawBuf?: Buffer | null, baseDepth?: number, now: number }} params
 * @returns {{ hash: string, rawSize: number, compSize: number, deltaDepth: number, inserted: boolean }}
 */
export function putBlob(db, params) {
    const rawBuf = Buffer.isBuffer(params.rawBuf) ? params.rawBuf : Buffer.from(params.rawBuf);
    const hash = sha256Hex(rawBuf);
    const existing = db.get('SELECT raw_size, comp_size, delta_depth FROM blobs WHERE hash = ?', hash);
    if (existing) {
        return {
            hash,
            rawSize: existing.raw_size,
            compSize: existing.comp_size,
            deltaDepth: existing.delta_depth,
            inserted: false,
        };
    }

    const baseDepth = Number(params.baseDepth || 0);
    const canTryDelta = Boolean(
        rawBuf.length > DELTA_MIN_BYTES
        && params.baseHash
        && params.baseHash !== hash
        && params.baseRawBuf
        && params.baseRawBuf.length > 0
        && (baseDepth + 1) <= MAX_DELTA_DEPTH,
    );

    const compressed = compressBuffer(rawBuf, {
        dictionaryBuf: canTryDelta ? params.baseRawBuf : null,
        preferDelta: canTryDelta,
    });

    const usedDelta = compressed.usedDict && canTryDelta;
    const storedBaseHash = usedDelta ? params.baseHash : null;
    const storedDepth = usedDelta ? baseDepth + 1 : 0;

    db.run(
        `INSERT OR IGNORE INTO blobs(hash, kind, raw_size, comp_size, codec, base_hash, delta_depth, data, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        hash,
        params.kind,
        rawBuf.length,
        compressed.data.length,
        compressed.codec,
        storedBaseHash,
        storedDepth,
        new Uint8Array(compressed.data.buffer, compressed.data.byteOffset, compressed.data.byteLength),
        params.now,
    );

    return {
        hash,
        rawSize: rawBuf.length,
        compSize: compressed.data.length,
        deltaDepth: storedDepth,
        inserted: true,
    };
}

/**
 * 读取并无损解压任意 CAS blob（自动沿 `base_hash` 差分链由根向叶还原）。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {string} hash
 * @param {Map<string, Buffer>} [rawCache]
 * @returns {Buffer}
 */
export function getBlobRaw(db, hash, rawCache = null) {
    if (rawCache && rawCache.has(hash)) {
        return rawCache.get(hash);
    }

    /** 迭代收集差分链，避免深度递归并检测环路 */
    const chain = [];
    const visited = new Set();
    let curHash = hash;

    while (curHash) {
        if (rawCache && rawCache.has(curHash)) {
            break;
        }
        if (visited.has(curHash)) {
            throw new Error(`timeline: 检测到 blob 差分环路 (${curHash})`);
        }
        visited.add(curHash);
        const row = db.get('SELECT hash, codec, base_hash, data FROM blobs WHERE hash = ?', curHash);
        if (!row) {
            throw new Error(`timeline: 缺失 CAS blob (${curHash})`);
        }
        chain.push(row);
        if (row.codec === CODEC_ZSTD_DICT && row.base_hash) {
            curHash = row.base_hash;
        } else {
            curHash = null;
        }
    }

    // 自底向上依次解压还原
    let lastRaw = curHash && rawCache ? rawCache.get(curHash) : null;
    for (let i = chain.length - 1; i >= 0; i--) {
        const row = chain[i];
        const dictBuf = row.codec === CODEC_ZSTD_DICT ? lastRaw : null;
        const rawBuf = decompressBuffer(row.data, row.codec, dictBuf);
        if (rawCache) {
            rawCache.set(row.hash, rawBuf);
        }
        lastRaw = rawBuf;
    }

    return lastRaw;
}

/**
 * 读取并解析 JSON 格式的 CAS blob。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {string} hash
 * @param {Map<string, Buffer>} [rawCache]
 * @returns {any}
 */
export function getBlobJson(db, hash, rawCache = null) {
    return JSON.parse(getBlobRaw(db, hash, rawCache).toString('utf8'));
}

/**
 * 截取单楼用于列表与树节点预览的简短文本。
 * @param {any} msg
 * @returns {string}
 */
function buildMessagePreview(msg) {
    if (!msg || typeof msg !== 'object') {
        return '';
    }
    let text = '';
    if (typeof msg.mes === 'string') {
        text = msg.mes;
    } else if (Array.isArray(msg.swipes) && typeof msg.swipe_id === 'number' && typeof msg.swipes[msg.swipe_id] === 'string') {
        text = msg.swipes[msg.swipe_id];
    }
    return text.replace(/\s+/g, ' ').trim().slice(0, 120);
}

/**
 * 统一存储清单类大 Blob（`floor_list` / `meta_manifest`），超过 16 KB 时自动接入 Zstd 字典差分，
 * 消除千楼大档单轮清单写放大，且链深严格受 `MAX_DELTA_DEPTH <= 8` 约束。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {{ kind: number, rawBuf: Buffer, slotKey: string, slotStore: object, now: number }} params
 * @returns {{ hash: string, rawSize: number, compSize: number, deltaDepth: number, inserted: boolean }}
 */
function putManifestBlob(db, { kind, rawBuf, slotKey, slotStore, now }) {
    const baseline = rawBuf.length > DELTA_MIN_BYTES ? slotStore.slots.get(slotKey) : null;
    const stored = putBlob(db, {
        kind,
        rawBuf,
        baseHash: baseline?.hash || null,
        baseRawBuf: baseline?.rawBuf || null,
        baseDepth: baseline?.depth || 0,
        now,
    });
    if (rawBuf.length > DELTA_MIN_BYTES) {
        putSlotBaseline(slotStore, slotKey, {
            hash: stored.hash,
            rawBuf,
            depth: stored.deltaDepth,
        });
    }
    return stored;
}

/**
 * 存储聊天首行 Header（剥离 `integrity`，两级 `chat_metadata` Key-CAS + 大块 Zstd 字典差分）。
 * 支持基于 `mutationHint`（兼容 `kind`/`type` 与 `changedMetaSubKeys`）、`WeakMap` 子对象引用缓存
 * 跳过未变动顶层键与超大对象（如 38MB `LWB_SNAP`）的外层及未变二级键序列化。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {object} header
 * @param {{ prevCache?: object | null, mutationHint?: object | null, slotStore: object, now: number }} ctx
 * @returns {{ metaManifestHash: string, metaManifest: object, metaKeyHashes: Record<string, any>, subKeyHashes: Record<string, Record<string, string>>, subRefCaches: Map<string, WeakMap<object, string>>, integrity: string | null }}
 */
export function storeHeaderCas(db, header, ctx) {
    const safeHeader = isPlainObject(header) ? header : {};
    const hasChatMetadata = Object.prototype.hasOwnProperty.call(safeHeader, 'chat_metadata')
        && isPlainObject(safeHeader.chat_metadata);
    const chatMeta = hasChatMetadata ? safeHeader.chat_metadata : null;
    const hadIntegrity = Boolean(chatMeta && Object.prototype.hasOwnProperty.call(chatMeta, 'integrity'));
    const integrity = hadIntegrity && chatMeta.integrity != null ? String(chatMeta.integrity) : null;

    const headerOther = {};
    for (const [k, v] of Object.entries(safeHeader)) {
        if (k !== 'chat_metadata') {
            headerOther[k] = v;
        }
    }

    const prevCache = ctx.prevCache || null;
    const hint = ctx.mutationHint || null;
    const hintKind = hint?.kind || hint?.type || '';
    const slotStore = ctx.slotStore;
    const now = ctx.now;

    // 快速路径：append 场景或明确仅涉及 body/指定 meta 键的 patch/meta，未变动顶层键直接复用上次哈希
    const changedMetaSet = Array.isArray(hint?.changedMetaKeys) ? new Set(hint.changedMetaKeys) : null;
    const canReuseUnchangedMeta = Boolean(
        prevCache
        && prevCache.metaKeyHashes
        && (
            hintKind === 'append'
            || (hintKind === 'patch' && changedMetaSet !== null)
            || (hintKind === 'meta' && changedMetaSet !== null)
        ),
    );

    const prevSubRefCaches = prevCache?.subRefCaches instanceof Map ? prevCache.subRefCaches : null;
    /** @type {Map<string, WeakMap<object, string>>} */
    const nextSubRefCaches = new Map();

    const metaEntries = {};
    const nextSubKeyHashes = {};

    if (hasChatMetadata) {
        const metaKeys = Object.keys(chatMeta);
        for (const key of metaKeys) {
            if (key === 'integrity') {
                continue;
            }

            // 命中变更提示快路径：未改动的顶层键直接零序列化复用上次哈希
            if (
                canReuseUnchangedMeta
                && (!changedMetaSet || !changedMetaSet.has(key))
                && Object.prototype.hasOwnProperty.call(prevCache.metaKeyHashes, key)
            ) {
                metaEntries[key] = prevCache.metaKeyHashes[key];
                if (prevCache.subKeyHashes && prevCache.subKeyHashes[key]) {
                    nextSubKeyHashes[key] = { ...prevCache.subKeyHashes[key] };
                }
                if (prevSubRefCaches && prevSubRefCaches.has(key)) {
                    nextSubRefCaches.set(key, prevSubRefCaches.get(key));
                }
                continue;
            }

            const value = chatMeta[key];
            const prevSubMap = prevCache?.subKeyHashes?.[key] || null;
            const prevSubRefMap = prevSubRefCaches?.get(key) || null;

            // 二级 Key-CAS 判定：已有二级拆分历史，或对象键数 >= 16 时避免对 38MB 父对象做整块外层 JSON.stringify
            if (isPlainObject(value)) {
                const subKeys = Object.keys(value);
                const useDirectSubCas = Boolean(prevSubMap && subKeys.length >= 2);
                const probeBySubKeys = !useDirectSubCas && subKeys.length >= SUB_CAS_MIN_KEYS_FAST_PATH;

                if (useDirectSubCas || probeBySubKeys) {
                    const subEntries = {};
                    const nextRefMap = prevSubRefMap || new WeakMap();
                    let lastSubBaseline = null;

                    // 支持 HTTP meta/patch 透传的 changedMetaSubKeys[key]（例如 ['265']），直跳未变二级键
                    const rawChangedSubs = hint?.changedMetaSubKeys?.[key];
                    const changedSubSet = (
                        useDirectSubCas
                        && (hintKind === 'meta' || hintKind === 'patch')
                        && Array.isArray(rawChangedSubs)
                    )
                        ? new Set(rawChangedSubs.map(String))
                        : null;

                    // 若为首次冷探测（!useDirectSubCas 且键数 >= 16），逐键累计字节数，仅总大小 > 256KB 时保留二级拆分
                    const coldSubBufs = probeBySubKeys ? [] : null;
                    let coldTotalBytes = 2;

                    for (const subKey of subKeys) {
                        const subVal = value[subKey];

                        // 快路径 1：显式 changedMetaSubKeys 指出未改动且旧映射存在该键
                        if (
                            changedSubSet
                            && !changedSubSet.has(subKey)
                            && Object.prototype.hasOwnProperty.call(prevSubMap, subKey)
                        ) {
                            const reusedHash = prevSubMap[subKey];
                            subEntries[subKey] = reusedHash;
                            if (subVal && typeof subVal === 'object') {
                                nextRefMap.set(subVal, reusedHash);
                            }
                            continue;
                        }

                        // 快路径 2：进程内 WeakMap 对象引用未变，零序列化复用上次 subHash
                        if (
                            useDirectSubCas
                            && subVal
                            && typeof subVal === 'object'
                            && prevSubRefMap
                            && Object.prototype.hasOwnProperty.call(prevSubMap, subKey)
                        ) {
                            const refHash = prevSubRefMap.get(subVal);
                            if (refHash && refHash === prevSubMap[subKey]) {
                                subEntries[subKey] = refHash;
                                continue;
                            }
                        }

                        const subStr = JSON.stringify(subVal);
                        const subBuf = Buffer.from(subStr === undefined ? 'null' : subStr, 'utf8');
                        if (coldSubBufs) {
                            coldTotalBytes += Buffer.byteLength(subKey, 'utf8') + subBuf.length + 4;
                            coldSubBufs.push({ subKey, subVal, subBuf });
                            continue;
                        }

                        const subSlotKey = `meta:${key}:${subKey}`;
                        const genericSlotKey = `meta:${key}:__latest__`;
                        const baseline = slotStore.slots.get(subSlotKey)
                            || lastSubBaseline
                            || slotStore.slots.get(genericSlotKey)
                            || null;

                        const stored = putBlob(db, {
                            kind: BLOB_KIND_META_VALUE,
                            rawBuf: subBuf,
                            baseHash: baseline?.hash || null,
                            baseRawBuf: baseline?.rawBuf || null,
                            baseDepth: baseline?.depth || 0,
                            now,
                        });
                        subEntries[subKey] = stored.hash;
                        if (subVal && typeof subVal === 'object') {
                            nextRefMap.set(subVal, stored.hash);
                        }
                        if (subBuf.length > DELTA_MIN_BYTES) {
                            const nextBase = { hash: stored.hash, rawBuf: subBuf, depth: stored.deltaDepth };
                            putSlotBaseline(slotStore, subSlotKey, nextBase);
                            putSlotBaseline(slotStore, genericSlotKey, nextBase);
                            lastSubBaseline = nextBase;
                        }
                    }

                    // 冷探测分支：如果总体积超过 256 KB，将逐键缓冲写入二级 CAS；否则按普通单 blob 存
                    if (coldSubBufs) {
                        if (coldTotalBytes > LARGE_META_OBJECT_BYTES) {
                            for (const item of coldSubBufs) {
                                const subSlotKey = `meta:${key}:${item.subKey}`;
                                const genericSlotKey = `meta:${key}:__latest__`;
                                const baseline = slotStore.slots.get(subSlotKey)
                                    || lastSubBaseline
                                    || slotStore.slots.get(genericSlotKey)
                                    || null;
                                const stored = putBlob(db, {
                                    kind: BLOB_KIND_META_VALUE,
                                    rawBuf: item.subBuf,
                                    baseHash: baseline?.hash || null,
                                    baseRawBuf: baseline?.rawBuf || null,
                                    baseDepth: baseline?.depth || 0,
                                    now,
                                });
                                subEntries[item.subKey] = stored.hash;
                                if (item.subVal && typeof item.subVal === 'object') {
                                    nextRefMap.set(item.subVal, stored.hash);
                                }
                                if (item.subBuf.length > DELTA_MIN_BYTES) {
                                    const nextBase = { hash: stored.hash, rawBuf: item.subBuf, depth: stored.deltaDepth };
                                    putSlotBaseline(slotStore, subSlotKey, nextBase);
                                    putSlotBaseline(slotStore, genericSlotKey, nextBase);
                                    lastSubBaseline = nextBase;
                                }
                            }
                            metaEntries[key] = { __tlSubCas: 1, entries: subEntries };
                            nextSubKeyHashes[key] = subEntries;
                            nextSubRefCaches.set(key, nextRefMap);
                            continue;
                        }
                        // 未达 256 KB 阈值：直接复用小对象常规单 blob 存储
                    } else {
                        metaEntries[key] = { __tlSubCas: 1, entries: subEntries };
                        nextSubKeyHashes[key] = subEntries;
                        nextSubRefCaches.set(key, nextRefMap);
                        continue;
                    }
                }
            }

            const rawStr = JSON.stringify(value);
            const rawBuf = Buffer.from(rawStr === undefined ? 'null' : rawStr, 'utf8');

            // 键数在 2..15 之间但总大小超过 256 KB 的普通对象，同样拆分为二级 Key-CAS
            if (isPlainObject(value) && rawBuf.length > LARGE_META_OBJECT_BYTES) {
                const subKeys = Object.keys(value);
                if (subKeys.length >= 2) {
                    const subEntries = {};
                    const nextRefMap = new WeakMap();
                    let lastSubBaseline = null;

                    for (const subKey of subKeys) {
                        const subVal = value[subKey];
                        const subStr = JSON.stringify(subVal);
                        const subBuf = Buffer.from(subStr === undefined ? 'null' : subStr, 'utf8');
                        const subSlotKey = `meta:${key}:${subKey}`;
                        const genericSlotKey = `meta:${key}:__latest__`;
                        const baseline = slotStore.slots.get(subSlotKey)
                            || lastSubBaseline
                            || slotStore.slots.get(genericSlotKey)
                            || null;

                        const stored = putBlob(db, {
                            kind: BLOB_KIND_META_VALUE,
                            rawBuf: subBuf,
                            baseHash: baseline?.hash || null,
                            baseRawBuf: baseline?.rawBuf || null,
                            baseDepth: baseline?.depth || 0,
                            now,
                        });
                        subEntries[subKey] = stored.hash;
                        if (subVal && typeof subVal === 'object') {
                            nextRefMap.set(subVal, stored.hash);
                        }
                        if (subBuf.length > DELTA_MIN_BYTES) {
                            const nextBase = { hash: stored.hash, rawBuf: subBuf, depth: stored.deltaDepth };
                            putSlotBaseline(slotStore, subSlotKey, nextBase);
                            putSlotBaseline(slotStore, genericSlotKey, nextBase);
                            lastSubBaseline = nextBase;
                        }
                    }

                    metaEntries[key] = { __tlSubCas: 1, entries: subEntries };
                    nextSubKeyHashes[key] = subEntries;
                    nextSubRefCaches.set(key, nextRefMap);
                    continue;
                }
            }

            // 普通顶层键存单 blob；超过 16 KB 时以上一版同键作为 Zstd 字典基线
            const slotKey = `meta:${key}`;
            const baseline = rawBuf.length > DELTA_MIN_BYTES ? slotStore.slots.get(slotKey) : null;
            const stored = putBlob(db, {
                kind: BLOB_KIND_META_VALUE,
                rawBuf,
                baseHash: baseline?.hash || null,
                baseRawBuf: baseline?.rawBuf || null,
                baseDepth: baseline?.depth || 0,
                now,
            });
            metaEntries[key] = stored.hash;
            if (rawBuf.length > DELTA_MIN_BYTES) {
                putSlotBaseline(slotStore, slotKey, {
                    hash: stored.hash,
                    rawBuf,
                    depth: stored.deltaDepth,
                });
            }
        }
    }

    const metaManifest = {
        version: 1,
        headerOther,
        hasChatMetadata,
        hadIntegrity,
        metaEntries,
    };
    const manifestBuf = Buffer.from(JSON.stringify(metaManifest), 'utf8');
    const storedManifest = putManifestBlob(db, {
        kind: BLOB_KIND_META_MANIFEST,
        rawBuf: manifestBuf,
        slotKey: 'manifest:meta',
        slotStore,
        now,
    });

    return {
        metaManifestHash: storedManifest.hash,
        metaManifest,
        metaKeyHashes: metaEntries,
        subKeyHashes: nextSubKeyHashes,
        subRefCaches: nextSubRefCaches,
        integrity,
    };
}

/**
 * 从 `meta_manifest_hash` 与 `integrity` 无损还原完整的聊天首行 `header`。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {string} metaManifestHash
 * @param {string | null} integrity
 * @param {Map<string, Buffer>} [rawCache]
 * @returns {object}
 */
export function reconstructHeader(db, metaManifestHash, integrity, rawCache = new Map()) {
    const manifest = getBlobJson(db, metaManifestHash, rawCache);
    const header = { ...(manifest.headerOther || {}) };
    if (manifest.hasChatMetadata) {
        const chatMeta = {};
        if (manifest.hadIntegrity || integrity != null) {
            chatMeta.integrity = integrity;
        }
        const entries = manifest.metaEntries || {};
        for (const [key, entry] of Object.entries(entries)) {
            if (isPlainObject(entry) && entry.__tlSubCas === 1 && isPlainObject(entry.entries)) {
                const subObj = {};
                for (const [subKey, subHash] of Object.entries(entry.entries)) {
                    subObj[subKey] = getBlobJson(db, subHash, rawCache);
                }
                chatMeta[key] = subObj;
            } else if (typeof entry === 'string') {
                chatMeta[key] = getBlobJson(db, entry, rawCache);
            }
        }
        header.chat_metadata = chatMeta;
    }
    return header;
}

/**
 * 存储单个楼层（规范化 `mes === swipes[swipe_id]` 去重 + 拆分 `swipe_blobs[]` + 拆分 `> 16KB` 大状态字段并尝试字典差分）。
 * 绝不原地修改调用方传入的 `msg` 对象。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {object} msg
 * @param {number} floorIndex
 * @param {{ slotStore: object, now: number }} ctx
 * @returns {object} FloorRecord
 */
export function storeFloorCas(db, msg, floorIndex, ctx) {
    const safeMsg = isPlainObject(msg) ? msg : {};
    const slotStore = ctx.slotStore;
    const now = ctx.now;

    const hasSwipes = Object.prototype.hasOwnProperty.call(safeMsg, 'swipes') && Array.isArray(safeMsg.swipes);
    const hasSwipeInfo = Object.prototype.hasOwnProperty.call(safeMsg, 'swipe_info') && Array.isArray(safeMsg.swipe_info);
    const hasVariablesArray = Object.prototype.hasOwnProperty.call(safeMsg, 'variables') && Array.isArray(safeMsg.variables);

    const swipesLen = hasSwipes ? safeMsg.swipes.length : 0;
    const swipeInfoLen = hasSwipeInfo ? safeMsg.swipe_info.length : 0;
    const variablesLen = hasVariablesArray ? safeMsg.variables.length : 0;

    const hasMes = Object.prototype.hasOwnProperty.call(safeMsg, 'mes');
    const activeSwipeId = (typeof safeMsg.swipe_id === 'number' && Number.isInteger(safeMsg.swipe_id))
        ? safeMsg.swipe_id
        : null;

    // 规范化去重：仅当 swipes[swipe_id] 与 mes 严格同为字符串且完全相等时，在 msg_core 中省去 mes 副本
    const mesEqSwipe = Boolean(
        hasMes
        && typeof safeMsg.mes === 'string'
        && hasSwipes
        && activeSwipeId !== null
        && activeSwipeId >= 0
        && activeSwipeId < swipesLen
        && typeof safeMsg.swipes[activeSwipeId] === 'string'
        && safeMsg.swipes[activeSwipeId] === safeMsg.mes,
    );

    // 1. 拆分 swipe_blobs[]（按索引分别内容寻址，右滑新增 1 条时前 N-1 条 100% 复用）
    const maxSwipeSlots = Math.max(swipesLen, swipeInfoLen, variablesLen);
    const swipeHashes = [];
    for (let i = 0; i < maxSwipeSlots; i++) {
        const swipePayload = {};
        if (hasSwipes && i < swipesLen) {
            swipePayload.t = safeMsg.swipes[i];
            swipePayload.ht = 1;
        }
        if (hasSwipeInfo && i < swipeInfoLen) {
            swipePayload.i = safeMsg.swipe_info[i];
            swipePayload.hi = 1;
        }
        if (hasVariablesArray && i < variablesLen) {
            swipePayload.v = safeMsg.variables[i];
            swipePayload.hv = 1;
        }
        const swipeBuf = Buffer.from(JSON.stringify(swipePayload), 'utf8');
        const swipeSlotKey = `swipe:${floorIndex}:${i}`;
        const swipeGenericKey = `swipe:latest:${i}`;
        const baseline = swipeBuf.length > DELTA_MIN_BYTES
            ? (slotStore.slots.get(swipeSlotKey) || slotStore.slots.get(swipeGenericKey))
            : null;
        const storedSwipe = putBlob(db, {
            kind: BLOB_KIND_SWIPE,
            rawBuf: swipeBuf,
            baseHash: baseline?.hash || null,
            baseRawBuf: baseline?.rawBuf || null,
            baseDepth: baseline?.depth || 0,
            now,
        });
        swipeHashes.push(storedSwipe.hash);
        if (swipeBuf.length > DELTA_MIN_BYTES) {
            const nextBase = { hash: storedSwipe.hash, rawBuf: swipeBuf, depth: storedSwipe.deltaDepth };
            putSlotBaseline(slotStore, swipeSlotKey, nextBase);
            putSlotBaseline(slotStore, swipeGenericKey, nextBase);
        }
    }

    // 2. 拆分楼层内 > 16 KB 大状态字段（如 TavernDB_ACU_IsolatedData、qrf_plot、大型 extra 等）与轻量 msg_core
    const coreFields = {};
    const largeStateHashes = {};
    const stateHashParts = [];

    for (const [key, val] of Object.entries(safeMsg)) {
        if (key === 'swipes' && hasSwipes) continue;
        if (key === 'swipe_info' && hasSwipeInfo) continue;
        if (key === 'variables' && hasVariablesArray) continue;
        if (key === 'mes' && mesEqSwipe) continue;

        const valStr = JSON.stringify(val);
        if (valStr === undefined) {
            continue;
        }
        const valBuf = Buffer.from(valStr, 'utf8');
        // 正文 mes 本身留在 core，避免拆成状态字段；其它超过 16KB 的顶层键独立 CAS + 字典差分
        if (key !== 'mes' && valBuf.length > LARGE_FLOOR_FIELD_BYTES) {
            const floorSlotKey = `large:${floorIndex}:${key}`;
            const fieldLatestKey = `large:latest:${key}`;
            const baseline = slotStore.slots.get(floorSlotKey) || slotStore.slots.get(fieldLatestKey) || null;
            const storedLarge = putBlob(db, {
                kind: BLOB_KIND_LARGE_STATE,
                rawBuf: valBuf,
                baseHash: baseline?.hash || null,
                baseRawBuf: baseline?.rawBuf || null,
                baseDepth: baseline?.depth || 0,
                now,
            });
            largeStateHashes[key] = storedLarge.hash;
            stateHashParts.push(`${key}=${storedLarge.hash}`);
            const nextBase = { hash: storedLarge.hash, rawBuf: valBuf, depth: storedLarge.deltaDepth };
            putSlotBaseline(slotStore, floorSlotKey, nextBase);
            putSlotBaseline(slotStore, fieldLatestKey, nextBase);
        } else {
            coreFields[key] = val;
            if (key === 'extra' || key === 'variables' || key.startsWith('TavernDB_') || key.startsWith('qrf_')) {
                stateHashParts.push(`${key}=${sha256Hex(valBuf)}`);
            }
        }
    }

    const coreWrapper = {
        v: 1,
        mesEqSwipe: mesEqSwipe ? 1 : 0,
        swipeMeta: {
            hs: hasSwipes ? 1 : 0,
            sl: swipesLen,
            hi: hasSwipeInfo ? 1 : 0,
            il: swipeInfoLen,
            hv: hasVariablesArray ? 1 : 0,
            vl: variablesLen,
        },
        fields: coreFields,
    };
    const coreBuf = Buffer.from(JSON.stringify(coreWrapper), 'utf8');
    const storedCore = putBlob(db, {
        kind: BLOB_KIND_MSG_CORE,
        rawBuf: coreBuf,
        now,
    });

    // 3. 计算叙事身份哈希 contentHash、活跃 swipe 哈希 activeSwipeHash、状态哈希 stateHash 与整楼哈希 floorHash
    const activeMesText = typeof safeMsg.mes === 'string'
        ? safeMsg.mes
        : (hasSwipes && activeSwipeId !== null && typeof safeMsg.swipes[activeSwipeId] === 'string'
            ? safeMsg.swipes[activeSwipeId]
            : '');
    const activeSwipeHash = (activeSwipeId !== null && activeSwipeId >= 0 && activeSwipeId < swipeHashes.length)
        ? swipeHashes[activeSwipeId]
        : sha256Hex(activeMesText);

    const contentHash = sha256Hex(JSON.stringify([
        String(safeMsg.name ?? ''),
        Boolean(safeMsg.is_user),
        Boolean(safeMsg.is_system),
        activeMesText,
    ]));

    if (hasSwipeInfo || hasVariablesArray) {
        stateHashParts.push(`swipes=${swipeHashes.join(',')}`);
    }
    const stateHash = sha256Hex(stateHashParts.sort().join('|'));
    const floorHash = sha256Hex(JSON.stringify([storedCore.hash, swipeHashes, largeStateHashes]));

    return {
        floorHash,
        contentHash,
        stateHash,
        activeSwipeId,
        activeSwipeHash,
        swipeCount: swipesLen,
        coreHash: storedCore.hash,
        swipeHashes,
        largeStateHashes,
        preview: buildMessagePreview(safeMsg),
        isUser: Boolean(safeMsg.is_user),
        isSystem: Boolean(safeMsg.is_system),
        name: String(safeMsg.name ?? ''),
    };
}

/**
 * 从单楼 `FloorRecord` 100% 无损还原原始消息对象（精确区分 `undefined` 与 `''`，完整恢复 `swipes`/`swipe_info`/`variables`/大状态字段）。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {object} rec
 * @param {Map<string, Buffer>} [rawCache]
 * @returns {object}
 */
export function reconstructFloor(db, rec, rawCache = new Map()) {
    const coreWrapper = getBlobJson(db, rec.coreHash, rawCache);
    const out = { ...(coreWrapper.fields || {}) };

    // 还原大状态字段
    const largeHashes = rec.largeStateHashes || {};
    for (const [key, hash] of Object.entries(largeHashes)) {
        out[key] = getBlobJson(db, hash, rawCache);
    }

    // 还原 swipes / swipe_info / variables 数组
    const sm = coreWrapper.swipeMeta || {};
    const swipeHashes = Array.isArray(rec.swipeHashes) ? rec.swipeHashes : [];
    const swipes = sm.hs ? new Array(sm.sl) : null;
    const swipeInfo = sm.hi ? new Array(sm.il) : null;
    const variablesArr = sm.hv ? new Array(sm.vl) : null;

    for (let i = 0; i < swipeHashes.length; i++) {
        const sp = getBlobJson(db, swipeHashes[i], rawCache);
        if (swipes && sp.ht && i < swipes.length) {
            swipes[i] = sp.t;
        }
        if (swipeInfo && sp.hi && i < swipeInfo.length) {
            swipeInfo[i] = sp.i;
        }
        if (variablesArr && sp.hv && i < variablesArr.length) {
            variablesArr[i] = sp.v;
        }
    }

    if (swipes) {
        out.swipes = swipes;
    }
    if (swipeInfo) {
        out.swipe_info = swipeInfo;
    }
    if (variablesArr) {
        out.variables = variablesArr;
    }

    // 恢复规范化去重的 mes
    if (coreWrapper.mesEqSwipe && Array.isArray(out.swipes) && typeof out.swipe_id === 'number') {
        out.mes = out.swipes[out.swipe_id];
    }

    return out;
}

/**
 * 增量存储整个聊天楼层列表（命中 `mutationHint` 与会话缓存时仅重算受影响楼层；冷启动大档自动异步分片让出事件循环）。
 * `floor_list` 清单本身超过 16 KB 时自动接入 Zstd 字典差分，消除千楼大档单轮清单写放大。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {object[]} body
 * @param {{ prevCache?: object | null, mutationHint?: object | null, slotStore: object, now: number }} ctx
 * @returns {Promise<{ floorListHash: string, floorRecords: object[], recomputedCount: number }>}
 */
export async function storeFloorsIncremental(db, body, ctx) {
    const safeBody = Array.isArray(body) ? body : [];
    const prevCache = ctx.prevCache || null;
    const prevRecords = Array.isArray(prevCache?.floorRecords) ? prevCache.floorRecords : null;
    const hint = ctx.mutationHint || null;
    const hintKind = hint?.kind || hint?.type || '';
    const slotStore = ctx.slotStore;

    const persistFloorList = (records) => {
        const listBuf = Buffer.from(JSON.stringify(records), 'utf8');
        return putManifestBlob(db, {
            kind: BLOB_KIND_FLOOR_LIST,
            rawBuf: listBuf,
            slotKey: 'manifest:floor_list',
            slotStore,
            now: ctx.now,
        });
    };

    // 1. 纯元数据/状态事件：body 100% 复用，0 次重算
    if (prevRecords && (hintKind === 'meta' || hintKind === 'state') && prevRecords.length === safeBody.length) {
        const storedList = db.transaction(() => persistFloorList(prevRecords));
        return {
            floorListHash: storedList.hash,
            floorRecords: prevRecords,
            recomputedCount: 0,
        };
    }

    // 2. append 快路径：每 64 楼分片事务批量写入并让出事件循环
    if (
        prevRecords
        && hintKind === 'append'
        && Number.isInteger(hint.startIndex)
        && hint.startIndex >= 0
        && hint.startIndex === prevRecords.length
        && safeBody.length >= hint.startIndex
    ) {
        const nextRecords = prevRecords.slice();
        let recomputedCount = 0;
        for (let start = hint.startIndex; start < safeBody.length; start += COLD_SCAN_YIELD_INTERVAL) {
            const end = Math.min(safeBody.length, start + COLD_SCAN_YIELD_INTERVAL);
            db.transaction(() => {
                for (let i = start; i < end; i++) {
                    nextRecords.push(storeFloorCas(db, safeBody[i], i, ctx));
                    recomputedCount += 1;
                }
            });
            if (end < safeBody.length) {
                await yieldEventLoop();
            }
        }
        const storedList = db.transaction(() => persistFloorList(nextRecords));
        return {
            floorListHash: storedList.hash,
            floorRecords: nextRecords,
            recomputedCount,
        };
    }

    // 3. patch 快路径：楼层长度不变且提供 changedIndices，仅重算受影响楼层
    if (
        prevRecords
        && hintKind === 'patch'
        && Array.isArray(hint.changedIndices)
        && !hint.removedCount
        && prevRecords.length === safeBody.length
    ) {
        const nextRecords = prevRecords.slice();
        const uniqueIndices = new Set(
            hint.changedIndices.filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < safeBody.length),
        );
        let recomputedCount = 0;
        const storedList = db.transaction(() => {
            for (const idx of uniqueIndices) {
                nextRecords[idx] = storeFloorCas(db, safeBody[idx], idx, ctx);
                recomputedCount += 1;
            }
            return persistFloorList(nextRecords);
        });
        return {
            floorListHash: storedList.hash,
            floorRecords: nextRecords,
            recomputedCount,
        };
    }

    // 4. 尾部截断快路径（如删末楼或截断 51..80）：仅保留前段复用，若同时修改了其他索引则重算对应索引
    if (
        prevRecords
        && hintKind === 'patch'
        && safeBody.length < prevRecords.length
        && Array.isArray(hint.changedIndices)
        && hint.changedIndices.every((idx) => Number.isInteger(idx) && idx >= safeBody.length)
    ) {
        const nextRecords = prevRecords.slice(0, safeBody.length);
        const storedList = db.transaction(() => persistFloorList(nextRecords));
        return {
            floorListHash: storedList.hash,
            floorRecords: nextRecords,
            recomputedCount: 0,
        };
    }

    // 5. 全量冷启动 / 结构性变化安全回退（每 64 楼分片事务写入并让出事件循环，消除数千次 autocommit）
    const nextRecords = new Array(safeBody.length);
    for (let start = 0; start < safeBody.length; start += COLD_SCAN_YIELD_INTERVAL) {
        const end = Math.min(safeBody.length, start + COLD_SCAN_YIELD_INTERVAL);
        db.transaction(() => {
            for (let i = start; i < end; i++) {
                nextRecords[i] = storeFloorCas(db, safeBody[i], i, ctx);
            }
        });
        if (end < safeBody.length) {
            await yieldEventLoop();
        }
    }
    const storedList = db.transaction(() => persistFloorList(nextRecords));
    return {
        floorListHash: storedList.hash,
        floorRecords: nextRecords,
        recomputedCount: safeBody.length,
    };
}

/**
 * 存储 `.luker-state.<namespace>.json` Sidecar 清单（支持全量与增量 `sidecarPatch`）。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {{ sidecars?: Record<string, any> | null, sidecarPatch?: Record<string, any> | null, prevSidecarManifest?: Record<string, string> | null, slotStore: object, now: number }} ctx
 * @returns {{ sidecarManifestHash: string, sidecarManifest: Record<string, string> }}
 */
export function storeSidecarsCas(db, ctx) {
    const slotStore = ctx.slotStore;
    const now = ctx.now;
    /** @type {Record<string, string>} */
    const entries = {};

    if (ctx.sidecarPatch && isPlainObject(ctx.sidecarPatch)) {
        // 增量更新：保留前一次未变动的 namespace
        if (ctx.prevSidecarManifest && isPlainObject(ctx.prevSidecarManifest)) {
            Object.assign(entries, ctx.prevSidecarManifest);
        }
        for (const [ns, val] of Object.entries(ctx.sidecarPatch)) {
            if (val === null || val === undefined) {
                delete entries[ns];
                continue;
            }
            const rawBuf = Buffer.from(JSON.stringify(val), 'utf8');
            const slotKey = `sidecar:${ns}`;
            const baseline = rawBuf.length > DELTA_MIN_BYTES ? slotStore.slots.get(slotKey) : null;
            const stored = putBlob(db, {
                kind: BLOB_KIND_SIDECAR_VALUE,
                rawBuf,
                baseHash: baseline?.hash || null,
                baseRawBuf: baseline?.rawBuf || null,
                baseDepth: baseline?.depth || 0,
                now,
            });
            entries[ns] = stored.hash;
            if (rawBuf.length > DELTA_MIN_BYTES) {
                putSlotBaseline(slotStore, slotKey, { hash: stored.hash, rawBuf, depth: stored.deltaDepth });
            }
        }
    } else if (ctx.sidecars && isPlainObject(ctx.sidecars)) {
        for (const [ns, val] of Object.entries(ctx.sidecars)) {
            if (val === null || val === undefined) {
                continue;
            }
            const rawBuf = Buffer.from(JSON.stringify(val), 'utf8');
            const slotKey = `sidecar:${ns}`;
            const baseline = rawBuf.length > DELTA_MIN_BYTES ? slotStore.slots.get(slotKey) : null;
            const stored = putBlob(db, {
                kind: BLOB_KIND_SIDECAR_VALUE,
                rawBuf,
                baseHash: baseline?.hash || null,
                baseRawBuf: baseline?.rawBuf || null,
                baseDepth: baseline?.depth || 0,
                now,
            });
            entries[ns] = stored.hash;
            if (rawBuf.length > DELTA_MIN_BYTES) {
                putSlotBaseline(slotStore, slotKey, { hash: stored.hash, rawBuf, depth: stored.deltaDepth });
            }
        }
    } else if (ctx.prevSidecarManifest && isPlainObject(ctx.prevSidecarManifest)) {
        Object.assign(entries, ctx.prevSidecarManifest);
    }

    const sortedEntries = {};
    for (const ns of Object.keys(entries).sort()) {
        sortedEntries[ns] = entries[ns];
    }
    const manifestBuf = Buffer.from(JSON.stringify({ version: 1, entries: sortedEntries }), 'utf8');
    const storedManifest = putBlob(db, {
        kind: BLOB_KIND_SIDECAR_MANIFEST,
        rawBuf: manifestBuf,
        now,
    });
    return {
        sidecarManifestHash: storedManifest.hash,
        sidecarManifest: sortedEntries,
    };
}

/**
 * 还原所有 `.luker-state.<namespace>.json` Sidecar 对象。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {string} sidecarManifestHash
 * @param {Map<string, Buffer>} [rawCache]
 * @returns {Record<string, any>}
 */
export function reconstructSidecars(db, sidecarManifestHash, rawCache = new Map()) {
    const manifest = getBlobJson(db, sidecarManifestHash, rawCache);
    const entries = manifest?.entries || {};
    const out = {};
    for (const [ns, hash] of Object.entries(entries)) {
        out[ns] = getBlobJson(db, hash, rawCache);
    }
    return out;
}

/**
 * 收集某个 `commit` 所引用的全部直接与间接 CAS blob 哈希（供 GC Mark-and-Sweep 使用）。
 * @param {import('./driver.js').TimelineDbHandle} db
 * @param {{ meta_manifest_hash: string, floor_list_hash: string, sidecar_manifest_hash: string }} commitRow
 * @param {Set<string>} reachableSet
 * @param {Map<string, Buffer>} [rawCache]
 */
export function collectCommitBlobHashes(db, commitRow, reachableSet, rawCache = new Map()) {
    // 1. Meta Manifest + 顶层/二级键
    if (commitRow.meta_manifest_hash) {
        const isNewMeta = !reachableSet.has(commitRow.meta_manifest_hash);
        reachableSet.add(commitRow.meta_manifest_hash);
        if (isNewMeta) {
            try {
                const metaManifest = getBlobJson(db, commitRow.meta_manifest_hash, rawCache);
                const entries = metaManifest?.metaEntries || {};
                for (const entry of Object.values(entries)) {
                    if (typeof entry === 'string') {
                        reachableSet.add(entry);
                    } else if (isPlainObject(entry) && entry.__tlSubCas === 1 && isPlainObject(entry.entries)) {
                        for (const subHash of Object.values(entry.entries)) {
                            if (typeof subHash === 'string') {
                                reachableSet.add(subHash);
                            }
                        }
                    }
                }
            } catch {
                // 忽略个别缺失，避免阻塞整体标记
            }
        }
    }

    // 2. Floor List + 每楼 core / swipes / largeState
    if (commitRow.floor_list_hash) {
        const isNewFloorList = !reachableSet.has(commitRow.floor_list_hash);
        reachableSet.add(commitRow.floor_list_hash);
        if (isNewFloorList) {
            try {
                const records = getBlobJson(db, commitRow.floor_list_hash, rawCache);
                if (Array.isArray(records)) {
                    for (const rec of records) {
                        if (rec.coreHash) reachableSet.add(rec.coreHash);
                        if (Array.isArray(rec.swipeHashes)) {
                            for (const sh of rec.swipeHashes) {
                                reachableSet.add(sh);
                            }
                        }
                        if (isPlainObject(rec.largeStateHashes)) {
                            for (const lh of Object.values(rec.largeStateHashes)) {
                                reachableSet.add(lh);
                            }
                        }
                    }
                }
            } catch {
                // 忽略异常
            }
        }
    }

    // 3. Sidecar Manifest + 各命名空间 blob
    if (commitRow.sidecar_manifest_hash) {
        const isNewSidecar = !reachableSet.has(commitRow.sidecar_manifest_hash);
        reachableSet.add(commitRow.sidecar_manifest_hash);
        if (isNewSidecar) {
            try {
                const sidecarManifest = getBlobJson(db, commitRow.sidecar_manifest_hash, rawCache);
                const entries = sidecarManifest?.entries || {};
                for (const h of Object.values(entries)) {
                    if (typeof h === 'string') {
                        reachableSet.add(h);
                    }
                }
            } catch {
                // 忽略异常
            }
        }
    }
}
