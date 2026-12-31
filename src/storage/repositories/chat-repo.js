import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import _ from 'lodash';
import { ConflictError, NotFoundError, PatchTestFailedError, UnreadableResourceError } from '../errors.js';
import { normalizeChatTimestampMs } from '../engines/chat-record.js';
import { assertWritable } from '../read-only-mode.js';
import { getConfigValue } from '../../util/config.js';
import { assertNetStorageGrowthWithinQuota, evictStorageUsageCache } from '../quota-hook.js';
import { applyJsonPatch } from './json-patch.js';
import {
    extractChatMessageGenId,
    planChatDocumentPatch,
    rebaseBodyPatchOpsForSuffix,
} from '../engines/doc-partition.js';

function measureChatBytes(header, body) {
    let total = Buffer.byteLength(JSON.stringify(header ?? {}), 'utf8') + 1;
    if (Array.isArray(body)) {
        for (const msg of body) {
            total += Buffer.byteLength(JSON.stringify(msg), 'utf8') + 1;
        }
    }
    return total;
}

function defaultApplyPatch(doc, ops, { mutate = false } = {}) {
    return applyJsonPatch(doc, ops, { mutate });
}

export class ChatRepo {
    // Milliseconds, matching FsEngine's stat.mtimeMs reads and the SQL engines' Date.now() writes.
    constructor({ engine, now = () => Date.now() }) {
        this._engine = engine;
        this._now = now;
    }

    async get(handle, charDir, name, { isGroup = false, groupId } = {}) {
        return this._engine.withTransaction(handle, async (tx) => {
            return tx.getResource(this._key(handle, charDir, name, { isGroup, groupId }));
        });
    }

    async getHeader(handle, charDir, name, { isGroup = false, groupId } = {}) {
        return this._engine.withTransaction(handle, async (tx) => {
            return tx.getChatHeader(this._key(handle, charDir, name, { isGroup, groupId }));
        });
    }

    async exists(handle, charDir, name, { isGroup = false, groupId } = {}) {
        const key = this._key(handle, charDir, name, { isGroup, groupId });
        return this._engine.withTransaction(handle, tx => tx.hasChatResource(key));
    }

    async save(handle, charDir, name, header, messages, expectedIntegrity, { isGroup = false, groupId } = {}) {
        assertWritable();
        const key = this._key(handle, charDir, name, { isGroup, groupId });
        if (getConfigValue('enableUserAccounts', false, 'boolean')) {
            const prevRecord = await this._engine.withTransaction(handle, (tx) => tx.getResource(key)).catch((err) => {
                if (err instanceof UnreadableResourceError) return null;
                throw err;
            });
            const oldBytes = prevRecord ? measureChatBytes(prevRecord.header, prevRecord.body) : 0;
            const newBytes = measureChatBytes(header, messages);
            await assertNetStorageGrowthWithinQuota(handle, oldBytes, newBytes);
        }
        const now = this._now();
        const res = await this._engine.withTransaction(handle, async (tx) => {
            let existing;
            if (expectedIntegrity == null) {
                try {
                    existing = await tx.getChatHeader(key, { forUpdate: true });
                } catch (err) {
                    if (!(err instanceof UnreadableResourceError)) throw err;
                    existing = null;
                }
            } else {
                existing = await tx.getChatHeader(key, { forUpdate: true });
                if (!existing) throw new NotFoundError('chat', { handle, charDir, name });
                assertIntegrityMatches(existing.integrity, expectedIntegrity);
            }
            const stableIntegrity = resolveStableIntegrity({
                existingIntegrity: existing?.integrity,
                headerIntegrity: header?.chat_metadata?.integrity,
                expectedIntegrity,
            });
            await tx.putResource(key, {
                header,
                body: messages,
                integrity: stableIntegrity,
                updatedAt: now,
                createdAt: existing?.createdAt ?? now,
            });
            return { integrity: stableIntegrity };
        });
        evictStorageUsageCache(handle);
        return res;
    }

    // Direct write that preserves the caller-supplied integrity / timestamps.
    // Use this only for migration and rollback restoration where timestamps
    // must be preserved verbatim.
    async saveRaw(handle, charDir, name, record, { isGroup = false, groupId } = {}) {
        assertWritable();
        const key = this._key(handle, charDir, name, { isGroup, groupId });
        return this._engine.withTransaction(handle, async (tx) =>
            tx.putResource(key, record));
    }

    async append(handle, charDir, name, newMessages, expectedIntegrity, { isGroup = false, groupId } = {}) {
        assertWritable();
        const key = this._key(handle, charDir, name, { isGroup, groupId });
        const now = this._now();
        return this._engine.withTransaction(handle, async (tx) => {
            const existing = await tx.getChatHeader(key, { forUpdate: true });
            if (!existing) throw new NotFoundError('chat', { handle, charDir, name });
            if (expectedIntegrity !== null && expectedIntegrity !== undefined) {
                assertIntegrityMatches(existing.integrity, expectedIntegrity);
            }
            const stableIntegrity = resolveStableIntegrity({
                existingIntegrity: existing.integrity,
                expectedIntegrity,
            });
            const candidateGenIds = newMessages
                .map((m) => extractChatMessageGenId(m))
                .filter((id) => id.length > 0);
            const { matchedGenIds } = candidateGenIds.length > 0
                ? await tx.findChatMessagesByGenIds(key, { genIds: candidateGenIds })
                : { matchedGenIds: new Set() };

            const seenGenIds = new Set(matchedGenIds);
            const accepted = [];
            const dedupedGenIds = [];
            for (const m of newMessages) {
                const gid = extractChatMessageGenId(m);
                if (gid && seenGenIds.has(gid)) {
                    dedupedGenIds.push(gid);
                    continue;
                }
                if (gid) seenGenIds.add(gid);
                accepted.push(m);
            }
            if (accepted.length > 0) {
                await tx.appendChatMessages(key, {
                    header: existing.header,
                    integrity: stableIntegrity,
                    messages: accepted,
                    updatedAt: now,
                    expectedIntegrity: existing.integrity,
                });
            } else {
                await tx.updateChatHeader(key, {
                    header: existing.header,
                    integrity: stableIntegrity,
                    updatedAt: now,
                    expectedIntegrity: existing.integrity,
                });
            }
            return { integrity: stableIntegrity, accepted: accepted.length, dedupedGenIds };
        });
    }

    /**
     * Domain-level append supporting optional creation, `luker_generation_id`
     * short-circuit deduplication, tail-message equality deduplication, and
     * optional body-anchor guards (`expectedMessageCount`, `expectedTailMessage`)
     * without loading historical message rows on SQL engines.
     */
    async appendWithDedup(
        handle,
        charDir,
        name,
        {
            messages,
            createHeader = null,
            expectedIntegrity = null,
            force = false,
            incomingGenerationId = '',
            matchesCachedGenerationId = false,
            isEqualTailMessage = null,
            expectedMessageCount = null,
            expectedTailMessage = undefined,
            isGroup = false,
            groupId,
        },
    ) {
        assertWritable();
        const key = this._key(handle, charDir, name, { isGroup, groupId });
        const now = this._now();

        return this._engine.withTransaction(handle, async (tx) => {
            const existing = await tx.getChatHeader(key, { forUpdate: true });
            if (!existing) {
                if (expectedIntegrity && !force) {
                    throw new ConflictError('integrity_mismatch', {
                        expected: expectedIntegrity,
                        actual: '',
                    });
                }
                if (!force && Number.isInteger(expectedMessageCount) && expectedMessageCount !== 0) {
                    throw new PatchTestFailedError('/body/length');
                }
                if (!force && expectedTailMessage !== undefined && expectedTailMessage !== null) {
                    throw new PatchTestFailedError('/body/-1');
                }
                if (typeof createHeader !== 'function') {
                    throw new NotFoundError('chat', { handle, charDir, name });
                }
                const header = createHeader();
                const stableIntegrity = resolveStableIntegrity({
                    headerIntegrity: header?.chat_metadata?.integrity,
                });
                await tx.putResource(key, {
                    header,
                    body: messages,
                    integrity: stableIntegrity,
                    updatedAt: now,
                    createdAt: now,
                });
                return {
                    appended: messages.length,
                    created: true,
                    skipped: 0,
                    matchedExistingGenerationId: false,
                    integrity: stableIntegrity,
                };
            }

            let matchesExistingGenerationId = Boolean(incomingGenerationId && matchesCachedGenerationId);
            if (!matchesExistingGenerationId && incomingGenerationId) {
                const { matchedLukerGenIds } = await tx.findChatMessagesByGenIds(key, {
                    lukerGenIds: [incomingGenerationId],
                });
                matchesExistingGenerationId = matchedLukerGenIds.has(incomingGenerationId);
            }

            if (matchesExistingGenerationId) {
                return {
                    appended: 0,
                    created: false,
                    skipped: messages.length,
                    matchedExistingGenerationId: true,
                    integrity: existing.integrity,
                };
            }

            if (expectedIntegrity && !force) {
                assertIntegrityMatches(existing.integrity, expectedIntegrity);
            }

            const needsTailRead = existing.messageCount > 0
                && (typeof isEqualTailMessage === 'function' || (!force && expectedTailMessage !== undefined));
            const tail = needsTailRead ? await tx.getLastChatMessage(key) : null;
            const lastStored = tail?.doc ?? null;

            const dedupedMessages = messages.slice();
            if (typeof isEqualTailMessage === 'function' && existing.messageCount > 0) {
                while (dedupedMessages.length > 0 && isEqualTailMessage(lastStored, dedupedMessages[0])) {
                    dedupedMessages.shift();
                }
            }

            if (dedupedMessages.length === 0) {
                return {
                    appended: 0,
                    created: false,
                    skipped: messages.length,
                    matchedExistingGenerationId: false,
                    integrity: existing.integrity,
                };
            }

            if (!force) {
                if (Number.isInteger(expectedMessageCount) && existing.messageCount !== expectedMessageCount) {
                    throw new PatchTestFailedError('/body/length');
                }
                if (expectedTailMessage !== undefined) {
                    if (expectedTailMessage === null) {
                        if (existing.messageCount > 0) {
                            throw new PatchTestFailedError('/body/length');
                        }
                    } else if (existing.messageCount === 0) {
                        throw new PatchTestFailedError('/body/0');
                    } else {
                        const tailMatches = _.isEqual(
                            stripTransientGenerationId(lastStored),
                            stripTransientGenerationId(expectedTailMessage),
                        );
                        if (!tailMatches) {
                            throw new PatchTestFailedError(`/body/${existing.messageCount - 1}`);
                        }
                    }
                }
            }

            const stableIntegrity = resolveStableIntegrity({
                existingIntegrity: existing.integrity,
                expectedIntegrity: (!force && expectedIntegrity) ? expectedIntegrity : null,
            });

            await tx.appendChatMessages(key, {
                header: existing.header,
                integrity: stableIntegrity,
                messages: dedupedMessages,
                updatedAt: now,
                expectedIntegrity: force ? null : existing.integrity,
            });

            return {
                appended: dedupedMessages.length,
                created: false,
                skipped: messages.length - dedupedMessages.length,
                matchedExistingGenerationId: false,
                integrity: stableIntegrity,
            };
        });
    }

    async patch(
        handle,
        charDir,
        name,
        ops,
        expectedIntegrity,
        {
            isGroup = false,
            groupId,
            applyPatchFn = defaultApplyPatch,
            headerSeed = null,
            createHeaderIfMissing = null,
            validateResult = null,
            expectedMessageCount = null,
        } = {},
    ) {
        assertWritable();
        const key = this._key(handle, charDir, name, { isGroup, groupId });
        const now = this._now();

        return this._engine.withTransaction(handle, async (tx) => {
            const existing = await tx.getChatHeader(key, { forUpdate: true });
            if (!existing) {
                if (typeof createHeaderIfMissing !== 'function') {
                    throw new NotFoundError('chat', { handle, charDir, name });
                }
                if (expectedIntegrity !== null && expectedIntegrity !== undefined) {
                    assertIntegrityMatches('', expectedIntegrity);
                }
                if (Number.isInteger(expectedMessageCount) && expectedMessageCount !== 0) {
                    throw new PatchTestFailedError('/body/length');
                }
                const seedHeader = createHeaderIfMissing();
                const docSeed = { header: _.cloneDeep(seedHeader), body: [] };
                const docAfter = applyPatchFn(docSeed, ops, { mutate: true });
                validateResult?.(docAfter);
                const stableIntegrity = resolveStableIntegrity({
                    headerIntegrity: docAfter.header?.chat_metadata?.integrity,
                });
                await tx.putResource(key, {
                    header: docAfter.header,
                    body: docAfter.body,
                    integrity: stableIntegrity,
                    updatedAt: now,
                    createdAt: now,
                });
                return { integrity: stableIntegrity, totalMessages: docAfter.body.length };
            }

            if (expectedIntegrity !== null && expectedIntegrity !== undefined) {
                assertIntegrityMatches(existing.integrity, expectedIntegrity);
            }
            if (Number.isInteger(expectedMessageCount) && existing.messageCount !== expectedMessageCount) {
                throw new PatchTestFailedError('/body/length');
            }

            const baseHeader = typeof headerSeed === 'function'
                ? headerSeed(existing.header)
                : existing.header;

            const plan = planChatDocumentPatch(ops, existing.messageCount);

            // Header-only patch — zero reads or writes on chat_messages.
            if (plan.mode === 'header_only') {
                const docSeed = { header: _.cloneDeep(baseHeader), body: [] };
                const docAfter = applyPatchFn(docSeed, ops, { mutate: true });
                validateResult?.(docAfter);
                const stableIntegrity = resolveStableIntegrity({
                    existingIntegrity: existing.integrity,
                    headerIntegrity: docAfter.header?.chat_metadata?.integrity,
                    expectedIntegrity,
                });
                await tx.updateChatHeader(key, {
                    header: docAfter.header,
                    integrity: stableIntegrity,
                    updatedAt: now,
                    expectedIntegrity: existing.integrity,
                });
                return { integrity: stableIntegrity, totalMessages: existing.messageCount };
            }

            // Tail-append patch (with optional test guards on existing indices).
            if (plan.mode === 'append_tail') {
                const testRows = plan.testIndices.length > 0
                    ? await tx.getChatMessagesBySeq(key, plan.testIndices)
                    : new Map();
                const sparseBody = new Array(existing.messageCount);
                for (const [seq, doc] of testRows.entries()) {
                    sparseBody[seq] = _.cloneDeep(doc);
                }
                const docSeed = { header: _.cloneDeep(baseHeader), body: sparseBody };
                const docAfter = applyPatchFn(docSeed, ops, { mutate: true });
                validateResult?.(docAfter);
                const stableIntegrity = resolveStableIntegrity({
                    existingIntegrity: existing.integrity,
                    headerIntegrity: docAfter.header?.chat_metadata?.integrity,
                    expectedIntegrity,
                });
                const appended = docAfter.body.slice(existing.messageCount);
                if (appended.length > 0) {
                    await tx.appendChatMessages(key, {
                        header: docAfter.header,
                        integrity: stableIntegrity,
                        messages: appended,
                        updatedAt: now,
                        expectedIntegrity: existing.integrity,
                    });
                } else {
                    await tx.updateChatHeader(key, {
                        header: docAfter.header,
                        integrity: stableIntegrity,
                        updatedAt: now,
                        expectedIntegrity: existing.integrity,
                    });
                }
                return { integrity: stableIntegrity, totalMessages: existing.messageCount + appended.length };
            }

            // In-place message mutations on specific indices (e.g. swipe switch, edit).
            if (plan.mode === 'in_place') {
                const loadedMap = await tx.getChatMessagesBySeq(key, plan.indices);
                let escalateToSuffix = false;
                const rewrittenOps = ops.map((op) => {
                    if (!op || typeof op !== 'object' || op.op !== 'add' || typeof op.path !== 'string') return op;
                    const m = op.path.match(/^\/body\/(\d+)$/);
                    if (!m) return op;
                    const idx = Number(m[1]);
                    if (loadedMap.has(idx) && _.isEqual(loadedMap.get(idx), op.value)) {
                        return { op: 'test', path: op.path, value: op.value };
                    }
                    escalateToSuffix = true;
                    return op;
                });

                if (!escalateToSuffix) {
                    const sparseBody = new Array(existing.messageCount);
                    for (const [seq, doc] of loadedMap.entries()) {
                        sparseBody[seq] = _.cloneDeep(doc);
                    }
                    const docSeed = { header: _.cloneDeep(baseHeader), body: sparseBody };
                    const docAfter = applyPatchFn(docSeed, rewrittenOps, { mutate: true });
                    validateResult?.(docAfter);
                    const stableIntegrity = resolveStableIntegrity({
                        existingIntegrity: existing.integrity,
                        headerIntegrity: docAfter.header?.chat_metadata?.integrity,
                        expectedIntegrity,
                    });

                    const upserts = [];
                    let byteDelta = 0;
                    for (const seq of plan.indices) {
                        const beforeDoc = loadedMap.get(seq);
                        const afterDoc = docAfter.body[seq];
                        if (!_.isEqual(beforeDoc, afterDoc)) {
                            const beforeBytes = beforeDoc !== undefined ? Buffer.byteLength(JSON.stringify(beforeDoc), 'utf8') : 0;
                            const afterBytes = Buffer.byteLength(JSON.stringify(afterDoc), 'utf8');
                            byteDelta += (afterBytes - beforeBytes);
                            upserts.push({ seq, doc: afterDoc });
                        }
                    }

                    if (upserts.length === 0) {
                        await tx.updateChatHeader(key, {
                            header: docAfter.header,
                            integrity: stableIntegrity,
                            updatedAt: now,
                            expectedIntegrity: existing.integrity,
                        });
                    } else {
                        await tx.applyChatMessageMutations(key, {
                            header: docAfter.header,
                            integrity: stableIntegrity,
                            updatedAt: now,
                            upserts,
                            deleteFromSeq: null,
                            messageCount: existing.messageCount,
                            byteDelta,
                            expectedIntegrity: existing.integrity,
                        });
                    }
                    return { integrity: stableIntegrity, totalMessages: existing.messageCount };
                }
                // Non-idempotent mid-array add: fall through to suffix rewrite from fallbackSuffixStart.
                const suffixStart = Math.max(0, Math.min(plan.fallbackSuffixStart ?? 0, existing.messageCount));
                return await applySuffixPatch(tx, key, existing, baseHeader, ops, suffixStart, [], expectedIntegrity, now, applyPatchFn, validateResult);
            }

            // Structural suffix mutations (tail delete, mid insert/delete).
            if (plan.mode === 'suffix_from') {
                return await applySuffixPatch(
                    tx,
                    key,
                    existing,
                    baseHeader,
                    ops,
                    plan.suffixStart,
                    plan.preSuffixIndices,
                    expectedIntegrity,
                    now,
                    applyPatchFn,
                    validateResult,
                );
            }

            // Fallback: full document replacement / root patch.
            const full = await tx.getResource(key);
            const fullHeader = typeof headerSeed === 'function' ? headerSeed(full.header) : full.header;
            const docBefore = { header: _.cloneDeep(fullHeader), body: _.cloneDeep(full.body) };
            const rewrittenOps = makeIdempotent(ops, docBefore);
            const docAfter = applyPatchFn(docBefore, rewrittenOps, { mutate: true });
            validateResult?.(docAfter);
            const stableIntegrity = resolveStableIntegrity({
                existingIntegrity: existing.integrity,
                headerIntegrity: docAfter.header?.chat_metadata?.integrity,
                expectedIntegrity,
            });
            await tx.putResource(key, {
                header: docAfter.header,
                body: docAfter.body,
                integrity: stableIntegrity,
                updatedAt: now,
                createdAt: existing.createdAt,
            });
            return { integrity: stableIntegrity, totalMessages: docAfter.body.length };
        });
    }

    async delete(handle, charDir, name, { isGroup = false, groupId } = {}) {
        assertWritable();
        const key = this._key(handle, charDir, name, { isGroup, groupId });
        await this._engine.withTransaction(handle, async (tx) => {
            await tx.deleteResource(key);
        });
    }

    async getState(handle, charDir, name, namespace, { isGroup = false, groupId } = {}) {
        const key = this._key(handle, charDir, name, { isGroup, groupId });
        return this._engine.withTransaction(handle, async (tx) => tx.getChatState(key, namespace));
    }

    async setState(handle, charDir, name, namespace, doc, { isGroup = false, groupId } = {}) {
        assertWritable();
        const key = this._key(handle, charDir, name, { isGroup, groupId });
        await this._engine.withTransaction(handle, async (tx) => {
            if (!await tx.hasChatResource(key)) throw new NotFoundError('chat', { handle, charDir, name });
            await tx.putChatState(key, namespace, doc);
        });
    }

    async patchState(handle, charDir, name, namespace, patchFn, { isGroup = false, groupId } = {}) {
        assertWritable();
        const key = this._key(handle, charDir, name, { isGroup, groupId });
        return this._engine.withTransaction(handle, async (tx) => {
            if (!await tx.hasChatResource(key)) throw new NotFoundError('chat', { handle, charDir, name });
            const existing = await tx.getChatState(key, namespace);
            const existed = existing !== null && existing !== undefined;
            const seed = (_.isObjectLike(existing) && !Array.isArray(existing)) ? existing : {};
            const { state, ...meta } = await patchFn(seed);
            await tx.putChatState(key, namespace, state);
            return { state, created: !existed, meta };
        });
    }

    async deleteState(handle, charDir, name, namespace, { isGroup = false, groupId } = {}) {
        assertWritable();
        const key = this._key(handle, charDir, name, { isGroup, groupId });
        await this._engine.withTransaction(handle, async (tx) => tx.deleteChatState(key, namespace));
    }

    async getStateBatch(handle, charDir, name, namespaces, { isGroup = false, groupId } = {}) {
        const key = this._key(handle, charDir, name, { isGroup, groupId });
        return this._engine.withTransaction(handle, async (tx) => {
            const out = {};
            for (const ns of namespaces) out[ns] = await tx.getChatState(key, ns);
            return out;
        });
    }

    async rename(handle, charDir, oldName, newName, { isGroup = false, groupId } = {}) {
        assertWritable();
        const oldKey = this._key(handle, charDir, oldName, { isGroup, groupId });
        const newKey = this._key(handle, charDir, newName, { isGroup, groupId: isGroup ? newName : groupId });
        await this._engine.withTransaction(handle, async (tx) => {
            if (!await tx.hasChatResource(oldKey)) throw new NotFoundError('chat', { handle, charDir, name: oldName });
            const snapshot = await tx.captureChatMove(oldKey);
            if (!snapshot) throw new Error(`Unreadable occupied chat at ${handle}/${charDir}/${oldName}`);
            if (await tx.hasChatResource(newKey) || (await tx.listChatStateNamespaces(newKey)).length > 0) {
                throw new ConflictError('rename_target_exists', { handle, charDir, name: newName });
            }
            const publication = await tx.publishChatMove(newKey, snapshot);
            if (!publication.updated) throw new ConflictError('rename_target_exists', { handle, charDir, name: newName });
            await tx.deleteChatMoveSource(snapshot);
        });
    }

    async listRecent(handle, { limit } = {}) {
        return this._engine.withTransaction(handle, async (tx) => {
            return tx.listResources({ kind: 'chat', handle, orderBy: 'updatedAt', limit });
        });
    }

    async listForCharacter(handle, charDir, { orderBy = 'updatedAt', limit } = {}) {
        return this._engine.withTransaction(handle, async (tx) =>
            tx.listResources({ kind: 'chat', handle, charDir, isGroup: false, orderBy, limit }));
    }

    async listForGroup(handle, groupId, { orderBy = 'updatedAt', limit } = {}) {
        return this._engine.withTransaction(handle, async (tx) =>
            tx.listResources({ kind: 'chat', handle, isGroup: true, groupId, orderBy, limit }));
    }

    async listAllGroupChats(handle, { orderBy = 'updatedAt', limit } = {}) {
        return this._engine.withTransaction(handle, async (tx) =>
            tx.listResources({ kind: 'chat', handle, isGroup: true, orderBy, limit }));
    }

    async listAll(handle, { orderBy = 'updatedAt', limit } = {}) {
        return this._engine.withTransaction(handle, async (tx) =>
            tx.listResources({ kind: 'chat', handle, orderBy, limit }));
    }

    async deleteAllForCharacter(handle, charDir) {
        assertWritable();
        if (typeof charDir !== 'string' || !charDir) throw new Error('deleteAllForCharacter: charDir required');
        return this._engine.withTransaction(handle, async (tx) => {
            const entries = await tx.listResources({
                kind: 'chat', handle, charDir, isGroup: false,
            });
            for (const e of entries) {
                await tx.deleteResource({ kind: 'chat', handle, charDir, name: e.key.name, isGroup: false });
            }
            return entries.length;
        });
    }

    async renameCharDir(handle, oldCharDir, newCharDir) {
        assertWritable();
        if (typeof oldCharDir !== 'string' || !oldCharDir) throw new Error('renameCharDir: oldCharDir required');
        if (typeof newCharDir !== 'string' || !newCharDir) throw new Error('renameCharDir: newCharDir required');
        if (oldCharDir === newCharDir) return 0;
        return this._engine.withTransaction(handle, async (tx) => {
            const entries = await tx.listResources({
                kind: 'chat', handle, charDir: oldCharDir, isGroup: false,
            });
            if (entries.length === 0) return 0;

            for (const e of entries) {
                const oldKey = { kind: 'chat', handle, charDir: oldCharDir, name: e.key.name, isGroup: false };
                const newKey = { kind: 'chat', handle, charDir: newCharDir, name: e.key.name, isGroup: false };
                const full = await tx.getResource(oldKey);
                if (full == null) continue;

                const namespaces = await tx.listChatStateNamespaces(oldKey);
                for (const ns of namespaces) {
                    const doc = await tx.getChatState(oldKey, ns);
                    if (doc !== null && doc !== undefined) {
                        e._sidecars = e._sidecars || new Map();
                        e._sidecars.set(ns, doc);
                    }
                }

                await tx.putResource(newKey, {
                    header: full.header,
                    body: full.body,
                    integrity: full.integrity,
                    updatedAt: full.updatedAt,
                    createdAt: full.createdAt,
                });
                if (e._sidecars) {
                    for (const [ns, doc] of e._sidecars) {
                        await tx.putChatState(newKey, ns, doc);
                    }
                }
                await tx.deleteResource(oldKey);
            }
            return entries.length;
        });
    }

    /**
     * Lightweight chat summary: reads header + last message only via `tx.getChatInfo`,
     * avoiding full chat body deserialization on SQL engines.
     */
    async getInfo(handle, charDir, name, { isGroup = false, groupId } = {}) {
        const key = this._key(handle, charDir, name, { isGroup, groupId });
        const info = await this._engine.withTransaction(handle, (tx) => tx.getChatInfo(key));
        if (info == null) return null;
        return {
            handle,
            charDir,
            name,
            isGroup: !!isGroup,
            groupId: groupId || undefined,
            messageCount: info.messageCount,
            byteSize: info.byteSize,
            lastMessage: info.lastMessage,
            chatMetadata: info.header?.chat_metadata ?? {},
            updatedAt: normalizeChatTimestampMs(info.updatedAt),
            createdAt: normalizeChatTimestampMs(info.createdAt),
            integrity: info.integrity,
        };
    }

    /**
     * Patch the in-place `chat_metadata` block of an existing chat header
     * without reading or rewriting body messages.
     */
    async updateChatMetadata(handle, charDir, name, metadataPatch, expectedIntegrity, { isGroup = false, groupId } = {}) {
        assertWritable();
        const key = this._key(handle, charDir, name, { isGroup, groupId });
        const now = this._now();
        return this._engine.withTransaction(handle, async (tx) => {
            const existing = await tx.getChatHeader(key, { forUpdate: true });
            if (!existing) throw new NotFoundError('chat', { handle, charDir, name });
            if (expectedIntegrity !== null && expectedIntegrity !== undefined) {
                assertIntegrityMatches(existing.integrity, expectedIntegrity);
            }
            const header = existing.header ?? {};
            const merged = {
                ...header,
                chat_metadata: {
                    ...(header.chat_metadata ?? {}),
                    ...(metadataPatch ?? {}),
                },
            };
            const stableIntegrity = resolveStableIntegrity({
                existingIntegrity: existing.integrity,
                headerIntegrity: merged.chat_metadata?.integrity,
                expectedIntegrity,
            });
            await tx.updateChatHeader(key, {
                header: merged,
                integrity: stableIntegrity,
                updatedAt: now,
                expectedIntegrity: existing.integrity,
            });
            return {
                integrity: stableIntegrity,
                previousIntegrity: existing.integrity,
                totalMessages: existing.messageCount,
            };
        });
    }

    /**
     * Applies a metadata-only transformation to an existing chat header
     * (or creates a header-only chat if absent) without reading or touching `chat_messages`.
     */
    async patchChatMetadata(
        handle,
        charDir,
        name,
        {
            transformMetadata,
            createHeader,
            expectedIntegrity = null,
            force = false,
            isGroup = false,
            groupId,
        },
    ) {
        assertWritable();
        const key = this._key(handle, charDir, name, { isGroup, groupId });
        const now = this._now();
        return this._engine.withTransaction(handle, async (tx) => {
            const existing = await tx.getChatHeader(key, { forUpdate: true });
            if (!existing) {
                if (expectedIntegrity && !force) {
                    assertIntegrityMatches('', expectedIntegrity);
                }
                const nextMetadata = transformMetadata({});
                const header = createHeader(nextMetadata);
                const stableIntegrity = resolveStableIntegrity({
                    headerIntegrity: header?.chat_metadata?.integrity,
                });
                await tx.putResource(key, {
                    header,
                    body: [],
                    integrity: stableIntegrity,
                    updatedAt: now,
                    createdAt: now,
                });
                return {
                    created: true,
                    totalMessages: 0,
                    previousIntegrity: '',
                    integrity: stableIntegrity,
                };
            }

            if (expectedIntegrity && !force) {
                assertIntegrityMatches(existing.integrity, expectedIntegrity);
            }
            const currentMetadata = (_.isObjectLike(existing.header?.chat_metadata) && !Array.isArray(existing.header.chat_metadata))
                ? _.cloneDeep(existing.header.chat_metadata)
                : {};
            const nextMetadata = transformMetadata(currentMetadata);
            const nextHeader = { ...(existing.header ?? {}), chat_metadata: nextMetadata };
            const stableIntegrity = resolveStableIntegrity({
                existingIntegrity: existing.integrity,
                headerIntegrity: nextMetadata?.integrity,
                expectedIntegrity: (!force && expectedIntegrity) ? expectedIntegrity : null,
            });
            await tx.updateChatHeader(key, {
                header: nextHeader,
                integrity: stableIntegrity,
                updatedAt: now,
                expectedIntegrity: force ? null : existing.integrity,
            });
            return {
                created: false,
                totalMessages: existing.messageCount,
                previousIntegrity: existing.integrity,
                integrity: stableIntegrity,
            };
        });
    }

    async searchByContent(handle, query, { charDir, groupId, isGroup, maxResults } = {}) {
        const needle = String(query ?? '').toLowerCase();
        if (!needle) return [];
        return this._engine.withTransaction(handle, async (tx) => {
            const filter = { kind: 'chat', handle };
            if (typeof charDir === 'string') filter.charDir = charDir;
            if (typeof isGroup === 'boolean') filter.isGroup = isGroup;
            if (typeof groupId === 'string') filter.groupId = groupId;
            filter.orderBy = 'updatedAt';
            const entries = await tx.listResources(filter);

            const out = [];
            for (const e of entries) {
                if (typeof maxResults === 'number' && out.length >= maxResults) break;
                const full = await tx.getResource(e.key);
                if (!full || !Array.isArray(full.body)) continue;
                const hits = [];
                for (let i = 0; i < full.body.length; i++) {
                    const msg = full.body[i];
                    const text = String(msg?.mes ?? '');
                    if (text.toLowerCase().includes(needle)) {
                        hits.push({ messageIndex: i, text });
                    }
                }
                if (hits.length > 0) {
                    out.push({
                        handle,
                        charDir: e.key.charDir,
                        name: e.key.name,
                        isGroup: !!e.key.isGroup,
                        groupId: e.key.groupId,
                        snippets: hits,
                        updatedAt: normalizeChatTimestampMs(e.updatedAt),
                    });
                }
            }
            return out;
        });
    }

    async listStateNamespaces(handle, charDir, name, { isGroup = false, groupId } = {}) {
        const key = this._key(handle, charDir, name, { isGroup, groupId });
        return this._engine.withTransaction(handle, (tx) => tx.listChatStateNamespaces(key));
    }

    _key(handle, charDir, name, { isGroup, groupId }) {
        return { kind: 'chat', handle, charDir, name, isGroup, groupId };
    }
}

async function applySuffixPatch(
    tx,
    key,
    existing,
    baseHeader,
    ops,
    rawSuffixStart,
    preSuffixIndices,
    expectedIntegrity,
    now,
    applyPatchFn,
    validateResult,
) {
    // If any pre-suffix index is referenced, include it in the loaded suffix window
    // by lowering start when there are pre-suffix mutations, or loading pre-suffix
    // rows alongside a sparse prefix when pre-suffix ops exist.
    const start = preSuffixIndices.length > 0
        ? Math.min(rawSuffixStart, preSuffixIndices[0])
        : rawSuffixStart;

    const suffixRows = await tx.getChatMessagesRange(key, start);
    const beforeSlice = suffixRows.map((r) => r.doc);
    const rebasedOps = rebaseBodyPatchOpsForSuffix(ops, start);

    const docBefore = { header: _.cloneDeep(baseHeader), body: _.cloneDeep(beforeSlice) };
    const rewrittenOps = makeIdempotent(rebasedOps, docBefore);
    const docAfter = applyPatchFn(docBefore, rewrittenOps, { mutate: true });
    validateResult?.(docAfter);
    const stableIntegrity = resolveStableIntegrity({
        existingIntegrity: existing.integrity,
        headerIntegrity: docAfter.header?.chat_metadata?.integrity,
        expectedIntegrity,
    });

    const afterSlice = docAfter.body;
    const upserts = [];
    for (let i = 0; i < afterSlice.length; i++) {
        if (i >= beforeSlice.length || !_.isEqual(beforeSlice[i], afterSlice[i])) {
            upserts.push({ seq: start + i, doc: afterSlice[i] });
        }
    }
    const newTotal = start + afterSlice.length;
    const deleteFromSeq = newTotal < existing.messageCount ? newTotal : null;

    if (upserts.length === 0 && deleteFromSeq === null) {
        await tx.updateChatHeader(key, {
            header: docAfter.header,
            integrity: stableIntegrity,
            updatedAt: now,
            expectedIntegrity: existing.integrity,
        });
    } else {
        await tx.applyChatMessageMutations(key, {
            header: docAfter.header,
            integrity: stableIntegrity,
            updatedAt: now,
            upserts,
            deleteFromSeq,
            messageCount: newTotal,
            byteDelta: null,
            expectedIntegrity: existing.integrity,
        });
    }
    return { integrity: stableIntegrity, totalMessages: newTotal };
}

function stripTransientGenerationId(message) {
    if (!_.isObjectLike(message) || Array.isArray(message)) {
        return message;
    }
    if (!_.isObjectLike(message.extra) || Array.isArray(message.extra) || !Object.hasOwn(message.extra, 'luker_generation_id')) {
        return message;
    }
    const { luker_generation_id: _dropped, ...restExtra } = message.extra;
    return { ...message, extra: restExtra };
}

function normalizeIntegrity(value) {
    return typeof value === 'string' ? value.trim() : '';
}

function resolveStableIntegrity({ existingIntegrity = '', headerIntegrity = '' } = {}) {
    const stored = normalizeIntegrity(existingIntegrity);
    const incoming = normalizeIntegrity(headerIntegrity);
    return stored || incoming || randomUUID();
}

function assertIntegrityMatches(actualIntegrity, expectedIntegrity) {
    if (!actualIntegrity || actualIntegrity !== expectedIntegrity) {
        throw new ConflictError('integrity_mismatch', {
            expected: expectedIntegrity,
            actual: actualIntegrity,
        });
    }
}

function makeIdempotent(ops, doc) {
    return ops.map((op) => {
        if (!op || typeof op !== 'object' || op.op !== 'add' || typeof op.path !== 'string') return op;
        const m = op.path.match(/^\/body\/(\d+)$/);
        if (!m) return op;
        const idx = Number(m[1]);
        const existing = doc.body[idx];
        if (existing !== undefined && _.isEqual(existing, op.value)) {
            return { op: 'test', path: op.path, value: op.value };
        }
        return op;
    });
}
